"""
One row per (player, club game): what was known before tip-off, and what he then scored.

Reads data/games_<season>.csv and data/cr_<season>.json (dump_data.py), writes
data/dataset.csv. Every feature for a game uses only games dated before it.

It also writes data/upcoming.csv: the same features for every priced player's fixtures
still to come in the next UPCOMING_ROUNDS rounds (data/schedule_2026.csv,
data/players_2026.csv), labels empty - what predict.py scores for the app.

    --as-of R   the state before round R instead (2026 games from round R on dropped,
                prices from before it), every fixture of rounds R..R+3 upcoming:
                data/dataset_asof_R.csv + data/upcoming_asof_R.csv, for predict.py's
                backtest.

Target `y` is his FPT that game, 0 when he did not play. FPT is official in 2026-27 and
rebuilt for the archive seasons as PIR + 10% of |PIR| for the winners (the rule
.claude/skills/euroguru-data/verify.py checks). Regular season only.

A player is a candidate for a club game once he has played for that club this season,
until he turns up at another club.
"""
import json
import math
from collections import defaultdict
from pathlib import Path

import numpy as np
import pandas as pd

DATA = Path(__file__).parent / "data"
REGULAR = {"2024": 34, "2025": 38, "2026": 38}
HOME_EDGE, RATING_SHRINK, MARGIN_SD = 3.3, 7, 12.0
CURRENT = "2026"
# The app plans three rounds, from the one after a round that is on: four rounds ahead.
UPCOMING_ROUNDS = 4


def load_games(season):
    d = pd.read_csv(DATA / f"games_{season}.csv", low_memory=False)
    d = d[d["Round"].notna() & (d["Round"] <= REGULAR[season])].copy()
    d["Round"] = d["Round"].astype(int)
    d["GameDate"] = pd.to_datetime(d["GameDate"])
    d["min"] = pd.to_numeric(d["MinutesPlayed"], errors="coerce").fillna(0.0)
    d = d[d["min"] > 0].copy()
    d["PIR"] = pd.to_numeric(d["PIR"], errors="coerce").fillna(0.0)
    d["Points"] = pd.to_numeric(d["Points"], errors="coerce").fillna(0.0)
    # One game per (round, pairing, date); a club's games in date order.
    d["pair"] = [" ".join(sorted(t)) for t in zip(d["TeamCode"], d["Opponent"])]
    d["gid"] = d["Round"].astype(str) + "|" + d["pair"] + "|" + d["GameDate"].dt.strftime("%Y-%m-%d")
    pts = d.groupby(["gid", "TeamCode"])["Points"].sum()
    opp_pts = pd.Series([pts.get((g, o), np.nan) for g, o in zip(d["gid"], d["Opponent"])], index=d.index)
    own_pts = pd.Series([pts.get((g, t), np.nan) for g, t in zip(d["gid"], d["TeamCode"])], index=d.index)
    d["margin"] = own_pts - opp_pts
    d = d[d["margin"].notna()].copy()
    rebuilt = d["PIR"] + 0.1 * d["PIR"].abs() * (d["margin"] > 0)
    if "FPT" in d.columns:
        official = pd.to_numeric(d["FPT"], errors="coerce")
        print(f"  {season}: rebuilt FPT vs official, max abs diff {np.nanmax((rebuilt - official).abs()):.2f}, "
              f"share within 0.05: {((rebuilt - official).abs() <= 0.05).mean():.3f}")
        d["fpt"] = official.fillna(rebuilt)
    else:
        d["fpt"] = rebuilt
    for c in ["IsStarter", "Usage%"]:
        d[c] = pd.to_numeric(d[c], errors="coerce") if c in d.columns else np.nan
    d["IsHome"] = d["IsHome"].astype(str).str.lower().eq("true")
    return d


def name_key(season, cr):
    """PlayerKey -> a key that is the same player in every season ("A|ABALDE")."""
    if season != "2026":
        return {}
    return {p["playerKey"]: p["nameKey"] for p in cr.get("players", [])}


def price_series(season, cr):
    """key -> [(date, cr)] oldest first, keyed like the games' PlayerKey."""
    out = {}
    for p in cr.get("players", []):
        key = p["playerKey"] if season == "2026" else p["nameKey"]
        out[key] = sorted((pd.Timestamp(s["date"]), float(s["cr"])) for s in p["series"])
    return out


