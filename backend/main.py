from fastapi import Depends, FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from typing import List, Optional
import pandas as pd
import os
from pydantic import BaseModel

# Import utils (ensure these are refactored to remove streamlit dependency)
from utils.data_processing import load_and_merge_data, filter_by_cr_and_position, score_metric, only_regulars
from utils.recommendations import recommend_players_v2
from utils.cr_history import cr_history_payload
from utils.defense_vs_position import defense_vs_position_payload, matchup_factors, DEFAULT_MATCHUP_WEIGHT
from utils.coaches import coaches_payload
from utils.headshots import headshots_payload
from utils.expected import cached_expected_payload
from utils.round_scores import round_scores_payload
from utils.s3_utils import list_bucket
from utils.auth import optional_user

app = FastAPI(title="EuroGuru API")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],  # Allow all for development
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
    # Without this every JSON POST pays a preflight round trip before the real
    # request. The dev server proxies /api to make requests same-origin, but a
    # cross-origin deployment still benefits.
    max_age=3600,
)

# How long the CDN may serve a cached API response, and how long it may keep serving
# a stale one while it refreshes in the background.
EDGE_TTL_SECONDS = int(os.environ.get("EDGE_TTL_SECONDS", 300))
EDGE_STALE_SECONDS = int(os.environ.get("EDGE_STALE_SECONDS", 86_400))

# Routes that answer "who is asking", rather than answering from the data files. These
# are never storable, with or without a token. Add a route here the moment its body
# starts depending on the caller - a paid-tier response, say.
PRIVATE_PATHS = {"/api/me"}


@app.middleware("http")
async def edge_cache(request, call_next):
    """
    Let the CDN answer most requests so a cold container is rarely on the hot path.

    This app's own cache is LastModified-validated rather than timed, deliberately -
    a fetch-script upload is visible on the very next request. That guarantee holds
    for the process, but on serverless the process is usually *new*: ~0.6s to import
    pandas and ~2.5s to rebuild the merged frame, paid by whoever arrives first after
    an idle period.

    s-maxage applies to the shared CDN cache only, never the browser, so a hard
    refresh still reaches the origin. stale-while-revalidate is what actually removes
    the cold start from the user's path: past the TTL the edge serves the old answer
    immediately and refreshes behind it, so nobody waits on a container boot.

    The data changes at most once a day, and only when the fetch script is run by
    hand, so a few minutes of staleness costs nothing. Set EDGE_TTL_SECONDS=0 to turn
    this off and go straight to the origin every time.
    """
    response = await call_next(request)

    # Anything whose answer depends on the caller rather than on the URL. Storing one
    # of these anywhere is a bug in both directions: a signed-in answer handed to a
    # stranger, or - the one that actually bit - an anonymous answer replayed to
    # someone who has since signed in, for the full stale-while-revalidate window.
    if request.url.path in PRIVATE_PATHS or "authorization" in request.headers:
        response.headers["Cache-Control"] = "private, no-store"
        return response

    cacheable = (
        request.method == "GET"
        and response.status_code == 200
        and request.url.path.startswith("/api/")
        and EDGE_TTL_SECONDS > 0
    )
    if cacheable:
        response.headers["Cache-Control"] = (
            f"public, max-age=0, s-maxage={EDGE_TTL_SECONDS}, "
            f"stale-while-revalidate={EDGE_STALE_SECONDS}"
        )
        # The header above is only half of it. A cache keys on the URL, so without
        # Vary the anonymous copy of /api/anything is a perfectly valid hit for a
        # request that arrives carrying a token - which is exactly how a signed-in
        # user gets told they are signed out. Vary makes the presence of the header
        # part of the key, so the two never collide.
        response.headers["Vary"] = "Authorization"
    return response

# --- Global Data Loader ---
# In a real app, you might want to load this on startup or cache it properly.
# Each season lists its stats sources in priority order. 2026 prefers the fantasy
# API's per-round log and falls back to the Euroleague boxscore file until the
# per-round ingest has been validated against real games. 2023-2025 are frozen
# archives - the fantasy API only serves competitions the account is enrolled in.
DATA_FILES = {
    '2026': ['player_stats_fantasy_2026.csv', 'player_stats_2026.csv'],
    '2025': ['player_stats_2025.csv'],
    '2024': ['player_stats_2024.csv'],
    '2023': ['player_stats_2023.csv']
}

