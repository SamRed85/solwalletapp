package main

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
)

const archiveCursorID = "cursor"

type slipRecord struct {
	ID           string `bson:"_id" json:"-"`
	Event        string `bson:"event" json:"event"`
	Kind         string `bson:"kind" json:"kind"`
	Index        uint32 `bson:"index" json:"index"`
	Owner        string `bson:"owner" json:"owner"`
	Combinations uint32 `bson:"combinations" json:"combinations"`
	Commitment   string `bson:"commitment" json:"commitment"`
	Picks        string `bson:"picks,omitempty" json:"picks,omitempty"`
	Colors       string `bson:"colors,omitempty" json:"colors,omitempty"`
	Signature    string `bson:"signature" json:"signature"`
}

type archiveCursor struct {
	ID             string `bson:"_id"`
	Tip            string `bson:"tip"`
	BackfillBefore string `bson:"backfillBefore"`
	BackfillDone   bool   `bson:"backfillDone"`
}

type chainSignature struct {
	Signature string `json:"signature"`
	Err       any    `json:"err"`
	BlockTime *int64 `json:"blockTime"`
}

// parseSlipLog reads one program log line. The event is in the line so the archive
// does not depend on the transaction account list. A line that is not a slip is skipped.
func parseSlipLog(line string) (slipRecord, bool) {
	line = strings.TrimPrefix(line, "Program log: ")
	kind, rest, ok := strings.Cut(line, ":")
	if !ok {
		return slipRecord{}, false
	}
	parts := strings.Split(rest, ":")
	var record slipRecord
	switch kind {
	case "slip-v1":
		if len(parts) != 5 {
			return slipRecord{}, false
		}
		record.Kind = "entry"
	case "reveal-v1":
		if len(parts) != 6 && len(parts) != 7 {
			return slipRecord{}, false
		}
		record.Kind = "reveal"
		record.Picks = parts[5]
		if _, err := hex.DecodeString(record.Picks); err != nil || len(record.Picks)%2 != 0 {
			return slipRecord{}, false
		}
		if len(parts) == 7 {
			colors, err := parseColorHex(parts[6])
			if err != nil || len(colors) == 0 {
				return slipRecord{}, false
			}
			record.Colors = parts[6]
		}
	case "score-v1", "claim-v1", "refund-v1":
		if len(parts) != 2 {
			return slipRecord{}, false
		}
		record.Kind = strings.TrimSuffix(kind, "-v1")
		index, err := strconv.ParseUint(parts[1], 10, 32)
		if err != nil || parts[0] == "" {
			return slipRecord{}, false
		}
		record.Event = parts[0]
		record.Index = uint32(index)
		record.ID = record.Event + ":" + record.Kind + ":" + parts[1]
		return record, true
	default:
		return slipRecord{}, false
	}
	index, err := strconv.ParseUint(parts[1], 10, 32)
	if err != nil {
		return slipRecord{}, false
	}
	combinations, err := strconv.ParseUint(parts[3], 10, 32)
	if err != nil || combinations == 0 {
		return slipRecord{}, false
	}
	if _, err = hex.DecodeString(parts[4]); err != nil || len(parts[4]) != 64 {
		return slipRecord{}, false
	}
	if parts[0] == "" || parts[2] == "" {
		return slipRecord{}, false
	}
	record.Event = parts[0]
	record.Index = uint32(index)
	record.Owner = parts[2]
	record.Combinations = uint32(combinations)
	record.Commitment = parts[4]
	record.ID = record.Event + ":" + record.Kind + ":" + parts[1]
	return record, true
}

// ingestSlipLogs stores each slip line once. A repeated signature does not create a second row.
func (a *App) ingestSlipLogs(ctx context.Context, signature string, logs []string) (int, error) {
	if a.slips == nil {
		return 0, nil
	}
	stored := 0
	for _, line := range logs {
		record, ok := parseSlipLog(line)
		if !ok {
			continue
		}
		record.Signature = signature
		_, err := a.slips.InsertOne(ctx, record)
		if err != nil {
			if mongo.IsDuplicateKeyError(err) {
				continue
			}
			return stored, err
		}
		stored++
	}
	return stored, nil
}

type slipArchiveView struct {
	Entries []slipRecord `json:"entries"`
	Reveals []slipRecord `json:"reveals"`
	Scores  []slipRecord `json:"scores"`
	Claims  []slipRecord `json:"claims"`
	Refunds []slipRecord `json:"refunds"`
}

