package main

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
)

const footballBase = "https://v3.football.api-sports.io"

// A projected result is the score as it stands. It is never written as the event result.
type gameProjection struct {
	Linked    bool   `json:"linked"`
	Status    string `json:"status,omitempty"`
	Elapsed   *int   `json:"elapsed,omitempty"`
	Extra     *int   `json:"extra,omitempty"`
	HomeGoals *int   `json:"homeGoals,omitempty"`
	AwayGoals *int   `json:"awayGoals,omitempty"`
	Projected string `json:"projected"`
	Final     bool   `json:"final"`
}

type projectionView struct {
	Games              []gameProjection `json:"games"`
	Complete           bool             `json:"complete"`
	RevealClosed       bool             `json:"revealClosed"`
	Maximum            bool             `json:"maximum"`
	SalesLamports      uint64           `json:"salesLamports"`
	RolloverInLamports uint64           `json:"rolloverInLamports"`
	Tiers              []TierPayout     `json:"tiers"`
	Rows               []correctRow     `json:"rows,omitempty"`
}

// A correct row is how many paid rows in the whole event have that many games right,
// and what one of those rows wins if the scores stay as they are.
type correctRow struct {
	Correct int    `json:"correct"`
	Rows    int    `json:"rows"`
	Each    uint64 `json:"each"`
}

type fixtureState struct {
	Status   string
	Elapsed  *int
	Extra    *int
	Home     *int
	Away     *int
	FullHome *int
	FullAway *int
}

type footballHit struct {
	ID       int       `json:"id"`
	Home     string    `json:"home"`
	Away     string    `json:"away"`
	Kickoff  time.Time `json:"kickoff"`
	League   string    `json:"league"`
	Status   string    `json:"status"`
	LeagueID int       `json:"-"`
}

type footballFeed struct {
	key        string
	base       string
	client     *http.Client
	mu         sync.Mutex
	scores     map[int]fixtureState
	search     map[string]cachedSearch
	days       map[string]cachedDay
	lastCall   time.Time
	pauseUntil time.Time
	// minuteLimit is the per-minute request limit the feed reports. The free plan
	// allows 10, so a fixed 2 second gap ran out of requests around the 11th call.
	minuteLimit int
	// minuteWait holds every call until the per-minute window has reset.
	minuteWait time.Time
	refreshed  map[string]bool
	forced     map[string]time.Time
	counts     map[string]cachedCounts
}

type cachedSearch struct {
	at   time.Time
	hits []footballHit
}

type cachedDay struct {
	at   time.Time
	rows []apiFixture
}

type cachedCounts struct {
	at      time.Time
	results string
	winners map[int]int
}

func newFootballFeed(key string) *footballFeed {
	return &footballFeed{
		key:       key,
		client:    &http.Client{Timeout: 15 * time.Second},
		scores:    map[int]fixtureState{},
		search:    map[string]cachedSearch{},
		days:      map[string]cachedDay{},
		refreshed: map[string]bool{},
		forced:    map[string]time.Time{},
		counts:    map[string]cachedCounts{},
	}
}

const (
	scoreRefreshHalf   = 45 * time.Minute
	scoreRefreshFull   = 90 * time.Minute
	scoreRefreshWindow = 2 * time.Minute
)

// dueScoreMarks returns the scheduled refreshes that are due now. Each event is
// fetched once at 45 minutes after it starts and once at 90 minutes, and not otherwise.
func dueScoreMarks(start, now time.Time, done map[string]bool, eventID string) []string {
	var marks []string
	elapsed := now.Sub(start)
	for _, mark := range []struct {
		name string
		at   time.Duration
	}{{"45", scoreRefreshHalf}, {"90", scoreRefreshFull}} {
		if elapsed < mark.at || elapsed >= mark.at+scoreRefreshWindow || done[eventID+":"+mark.name] {
			continue
		}
		marks = append(marks, mark.name)
	}
	return marks
}

// projectFixture maps a fixture to 1, X or 2 from the full-time score only. Extra time and
// penalties never change it, so the result is final as soon as regular time ends, while
// extra time is still being played. A match that has not started counts as X.
func projectFixture(state fixtureState) (outcome string, home, away *int, final bool) {
	switch state.Status {
	case "NS", "TBD", "PST":
		// A match that has not been played stands as a draw, so a coupon can show its forecast.
		return "X", nil, nil, false
	case "1H", "HT", "2H", "LIVE", "SUSP", "INT":
		if state.Home == nil || state.Away == nil {
			return "", nil, nil, false
		}
		return scoreOutcome(*state.Home, *state.Away), state.Home, state.Away, false
	case "FT":
		h, a := state.FullHome, state.FullAway
		if h == nil || a == nil {
			h, a = state.Home, state.Away
		}
		if h == nil || a == nil {
			return "", nil, nil, false
		}
		return scoreOutcome(*h, *a), h, a, true
	case "ET", "BT", "P", "AET", "PEN":
		if state.FullHome == nil || state.FullAway == nil {
			return "", nil, nil, false
		}
		// The feed fills the full-time score when regular time ends. Goals in extra time go to
		// its own field, so this score does not move again.
		return scoreOutcome(*state.FullHome, *state.FullAway), state.FullHome, state.FullAway, true
	default:
		return "", nil, nil, false
	}
}