# What a request that names no season gets. The clients always send one, so this
# only answers direct API calls - but it has to track the season the app opens on
# (frontend/src/seasons.js), or the two disagree about what "the current season" is.
DEFAULT_SEASON = '2026'

# Dashboard "Consistent Elite" cut-off. Calibrated for PIR; re-tune once there is
# real fantasy-points data to look at.
ELITE_SCORE_THRESHOLD = 15

# How hard the same widget punishes volatility, in standard deviations. It answers
# "who can I count on", so a player is ranked by the score they reliably clear -
# their average less this many deviations - rather than by their average alone.
#
# Measured against the finished 2025-26 season rather than picked. At 1 the average
# still decides: a 27-point scorer swinging by 10.4 tops the list. At 3 the order
# stops moving. 2 is where volatility leads while output still separates players
# with similar swings - it puts a 21-point scorer at 6.1 above an 18-point one at
# 5.2, which sorting on the deviation alone gets backwards.
CONSISTENCY_VOLATILITY_WEIGHT = 2.0

# The same penalty for Budget Picks, kept light on purpose: that widget answers "who
# scores most for the price", so the average must still lead and volatility only
# breaks near-ties and sinks the wildest swingers. Measured on 2025-26: at 0.5 the
# top four are unchanged and only an 18.0 scorer swinging by 12.7 drops out; at 1.0
# the deviation starts reordering the top of the list.
BUDGET_VOLATILITY_WEIGHT = 0.5


def _reliable_floor(stats, weight=CONSISTENCY_VOLATILITY_WEIGHT):
    """
    Average score less `weight` deviations: what a player can be counted on for, in
    the same units as the score itself.

    An unknown deviation counts as zero rather than dropping the player. One round
    into a season nobody has one - a single game has nothing to vary from - and
    ranking on the average alone is the honest answer until a second game exists.
    """
    mean = pd.to_numeric(stats["Average_Score"], errors="coerce")
    deviation = pd.to_numeric(stats["StdDev_Score"], errors="coerce").fillna(0)
    return mean - weight * deviation


def _widget_records(frame, keep_null=()):
    """
    Widget rows as dicts, with NaN filled to 0 except where that would be a claim.

    A missing deviation is not zero deviation, and a zero in the UI reads as "never
    varies" rather than "not known yet", so those columns stay null and the client
    renders a dash.
    """
    filled = frame.fillna(0)
    for column in keep_null:
        if column in frame.columns:
            filled[column] = frame[column].astype(object).where(frame[column].notna(), None)
    return filled.to_dict(orient="records")


def get_data(season=DEFAULT_SEASON):
    candidates = DATA_FILES.get(season)
    if not candidates:
        raise HTTPException(status_code=404, detail="Season not found")

    # Passing the season prices an archive from its own final snapshot instead of from
    # today's, so the CR shown matches the end of that season's price history.
    return load_and_merge_data(candidates, include_injuries=True, season=season)


def _json_safe(df):
    """Records with NaN turned into null, which json.dumps can actually encode."""
    return df.astype(object).where(pd.notna(df), None).to_dict(orient="records")

@app.get("/")
def read_root():
    return {"message": "Welcome to EuroGuru API"}


@app.get("/api/me")
async def get_me(user=Depends(optional_user)):
    """
    Who the caller is, as far as this API can tell.

    The only route that exercises the whole verification chain end to end - browser
    session, Bearer header, Vercel rewrite, JWKS lookup, signature check - so it is
    worth keeping around past the first verification as the place to look when sign-in
    "works" in the UI but the API disagrees.

    Answers 200 either way. Anonymous is a valid answer here, not an error.
    """
    if user is None:
        return {"authenticated": False}

    return {
        "authenticated": True,
        "id": user.get("sub"),
        "email": user.get("email"),
        # 'google', 'email', and so on - handy for telling the two sign-in paths apart.
        "provider": (user.get("app_metadata") or {}).get("provider"),
    }

@app.get("/api/filters")
def get_filters(season: str = DEFAULT_SEASON):
    df = get_data(season)
    if df.empty:
        return {"positions": [], "min_cr": 0, "max_cr": 0, "score_metric": "PIR"}

    # Players with no CR row have no position; drop the blanks rather than offering
    # them as a filter option.
    positions = sorted(p for p in df['position'].dropna().unique().tolist() if p)
    return {
        "positions": ["All"] + positions,
        "min_cr": float(df['CR'].min()),
        "max_cr": float(df['CR'].max()),
        # Tells the UI whether Score holds fantasy points or PIR for this season.
        "score_metric": score_metric(df)
    }