func (a *App) slipArchive(ctx context.Context, event string) (slipArchiveView, error) {
	return a.slipArchiveRange(ctx, event, 0, 0)
}

// slipArchiveRange returns the records of one event with from <= index < to.
// A to of zero means no upper bound. An event with a canopy needs one chunk of
// 1,024 coupons for a proof, so the whole event is never loaded for it.
func (a *App) slipArchiveRange(ctx context.Context, event string, from, to uint32) (slipArchiveView, error) {
	view := emptyArchiveView()
	if a.slips == nil {
		return view, nil
	}
	filter := bson.M{"event": event}
	if to > 0 {
		filter["index"] = bson.M{"$gte": int64(from), "$lt": int64(to)}
	} else if from > 0 {
		filter["index"] = bson.M{"$gte": int64(from)}
	}
	return view, a.collectSlips(ctx, filter, &view)
}

// slipArchiveOwner returns one wallet's coupons on an event, and the reveal, score, claim
// and refund of each. A wallet's coupon list reads this instead of the whole event.
func (a *App) slipArchiveOwner(ctx context.Context, event, owner string) (slipArchiveView, error) {
	view := emptyArchiveView()
	if a.slips == nil {
		return view, nil
	}
	if err := a.collectSlips(ctx, bson.M{"event": event, "owner": owner}, &view); err != nil || len(view.Entries) == 0 {
		return view, err
	}
	indexes := make([]int64, len(view.Entries))
	for i, entry := range view.Entries {
		indexes[i] = int64(entry.Index)
	}
	// These lines carry no owner, so they are matched by coupon number.
	return view, a.collectSlips(ctx, bson.M{
		"event": event,
		"kind":  bson.M{"$in": []string{"score", "claim", "refund"}},
		"index": bson.M{"$in": indexes},
	}, &view)
}

func emptyArchiveView() slipArchiveView {
	return slipArchiveView{
		Entries: []slipRecord{}, Reveals: []slipRecord{}, Scores: []slipRecord{}, Claims: []slipRecord{}, Refunds: []slipRecord{},
	}
}

func (a *App) collectSlips(ctx context.Context, filter bson.M, view *slipArchiveView) error {
	cursor, err := a.slips.Find(ctx, filter, options.Find().SetSort(bson.D{{Key: "index", Value: 1}}))
	if err != nil {
		return err
	}
	defer cursor.Close(ctx)
	for cursor.Next(ctx) {
		var record slipRecord
		if err = cursor.Decode(&record); err != nil {
			return err
		}
		switch record.Kind {
		case "reveal":
			view.Reveals = append(view.Reveals, record)
		case "score":
			view.Scores = append(view.Scores, record)
		case "claim":
			view.Claims = append(view.Claims, record)
		case "refund":
			view.Refunds = append(view.Refunds, record)
		default:
			view.Entries = append(view.Entries, record)
		}
	}
	return cursor.Err()
}

