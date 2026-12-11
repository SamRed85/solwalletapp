package main

import (
	"errors"
	"testing"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
)

func intptr(n int) *int { return &n }

func TestProjectFixtureUsesRegularTime(t *testing.T) {
	one, home, away, final := projectFixture(fixtureState{Status: "2H", Home: intptr(2), Away: intptr(1)})
	if one != "1" || final || *home != 2 || *away != 1 {
		t.Fatalf("live score = %s %v final %v", one, []int{*home, *away}, final)
	}
	level, _, _, final := projectFixture(fixtureState{Status: "FT", FullHome: intptr(1), FullAway: intptr(1), Home: intptr(1), Away: intptr(1)})
	if level != "X" || !final {
		t.Fatalf("full time = %s final %v", level, final)
	}
	draw, _, _, _ := projectFixture(fixtureState{Status: "PEN", FullHome: intptr(1), FullAway: intptr(1), Home: intptr(1), Away: intptr(2)})
	if draw != "X" {
		t.Fatalf("penalties changed the result to %s", draw)
	}
	// Extra time is being played. The full-time score is 1-1 and the away side has scored since.
	for _, status := range []string{"BT", "ET", "P", "AET", "PEN"} {
		outcome, home, away, final := projectFixture(fixtureState{Status: status, FullHome: intptr(1), FullAway: intptr(1), Home: intptr(1), Away: intptr(2)})
		if outcome != "X" || !final || *home != 1 || *away != 1 {
			t.Fatalf("%s gave %s %d-%d final %v, want the full-time 1-1 as a final X", status, outcome, *home, *away, final)
		}
	}
	if outcome, _, _, final := projectFixture(fixtureState{Status: "ET", Home: intptr(1), Away: intptr(2)}); outcome != "" || final {
		t.Fatalf("extra time with no full-time score gave %q final %v", outcome, final)
	}
	if outcome, _, _, final := projectFixture(fixtureState{Status: "NS"}); outcome != "X" || final {
		t.Fatalf("a match that has not started projected %s final %v", outcome, final)
	}
	if outcome, _, _, final := projectFixture(fixtureState{Status: "PST"}); outcome != "X" || final {
		t.Fatalf("a postponed match projected %s final %v", outcome, final)
	}
	if outcome, _, _, _ := projectFixture(fixtureState{Status: "CANC", Home: intptr(1), Away: intptr(0)}); outcome != "" {
		t.Fatalf("a cancelled match projected %s", outcome)
	}
}

func TestProjectionIsAMaximumUntilTheRevealWindowCloses(t *testing.T) {
	now := time.Now()
	games := []Game{{FixtureID: 7}, {FixtureID: 8}}
	scores := map[int]fixtureState{
		7: {Status: "FT", FullHome: intptr(1), FullAway: intptr(0)},
		8: {Status: "1H", Home: intptr(0), Away: intptr(0)},
	}
	tiers := []Tier{{Correct: 2, Percent: 70}, {Correct: 1, Percent: 25}}
	// Large enough that a shared row still pays at least 0.01 SOL.
	const sales = uint64(2_000_000_000)
	const top = sales * 70 / 100
	open := buildProjection(games, scores, now, now.Add(time.Hour), sales, 0, tiers, nil)
	if !open.Complete || !open.Maximum {
		t.Fatalf("open projection complete %v maximum %v", open.Complete, open.Maximum)
	}
	if open.Tiers[0].PerWinnerLamports != top {
		t.Fatalf("maximum payout = %d", open.Tiers[0].PerWinnerLamports)
	}
	known := buildProjection(games, scores, now, now.Add(time.Hour), sales, 0, tiers, map[int]int{2: 9})
	if known.Maximum || known.Tiers[0].PerWinnerLamports != top/9 || known.Rows[0].Rows != 9 || known.Rows[0].Each != top/9 {
		t.Fatalf("shared rows maximum %v each %d rows %+v", known.Maximum, known.Tiers[0].PerWinnerLamports, known.Rows)
	}
	hidden := buildProjection(games, scores, now, now.Add(time.Hour), sales, 0, tiers, map[int]int{})
	if !hidden.Maximum || len(hidden.Rows) != 2 || hidden.Rows[0].Correct != 2 || hidden.Rows[0].Rows != 0 || hidden.Tiers[0].Winners != 1 {
		t.Fatalf("hidden coupons leaked a total %+v winners %d", hidden.Rows, hidden.Tiers[0].Winners)
	}
	shared := buildProjection(games, scores, now, now.Add(-time.Minute), sales, 0, tiers, map[int]int{2: 2})
	if shared.Maximum || shared.Tiers[0].PerWinnerLamports != top/2 {
		t.Fatalf("shared payout maximum %v each %d", shared.Maximum, shared.Tiers[0].PerWinnerLamports)
	}
	notStarted := buildProjection([]Game{{FixtureID: 7}, {FixtureID: 9, Kickoff: now.Add(time.Hour)}}, scores, now, now.Add(2*time.Hour), sales, 0, tiers, nil)
	if !notStarted.Complete || notStarted.Games[1].Projected != "X" || len(notStarted.Tiers) == 0 {
		t.Fatal("a match that has not started did not count as X")
	}
	unlinked := buildProjection([]Game{{FixtureID: 7}, {}}, scores, now, now.Add(time.Hour), sales, 0, tiers, nil)
	if unlinked.Complete || len(unlinked.Tiers) != 0 {
		t.Fatal("an unlinked match produced a payout")
	}
}