class FilterParams(BaseModel):
    season: str = DEFAULT_SEASON
    min_cr: float
    max_cr: float
    position: str
    last_x_games: Optional[int] = 0 # 0 means "All/Raw" mode? Or actually "Raw". Let's say 0 = Raw.
    # Only players who have played more than half of their club's games (see
    # regular_players). Off by default: the Live tab and the social scripts need the
    # whole roster; the Player Stats and Court Vision tabs ask for it.
    regulars_only: bool = False

@app.post("/api/stats")
def get_stats(params: FilterParams):
    from utils.data_processing import calculate_player_averages

    df = get_data(params.season)
    if df.empty:
        return []
        
    filtered = filter_by_cr_and_position(df, params.min_cr, params.max_cr, params.position)
    if params.regulars_only:
        filtered = only_regulars(filtered, df)
    
    # If user requests aggregation (e.g. Last 5 Games)
    if params.last_x_games and params.last_x_games > 0:
        # Calculate averages
        aggregated = calculate_player_averages(filtered, params.last_x_games)
        if "Average_Score" in aggregated.columns:
            aggregated = aggregated.sort_values("Average_Score", ascending=False, na_position="last")
        # Priced players with no games yet keep a null average rather than a 0, which
        # would read as "averaged zero" instead of "hasn't played".
        return _json_safe(aggregated)

    # Default: Raw records. Sorting happens client-side, so a low cap here would
    # mean "top by usage" only ever sorted an arbitrary first slice.
    return _json_safe(filtered.head(2000))

@app.post("/api/stats/aggregated")
def get_aggregated_stats(params: FilterParams):
    from utils.data_processing import calculate_pir_stats
    
    df = get_data(params.season)
    if df.empty:
        return []
    
    # 1. First calculate stats on the WHOLE dataset (or filtered by position? usually filtered)
    filtered = filter_by_cr_and_position(df, params.min_cr, params.max_cr, params.position)
    if params.regulars_only:
        filtered = only_regulars(filtered, df)
    
    if filtered.empty:
        return []

    # 2. Calculate aggregations (Avg PIR, StdDev)
    # Default to last 5 games if not specified, or use all if user says so (logic in util?)
    last_x = params.last_x_games if params.last_x_games else 100
    
    stats_df = calculate_pir_stats(filtered, last_x)
    
    # Nulls, not zeros: filling zeros would report a player who never took a shot as
    # 0% true shooting and 0 minutes, which is a different claim entirely.
    return _json_safe(stats_df)


@app.get("/api/player")
def get_player_detail(name: str, season: str = DEFAULT_SEASON):
    """
    One player's full profile: every game they played plus their season aggregates.

    Backs the detail view, where the point is depth for a single player rather than
    breadth across the table.
    """
    from utils.data_processing import calculate_player_averages

    df = get_data(season)
    if df.empty:
        raise HTTPException(status_code=404, detail="Season has no data")

    player_rows = df[df["PlayerName"] == name]
    if player_rows.empty:
        raise HTTPException(status_code=404, detail=f"No player named {name} in {season}")

    game_log = player_rows[player_rows["GameCode"].notna()].sort_values(
        "GameCode", ascending=False
    )
    season_totals = calculate_player_averages(player_rows, 100)

    return {
        "player": name,
        "season": season,
        "score_metric": score_metric(df),
        "summary": _json_safe(season_totals)[0] if not season_totals.empty else {},
        "games": _json_safe(game_log),
    }


@app.get("/api/cr-history")
def get_cr_history(season: str = DEFAULT_SEASON):
    """
    How every player's price moved through a season.

    Built from the dated player_cr_data_*.csv snapshots the fetcher has been writing
    all along - see utils/cr_history.py. Unlike the other endpoints this does not go
    through get_data(): prices are their own time series, independent of whether the
    season has a stats file at all.

    The whole season ships in one response (~330 players x ~17 points) because the
    client decides which players to draw, and re-fetching per selection would be far
    more traffic than sending it once.
    """
    if season not in DATA_FILES:
        raise HTTPException(status_code=404, detail="Season not found")

    return cr_history_payload(season)