func (a *App) handleSlipArchive(w http.ResponseWriter, r *http.Request) {
	event := strings.TrimSpace(r.URL.Query().Get("event"))
	if event == "" {
		writeError(w, http.StatusBadRequest, "event is required")
		return
	}
	from, to, ok := archiveRange(r.URL.Query().Get("from"), r.URL.Query().Get("to"))
	if !ok {
		writeError(w, http.StatusBadRequest, "from and to must be coupon numbers, with to above from")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	var view slipArchiveView
	var err error
	if owner := strings.TrimSpace(r.URL.Query().Get("owner")); owner != "" {
		view, err = a.slipArchiveOwner(ctx, event, owner)
	} else {
		view, err = a.slipArchiveRange(ctx, event, from, to)
	}
	if err != nil {
		writeError(w, http.StatusBadGateway, "could not read the slip archive")
		return
	}
	writeJSON(w, http.StatusOK, view)
}

// archiveRange reads the optional from and to of an archive request. Both empty is the whole event.
func archiveRange(fromText, toText string) (from, to uint32, ok bool) {
	if fromText != "" {
		value, err := strconv.ParseUint(fromText, 10, 32)
		if err != nil {
			return 0, 0, false
		}
		from = uint32(value)
	}
	if toText != "" {
		value, err := strconv.ParseUint(toText, 10, 32)
		if err != nil || uint32(value) <= from {
			return 0, 0, false
		}
		to = uint32(value)
	}
	return from, to, true
}

func (a *App) handleIngestSlip(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Signature string `json:"signature"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil || strings.TrimSpace(body.Signature) == "" {
		writeError(w, http.StatusBadRequest, "signature is required")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	logs, err := a.rpc.transactionLogs(ctx, strings.TrimSpace(body.Signature), "confirmed")
	if err != nil || len(logs) == 0 {
		writeError(w, http.StatusBadGateway, "the transaction could not be read yet")
		return
	}
	if _, err = a.ingestSlipLogs(ctx, body.Signature, logs); err != nil {
		writeError(w, http.StatusBadGateway, "could not store the slip")
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "stored"})
}

// The archive follows the program's finalized transactions. One pass lists every signature
// since the last one it read, then reads them oldest first for archivePassBudget. The tip
// moves only past what was read, so a busy minute is caught up on the next pass, not skipped.
const (
	archiveEvery      = 20 * time.Second
	archivePassBudget = 40 * time.Second
	archivePage       = 1000
	archiveListPages  = 50
	archiveWorkers    = 4
	// A listed transaction the node cannot return yet is tried again while it is this new.
	archiveRetryAge = 10 * time.Minute
)

func (a *App) archiveLoop() {
	if a.slips == nil || a.rpc == nil || a.cfg.ProgramID == "" {
		return
	}
	a.archiveOnce()
	ticker := time.NewTicker(archiveEvery)
	defer ticker.Stop()
	for range ticker.C {
		a.archiveOnce()
	}
}

func (a *App) archiveOnce() {
	ctx, cancel := context.WithTimeout(context.Background(), archivePassBudget+20*time.Second)
	defer cancel()
	stop := time.Now().Add(archivePassBudget)
	cursor, err := a.loadArchiveCursor(ctx)
	if err != nil {
		log.Printf("slip archive cursor: %v", err)
		return
	}
	fresh, oldest, err := a.signaturesSince(ctx, cursor.Tip)
	if err != nil {
		log.Printf("slip archive signatures: %v", err)
		return
	}
	// Oldest first. fresh is newest first, so walk it from the end.
	ordered := make([]chainSignature, 0, len(fresh))
	for i := len(fresh) - 1; i >= 0; i-- {
		ordered = append(ordered, fresh[i])
	}
	// The very first pass lists the newest page. Everything older than it is the backfill.
	if cursor.Tip == "" && cursor.BackfillBefore == "" && oldest != "" {
		cursor.BackfillBefore = oldest
	}
	read, caughtUp := a.archiveRead(ctx, ordered, stop)
	if read > 0 {
		cursor.Tip = ordered[read-1].Signature
	}
	if len(ordered)-read > 0 {
		log.Printf("slip archive: read %d transactions, %d still waiting", read, len(ordered)-read)
	}
	if caughtUp && !cursor.BackfillDone && oldest != "" {
		if cursor.BackfillBefore == "" {
			cursor.BackfillBefore = oldest
		}
		older, err := a.rpc.signaturesForAddress(ctx, a.cfg.ProgramID, cursor.BackfillBefore, archivePage)
		if err != nil {
			log.Printf("slip archive backfill: %v", err)
		} else {
			// The backfill walks back in time, so this list stays newest first.
			done, all := a.archiveRead(ctx, older, stop)
			if done > 0 {
				cursor.BackfillBefore = older[done-1].Signature
			}
			if all && len(older) < archivePage {
				cursor.BackfillDone = true
			}
		}
	}
	if err := a.saveArchiveCursor(ctx, cursor); err != nil {
		log.Printf("slip archive cursor: %v", err)
	}
}

// archiveRead stores the slip lines of each transaction, in the order given, until the time
// is up or one cannot be read. It returns how many from the start were read, and whether
// that was all of them. A few are read at once; the count only moves past a finished group.
func (a *App) archiveRead(ctx context.Context, list []chainSignature, stop time.Time) (read int, all bool) {
	for read < len(list) {
		if time.Now().After(stop) || ctx.Err() != nil {
			return read, false
		}
		group := list[read:min(read+archiveWorkers, len(list))]
		errs := make([]error, len(group))
		var wait sync.WaitGroup
		for i, sig := range group {
			if sig.Err != nil {
				continue
			}
			wait.Add(1)
			go func(i int, sig chainSignature) {
				defer wait.Done()
				errs[i] = a.archiveOne(ctx, sig)
			}(i, sig)
		}
		wait.Wait()
		for i, err := range errs {
			if err != nil {
				log.Printf("slip archive transaction: %v", err)
				return read + i, false
			}
		}
		read += len(group)
	}
	return read, true
}

func (a *App) archiveOne(ctx context.Context, sig chainSignature) error {
	logs, err := a.rpc.transactionLogs(ctx, sig.Signature, "finalized")
	if errors.Is(err, errTransactionMissing) {
		if sig.BlockTime != nil && time.Since(time.Unix(*sig.BlockTime, 0)) < archiveRetryAge {
			return err
		}
		// The node no longer keeps this transaction. Waiting would stop the archive for good.
		log.Printf("slip archive: %s is listed but cannot be read; skipped", sig.Signature)
		return nil
	}
	if err != nil {
		return err
	}
	_, err = a.ingestSlipLogs(ctx, sig.Signature, logs)
	return err
}

func (a *App) loadArchiveCursor(ctx context.Context) (archiveCursor, error) {
	var cursor archiveCursor
	err := a.slips.FindOne(ctx, bson.M{"_id": archiveCursorID}).Decode(&cursor)
	if errors.Is(err, mongo.ErrNoDocuments) {
		return archiveCursor{ID: archiveCursorID}, nil
	}
	return cursor, err
}

func (a *App) saveArchiveCursor(ctx context.Context, cursor archiveCursor) error {
	cursor.ID = archiveCursorID
	_, err := a.slips.ReplaceOne(ctx, bson.M{"_id": archiveCursorID}, cursor, options.Replace().SetUpsert(true))
	return err
}

// signaturesSince returns every signature newer than tip, newest first, and the oldest
// signature on the first page. It pages back until it meets the tip, so nothing between two
// passes is left out. With no tip it returns the first page only, and the backfill takes the rest.
func (a *App) signaturesSince(ctx context.Context, tip string) (fresh []chainSignature, oldest string, err error) {
	before := ""
	for pages := 0; pages < archiveListPages; pages++ {
		page, err := a.rpc.signaturesForAddress(ctx, a.cfg.ProgramID, before, archivePage)
		if err != nil {
			return nil, "", err
		}
		if len(page) == 0 {
			return fresh, oldest, nil
		}
		if oldest == "" {
			oldest = page[len(page)-1].Signature
		}
		for _, sig := range page {
			if tip != "" && sig.Signature == tip {
				return fresh, oldest, nil
			}
			fresh = append(fresh, sig)
		}
		if tip == "" || len(page) < archivePage {
			return fresh, oldest, nil
		}
		before = page[len(page)-1].Signature
	}
	log.Printf("slip archive: more than %d transactions since the last pass; the oldest are not read", archiveListPages*archivePage)
	return fresh, oldest, nil
}

func (s *solanaRPC) signaturesForAddress(ctx context.Context, address, before string, limit int) ([]chainSignature, error) {
	opts := map[string]any{"limit": limit, "commitment": "finalized"}
	if before != "" {
		opts["before"] = before
	}
	var sigs []chainSignature
	err := s.call(ctx, "getSignaturesForAddress", []any{address, opts}, &sigs)
	return sigs, err
}

// errTransactionMissing means the node has no such transaction, or not yet at this commitment.
var errTransactionMissing = errors.New("the transaction could not be read yet")

func (s *solanaRPC) transactionLogs(ctx context.Context, signature, commitment string) ([]string, error) {
	if commitment == "" {
		commitment = "finalized"
	}
	var tx *struct {
		Meta *struct {
			Err         any      `json:"err"`
			LogMessages []string `json:"logMessages"`
		} `json:"meta"`
	}
	err := s.call(ctx, "getTransaction", []any{signature, map[string]any{
		"encoding":                       "json",
		"commitment":                     commitment,
		"maxSupportedTransactionVersion": 0,
	}}, &tx)
	if err != nil {
		return nil, err
	}
	if tx == nil || tx.Meta == nil {
		return nil, errTransactionMissing
	}
	if tx.Meta.Err != nil {
		return nil, nil
	}
	return tx.Meta.LogMessages, nil
}
