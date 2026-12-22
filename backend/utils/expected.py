# utils/expected.py
"""
What every player and coach is expected to score next round - My Teams' numbers.

Players are valued one of four ways (the `method`), the model below being "model":
- "form": the Recommendations tab's Exp Weighted FPT - the exponentially weighted mean
  of his last games, with the viewer's alpha and games window - moved by his next
  opponent's defense at his position at the viewer's matchup weight
  (defense_vs_position.matchup_factors). The default in My Teams.
- "average": his average FPT per game played this season.
- "model": the backtested valuation below.
- "research": the blend of 8 machine-learned models that predicted best in
  research/expected_model (REPORT.md). It needs libraries the API does not carry, so
  the data run trains it and scores every priced player's next fixtures
  (research/expected_model/predict.py) into RESEARCH_KEY; this only reads that file.
Coaches are valued the same way whichever method the players use.

With a `horizon` the payload also looks past the round ahead, for the team optimizer:
`rounds` lists up to HORIZON_MAX rounds from it, and each player and coach gets
`by_round` ({round: value}, a round with no game left out):
- players: "research" has its own number per fixture; "form" moves his form by each
  round's opponent; "model" and "average" move his number by each game's chance of a
  win - his average carries his club's usual share of the 10% winners' bonus, and a
  game his club is likelier to win pays more of it (as the coach skill does).
- coaches: the same outlook as the round ahead, for each round's fixture.
An OUT player keeps his number in every method - the injury is a label; the optimizer
decides what an absence costs.

Ported from the social skill's team builds (.claude/skills/euroguru-social/generate.py,
squad_pool("expected") and coach_pool), which chose this valuation by backtest: every
2025-26 regular-season round from 4 on, plus 2026 so far, the exact best squad under
each formula (data before the round only), scored on what then happened.

A player's expected FPT = the chance he plays x his season average pulled toward what
his price implies:
- the chance he plays is the share of his club's last AVAIL_GAMES games he played,
  counted from his first game this season;
- the pull: as if he had played SHRINK_GAMES more games at the level a line through
  every regular's (price, average) gives his price.
At 105 CR the best squads on it averaged 134 a round, against 123 on season averages
and 126 on the Recommendations form. Penalising inconsistency, matchups and recent form
at full weight all cost points. Even so, its best squads came in about 18 under their
projection (the best-looking players are the luckiest), so read a team's total as an
upper-leaning estimate.

A coach scores on his club's result alone (utils/coaches.py), so he is valued on his
club's next game: each club's rating is points better than an average club on a
neutral floor, from this season's margins, and a game's expected margin is the gap in
ratings plus the home edge, give or take MARGIN_SD.

The margins come from the stored player rows (each club's points summed per round), not
from Euroleague's results feed, so nothing on a request path leaves the bucket. Checked
on 2026's first nine rounds: 87 of 90 games match the official margin exactly; the rest
miss a player row.
"""

import math
import statistics
import threading

import pandas as pd

# Coaches: calibrated on the 2024-25 and 2025-26 regular seasons, predicting each round
# from the ones before it - home clubs win by 3.3 on average, a predicted margin misses
# by about 12, and shrinking as if every club had 7 more average games predicts best.
HOME_EDGE = 3.3
MARGIN_SD = 12.0
RATING_SHRINK = 7
# Players: see the module docstring.
SHRINK_GAMES = 6
AVAIL_GAMES = 5
REGULAR_GAMES = 3  # games a player needs to count toward the price line
WIN_BONUS = 0.1  # a winning club's players score 10% more (FPT = PIR + 10% of |PIR|)
# How far `horizon` looks: the optimizer plans three rounds, from the one after a round
# that is on now.
HORIZON_MAX = 4
# The research model's predictions, written by the data run.
RESEARCH_KEY = "expected_research_{season}.csv"


def coach_points(margin):
    """A coach's FPT for his club's result - the table in utils/coaches.py."""
    if margin > 0:
        return 25 if margin >= 21 else 20 if margin >= 11 else 10
    return -20 if margin <= -21 else -10 if margin <= -11 else -5


# The coach scoring table as margin bands: (low, high, points), a margin of 11 being
# anything from 10.5 to 20.5 once the normal curve is laid over whole points.
COACH_BANDS = [(-math.inf, -20.5, -20), (-20.5, -10.5, -10), (-10.5, 0, -5),
               (0, 10.5, 10), (10.5, 20.5, 20), (20.5, math.inf, 25)]