def ratings(games):
    """club -> points better than average, from [(home, away, home margin)]
    (backend/utils/expected.club_ratings)."""
    clubs = {c for h, a, _ in games for c in (h, a)}
    r = dict.fromkeys(clubs, 0.0)
    for _ in range(40):
        for club in clubs:
            tot, n = 0.0, 0
            for h, a, m in games:
                if club == h:
                    tot, n = tot + m - HOME_EDGE + r[a], n + 1
                elif club == a:
                    tot, n = tot - m + HOME_EDGE + r[h], n + 1
            r[club] = tot / (n + RATING_SHRINK)
        mean = sum(r.values()) / len(r) if r else 0.0
        r = {c: v - mean for c, v in r.items()}
    return r


def fixtures_ahead(schedule, games, start=None, n=UPCOMING_ROUNDS):
    """The fixtures to predict: every game of `n` rounds from `start` (the backtest), or -
    with no `start` - every one not stored yet, from the first round that has one (the
    app's round ahead, backend/utils/expected.next_round). [{rnd, date, home, away}]."""
    sched = schedule.assign(Round=pd.to_numeric(schedule["Round"], errors="coerce")).dropna(subset=["Round"])
    sched = sched[sched["Round"] <= REGULAR[CURRENT]]
    if start is None:
        stored = set(zip(games["Round"], games["TeamCode"]))
        sched = sched[[(int(r), h) not in stored for r, h in zip(sched["Round"], sched["HomeCode"])]]
        if sched.empty:
            return []
        start = int(sched["Round"].min())
    sched = sched[(sched["Round"] >= start) & (sched["Round"] < start + n)]
    return [{"rnd": int(g.Round), "date": pd.Timestamp(g.Date), "home": g.HomeCode, "away": g.AwayCode}
            for g in sched.itertuples(index=False)]


def build_season(season, prev, as_of=None, future=None):
    """
    rows for one season; `prev` = stable key -> last season's (avg, games, minutes).

    `as_of` (a round): only what was known before it - games and prices. `future` =
    {fixtures, clubs, players}: also return the upcoming rows - for each priced player in
    `players` with a game this season, every fixture of his club (`clubs`: his club now,
    else his last one) - labels NaN, `upcoming` = 1.
    """
    d = load_games(season)
    cr = json.loads((DATA / f"cr_{season}.json").read_text())
    stable = name_key(season, cr)
    prices = price_series(season, cr)
    if as_of is not None:
        cutoff = min(f["date"] for f in future["fixtures"]) if future and future["fixtures"] else None
        d = d[d["Round"] < as_of].copy()
        if cutoff is not None:
            prices = {k: [(dt, c) for dt, c in v if dt < cutoff] for k, v in prices.items()}
    pos_of = d.dropna(subset=["position"]).groupby("PlayerKey")["position"].first().to_dict()

    # Club games in date order, and each game's context from the games before its date.
    cg = (d.groupby(["TeamCode", "gid"]).agg(date=("GameDate", "first"), rnd=("Round", "first"), opp=("Opponent", "first"),
                                             home=("IsHome", "first"), margin=("margin", "first")).reset_index()
          .sort_values(["date", "gid"]))
    results = cg[cg["home"]][["date", "TeamCode", "opp", "margin"]].values.tolist()
    # FPT each club gave up to each position, per game, for the matchup factor.
    d["pos"] = d["PlayerKey"].map(pos_of).fillna("U")
    allowed = d.groupby(["Opponent", "gid", "pos"])["fpt"].sum().reset_index().merge(
        cg[["TeamCode", "gid", "date"]].rename(columns={"TeamCode": "Opponent"}), on=["Opponent", "gid"])

    ctx = {}
    for date in sorted(cg["date"].unique()):
        before = [(h, a, m) for dt, h, a, m in results if dt < date]
        r = ratings(before) if before else {}
        al = allowed[allowed["date"] < date]
        league = al.groupby("pos")["fpt"].mean().to_dict()
        club = al.groupby(["Opponent", "pos"])["fpt"].agg(["mean", "count"])
        ctx[date] = (r, league, club)

    # Upcoming fixtures: each club's, and every date's context from all games played so far.
    ahead = defaultdict(list)
    if future is not None:
        now = (ratings([(h, a, m) for _, h, a, m in results]), allowed.groupby("pos")["fpt"].mean().to_dict(),
               allowed.groupby(["Opponent", "pos"])["fpt"].agg(["mean", "count"]))
        for fx in sorted(future["fixtures"], key=lambda f: f["date"]):
            ctx.setdefault(fx["date"], now)
            gid = f"{fx['rnd']}|{' '.join(sorted((fx['home'], fx['away'])))}|{fx['date'].strftime('%Y-%m-%d')}"
            ahead[fx["home"]].append({"date": fx["date"], "rnd": fx["rnd"], "opp": fx["away"], "home": True, "gid": gid})
            ahead[fx["away"]].append({"date": fx["date"], "rnd": fx["rnd"], "opp": fx["home"], "home": False, "gid": gid})

    club_games = {t: g.to_dict("records") for t, g in cg.groupby("TeamCode")}
    rows = []
    upcoming = []
    for key, g in d.sort_values("GameDate").groupby("PlayerKey"):
        played = {(r.TeamCode, r.gid): r for r in g.itertuples(index=False)}
        skey = stable.get(key, key)
        pv = prev.get(skey)
        series = prices.get(key, [])
        hist = []  # every club game since his first, oldest first: dict(played, fpt, min, ...)
        # His stints: (club, first date there, date he first appears elsewhere).
        firsts = g.groupby("TeamCode")["GameDate"].min().sort_values()
        stints = [(t, s, firsts.iloc[i + 1] if i + 1 < len(firsts) else pd.Timestamp.max) for i, (t, s) in enumerate(firsts.items())]
        for team, start, end in stints:
            for game in club_games[team]:
                if game["date"] < start or game["date"] >= end:
                    continue
                me = played.get((team, game["gid"]))
                if hist:  # at least one earlier game: a row to predict
                    rows.append(features(season, key, skey, pos_of.get(key, "U"), team, game, hist, pv, series, ctx, me))
                hist.append({"played": me is not None, "fpt": me.fpt if me else 0.0, "min": me.min if me else 0.0,
                             "start": me.IsStarter if me else np.nan, "usage": getattr(me, "_asdict")().get("Usage%") if me else np.nan,
                             "date": game["date"]})
        if future is not None and key in future["players"]:
            upcoming += future_rows(season, key, skey, pos_of.get(key, "U"), future["clubs"].get(key, stints[-1][0]),
                                    stints[-1][0], hist, pv, series, ctx, ahead)
    out = pd.DataFrame(rows)
    # What this season leaves for the next: per stable key.
    agg = d.assign(skey=d["PlayerKey"].map(lambda k: stable.get(k, k))).groupby("skey").agg(
        avg=("fpt", "mean"), games=("fpt", "size"), mins=("min", "mean"))
    prev_next = {k: (v.avg, v.games, v.mins) for k, v in agg.iterrows()}
    if future is not None:
        return out, prev_next, pd.DataFrame(upcoming)
    return out, prev_next


