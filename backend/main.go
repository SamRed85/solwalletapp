package main

import (
	"context"
	"crypto/ed25519"
	"log"
	"net/http"
	"sync"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
)

type App struct {
	cfg     Config
	db      *mongo.Database
	nonces  *nonceStore
	limiter rateLimiter

	users      *mongo.Collection
	events     *mongo.Collection
	entries    *mongo.Collection
	payments   *mongo.Collection
	rollover   *mongo.Collection
	reveals    *mongo.Collection
	sessions   *mongo.Collection
	slips      *mongo.Collection
	scores     *mongo.Collection
	odds       *mongo.Collection
	reductions *mongo.Collection
	coupons    *mongo.Collection
	feed       *footballFeed

	rpc                *solanaRPC
	keeper             ed25519.PrivateKey
	keeperAddress      string
	adminKey           ed25519.PrivateKey
	adminKeyAddress    string
	cosignerKey        ed25519.PrivateKey
	cosignerKeyAddress string
	resolveNotes       map[string]string
	// pools holds each vault's sales for a few seconds, so the public projection does not
	// read the chain once per visitor.
	pools sync.Map

	verifyPayment         func(ctx context.Context, signature, payer, treasury string, lamports uint64, memo string) error
	verifyRecoveryPayment func(ctx context.Context, signature, payer, treasury string, lamports uint64, memo string) error
	verifyRefund          func(ctx context.Context, refundSignature, paymentSignature, treasury, recipient string, lamports uint64) error
	findDrawBlock         func(ctx context.Context, t time.Time) (*blockRef, error)
	fetchAccount          func(ctx context.Context, address string) (*chainAccount, error)
}

func main() {
	cfg := loadConfig()

	client, err := mongo.Connect(options.Client().ApplyURI(cfg.MongoURI))
	if err == nil {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		err = client.Ping(ctx, nil)
		cancel()
	}
	if err != nil {
		log.Fatalf("failed to connect to MongoDB at %s: %v", cfg.MongoURI, err)
	}
	defer client.Disconnect(context.Background())

	db := client.Database(cfg.MongoDB)
	rpc := newSolanaRPC(cfg.SolanaRPCURL)
	app := &App{
		cfg:                   cfg,
		db:                    db,
		nonces:                newNonceStore(db.Collection("nonces")),
		limiter:               rateLimiter{coll: db.Collection("limits")},
		users:                 db.Collection("users"),
		events:                db.Collection("events"),
		entries:               db.Collection("entries"),
		payments:              db.Collection("payments"),
		rollover:              db.Collection("rollover"),
		reveals:               db.Collection("reveals"),
		sessions:              db.Collection("sessions"),
		slips:                 db.Collection("slipArchive"),
		scores:                db.Collection("fixtureScores"),
		odds:                  db.Collection("fixtureOdds"),
		reductions:            db.Collection("reductions"),
		coupons:               db.Collection("walletCoupons"),
		rpc:                   rpc,
		feed:                  newFootballFeed(cfg.APIFootballKey),
		verifyPayment:         rpc.verifyPayment,
		verifyRecoveryPayment: rpc.verifyRecoveryPayment,
		verifyRefund:          rpc.verifyRefund,
		findDrawBlock:         rpc.findDrawBlock,
		fetchAccount:          rpc.getAccount,
	}
	if err := app.ensureIndexes(); err != nil {
		log.Fatalf("failed to create indexes: %v", err)
	}
	app.loadKeeper()
	app.loadResolutionKeys()
	scoreCtx, scoreCancel := context.WithTimeout(context.Background(), 10*time.Second)
	app.loadStoredScores(scoreCtx)
	scoreCancel()
	go app.revealLoop()
	go app.scoreLoop()
	go app.resolveLoop()
	go app.lotteryLoop()
	go app.mirrorLoop()
	go app.rolloverRepairLoop()
	go app.archiveLoop()
	go app.footballLoop()

	srv := &http.Server{
		Addr:              ":" + cfg.Port,
		Handler:           app.cors(app.routes()),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      150 * time.Second,
	}
	log.Printf("Sol backend listening on :%s (db %q, RPC %s, treasury %s)",
		cfg.Port, cfg.MongoDB, redactRPC(cfg.SolanaRPCURL), cfg.TreasuryWallet)
	log.Fatal(srv.ListenAndServe())
}