func scoreOutcome(home, away int) string {
	switch {
	case home > away:
		return "1"
	case home < away:
		return "2"
	default:
		return "X"
	}
}

func buildProjection(games []Game, scores map[int]fixtureState, now, end time.Time, sales, rollover uint64, tiers []Tier, winners map[int]int) projectionView {
	view := projectionView{
		Games:              make([]gameProjection, len(games)),
		RevealClosed:       !now.Before(end),
		SalesLamports:      sales,
		RolloverInLamports: rollover,
	}
	results := make([]byte, len(games))
	complete := len(games) > 0
	for i, game := range games {
		row := gameProjection{Linked: game.FixtureID > 0}
		if game.FixtureID > 0 {
			if state, ok := scores[game.FixtureID]; ok {
				outcome, home, away, final := projectFixture(state)
				row.Status = state.Status
				row.Elapsed = state.Elapsed
				row.Extra = state.Extra
				row.HomeGoals = home
				row.AwayGoals = away
				row.Projected = outcome
				row.Final = final
			} else if !now.After(game.Kickoff) || game.Kickoff.IsZero() {
				row.Projected = "X"
			}
		}
		if row.Projected == "" {
			complete = false
		} else {
			results[i] = row.Projected[0]
		}
		view.Games[i] = row
	}
	view.Complete = complete
	if winners != nil {
		view.Rows = rowsFromWinners(tiers, winners, len(games), sales, rollover)
	}
	if !complete {
		return view
	}
	// A known set of revealed rows shares each tier pot. Until any row is revealed, the
	// figure is the maximum this coupon could take on its own.
	shared := false
	for _, rows := range winners {
		if rows > 0 {
			shared = true
			break
		}
	}
	view.Maximum = !view.RevealClosed && !shared
	if view.Maximum {
		winners = map[int]int{}
		for _, tier := range tiers {
			winners[tier.Correct] = 1
		}
	}
	view.Tiers = settleCounts(0, winners, len(games), sales, rollover, tiers).Tiers
	return view
}

func rowsFromWinners(tiers []Tier, winners map[int]int, gameCount int, sales, rollover uint64) []correctRow {
	ordered := append([]Tier(nil), tiers...)
	sortTiers(ordered)
	rows := make([]correctRow, 0, len(ordered))
	for _, tier := range ordered {
		n := winners[tier.Correct]
		pot := sales * uint64(tier.Percent) / 100
		if tier.Correct == gameCount {
			pot += rollover
		}
		each, _ := rowPayout(pot, n)
		rows = append(rows, correctRow{Correct: tier.Correct, Rows: n, Each: each})
	}
	return rows
}

func standingOf(view projectionView) string {
	if !view.Complete || len(view.Games) == 0 {
		return ""
	}
	out := make([]byte, len(view.Games))
	for i, game := range view.Games {
		if len(game.Projected) != 1 {
			return ""
		}
		out[i] = game.Projected[0]
	}
	return string(out)
}

func officialResults(games []Game) string {
	if len(games) == 0 {
		return ""
	}
	out := make([]byte, len(games))
	for i, game := range games {
		if len(game.Result) != 1 || !strings.ContainsRune("1X2C", rune(game.Result[0])) {
			return ""
		}
		out[i] = game.Result[0]
	}
	return string(out)
}

func addMaskCounts(winners map[int]int, picks []byte, results string) {
	if len(picks) < len(results) || results == "" {
		return
	}
	counts := []int{1}
	for game := 0; game < len(results); game++ {
		var bits byte
		switch results[game] {
		case '1':
			bits = 0b001
		case 'X':
			bits = 0b010
		case '2':
			bits = 0b100
		case 'C':
			bits = 0b111
		default:
			return
		}
		mask := picks[game] & 0b111
		choices := bitsSet(mask)
		correct := bitsSet(mask & bits)
		next := make([]int, len(counts)+1)
		for score, rows := range counts {
			next[score] += rows * (choices - correct)
			next[score+1] += rows * correct
		}
		counts = next
	}
	for score, rows := range counts {
		if rows > 0 {
			winners[score] += rows
		}
	}
}

func bitsSet(mask byte) int {
	return int(mask&1) + int((mask>>1)&1) + int((mask>>2)&1)
}

func (a *App) footballLoop() {
	if a.feed == nil || a.feed.key == "" {
		log.Print("football feed is not configured")
		return
	}
	a.refreshFixtures()
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for range ticker.C {
		a.refreshFixtures()
	}
}