def coach_outlook(margin):
    """(expected coach points, chance of a win, {points: chance}) when the club's margin
    is expected to be `margin`, give or take MARGIN_SD: the chance of each band of the
    scoring table, and their points weighted by those chances."""
    def below(x):
        return 0.5 * (1 + math.erf((x - margin) / (MARGIN_SD * math.sqrt(2))))
    dist = {pts: below(hi) - below(lo) for lo, hi, pts in COACH_BANDS}
    return sum(pts * p for pts, p in dist.items()), 1 - below(0), dist


def club_ratings(played):
    """Points better than an average club on a neutral floor: each club's margins with the
    home edge taken out and the opponent's rating added back, shrunk toward 0."""
    clubs = {c for _, home, away, _ in played for c in (home, away)}
    rating = dict.fromkeys(clubs, 0.0)
    for _ in range(100):
        for club in clubs:
            total, n = 0.0, 0
            for _, home, away, margin in played:
                if club == home:
                    total, n = total + margin - HOME_EDGE + rating[away], n + 1
                elif club == away:
                    total, n = total - margin + HOME_EDGE + rating[home], n + 1
            rating[club] = total / (n + RATING_SHRINK)
        if rating:
            mean = sum(rating.values()) / len(rating)
            rating = {c: v - mean for c, v in rating.items()}
    return rating


def played_games(df):
    """[(round, home, away, home margin)] for every stored game, Euroleague codes."""
    rows = df.dropna(subset=["Round", "TeamCode"])
    points = rows.groupby(["Round", "TeamCode"])["Points"].sum()
    games = rows[rows["IsHome"] == True][["Round", "TeamCode", "Opponent"]].drop_duplicates()  # noqa: E712
    out = []
    for g in games.itertuples(index=False):
        home, away = (g.Round, g.TeamCode), (g.Round, g.Opponent)
        if home in points.index and away in points.index:
            out.append((int(g.Round), g.TeamCode, g.Opponent, float(points[home] - points[away])))
    return out


def next_round(df, schedule):
    """(round, [(home, away)]): the first round with a fixture not stored yet."""
    stored = set(zip(pd.to_numeric(df["Round"], errors="coerce"), df["TeamCode"]))
    sched = schedule.assign(Round=pd.to_numeric(schedule["Round"], errors="coerce")).dropna(subset=["Round"])
    pending = sched[[(r, h) not in stored for r, h in zip(sched["Round"], sched["HomeCode"])]]
    if pending.empty:
        return None, []
    rnd = int(pending["Round"].min())
    games = sched[sched["Round"] == rnd]
    return rnd, list(zip(games["HomeCode"], games["AwayCode"]))


def player_pool(df):
    """Every priced player's season row (calculate_player_averages), the pool each method
    values: PlayerKey, TeamCode (his club now), position, CR, Average_Score, GamesPlayed."""
    from .data_processing import calculate_player_averages, filter_by_cr_and_position

    return calculate_player_averages(filter_by_cr_and_position(df, 0, 100, "All"), 100)


def player_values(df, pool=None):
    """PlayerKey -> {fpt, avail: [played, of], injury}, every priced player."""
    pool = player_pool(df) if pool is None else pool
    if pool.empty:
        return {}
    avg = pd.to_numeric(pool["Average_Score"], errors="coerce").fillna(0.0)
    games = pd.to_numeric(pool["GamesPlayed"], errors="coerce").fillna(0)
    cr = pd.to_numeric(pool["CR"], errors="coerce")

    # What a price buys this season: a line through every regular's (price, average).
    regular = (games >= REGULAR_GAMES) & cr.notna()
    if regular.sum() >= 2:
        slope, icept = statistics.linear_regression(cr[regular].tolist(), avg[regular].tolist())
    else:
        slope, icept = 0.0, float(avg.mean()) if len(avg) else 0.0

    rows = df.dropna(subset=["GameCode", "Round"])
    mine = rows.groupby("PlayerKey")["Round"].agg(lambda r: set(int(x) for x in r))
    club_rounds = rows.groupby("TeamCode")["Round"].agg(lambda r: set(int(x) for x in r))
    injury = df.dropna(subset=["PlayerKey"]).groupby("PlayerKey")["InjuryStatus"].first() \
        if "InjuryStatus" in df.columns else pd.Series(dtype=object)

    out = {}
    for i, p in enumerate(pool.itertuples(index=False)):
        key = getattr(p, "PlayerKey", None)
        if key is None or pd.isna(key):
            continue
        played = mine.get(key, set())
        team = getattr(p, "TeamCode", None)
        since = sorted(r for r in club_rounds.get(team, set()) if played and r >= min(played))[-AVAIL_GAMES:]
        hit = sum(r in played for r in since)
        avail = hit / len(since) if since else 0.0
        n = len(played)
        price = cr.iloc[i]
        implied = icept + slope * price if pd.notna(price) else avg.iloc[i]
        est = (n * avg.iloc[i] + SHRINK_GAMES * implied) / (n + SHRINK_GAMES)
        status = injury.get(key)
        out[key] = {
            "fpt": round(float(avail * est), 2),
            "avail": [hit, len(since)],
            "injury": str(status) if status is not None and pd.notna(status) and str(status).strip() else None,
        }
    return out