@app.get("/api/defense-vs-position")
def get_defense_vs_position(
    season: str = DEFAULT_SEASON,
    round_number: Optional[int] = Query(None, alias="round"),
):
    """
    The Matchups tab: FPT each team allows to G/F/C, the round's fixtures, the player
    matchup boost and how the adjustment did on the round's played games.

    Built from defense_vs_position_{season}.csv, which the data run rebuilds - see
    utils/defense_vs_position.py. `round` defaults to the one in progress (or next);
    every number for a round comes only from the rounds before it.
    """
    df = get_data(season)
    try:
        payload = defense_vs_position_payload(season, round_number, df)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Defense vs position is not built for this season yet")
    if payload is None:
        raise HTTPException(status_code=400, detail=f"Round {round_number} cannot be shown for {season}")
    return payload


@app.get("/api/expected")
def get_expected(
    season: str = DEFAULT_SEASON,
    method: str = Query("model", pattern="^(form|average|model|research)$"),
    alpha: float = Query(0.85, ge=0.5, le=1.0),
    last_x_games: int = Query(5, ge=1, le=100),
    weight_matchup: float = Query(DEFAULT_MATCHUP_WEIGHT, ge=0.0, le=1.0),
    horizon: Optional[int] = Query(None, ge=1, le=4),
):
    """
    My Teams' numbers: what every priced player and every coach is expected to score in
    the next round, keyed like the Live tab's lineups ("id:<n>" players, "coach:<n>"
    coaches). `method` picks how players are valued - "form" (the Recommendations tab's
    Exp Weighted FPT with these alpha / last_x_games, moved by the next opponent at
    weight_matchup), "average", "model" or "research" (the data run's machine-learned
    blend). `horizon` adds each round's value for that many rounds from the next one - the
    team optimizer's input. See utils/expected.py.
    """
    if season not in DATA_FILES:
        raise HTTPException(status_code=404, detail="Season not found")
    try:
        return cached_expected_payload(season, lambda: get_data(season), list_bucket(), method=method,
                                       alpha=alpha, last_x_games=last_x_games, weight_matchup=weight_matchup,
                                       horizon=horizon)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="The schedule is not built for this season yet")


@app.get("/api/round-scores")
def get_round_scores(season: str = DEFAULT_SEASON):
    """
    My Teams' Round dropdown: every player's FPT and every club's margin, round by
    round, so a roster can be replayed on any played round. See utils/round_scores.py.
    """
    if season not in DATA_FILES:
        raise HTTPException(status_code=404, detail="Season not found")
    return round_scores_payload(get_data(season))


@app.get("/api/headshots")
def get_headshots(season: str = DEFAULT_SEASON):
    """
    Official photos for the Live tab's court view: {players: {PlayerKey: url}, names:
    {PlayerKey: full name}, crests: {club: url}}. The names are what the player searches
    match a typed "Kendrick" against. Matched from EuroLeague's rosters - see
    utils/headshots.py, which keeps the answer for half a day; edge_cache above covers
    the CDN side like every route.
    """
    return headshots_payload(season, get_data(season))


@app.get("/api/coaches")
def get_coaches(season: str = DEFAULT_SEASON):
    """
    The season's head coaches - name, club and price - for the Live tab's coach slot.

    Scoring needs nothing more: a coach is worth their club's result, which the
    browser reads from the live game feed. See utils/coaches.py.
    """
    if season not in DATA_FILES:
        raise HTTPException(status_code=404, detail="Season not found")
    try:
        return coaches_payload(season)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Coaches are not built for this season yet")


class RecommendationParams(BaseModel):
    season: str = DEFAULT_SEASON
    min_cr: float
    max_cr: float
    last_x_games: int = 5
    alpha: float = 0.85
    weight_efficiency: float = 2.0
    weight_mean_pir: float = 1.0
    weight_consistency: float = 1.0
    # How much the next opponent's defense at his position moves a player's form.
    weight_matchup: float = DEFAULT_MATCHUP_WEIGHT
    # Defaulted so a client that predates the selector still gets every position.
    position: str = "All"