func (a *App) refreshFixtures() {
	if a.feed == nil || a.feed.key == "" || a.events == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	cur, err := a.events.Find(ctx, bson.M{
		"resultsSetAt":    bson.M{"$exists": false},
		"games.fixtureId": bson.M{"$gt": 0},
	})
	if err != nil {
		log.Printf("football feed: %v", err)
		return
	}
	defer cur.Close(ctx)
	var events []Event
	if err = cur.All(ctx, &events); err != nil {
		log.Printf("football feed: %v", err)
		return
	}
	now := time.Now()
	a.feed.mu.Lock()
	done := a.feed.refreshed
	a.feed.mu.Unlock()
	var games []Game
	var keys []string
	seen := map[int]bool{}
	for _, event := range events {
		marks := dueScoreMarks(event.StartTime, now, done, event.ID.Hex())
		if len(marks) == 0 {
			continue
		}
		pending := false
		for _, game := range event.Games {
			if game.FixtureID <= 0 || seen[game.FixtureID] {
				continue
			}
			if state, ok := a.feed.score(game.FixtureID); ok {
				if _, _, _, final := projectFixture(state); final {
					continue
				}
			}
			seen[game.FixtureID] = true
			games = append(games, game)
			pending = true
		}
		for _, mark := range marks {
			keys = append(keys, event.ID.Hex()+":"+mark)
		}
		if !pending {
			a.feed.markRefreshed(keys[len(keys)-len(marks):])
			keys = keys[:len(keys)-len(marks)]
		}
	}
	if len(games) == 0 {
		return
	}
	if err = a.fetchFixtures(ctx, games); err != nil {
		log.Printf("football feed: %v", err)
		return
	}
	a.feed.markRefreshed(keys)
}

func (f *footballFeed) markRefreshed(keys []string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, key := range keys {
		f.refreshed[key] = true
	}
}

func (f *footballFeed) score(id int) (fixtureState, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	state, ok := f.scores[id]
	return state, ok
}

// The free plan rejects fixtures?ids. A day's list includes the live score, and one fixture id is the fallback.
func (f *footballFeed) loadFixtures(ctx context.Context, games []Game) (map[int]fixtureState, error) {
	return f.collectFixtures(ctx, games, false)
}

func (f *footballFeed) readFixtures(ctx context.Context, games []Game) (map[int]fixtureState, error) {
	return f.collectFixtures(ctx, games, true)
}

func (f *footballFeed) collectFixtures(ctx context.Context, games []Game, fresh bool) (map[int]fixtureState, error) {
	dates := map[string]struct{}{}
	want := map[int]struct{}{}
	for _, game := range games {
		if game.FixtureID <= 0 {
			continue
		}
		want[game.FixtureID] = struct{}{}
		if !game.Kickoff.IsZero() {
			dates[game.Kickoff.UTC().Format("2006-01-02")] = struct{}{}
		}
	}
	found := map[int]fixtureState{}
	for date := range dates {
		rows, err := f.rowsOnDateMode(ctx, date, "", fresh)
		if err != nil {
			return nil, err
		}
		for _, row := range rows {
			if _, ok := want[row.Fixture.ID]; ok {
				found[row.Fixture.ID] = row.state()
			}
		}
	}
	for id := range want {
		if _, ok := found[id]; ok {
			continue
		}
		state, err := f.fixtureByID(ctx, id)
		if err != nil {
			return nil, err
		}
		if state.Status != "" {
			found[id] = state
		}
	}
	f.remember(found)
	return found, nil
}