def club_games(fixtures, rating):
    """{club: (opponent, at home, expected margin)} for a round's [(home, away)]."""
    out = {}
    for home, away in fixtures:
        edge = rating.get(home, 0.0) - rating.get(away, 0.0) + HOME_EDGE
        out[home], out[away] = (away, True, edge), (home, False, -edge)
    return out


def coach_values(coaches, played, fixtures, rating=None):
    """
    "coach:<id>" -> {likely, chance, dist, proj, win, opp, home, margin}.

    A coach can only score one of six numbers, so his outlook is the chance of each
    (`dist`, points as strings -> chance) and the one he most likely scores (`likely`,
    with its `chance`) - what My Teams counts, since a probability-weighted 6.3 is a
    score no coach can make. `proj` is that weighted mean - what the optimizer counts,
    since over many rounds the mean is what a coach adds. A club with no game scores 0,
    for certain. `rating` (club_ratings(played)) can be passed in when already built.
    """
    rating = club_ratings(played) if rating is None else rating
    nxt = club_games(fixtures, rating)
    out = {}
    for c in coaches:
        opp, home, margin = nxt.get(c.get("TeamCode"), (None, None, 0.0))
        if opp:
            proj, win, dist = coach_outlook(margin)
            likely = max(dist, key=dist.get)
        else:
            proj, win, dist, likely = 0.0, 0.0, {0: 1.0}, 0
        out[f"coach:{c['CoachID']}"] = {
            "likely": likely, "chance": round(dist[likely], 3),
            "dist": {str(pts): round(p, 3) for pts, p in dist.items()},
            "proj": round(proj, 2), "win": round(win, 3), "opp": opp,
            "home": home, "margin": round(margin, 1),
        }
    return out


def average_values(df, model, pool=None):
    """PlayerKey -> {fpt, avail, injury}: his average per game played this season. The
    chance he plays and his injury come from `model` (player_values), for the badges."""
    pool = player_pool(df) if pool is None else pool
    out = {}
    for p in pool.itertuples(index=False):
        key = getattr(p, "PlayerKey", None)
        if key is None or pd.isna(key):
            continue
        avg = pd.to_numeric(getattr(p, "Average_Score", None), errors="coerce")
        base = model.get(key, {})
        out[key] = {"fpt": round(float(avg), 2) if pd.notna(avg) else None,
                    "avail": base.get("avail"), "injury": base.get("injury")}
    return out


def form_values(df, model, matchups, alpha, last_x_games, weight_matchup):
    """
    PlayerKey -> {fpt, base, opp, factor, avail, injury}: the Recommendations tab's Exp
    Weighted FPT over his last `last_x_games` games at `alpha` (`base`), times his next
    opponent's factor at `weight_matchup` (`fpt`). `matchups` is matchup_factors' map;
    a player whose club has no fixture there keeps his form as it is. None for a priced
    player who has not played yet.
    """
    from .data_processing import filter_by_cr_and_position
    from .defense_vs_position import matchup_multiplier
    from .recommendations import exp_weighted_form, recent_rows

    rows = filter_by_cr_and_position(df, 0, 100, "All").dropna(subset=["PlayerKey"])
    out = {}
    for key, games in rows.groupby("PlayerKey"):
        recent = recent_rows(games, last_x_games)
        base = exp_weighted_form(recent, alpha)
        team = recent["TeamCode"].iloc[0] if "TeamCode" in recent else None
        position = recent["position"].iloc[0] if "position" in recent else None
        opp, factors = matchups.get(team, (None, {}))
        factor = factors.get(position) if opp else None
        fpt = base * matchup_multiplier(factor, weight_matchup) if base is not None else None
        info = model.get(key, {})
        out[key] = {
            "fpt": round(fpt, 2) if fpt is not None else None,
            "base": round(base, 2) if base is not None else None,
            "opp": opp, "factor": round(factor, 3) if factor is not None else None,
            "avail": info.get("avail"), "injury": info.get("injury"),
        }
    return out