def future_rows(season, key, skey, pos, club, last_club, hist, pv, series, ctx, ahead):
    """
    A player's rows for his club's upcoming fixtures, from his whole history.

    A move since his last game: the old club's games he has missed since are not his to
    miss, so they leave his record. Each later fixture copies the first one's rest-day and
    price-age features - read as his next game, which it will be by then; no training row
    ever had a gap of weeks.
    """
    hist = list(hist)
    if club != last_club:
        while hist and not hist[-1]["played"]:
            hist.pop()
    if not any(h["played"] for h in hist):
        return []
    out = []
    for game in ahead.get(club, []):
        row = features(season, key, skey, pos, club, game, hist, pv, series, ctx, None)
        row.update(y=np.nan, played=np.nan, y_min=np.nan, upcoming=1)
        if out:
            for c in ("days_rest", "days_since_played", "cr_age"):
                row[c] = out[0][c]
        out.append(row)
    return out


def ewm(x, alpha):
    """Exponentially weighted mean of x (oldest first), newest weighing 1."""
    w = alpha ** np.arange(len(x) - 1, -1, -1)
    return float(np.sum(w * x) / np.sum(w))


def features(season, key, skey, pos, team, game, hist, pv, series, ctx, me):
    p = [h for h in hist if h["played"]]
    f = np.array([h["fpt"] for h in p])
    m = np.array([h["min"] for h in p])
    flags = np.array([h["played"] for h in hist], dtype=float)
    last = lambda a, n: float(np.mean(a[-n:])) if len(a) else np.nan  # noqa: E731
    r, league, club = ctx[game["date"]]
    margin = r.get(team, 0.0) - r.get(game["opp"], 0.0) + (HOME_EDGE if game["home"] else -HOME_EDGE)
    win = 0.5 * (1 + math.erf(margin / (MARGIN_SD * math.sqrt(2))))
    # Opponent's defense at his position: FPT allowed there per game against the league's, shrunk by 5 games.
    try:
        a = club.loc[(game["opp"], pos)]
        dvp = (a["mean"] * a["count"] + league[pos] * 5) / (a["count"] + 5) / league[pos]
    except KeyError:
        dvp = 1.0
    known = [(dt, c) for dt, c in series if dt < game["date"]]
    streak = 0
    for h in reversed(hist):
        if h["played"] != hist[-1]["played"]:
            break
        streak += 1
    starts = np.array([h["start"] for h in p], dtype=float)
    usage = np.array([h["usage"] for h in p], dtype=float)
    row = {
        "season": int(season), "round": game["rnd"], "date": game["date"], "gid": game["gid"], "player": key, "skey": skey,
        "team": team, "opp": game["opp"], "pos": pos,
        "y": me.fpt if me is not None else 0.0, "played": int(me is not None), "y_min": me.min if me is not None else 0.0,
        # level
        "n_played": len(p), "n_club": len(hist), "avg": float(f.mean()), "avg_l3": last(f, 3), "avg_l5": last(f, 5),
        "avg_l10": last(f, 10), "ewm85": ewm(f[-10:], 0.85), "ewm60": ewm(f[-10:], 0.6), "med_l10": float(np.median(f[-10:])),
        "std": float(f.std(ddof=1)) if len(f) > 1 else np.nan, "last1": f[-1], "last2": f[-2] if len(f) > 1 else np.nan,
        "last3": f[-3] if len(f) > 2 else np.nan, "max_l10": float(f[-10:].max()), "min_l10": float(f[-10:].min()),
        # role
        "mins": float(m.mean()), "mins_l3": last(m, 3), "mins_l5": last(m, 5), "mins_last": m[-1],
        "fpm": float(f.sum() / m.sum()) if m.sum() else 0.0, "fpm_l5": float(f[-5:].sum() / m[-5:].sum()) if m[-5:].sum() else 0.0,
        "start_share": float(np.nanmean(starts)) if np.isfinite(starts).any() else np.nan,
        "start_l3": float(np.nanmean(starts[-3:])) if np.isfinite(starts[-3:]).any() else np.nan,
        "usage": float(np.nanmean(usage)) if np.isfinite(usage).any() else np.nan,
        "usage_l5": float(np.nanmean(usage[-5:])) if np.isfinite(usage[-5:]).any() else np.nan,
        # availability
        "avail": float(flags.mean()), "avail_l3": float(flags[-3:].mean()), "avail_l5": float(flags[-5:].mean()),
        "avail_l10": float(flags[-10:].mean()), "played_last": flags[-1], "streak": streak if flags[-1] else -streak,
        "days_since_played": (game["date"] - p[-1]["date"]).days, "days_rest": (game["date"] - hist[-1]["date"]).days,
        # context
        "home": int(game["home"]), "exp_margin": margin, "win_prob": win, "team_rating": r.get(team, 0.0),
        "opp_rating": r.get(game["opp"], 0.0), "dvp": dvp,
        # last season
        "prev_avg": pv[0] if pv else np.nan, "prev_games": pv[1] if pv else 0, "prev_mins": pv[2] if pv else np.nan,
        # price
        "cr": known[-1][1] if known else np.nan, "cr_age": (game["date"] - known[-1][0]).days if known else np.nan,
        "cr_delta": known[-1][1] - known[-2][1] if len(known) > 1 else 0.0, "cr_first": known[0][1] if known else np.nan,
    }
    return row