func (a *App) routes() *http.ServeMux {
	mux := http.NewServeMux()

	mux.HandleFunc("GET /health", a.handleHealth)
	mux.HandleFunc("GET /api/config", a.handleConfig)
	mux.HandleFunc("POST /api/auth/nonce", a.limitRequests("auth-nonce", 10, time.Minute, ipRateKey, a.handleNonce))
	mux.HandleFunc("POST /api/auth/login", a.limitRequests("auth-login", 10, time.Minute, ipRateKey, a.handleLogin))
	mux.HandleFunc("POST /api/auth/logout", a.handleLogout)

	mux.HandleFunc("GET /api/me", a.requireAuth(a.handleMe))
	mux.HandleFunc("PUT /api/me", a.requireAuth(a.handleUpdateMe))
	mux.HandleFunc("GET /api/events", a.withSession(a.handleListEvents))
	mux.HandleFunc("GET /api/leaderboard", a.withSession(a.handleLeaderboard))
	mux.HandleFunc("GET /api/events/{id}", a.withSession(a.handleGetEvent))
	mux.HandleFunc("POST /api/events/{id}/entries", a.requireAuth(a.limitRequests("entry", 20, time.Minute, walletRateKey, a.handleCreateEntry)))
	mux.HandleFunc("GET /api/entries", a.requireAuth(a.handleMyEntries))
	mux.HandleFunc("GET /api/coupons", a.requireAuth(a.handleListCoupons))
	mux.HandleFunc("PUT /api/coupons/batch", a.requireAuth(a.limitRequests("coupon-batch", 30, time.Minute, walletRateKey, a.handleSaveCoupons)))
	mux.HandleFunc("PUT /api/coupons", a.requireAuth(a.limitRequests("coupon-save", 120, time.Minute, walletRateKey, a.handleSaveCoupon)))
	mux.HandleFunc("DELETE /api/coupons", a.requireAuth(a.limitRequests("coupon-delete", 60, time.Minute, walletRateKey, a.handleDeleteCoupon)))
	mux.HandleFunc("GET /api/lottery", a.requireAuth(a.handleLottery))
	mux.HandleFunc("GET /api/slip-archive", a.requireAuth(a.handleSlipArchive))
	mux.HandleFunc("POST /api/slip-archive", a.requireAuth(a.limitRequests("slip-archive", 600, time.Minute, walletRateKey, a.handleIngestSlip)))
	mux.HandleFunc("POST /api/events/{id}/chain/sync", a.requireAuth(a.limitRequests("chain-sync", 20, time.Minute, walletRateKey, a.handleSyncChain)))
	mux.HandleFunc("POST /api/reveals", a.requireAuth(a.limitRequests("reveal-arm", 600, time.Minute, walletRateKey, a.handleArmReveal)))
	mux.HandleFunc("GET /api/reductions", a.requireAuth(a.handleListReductions))
	mux.HandleFunc("POST /api/reductions", a.requireAuth(a.limitRequests("reduction-save", 10, time.Minute, walletRateKey, a.handleCreateReduction)))
	mux.HandleFunc("PATCH /api/reductions/{id}", a.requireAuth(a.limitRequests("reduction-sign", 600, time.Minute, walletRateKey, a.handleMarkReduction)))
	mux.HandleFunc("DELETE /api/reductions/{id}", a.requireAuth(a.handleDeleteReduction))
	mux.HandleFunc("POST /api/events/{id}/payment-recoveries", a.requireAuth(a.limitRequests("payment-recovery", 5, time.Minute, walletRateKey, a.handleCreatePaymentRecovery)))

	mux.HandleFunc("GET /api/users", a.requireAdmin(a.handleListUsers))
	mux.HandleFunc("PUT /api/users/{wallet}", a.requireAdmin(a.handleAdminUpdateUser))
	mux.HandleFunc("DELETE /api/users/{wallet}", a.requireAdmin(a.handleAdminDeleteUser))
	mux.HandleFunc("POST /api/events", a.requireAdmin(a.handleCreateEvent))
	mux.HandleFunc("DELETE /api/events/{id}", a.requireAdmin(a.handleDeleteEvent))
	mux.HandleFunc("PUT /api/events/{id}/games", a.requireAdmin(a.handleSetGames))
	mux.HandleFunc("PUT /api/events/{id}/chain", a.requireAdmin(a.handleSetChain))
	mux.HandleFunc("POST /api/events/{id}/results", a.requireAdmin(a.handleSetResults))
	mux.HandleFunc("GET /api/events/{id}/projection", a.withSession(a.handleProjection))
	mux.HandleFunc("GET /api/events/{id}/totals", a.requireAuth(a.handleTotalsPreview))
	mux.HandleFunc("POST /api/events/{id}/totals/lock", a.requireAuth(a.limitRequests("totals-lock", 10, time.Minute, walletRateKey, a.handleLockTotals)))
	mux.HandleFunc("POST /api/events/{id}/projection/refresh", a.requireAdmin(a.handleRefreshScores))
	mux.HandleFunc("POST /api/events/{id}/odds/refresh", a.requireAdmin(a.handleRefreshOdds))
	mux.HandleFunc("GET /api/events/{id}/payouts", a.requireAdmin(a.handlePayouts))
	mux.HandleFunc("GET /api/football/fixtures", a.requireAdmin(a.handleFixtureSearch))
	mux.HandleFunc("GET /api/football/fixtures/day", a.requireAdmin(a.handleFixturesByDate))
	mux.HandleFunc("GET /api/payment-recoveries", a.requireAdmin(a.handleListPaymentRecoveries))
	mux.HandleFunc("PUT /api/payment-recoveries/{signature}", a.requireAdmin(a.handleRefundPaymentRecovery))

	return mux
}