METHODS = ("form", "average", "model", "research")


# ------------------------------------------------------------------- further rounds

def win_rates(played):
    """{club: the share of its stored games it won} - how much of the winners' bonus its
    players' averages already carry."""
    wins, games = {}, {}
    for _, home, away, margin in played:
        for club, won in ((home, margin > 0), (away, margin < 0)):
            games[club] = games.get(club, 0) + 1
            wins[club] = wins.get(club, 0) + int(won)
    return {club: wins[club] / games[club] for club in games}


def round_fixtures(schedule, rnd):
    """[(home, away)] for every game of round `rnd` in the stored schedule."""
    games = schedule[pd.to_numeric(schedule["Round"], errors="coerce") == rnd]
    return list(zip(games["HomeCode"], games["AwayCode"]))


def horizon_rounds(base, horizon):
    """Up to `horizon` of the schedule's rounds, from the round ahead on."""
    if base["round"] is None:
        return []
    rounds = sorted({int(r) for r in pd.to_numeric(base["schedule"]["Round"], errors="coerce").dropna()})
    return [r for r in rounds if r >= base["round"]][:horizon]


def _horizon(base, horizon):
    """{rounds, games: {round: club_games}, coaches: {round: coach_values}} - the rounds a
    `horizon` covers, each club's game in each and each round's coach outlooks."""
    def build():
        rounds = horizon_rounds(base, horizon)
        fixtures = {r: round_fixtures(base["schedule"], r) for r in rounds}
        return {
            "rounds": rounds,
            "games": {r: club_games(fixtures[r], base["rating"]) for r in rounds},
            "coaches": {r: coach_values(base["coach_list"], base["played"], fixtures[r], base["rating"])
                        for r in rounds},
        }
    return _cached(base, ("horizon", horizon), build)


def scaled_by_round(players, base, ctx):
    """
    "model" and "average" over the horizon: a player's number in each round his club
    plays, moved by that game's chance of a win against his club's usual share of wins -
    his average already carries that share of the 10% winners' bonus (World.exp in
    .claude/skills/euroguru-coach/coach.py does the same).
    """
    chance = {r: {club: coach_outlook(margin)[1] for club, (_, _, margin) in games.items()}
              for r, games in ctx["games"].items()}
    usual = base["win_rate"]
    out = {}
    for key, entry in players.items():
        fpt, club = entry.get("fpt"), base["club_of"].get(key)
        rounds = {}
        if fpt is not None:
            for r, wins in chance.items():
                if club in wins:
                    move = (1 + WIN_BONUS * wins[club]) / (1 + WIN_BONUS * usual.get(club, 0.5))
                    rounds[str(r)] = round(fpt * move, 2)
        out[key] = {**entry, "by_round": rounds}
    return out


def form_by_round(players, base, ctx, defense, weight_matchup):
    """
    "form" over the horizon: the round ahead keeps the number it already has; a later
    round moves his form (`base`) by that round's opponent at his position, with the
    defense factors from the rounds before the round ahead (team_factors) - the latest
    the data has.
    """
    from .defense_vs_position import matchup_multiplier

    out = {}
    for key, entry in players.items():
        form, club, pos = entry.get("base"), base["club_of"].get(key), base["pos_of"].get(key)
        rounds = {}
        if form is not None:
            for r, games in ctx["games"].items():
                if club not in games:
                    continue
                if r == base["round"]:
                    rounds[str(r)] = entry["fpt"]
                else:
                    factor = defense.get(games[club][0], {}).get(pos)
                    rounds[str(r)] = round(form * matchup_multiplier(factor, weight_matchup), 2)
        out[key] = {**entry, "by_round": rounds}
    return out