func TestScoreRefreshIsOnlyAtFortyFiveAndNinety(t *testing.T) {
	start := time.Date(2026, 10, 25, 15, 0, 0, 0, time.UTC)
	if marks := dueScoreMarks(start, start.Add(44*time.Minute), nil, "e"); len(marks) != 0 {
		t.Fatalf("early marks %v", marks)
	}
	if marks := dueScoreMarks(start, start.Add(45*time.Minute), nil, "e"); len(marks) != 1 || marks[0] != "45" {
		t.Fatalf("45-minute marks %v", marks)
	}
	done := map[string]bool{"e:45": true}
	if marks := dueScoreMarks(start, start.Add(46*time.Minute), done, "e"); len(marks) != 0 {
		t.Fatalf("repeat marks %v", marks)
	}
	if marks := dueScoreMarks(start, start.Add(90*time.Minute), done, "e"); len(marks) != 1 || marks[0] != "90" {
		t.Fatalf("90-minute marks %v", marks)
	}
	if marks := dueScoreMarks(start, start.Add(3*time.Hour), nil, "e"); len(marks) != 0 {
		t.Fatalf("late marks %v", marks)
	}
}

func TestMaskCountsMatchASystemCoupon(t *testing.T) {
	winners := map[int]int{}
	addMaskCounts(winners, []byte{0b011, 0b100}, "12")
	if winners[2] != 1 || winners[1] != 1 {
		t.Fatalf("counts = %v", winners)
	}
}

func TestFixtureSearchRanksBothNamesFirst(t *testing.T) {
	rows := []footballHit{
		{ID: 1, Home: "Arsenal", Away: "Chelsea", League: "Premier League"},
		{ID: 2, Home: "Arsenal", Away: "FC Dnepr Mogilev", League: "Friendly"},
		{ID: 3, Home: "Liverpool", Away: "Everton"},
	}
	hits := rankFixtures(rows, "Arsenal", "Mogilev")
	if len(hits) != 2 || hits[0].ID != 2 {
		t.Fatalf("ranked = %+v", hits)
	}
	if msg := searchMessage("Arsenal", "Mogilev", "2026-10-25", hits); msg != "2 matches on 2026-10-25. Pick the right one." {
		t.Fatalf("message = %s", msg)
	}
	none := rankFixtures(rows, "Arsenal", "Barcelona")
	if msg := searchMessage("Arsenal", "Barcelona", "2026-10-25", none); msg != "No match on 2026-10-25 includes both names. These matches include Arsenal." {
		t.Fatalf("partial = %s", msg)
	}
	if msg := searchMessage("Arsenal", "", "2026-10-25", nil); msg != "No match on 2026-10-25 includes Arsenal. Check the spelling and the kickoff date." {
		t.Fatalf("empty = %s", msg)
	}
}