@app.post("/api/recommend")
def get_recommendations(params: RecommendationParams):
    df = get_data(params.season)
    if df.empty:
        return []

    # 1. Filter by CR and position first. Position narrows the pool before ranking,
    # so the top 20 are the best at that position rather than whichever of the
    # overall top 20 happen to play it.
    filtered_df = filter_by_cr_and_position(df, params.min_cr, params.max_cr, params.position).copy()
    # Never recommend a player on a handful of games: more than half of his club's.
    filtered_df = only_regulars(filtered_df, df)

    # The round ahead's opponents, for the matchup term (and the Matchup column, shown
    # whatever the weight; at 0 it leaves the ranking exactly as it was without one).
    _, matchups = matchup_factors(params.season, df)
    recs = recommend_players_v2(
        filtered_df,
        last_x_games=params.last_x_games,
        alpha=params.alpha,
        weight_efficiency=params.weight_efficiency,
        weight_mean_pir=params.weight_mean_pir,
        weight_consistency=params.weight_consistency,
        weight_matchup=max(0.0, min(1.0, params.weight_matchup)),
        matchups=matchups,
    )
    
    if recs is None or recs.empty:
        return []

    recs = recs.head(20)

    # Attach the same per-player aggregates the stats table shows, so the column
    # picker on this tab can offer minutes, TS%, usage and the rest instead of only
    # the four ranking figures recommend_players_v2 computes. Averaged over the same
    # games window the ranking used, so a row's stats and its score describe one
    # stretch of basketball rather than two.
    from utils.data_processing import calculate_player_averages

    averages = calculate_player_averages(filtered_df, params.last_x_games)
    if not averages.empty:
        # Both frames carry CR and position; keep one copy rather than let the merge
        # produce _x/_y pairs the client would have to know about.
        overlap = [c for c in recs.columns if c in averages.columns and c != "PlayerName"]
        recs = recs.drop(columns=overlap).merge(averages, on="PlayerName", how="left")

    return recs.fillna("").to_dict(orient="records")

def _injury_records():
    """
    The injury report, or an empty list.

    Its own function because both dashboard paths need it - a season with no games
    played still has a live injury feed, and that is the one thing the dashboard can
    honestly show before tip-off. Never raises: injuries are decoration on that
    endpoint, and losing them should not cost the caller the rest of the response.
    """
    from utils.data_processing import load_injuries_df, injury_matches

    try:
        inj_df = load_injuries_df()
        if inj_df.empty:
            return []
        records = inj_df.fillna("").to_dict(orient="records")
    except Exception as e:
        print(f"[dashboard] injuries unavailable: {e}")
        return []
    # The app's own name for each reported player (the report spells names in full), so
    # clicking one opens the right player; "" when none matches.
    try:
        names = {h["Player"]: name for name, h in injury_matches(get_data(DEFAULT_SEASON), inj_df).items()}
    except Exception as e:
        print(f"[dashboard] injury matching failed: {e}")
        names = {}
    for r in records:
        r["PlayerName"] = names.get(r.get("Player"), "")
    return records


@app.get("/api/injuries")
def get_injuries():
    """
    The current injury report, for the injured badge wherever the app shows a player:
    {"players": {PlayerName: {"InjuryStatus", "Injury"}}} - matched to the app's names
    the way load_and_merge_data matches them (injury_matches) - and the report itself.
    """
    injuries = _injury_records()
    return {"players": {r["PlayerName"]: {"InjuryStatus": r.get("InjuryStatus", ""), "Injury": r.get("Injury", "")}
                        for r in injuries if r.get("PlayerName")},
            "injuries": injuries}


def _healthy(frame):
    """The players not on the injury report. The dashboard's widgets are picks, and an
    injured player - OUT or a game-time decision - is not one."""
    if frame.empty or "InjuryStatus" not in frame.columns:
        return frame
    return frame[frame["InjuryStatus"].fillna("").astype(str).str.strip() == ""]