# ------------------------------------------------------------------ research model

def _research_predictions(base):
    """(meta, {PlayerKey: {round: (fpt, p_play)}}) from the data run's file (RESEARCH_KEY),
    read once per bucket state. See research_values for meta."""
    def build():
        meta = {"available": False, "model": None, "made_for": None, "trained_through": None,
                "made_at": None, "stale": True, "fallback": True}
        key = RESEARCH_KEY.format(season=base["season"])
        if key not in base["index"]:
            return meta, {}
        from .s3_utils import load_from_s3

        frame = load_from_s3(key)
        if frame is None or frame.empty:
            return meta, {}
        first = frame.iloc[0]

        def text(column):
            value = first.get(column)
            return str(value) if value is not None and pd.notna(value) else None

        made_for = pd.to_numeric(first.get("made_for"), errors="coerce")
        meta.update(available=True, model=text("model"), trained_through=text("trained_through"),
                    made_at=text("made_at"), made_for=int(made_for) if pd.notna(made_for) else None)
        preds = {}
        for row in frame.dropna(subset=["PlayerKey", "Round", "fpt"]).itertuples(index=False):
            p_play = getattr(row, "p_play", None)
            preds.setdefault(row.PlayerKey, {})[int(row.Round)] = (
                round(float(row.fpt), 2),
                round(float(p_play), 3) if p_play is not None and pd.notna(p_play) else None,
            )
        covered = {r for by in preds.values() for r in by}
        meta["fallback"] = base["round"] not in covered
        meta["stale"] = (meta["made_for"] != base["round"]
                         or (meta["trained_through"] or "") < (base["latest_date"] or ""))
        return meta, preds
    return _cached(base, ("research-file",), build)


def research_values(base, ctx=None):
    """
    (players, meta) for "research": each priced player's predicted FPT in the round ahead
    (or in his club's first fixture after it, when it has none then), the chance he plays
    (`p_play`) and, over a horizon (`ctx`), his prediction for each round (`by_round`).
    His `avail` and `injury` are the model's, for the badges.

    meta = {available, model, made_for, trained_through, made_at, stale, fallback}:
    `stale` - made before the latest stored game, or for another round; `fallback` - the
    file does not cover the round ahead, so everyone gets the EuroGuru model's number. A
    player the file does not have (a debut since it was made) gets the model's number,
    marked `fallback: true` - the model gives 0 to anyone yet to play, as would the
    research model.
    """
    meta, preds = _research_predictions(base)
    model = base["model"]
    stand_in = model if ctx is None else scaled_by_round(model, base, ctx)
    out = {}
    for key, info in model.items():
        by = None if meta["fallback"] else preds.get(key)
        if not by:
            out[key] = {**stand_in[key], "fallback": True}
            continue
        fpt, p_play = by.get(base["round"]) or by[min(by)]
        entry = {"fpt": fpt, "p_play": p_play, "avail": info.get("avail"), "injury": info.get("injury")}
        if ctx is not None:
            entry["by_round"] = {str(r): by[r][0] for r in ctx["rounds"] if r in by}
        out[key] = entry
    return out, meta


# -------------------------------------------------------------------------- caching

# The bucket's state and everything built from it alone, one season at a time: the
# merged frame, the round ahead, the coaches and the model's values. Each method's
# values are cached beside it, per setting and horizon - "form" has one entry per slider
# position, so only the last few are kept.
_base = {}
_values = {}
_VALUES_MAX = 48
_cache_lock = threading.Lock()


def _remember(key, value):
    with _cache_lock:
        if key not in _values and len(_values) >= _VALUES_MAX:
            _values.pop(next(iter(_values)))
        _values[key] = value


def _cached(base, name, build):
    """`build()`, kept per bucket state under `name`."""
    key = (base["stamp"],) + tuple(name)
    with _cache_lock:
        value = _values.get(key)
    if value is None:
        value = build()
        _remember(key, value)
    return value