func (f *footballFeed) remember(found map[int]fixtureState) {
	if len(found) == 0 {
		return
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	for id, state := range found {
		f.scores[id] = state
	}
}

// A stored score is the last feed reading for one fixture. It survives a backend restart.
type storedFixture struct {
	ID       int       `bson:"_id,omitempty"`
	Status   string    `bson:"status"`
	Elapsed  *int      `bson:"elapsed,omitempty"`
	Extra    *int      `bson:"extra,omitempty"`
	Home     *int      `bson:"home,omitempty"`
	Away     *int      `bson:"away,omitempty"`
	FullHome *int      `bson:"fullHome,omitempty"`
	FullAway *int      `bson:"fullAway,omitempty"`
	Updated  time.Time `bson:"updatedAt"`
}

func storedFixtureFrom(id int, state fixtureState) storedFixture {
	return storedFixture{
		ID: id, Status: state.Status, Elapsed: state.Elapsed, Extra: state.Extra,
		Home: state.Home, Away: state.Away, FullHome: state.FullHome, FullAway: state.FullAway,
		Updated: time.Now().UTC(),
	}
}

func (doc storedFixture) state() fixtureState {
	return fixtureState{
		Status: doc.Status, Elapsed: doc.Elapsed, Extra: doc.Extra,
		Home: doc.Home, Away: doc.Away, FullHome: doc.FullHome, FullAway: doc.FullAway,
	}
}

func (a *App) fetchFixtures(ctx context.Context, games []Game) error {
	found, err := a.feed.loadFixtures(ctx, games)
	if err != nil {
		return err
	}
	if err = a.storeFixtures(ctx, found); err != nil {
		log.Printf("football scores: %v", err)
	}
	return nil
}

func (a *App) storeFixtures(ctx context.Context, found map[int]fixtureState) error {
	if a.scores == nil || len(found) == 0 {
		return nil
	}
	models := make([]mongo.WriteModel, 0, len(found))
	for id, state := range found {
		doc := storedFixtureFrom(id, state)
		doc.ID = 0
		models = append(models, mongo.NewUpdateOneModel().
			SetFilter(bson.M{"_id": id}).
			SetUpdate(bson.M{"$set": doc}).
			SetUpsert(true))
	}
	_, err := a.scores.BulkWrite(ctx, models, options.BulkWrite().SetOrdered(false))
	return err
}

func (a *App) loadStoredScores(ctx context.Context) {
	if a.scores == nil || a.feed == nil {
		return
	}
	cur, err := a.scores.Find(ctx, bson.M{})
	if err != nil {
		log.Printf("football scores: %v", err)
		return
	}
	defer cur.Close(ctx)
	found := map[int]fixtureState{}
	for cur.Next(ctx) {
		var doc storedFixture
		if err = cur.Decode(&doc); err != nil {
			log.Printf("football scores: %v", err)
			continue
		}
		found[doc.ID] = doc.state()
	}
	if err = cur.Err(); err != nil {
		log.Printf("football scores: %v", err)
	}
	a.feed.remember(found)
	if len(found) > 0 {
		log.Printf("loaded %d stored scores", len(found))
	}
}

func (f *footballFeed) fixtureByID(ctx context.Context, id int) (fixtureState, error) {
	body, _, err := f.get(ctx, "/fixtures?id="+strconv.Itoa(id))
	if err != nil {
		return fixtureState{}, err
	}
	var rows []apiFixture
	if err = json.Unmarshal(body, &rows); err != nil {
		return fixtureState{}, err
	}
	if len(rows) == 0 {
		return fixtureState{}, nil
	}
	return rows[0].state(), nil
}

func (a *App) handleFixtureSearch(w http.ResponseWriter, r *http.Request) {
	if a.feed == nil || a.feed.key == "" {
		writeError(w, http.StatusServiceUnavailable, "the score feed is not configured")
		return
	}
	team := strings.TrimSpace(r.URL.Query().Get("team"))
	away := strings.TrimSpace(r.URL.Query().Get("away"))
	date := strings.TrimSpace(r.URL.Query().Get("date"))
	if len(team) < 3 || len(date) != 10 {
		writeError(w, http.StatusBadRequest, "a team and a kickoff date are required")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	hits, message, err := a.feed.searchFixtures(ctx, team, away, date, cleanZone(r.URL.Query().Get("timezone")))
	if err != nil {
		log.Printf("football search: %v", err)
		writeError(w, http.StatusBadGateway, feedMessage(err))
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"fixtures": hits, "message": message})
}

func (a *App) handleFixturesByDate(w http.ResponseWriter, r *http.Request) {
	if a.feed == nil || a.feed.key == "" {
		writeError(w, http.StatusServiceUnavailable, "the score feed is not configured")
		return
	}
	date := strings.TrimSpace(r.URL.Query().Get("date"))
	if _, err := time.Parse("2006-01-02", date); err != nil {
		writeError(w, http.StatusBadRequest, "a date is required")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	hits, err := a.feed.fixturesOnDate(ctx, date, cleanZone(r.URL.Query().Get("timezone")))
	if err != nil {
		log.Printf("football search: %v", err)
		writeError(w, http.StatusBadGateway, feedMessage(err))
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"fixtures": orderFixtures(upcomingFixtures(hits, time.Now()))})
}

// upcomingFixtures drops a match that has kicked off or is no longer waiting to start.
func upcomingFixtures(hits []footballHit, now time.Time) []footballHit {
	open := make([]footballHit, 0, len(hits))
	for _, hit := range hits {
		if fixtureStarted(hit.Status, hit.Kickoff, now) {
			continue
		}
		open = append(open, hit)
	}
	return open
}

// fixtureStarted reports a match the admin should not add. Not started, to be
// decided, and postponed stay only while the kickoff is still ahead.
func fixtureStarted(status string, kickoff, now time.Time) bool {
	switch status {
	case "NS", "TBD", "PST", "":
		return !kickoff.IsZero() && !kickoff.After(now)
	default:
		return true
	}
}

func orderFixtures(hits []footballHit) []footballHit {
	ordered := append([]footballHit(nil), hits...)
	sort.SliceStable(ordered, func(i, j int) bool {
		return fixtureLess(ordered[i], ordered[j])
	})
	return ordered
}

func fixtureLess(a, b footballHit) bool {
	if ra, rb := leagueRank(a.LeagueID), leagueRank(b.LeagueID); ra != rb {
		return ra < rb
	}
	if !a.Kickoff.Equal(b.Kickoff) {
		return a.Kickoff.Before(b.Kickoff)
	}
	return a.ID < b.ID
}

// popularLeagues lists API-Football competition ids, most followed first.
// A competition that is not listed sorts after these, by kickoff.
var popularLeagues = map[int]int{
	1: 0, 2: 0, 4: 0, 9: 0,
	39: 1, 140: 1, 135: 1, 78: 1, 61: 1,
	3: 2, 848: 2, 5: 2, 45: 2, 48: 2, 143: 2, 81: 2, 137: 2,
	40: 3, 88: 3, 94: 3, 144: 3, 179: 3, 203: 3, 253: 3, 71: 3, 128: 3, 262: 3, 307: 3,
}

func leagueRank(id int) int {
	if rank, ok := popularLeagues[id]; ok {
		return rank
	}
	return 100
}

func (f *footballFeed) searchFixtures(ctx context.Context, team, away, date, timezone string) ([]footballHit, string, error) {
	day, err := f.fixturesOnDate(ctx, date, timezone)
	if err != nil {
		return nil, "", err
	}
	open := upcomingFixtures(day, time.Now())
	hits := rankFixtures(open, team, away)
	message := searchMessage(team, away, date, hits)
	if len(hits) == 0 && len(rankFixtures(day, team, away)) > 0 {
		message = fmt.Sprintf("Matches with %s on %s have already kicked off.", team, date)
	}
	if len(hits) > 12 {
		message = fmt.Sprintf("Showing 12 of %d matches on %s. Pick the right one.", len(hits), date)
		hits = hits[:12]
	}
	return hits, message, nil
}

func (f *footballFeed) fixturesOnDate(ctx context.Context, date, timezone string) ([]footballHit, error) {
	key := date + "|" + timezone
	f.mu.Lock()
	if cached, ok := f.search[key]; ok && time.Since(cached.at) < 10*time.Minute {
		f.mu.Unlock()
		return cached.hits, nil
	}
	f.mu.Unlock()

	rows, err := f.rowsOnDate(ctx, date, timezone)
	if err != nil {
		return nil, err
	}
	hits := make([]footballHit, 0, len(rows))
	for _, row := range rows {
		kickoff, _ := time.Parse(time.RFC3339, row.Fixture.Date)
		hits = append(hits, footballHit{
			ID: row.Fixture.ID, Home: row.Teams.Home.Name, Away: row.Teams.Away.Name,
			Kickoff: kickoff, League: row.League.Name, LeagueID: row.League.ID, Status: row.Fixture.Status.Short,
		})
	}
	f.mu.Lock()
	f.search[key] = cachedSearch{at: time.Now(), hits: hits}
	f.mu.Unlock()
	return hits, nil
}

func (f *footballFeed) rowsOnDate(ctx context.Context, date, timezone string) ([]apiFixture, error) {
	return f.rowsOnDateMode(ctx, date, timezone, false)
}

func (f *footballFeed) rowsOnDateMode(ctx context.Context, date, timezone string, fresh bool) ([]apiFixture, error) {
	key := date + "|" + timezone
	if !fresh {
		f.mu.Lock()
		if cached, ok := f.days[key]; ok && time.Since(cached.at) < 10*time.Minute {
			f.mu.Unlock()
			return cached.rows, nil
		}
		f.mu.Unlock()
	}

	path := "/fixtures?date=" + date
	if timezone != "" {
		path += "&timezone=" + url.QueryEscape(timezone)
	}
	body, _, err := f.get(ctx, path)
	if err != nil {
		return nil, err
	}
	var rows []apiFixture
	if err = json.Unmarshal(body, &rows); err != nil {
		return nil, err
	}
	f.mu.Lock()
	f.days[key] = cachedDay{at: time.Now(), rows: rows}
	f.mu.Unlock()
	return rows, nil
}

func rankFixtures(rows []footballHit, team, away string) []footballHit {
	team = strings.ToLower(strings.TrimSpace(team))
	away = strings.ToLower(strings.TrimSpace(away))
	type scored struct {
		hit  footballHit
		rank int
	}
	matched := make([]scored, 0)
	for _, hit := range rows {
		names := strings.ToLower(hit.Home + " " + hit.Away)
		if !strings.Contains(names, team) {
			continue
		}
		rank := 1
		if away != "" && strings.Contains(names, away) {
			rank = 0
		}
		matched = append(matched, scored{hit, rank})
	}
	sort.SliceStable(matched, func(i, j int) bool {
		if matched[i].rank != matched[j].rank {
			return matched[i].rank < matched[j].rank
		}
		return fixtureLess(matched[i].hit, matched[j].hit)
	})
	out := make([]footballHit, len(matched))
	for i, item := range matched {
		out[i] = item.hit
	}
	return out
}

func searchMessage(team, away, date string, hits []footballHit) string {
	if len(hits) == 0 {
		return fmt.Sprintf("No match on %s includes %s. Check the spelling and the kickoff date.", date, team)
	}
	if away != "" {
		needle := strings.ToLower(away)
		both := false
		for _, hit := range hits {
			if strings.Contains(strings.ToLower(hit.Home+" "+hit.Away), needle) {
				both = true
				break
			}
		}
		if !both {
			return fmt.Sprintf("No match on %s includes both names. These matches include %s.", date, team)
		}
	}
	noun := "matches"
	if len(hits) == 1 {
		noun = "match"
	}
	return fmt.Sprintf("%d %s on %s. Pick the right one.", len(hits), noun, date)
}

func cleanZone(zone string) string {
	zone = strings.TrimSpace(zone)
	if zone == "" || len(zone) > 64 {
		return ""
	}
	for _, r := range zone {
		if (r < 'a' || r > 'z') && (r < 'A' || r > 'Z') && (r < '0' || r > '9') && r != '/' && r != '_' && r != '-' && r != '+' {
			return ""
		}
	}
	return zone
}

func footballError(raw json.RawMessage) string {
	if len(raw) == 0 || string(raw) == "[]" || string(raw) == "{}" || string(raw) == "null" {
		return ""
	}
	var text string
	if json.Unmarshal(raw, &text) == nil && text != "" {
		return text
	}
	var list []string
	if json.Unmarshal(raw, &list) == nil && len(list) > 0 {
		return strings.Join(list, "; ")
	}
	var obj map[string]string
	if json.Unmarshal(raw, &obj) == nil && len(obj) > 0 {
		parts := make([]string, 0, len(obj))
		for _, value := range obj {
			if value != "" {
				parts = append(parts, value)
			}
		}
		sort.Strings(parts)
		if len(parts) > 0 {
			return strings.Join(parts, "; ")
		}
	}
	return "the score feed rejected the request"
}

func feedMessage(err error) string {
	msg := err.Error()
	switch {
	case strings.Contains(msg, "quota"):
		return "The score feed has reached its request limit. Try again later."
	case strings.Contains(msg, "unreachable"):
		return "The score feed could not be reached. Try again in a moment."
	default:
		if len(msg) > 180 {
			msg = msg[:180]
		}
		return msg
	}
}

func (a *App) handleRefreshScores(w http.ResponseWriter, r *http.Request) {
	if a.feed == nil || a.feed.key == "" {
		writeError(w, http.StatusServiceUnavailable, "the score feed is not configured")
		return
	}
	e, ok := a.loadEvent(w, r)
	if !ok {
		return
	}
	var ids []int
	for _, game := range e.Games {
		if game.FixtureID > 0 {
			ids = append(ids, game.FixtureID)
		}
	}
	if len(ids) == 0 {
		writeError(w, http.StatusBadRequest, "no match is linked to a live score")
		return
	}
	a.feed.mu.Lock()
	if time.Since(a.feed.forced[e.ID.Hex()]) < 15*time.Second {
		a.feed.mu.Unlock()
		writeError(w, http.StatusTooManyRequests, "scores were just refreshed")
		return
	}
	a.feed.forced[e.ID.Hex()] = time.Now()
	a.feed.mu.Unlock()
	ctx, cancel := context.WithTimeout(r.Context(), 45*time.Second)
	defer cancel()
	if err := a.fetchFixtures(ctx, e.Games); err != nil {
		log.Printf("football refresh: %v", err)
		writeError(w, http.StatusBadGateway, feedMessage(err))
		return
	}
	a.handleProjection(w, r)
}

func (a *App) handleProjection(w http.ResponseWriter, r *http.Request) {
	e, ok := a.loadEvent(w, r)
	if !ok {
		return
	}
	// A visitor reads this without signing in. A draft stays hidden, as on the event page.
	if !a.canSeeEvent(r, e) {
		writeError(w, http.StatusNotFound, "event not found")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	sales, rollover := a.projectionPool(ctx, e)
	scores := map[int]fixtureState{}
	if a.feed != nil {
		a.feed.mu.Lock()
		for _, game := range e.Games {
			if state, ok := a.feed.scores[game.FixtureID]; ok {
				scores[game.FixtureID] = state
			}
		}
		a.feed.mu.Unlock()
	}
	now := time.Now()
	view := buildProjection(e.Games, scores, now, e.EndTime, sales, rollover, e.Tiers, nil)
	standing := standingOf(view)
	if standing != "" {
		view = buildProjection(e.Games, scores, now, e.EndTime, sales, rollover, e.Tiers, a.projectionWinners(ctx, e, standing))
	}
	if official := officialResults(e.Games); official != "" && official != standing {
		view.Rows = rowsFromWinners(e.Tiers, a.projectionWinners(ctx, e, official), len(e.Games), sales, rollover)
	}
	writeJSON(w, http.StatusOK, view)
}

// poolCacheFor is how long one read of a vault's sales serves the projection.
const poolCacheFor = 15 * time.Second

type cachedPool struct {
	at              time.Time
	sales, rollover uint64
}

func (a *App) projectionPool(ctx context.Context, e *Event) (sales, rollover uint64) {
	rollover = e.RolloverInLamports
	if e.Chain != nil && e.Chain.Address != "" && a.fetchAccount != nil {
		if cached, ok := a.pools.Load(e.Chain.Address); ok {
			if pool := cached.(cachedPool); time.Since(pool.at) < poolCacheFor {
				return pool.sales, pool.rollover
			}
		}
		account, err := a.fetchAccount(ctx, e.Chain.Address)
		if err == nil {
			if decoded, err := decodeChainEvent(account, a.cfg.ProgramID); err == nil {
				a.pools.Store(e.Chain.Address, cachedPool{at: time.Now(), sales: decoded.Sales, rollover: decoded.RolloverIn})
				return decoded.Sales, decoded.RolloverIn
			}
		}
	}
	if a.payments == nil {
		return 0, rollover
	}
	cur, err := a.payments.Find(ctx, bson.M{"eventId": e.ID, "status": paymentAccepted})
	if err != nil {
		return 0, rollover
	}
	defer cur.Close(ctx)
	for cur.Next(ctx) {
		var payment PaymentRecord
		if cur.Decode(&payment) == nil {
			sales += payment.Lamports
		}
	}
	return sales, rollover
}

func (a *App) projectionWinners(ctx context.Context, e *Event, results string) map[int]int {
	if results == "" || strings.Contains(results, "\x00") {
		return map[int]int{}
	}
	if a.feed != nil {
		a.feed.mu.Lock()
		if cached, ok := a.feed.counts[e.ID.Hex()]; ok && cached.results == results && time.Since(cached.at) < time.Minute {
			a.feed.mu.Unlock()
			return cached.winners
		}
		a.feed.mu.Unlock()
	}
	winners := map[int]int{}
	if e.Chain != nil && e.Chain.Address != "" {
		a.addSlipCounts(ctx, e.Chain.Address, results, winners)
		if len(winners) == 0 {
			a.addChainCouponCounts(ctx, e.Chain.Address, len(e.Games), results, winners)
		}
	} else {
		a.addEntryCounts(ctx, e.ID, results, winners)
	}
	if a.feed != nil {
		a.feed.mu.Lock()
		a.feed.counts[e.ID.Hex()] = cachedCounts{at: time.Now(), results: results, winners: winners}
		a.feed.mu.Unlock()
	}
	return winners
}

func (a *App) addSlipCounts(ctx context.Context, event, results string, winners map[int]int) {
	if a.slips == nil || strings.Contains(results, "\x00") {
		return
	}
	cur, err := a.slips.Find(ctx, bson.M{"event": event, "kind": "reveal"})
	if err != nil {
		return
	}
	defer cur.Close(ctx)
	for cur.Next(ctx) {
		var record slipRecord
		if cur.Decode(&record) != nil {
			continue
		}
		picks, err := hex.DecodeString(record.Picks)
		if err != nil {
			continue
		}
		colors, err := parseColorHex(record.Colors)
		if err != nil {
			continue
		}
		if len(colors) == 0 {
			addMaskCounts(winners, picks, results)
			continue
		}
		for score, rows := range keptCounts(picks, colors, results) {
			if rows > 0 {
				winners[score] += int(rows)
			}
		}
	}
}

func (a *App) addChainCouponCounts(ctx context.Context, event string, gameCount int, results string, winners map[int]int) {
	if a.rpc == nil || strings.Contains(results, "\x00") {
		return
	}
	want, err := base58Decode(event)
	if err != nil || len(want) != 32 {
		return
	}
	rows, err := a.rpc.programAccounts(ctx, a.cfg.ProgramID, couponAccountSize)
	if err != nil {
		return
	}
	for _, row := range rows {
		if len(row.Data) < 123 || string(row.Data[8:40]) != string(want) || row.Data[122] != 1 {
			continue
		}
		addMaskCounts(winners, row.Data[77:77+gameCount], results)
	}
}

func (a *App) addEntryCounts(ctx context.Context, eventID bson.ObjectID, results string, winners map[int]int) {
	if a.entries == nil || strings.Contains(results, "\x00") {
		return
	}
	entries, err := a.loadEventEntries(ctx, eventID)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if len(entry.System) == 0 {
			for _, coupon := range entry.Coupons {
				winners[countCorrect(coupon, results)]++
			}
			continue
		}
		picks := make([]byte, len(results))
		for i := 0; i < len(results) && i < len(entry.System); i++ {
			for _, outcome := range entry.System[i] {
				switch outcome {
				case '1':
					picks[i] |= 0b001
				case 'X':
					picks[i] |= 0b010
				case '2':
					picks[i] |= 0b100
				}
			}
		}
		addMaskCounts(winners, picks, results)
	}
}

func (f *footballFeed) endpoint(path string) string {
	base := footballBase
	if f.base != "" {
		base = f.base
	}
	return base + path
}

func (f *footballFeed) get(ctx context.Context, path string) (json.RawMessage, int, error) {
	f.mu.Lock()
	if time.Now().Before(f.pauseUntil) {
		f.mu.Unlock()
		return nil, 0, errors.New("football feed quota is spent for today")
	}
	for {
		gap := 2 * time.Second
		if f.minuteLimit > 0 {
			gap = max(gap, time.Minute/time.Duration(f.minuteLimit)+250*time.Millisecond)
		}
		next := f.minuteWait
		if !f.lastCall.IsZero() && f.lastCall.Add(gap).After(next) {
			next = f.lastCall.Add(gap)
		}
		wait := time.Until(next)
		if wait <= 0 {
			break
		}
		f.mu.Unlock()
		select {
		case <-ctx.Done():
			return nil, 0, ctx.Err()
		case <-time.After(wait):
		}
		f.mu.Lock()
	}
	f.lastCall = time.Now()
	f.mu.Unlock()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, f.endpoint(path), nil)
	if err != nil {
		return nil, 0, err
	}
	req.Header.Set("x-apisports-key", f.key)
	resp, err := f.client.Do(req)
	if err != nil {
		return nil, 0, errors.New("football feed unreachable")
	}
	defer resp.Body.Close()
	dailySpent := resp.Header.Get("x-ratelimit-requests-remaining") == "0"
	f.mu.Lock()
	if dailySpent {
		f.pauseUntil = time.Now().UTC().Truncate(24 * time.Hour).Add(24 * time.Hour)
	}
	if limit, err := strconv.Atoi(resp.Header.Get("X-RateLimit-Limit")); err == nil && limit > 0 {
		f.minuteLimit = limit
	}
	if resp.Header.Get("X-RateLimit-Remaining") == "0" {
		f.minuteWait = time.Now().Add(time.Minute)
	}
	f.mu.Unlock()
	if resp.StatusCode == http.StatusTooManyRequests {
		if dailySpent {
			return nil, 0, errors.New("football feed quota reached")
		}
		f.holdMinute()
		return nil, 0, errFeedMinuteLimit
	}
	payload, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return nil, 0, err
	}
	if resp.StatusCode != http.StatusOK {
		return nil, resp.StatusCode, fmt.Errorf("football feed status %d", resp.StatusCode)
	}
	var envelope struct {
		Response json.RawMessage `json:"response"`
		Errors   json.RawMessage `json:"errors"`
	}
	if err = json.Unmarshal(payload, &envelope); err != nil {
		return nil, resp.StatusCode, err
	}
	if reason := footballError(envelope.Errors); reason != "" {
		// The feed answers a per-minute overrun with status 200 and a rateLimit error.
		lower := strings.ToLower(reason)
		if strings.Contains(lower, "per minute") || strings.Contains(lower, "too many requests") {
			f.holdMinute()
			return nil, resp.StatusCode, errFeedMinuteLimit
		}
		return nil, resp.StatusCode, errors.New(reason)
	}
	return envelope.Response, resp.StatusCode, nil
}