func (a *App) ensureIndexes() error {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	unique := options.Index().SetUnique(true)

	if _, err := a.users.Indexes().CreateOne(ctx, mongo.IndexModel{Keys: bson.M{"walletAddress": 1}, Options: unique}); err != nil {
		return err
	}
	if _, err := a.events.Indexes().CreateOne(ctx, mongo.IndexModel{Keys: bson.M{"startTime": -1}}); err != nil {
		return err
	}
	_, err := a.entries.Indexes().CreateMany(ctx, []mongo.IndexModel{
		{Keys: bson.M{"signature": 1}, Options: unique},
		{Keys: bson.D{{Key: "walletAddress", Value: 1}, {Key: "createdAt", Value: -1}}},
		{Keys: bson.M{"eventId": 1}},
	})
	if err != nil {
		return err
	}
	_, err = a.payments.Indexes().CreateOne(ctx, mongo.IndexModel{
		Keys:    bson.M{"refundSignature": 1},
		Options: options.Index().SetUnique(true).SetSparse(true),
	})
	if err != nil {
		return err
	}
	if _, err = a.reveals.Indexes().CreateOne(ctx, mongo.IndexModel{Keys: bson.M{"coupon": 1}, Options: unique}); err != nil {
		return err
	}
	ttl := options.Index().SetExpireAfterSeconds(0)
	if _, err = a.nonces.coll.Indexes().CreateOne(ctx, mongo.IndexModel{Keys: bson.M{"expiresAt": 1}, Options: ttl}); err != nil {
		return err
	}
	_, err = a.sessions.Indexes().CreateOne(ctx, mongo.IndexModel{Keys: bson.M{"expiresAt": 1}, Options: options.Index().SetExpireAfterSeconds(0)})
	if err != nil {
		return err
	}
	_, err = a.reductions.Indexes().CreateOne(ctx, mongo.IndexModel{
		Keys: bson.D{{Key: "owner", Value: 1}, {Key: "eventId", Value: 1}, {Key: "createdAt", Value: -1}},
	})
	if err != nil {
		return err
	}
	// A proof on an event with a canopy reads one chunk of coupons by index.
	if a.slips != nil {
		if _, err = a.slips.Indexes().CreateMany(ctx, []mongo.IndexModel{
			{Keys: bson.D{{Key: "event", Value: 1}, {Key: "index", Value: 1}}},
			{Keys: bson.D{{Key: "event", Value: 1}, {Key: "owner", Value: 1}}},
		}); err != nil {
			return err
		}
	}
	_, err = a.coupons.Indexes().CreateMany(ctx, []mongo.IndexModel{
		{Keys: bson.D{{Key: "walletAddress", Value: 1}, {Key: "couponId", Value: 1}}, Options: options.Index().SetUnique(true)},
		{Keys: bson.D{{Key: "walletAddress", Value: 1}, {Key: "placedAt", Value: -1}}},
	})
	return err
}

func (a *App) handleHealth(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
	defer cancel()
	if err := a.db.Client().Ping(ctx, nil); err != nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"status": "unhealthy", "message": "database unreachable"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "healthy"})
}

func (a *App) handleConfig(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"treasuryWallet":      a.cfg.TreasuryWallet,
		"couponPriceLamports": a.cfg.CouponPriceLamports,
		"solanaRpcUrl":        a.cfg.SolanaRPCURL,
		"minGames":            minGames,
		"maxGames":            maxGames,
		"maxCouponsPerEntry":  maxCombinations,
		"maxCombinations":     maxCombinations,
		"programId":           a.cfg.ProgramID,
		"resultCosigner":      a.cfg.ResultCosigner,
		"revealKeeper":        a.keeperAddress,
		"maxOpenVaultEvents":  maxOpenVaultEvents,
		"defaultGameCount":    defaultGameCount,
		"defaultTiers":        defaultTiers(defaultGameCount),
		"houseCutPercent":     houseCutPercent,
		"leagueCutPercent":    leagueCutPercent,
		"tierPercentTotal":    tierPercentTotal,
		"leagueTierPercent":   100,
	})
}