def _base_for(season, get_df, index):
    """The shared part of every payload, rebuilt when anything in the bucket changes -
    the stats, prices, injuries, schedule, coaches, matchup rollup and research file it
    reads all live there. `get_df` is only called on a miss (the merged frame is a fresh
    copy)."""
    from .coaches import coaches_payload
    from .s3_utils import load_from_s3

    sched_key = f"schedule_{season}.csv"
    if sched_key not in index:
        raise FileNotFoundError(f"{sched_key} is not in the bucket yet")
    stamp = (season, tuple(sorted((k, str(v)) for k, v in index.items())))
    with _cache_lock:
        if _base.get("stamp") == stamp:
            return _base
    df = get_df()
    try:
        coaches = coaches_payload(season, index)
    except FileNotFoundError:
        coaches = []
    schedule = load_from_s3(sched_key)
    rnd, fixtures = next_round(df, schedule)
    played = played_games(df)
    rating = club_ratings(played)
    pool = player_pool(df)
    keyed = pool.dropna(subset=["PlayerKey"]) if not pool.empty else pool
    dates = df["GameDate"].dropna().astype(str) if "GameDate" in df.columns else pd.Series(dtype=str)
    base = {
        "stamp": stamp,
        "season": season,
        "df": df,
        "index": index,
        "round": rnd,
        "schedule": schedule,
        "played": played,
        "rating": rating,
        "win_rate": win_rates(played),
        "coach_list": coaches,
        "pool": pool,
        "club_of": dict(zip(keyed["PlayerKey"], keyed["TeamCode"])) if not keyed.empty else {},
        "pos_of": dict(zip(keyed["PlayerKey"], keyed["position"])) if not keyed.empty else {},
        "latest_date": dates.max() if len(dates) else None,
        "coaches": coach_values(coaches, played, fixtures, rating),
        "model": player_values(df, pool),
    }
    with _cache_lock:
        _base.clear()
        _base.update(base)
        _values.clear()
        return _base


def cached_expected_payload(season, get_df, index, method="model", alpha=0.85, last_x_games=5,
                            weight_matchup=None, horizon=None):
    """
    {season, round, method, players, coaches} for one method and its settings (alpha,
    last_x_games and weight_matchup only matter to "form").

    With `horizon` (1..HORIZON_MAX) the payload also has `rounds` and every player's and
    coach's `by_round`; "research" also gives `research` (research_values' meta). Without
    one, every other method's payload is exactly what it was before horizons existed.
    """
    from .defense_vs_position import DEFAULT_MATCHUP_WEIGHT, matchup_factors, team_factors

    if method not in METHODS:
        raise ValueError(f"Unknown method {method!r}")
    if horizon is not None:
        horizon = int(horizon)
        if not 1 <= horizon <= HORIZON_MAX:
            raise ValueError(f"horizon must be 1-{HORIZON_MAX}")
    if weight_matchup is None:
        weight_matchup = DEFAULT_MATCHUP_WEIGHT
    base = _base_for(season, get_df, index)
    settings = (method,) if method != "form" else (method, round(alpha, 3), int(last_x_games), round(weight_matchup, 3))

    def build():
        ctx = _horizon(base, horizon) if horizon else None
        meta = None
        if method == "model":
            players = base["model"]
        elif method == "average":
            players = _cached(base, ("average",), lambda: average_values(base["df"], base["model"], base["pool"]))
        elif method == "research":
            players, meta = research_values(base, ctx)
        else:
            factors = _cached(base, ("matchups",),
                              lambda: matchup_factors(season, base["df"], base["round"], base["index"])[1])
            players = _cached(base, settings,
                              lambda: form_values(base["df"], base["model"], factors, alpha, last_x_games,
                                                  weight_matchup))
        coaches = base["coaches"]
        if ctx is not None:
            if method in ("model", "average"):
                players = scaled_by_round(players, base, ctx)
            elif method == "form":
                defense = _cached(base, ("defense",),
                                  lambda: team_factors(season, base["df"], base["round"], base["index"])[1])
                players = form_by_round(players, base, ctx, defense, weight_matchup)
            coaches = {key: {**entry, "by_round": {str(r): ctx["coaches"][r][key]
                                                   for r in ctx["rounds"] if key in ctx["coaches"][r]}}
                       for key, entry in coaches.items()}
        return {"players": players, "coaches": coaches, "meta": meta, "rounds": ctx["rounds"] if ctx else None}

    hit = _cached(base, ("payload", settings, horizon), build)
    payload = {
        "season": season,
        "round": base["round"],
        "method": method,
        "players": hit["players"],
        "coaches": hit["coaches"],
    }
    if horizon:
        payload["rounds"] = hit["rounds"]
    if method == "research":
        payload["research"] = hit["meta"]
    return payload