// errFeedMinuteLimit means the per-minute limit was hit. The daily quota is not
// spent, so the same call can be repeated once the minute has passed.
var errFeedMinuteLimit = errors.New("football feed is busy for a minute")

func (f *footballFeed) holdMinute() {
	f.mu.Lock()
	f.minuteWait = time.Now().Add(61 * time.Second)
	f.mu.Unlock()
}

type apiFixture struct {
	Fixture struct {
		ID     int    `json:"id"`
		Date   string `json:"date"`
		Status struct {
			Short   string `json:"short"`
			Elapsed *int   `json:"elapsed"`
			Extra   *int   `json:"extra"`
		} `json:"status"`
	} `json:"fixture"`
	League struct {
		ID   int    `json:"id"`
		Name string `json:"name"`
	} `json:"league"`
	Teams struct {
		Home struct {
			Name string `json:"name"`
		} `json:"home"`
		Away struct {
			Name string `json:"name"`
		} `json:"away"`
	} `json:"teams"`
	Goals struct {
		Home *int `json:"home"`
		Away *int `json:"away"`
	} `json:"goals"`
	Score struct {
		Fulltime struct {
			Home *int `json:"home"`
			Away *int `json:"away"`
		} `json:"fulltime"`
	} `json:"score"`
}

func (row apiFixture) state() fixtureState {
	return fixtureState{
		Status: row.Fixture.Status.Short, Elapsed: row.Fixture.Status.Elapsed, Extra: row.Fixture.Status.Extra, Home: row.Goals.Home, Away: row.Goals.Away,
		FullHome: row.Score.Fulltime.Home, FullAway: row.Score.Fulltime.Away,
	}
}