@app.get("/api/dashboard")
def get_dashboard_data(season: str = DEFAULT_SEASON):
    from utils.data_processing import calculate_pir_stats

    # 1. Load Data
    df = get_data(season)
    if df.empty:
        return {"widgets": {}, "injuries": []}

    # Every widget is a buy recommendation, so restrict to players who are actually
    # priced this season. Archive seasons are full of players no longer in the league,
    # and without this they top the leaderboards with a blank position and no cost.
    season_df = df
    df = df[df["CR"].notna()]
    if df.empty:
        return {"widgets": {}, "injuries": []}

    # Has this season actually been played yet?
    #
    # Between the prices going up and the first tip-off, the merged frame is full of
    # rows: one per priced player, carrying a name, a team, a position and a cost, and
    # nulls everywhere a boxscore would be. calculate_pir_stats averages nothing,
    # fillna(0) turns that into 0.0, and sorting a column of zeroes leaves the players
    # in alphabetical order - so the widgets render a confident-looking ranking of
    # A. Abass, A. Bacot, A. Balcerowski, all on 0.0. It reads as broken rather than
    # as empty.
    #
    # Counting distinct GameCodes asks the question directly instead of inferring it
    # from suspicious-looking numbers, which matters because averaging 0.0 over real
    # games is a thing a real player can do.
    games_recorded = int(df["GameCode"].nunique(dropna=True)) if "GameCode" in df.columns else 0
    if games_recorded == 0:
        return {
            "widgets": {},
            # Still real, and still current: the injury feed does not wait for a season
            # to start.
            "injuries": _injury_records(),
            "score_metric": score_metric(df),
            "games_recorded": 0,
        }

    # Only players who have played more than half of their club's games, or one big
    # night tops Who's Hot and Budget Picks. Measured on the whole season's frame.
    df = only_regulars(df, season_df)
    if df.empty:
        return {"widgets": {}, "injuries": []}

    # --- Widget 1: "Who's Hot 🔥" (Last 3 Games) ---
    # Injured players are left out of every widget (the injury panel lists them).
    stats_hot = _healthy(calculate_pir_stats(df, last_x_games=3))
    if stats_hot.empty:
        return {"widgets": {}, "injuries": []}
    hot_players = stats_hot.sort_values('Average_Score', ascending=False).head(5)

    # --- Widget 2: "Consistent Elite 🎯" (Last 5 Games, high scorers, steadiest first) ---
    stats_cons = _healthy(calculate_pir_stats(df, last_x_games=5))
    # Anyone already in Who's Hot is left out, so the two widgets recommend ten
    # different players rather than repeating the same stars. Budget Picks keeps its
    # own pool: a cheap player who is also hot is still the answer to "who fits my cap".
    not_hot = stats_cons[~stats_cons['PlayerName'].isin(hot_players['PlayerName'])]
    # Filter for elite scorers first. The threshold is calibrated for PIR; on the
    # fantasy-points scale it means something different, so the fallback below is
    # what actually populates the widget until it is re-tuned on real round data.
    elite = not_hot[not_hot['Average_Score'] > ELITE_SCORE_THRESHOLD]
    if elite.empty:
        # Fallback if no one clears the bar (early season?) -> take top 20 scorers
        elite = not_hot.sort_values('Average_Score', ascending=False).head(20)

    # Ranked on the floor rather than the deviation alone, so output still separates
    # players who swing by similar amounts. Sorting on StdDev by itself also had no
    # tiebreak, and a single game gives everyone the same (absent) deviation - so
    # early in a season the sort did nothing and the widget quietly showed whoever
    # came first alphabetically.
    consistent_players = (
        elite.assign(_floor=_reliable_floor(elite))
        .sort_values("_floor", ascending=False)
        .head(5)
        .drop(columns="_floor")
    )

    # --- Widget 3: "Budget Picks 💰" (Last 5 Games, CR <= 10, avg with a light SD penalty) ---
    # Re-use stats_cons (Last 5 games is good baseline)
    budget = stats_cons[stats_cons['CR'] <= 10]
    budget_players = (
        budget.assign(_floor=_reliable_floor(budget, BUDGET_VOLATILITY_WEIGHT))
        .sort_values("_floor", ascending=False)
        .head(5)
        .drop(columns="_floor")
    )

    widgets = {
        "hot": _widget_records(hot_players, keep_null=("StdDev_Score",)),
        "consistent": _widget_records(consistent_players, keep_null=("StdDev_Score",)),
        "budget": _widget_records(budget_players, keep_null=("StdDev_Score",)),
    }

    # 4. Injuries (if available)
    # The whole report, not a slice. This used to be head(10), which hid 19 of 29
    # players with nothing in the UI saying so - the client decides what to show and
    # how much to collapse. Around 6KB, on an endpoint that is already edge-cached.
    injuries = _injury_records()

    return {
        "widgets": widgets,
        "injuries": injuries,
        # Lets the widgets label their numbers correctly instead of always saying PIR.
        "score_metric": score_metric(df),
        # How many games this season has on record. The client shows an empty state
        # rather than the widgets when it is 0.
        "games_recorded": games_recorded,
    }