func TestOrderFixturesIsByKickoff(t *testing.T) {
	noon := time.Date(2026, 10, 30, 12, 0, 0, 0, time.UTC)
	hits := []footballHit{
		{ID: 9, Kickoff: noon.Add(2 * time.Hour)},
		{ID: 4, Kickoff: noon},
		{ID: 2, Kickoff: noon},
	}
	ordered := orderFixtures(hits)
	if ordered[0].ID != 2 || ordered[1].ID != 4 || ordered[2].ID != 9 {
		t.Fatalf("order = %+v", ordered)
	}
	if hits[0].ID != 9 {
		t.Fatal("the source list was reordered")
	}
}

func TestUpcomingFixturesDropStartedMatches(t *testing.T) {
	now := time.Date(2026, 11, 9, 18, 0, 0, 0, time.UTC)
	hits := []footballHit{
		{ID: 1, Status: "FT", Kickoff: now.Add(-2 * time.Hour)},
		{ID: 2, Status: "1H", Kickoff: now.Add(-time.Hour)},
		{ID: 3, Status: "NS", Kickoff: now.Add(-time.Minute)},
		{ID: 4, Status: "NS", Kickoff: now.Add(time.Hour)},
		{ID: 5, Status: "PST", Kickoff: now.Add(2 * time.Hour)},
		{ID: 6, Status: "CANC", Kickoff: now.Add(3 * time.Hour)},
	}
	open := upcomingFixtures(hits, now)
	if len(open) != 2 || open[0].ID != 4 || open[1].ID != 5 {
		t.Fatalf("upcoming = %+v", open)
	}
}

func TestOrderFixturesPutsPopularLeaguesFirst(t *testing.T) {
	noon := time.Date(2026, 10, 30, 12, 0, 0, 0, time.UTC)
	hits := []footballHit{
		{ID: 1, LeagueID: 999, Kickoff: noon},
		{ID: 2, LeagueID: 39, Kickoff: noon.Add(3 * time.Hour)},
		{ID: 3, LeagueID: 2, Kickoff: noon.Add(5 * time.Hour)},
		{ID: 4, LeagueID: 39, Kickoff: noon.Add(time.Hour)},
	}
	ordered := orderFixtures(hits)
	if ordered[0].ID != 3 || ordered[1].ID != 4 || ordered[2].ID != 2 || ordered[3].ID != 1 {
		t.Fatalf("order = %+v", ordered)
	}
}

func TestFootballErrorIsShownToTheAdmin(t *testing.T) {
	if got := footballError([]byte(`{"season":"The Season field is required."}`)); got != "The Season field is required." {
		t.Fatalf("season = %s", got)
	}
	if got := footballError([]byte("[]")); got != "" {
		t.Fatalf("empty list = %s", got)
	}
	if got := feedMessage(errors.New("football feed quota")); got != "The score feed has reached its request limit. Try again later." {
		t.Fatalf("quota = %s", got)
	}
	if cleanZone("Europe/Stockholm") != "Europe/Stockholm" || cleanZone("bad zone") != "" {
		t.Fatal("timezone was not cleaned")
	}
}

func TestStoredScoreKeepsAZeroGoal(t *testing.T) {
	state := fixtureState{Status: "FT", Elapsed: intptr(90), Extra: intptr(2), Home: intptr(0), Away: intptr(1), FullHome: intptr(0), FullAway: intptr(1)}
	raw, err := bson.Marshal(storedFixtureFrom(1570430, state))
	if err != nil {
		t.Fatal(err)
	}
	var doc storedFixture
	if err = bson.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	got := doc.state()
	if doc.ID != 1570430 || got.Status != "FT" || got.Home == nil || *got.Home != 0 || got.Away == nil || *got.Away != 1 || got.Elapsed == nil || *got.Elapsed != 90 {
		t.Fatalf("round trip id %d %+v", doc.ID, got)
	}
	feed := newFootballFeed("")
	feed.remember(map[int]fixtureState{doc.ID: got})
	loaded, ok := feed.score(doc.ID)
	if !ok || loaded.Home == nil || *loaded.Home != 0 || loaded.Status != "FT" {
		t.Fatal("stored score was not remembered")
	}
}