def main(as_of=None):
    schedule = pd.read_csv(DATA / f"schedule_{CURRENT}.csv")
    players = pd.read_csv(DATA / f"players_{CURRENT}.csv")
    stored = load_games(CURRENT)
    fixtures = fixtures_ahead(schedule, stored, start=as_of)
    # His club now, from the price list - a move shows there before he plays for the new
    # club. In a backtest only his last club is known.
    future = {"fixtures": fixtures, "players": set(players["PlayerKey"]),
              "clubs": {} if as_of else dict(zip(players["PlayerKey"], players["TeamCode"]))}
    prev, frames = {}, []
    upcoming = None
    for season in ["2024", "2025", CURRENT]:
        if season == CURRENT:
            rows, prev_next, upcoming = build_season(season, prev, as_of=as_of, future=future)
        else:
            rows, prev_next = build_season(season, prev)
        print(f"  {season}: {len(rows)} rows, {rows['played'].mean():.2f} played, {rows['player'].nunique()} players, "
              f"prev-season known {rows['prev_avg'].notna().mean():.2f}, priced {rows['cr'].notna().mean():.2f}")
        frames.append(rows)
        prev = prev_next
    data = pd.concat(frames, ignore_index=True)
    tag = f"_asof_{as_of}" if as_of else ""
    data.to_csv(DATA / f"dataset{tag}.csv", index=False)
    upcoming.to_csv(DATA / f"upcoming{tag}.csv", index=False)
    rounds = sorted({f["rnd"] for f in fixtures})
    print(f"dataset{tag}", data.shape, f"| upcoming{tag}", upcoming.shape, f"rounds {rounds},",
          f"{upcoming['player'].nunique() if len(upcoming) else 0} players")


if __name__ == "__main__":
    import sys
    main(int(sys.argv[sys.argv.index("--as-of") + 1]) if "--as-of" in sys.argv else None)
