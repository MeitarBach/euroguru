"""
The research model for the app: every priced player's FPT in each of his club's upcoming
fixtures, from the blend of 8 models that predicted best in the walk-forward test
(REPORT.md, blend_all_ml). My Teams serves it as "Research model"
(backend/utils/expected.py, RESEARCH_KEY).

    ./run.sh predict.py              data/dataset.csv + data/upcoming.csv -> data/expected_research_2026.csv
    ./run.sh predict.py --as-of R    the backtest: data/dataset_asof_R.csv + upcoming_asof_R.csv
                                     (build_dataset.py --as-of R), scored on what then happened;
                                     writes nothing

build_dataset.py makes the inputs, from dump_data.py's data. Each model is fitted once on
every labeled row - all seasons, this one so far - as the walk-forward refits were, and
the blend is their plain mean. `p_play` is the trees' chance he plays.
"""
import json
import sys
import time
from datetime import datetime, timezone

import numpy as np
import pandas as pd

import evaluate as ev
from report import BLENDS

DATA = ev.DATA
CURRENT = "2026"
MODEL = "blend_all_ml"
OUT = DATA / f"expected_research_{CURRENT}.csv"


def fitted(dataset, upcoming):
    """(training rows, upcoming rows with each model's prediction, `fpt` - the blend -
    `p_play`, and the app's other methods for comparison)."""
    d = ev.prepare(pd.concat([dataset.assign(upcoming=0), upcoming.assign(upcoming=1)], ignore_index=True))
    tr, te = d[d["upcoming"] == 0], d[d["upcoming"] == 1].copy()
    F = ev.feats(price=True)
    models = {
        "ridge": ev.m_ridge, "hurdle_linear": ev.m_hurdle_linear, "hurdle_lgb": ev.m_hurdle_lgb, "lgb": ev.m_lgb,
        "minutes": ev.m_minutes, "mlp": ev.m_mlp, "gru": ev.make_gru(d, ev.sequences(d)), "rf": ev.m_rf,
    }
    assert sorted(models) == sorted(BLENDS[MODEL]), "the blend's models changed in report.py"
    for name in BLENDS[MODEL]:
        started = time.time()
        te[name] = models[name](tr, te, F)
        print(f"  {name:14s} {time.time() - started:5.1f}s", flush=True)
    te["fpt"] = te[BLENDS[MODEL]].mean(axis=1)
    te["p_play"] = ev.p_play_lgb(tr, te, F)
    te["m_current"], te["m_form"], te["m_avg"] = ev.m_current(tr, te, F), ev.m_form(tr, te, F), ev.m_avg(tr, te, F)
    return tr, te


def write(tr, te):
    players = pd.read_csv(DATA / f"players_{CURRENT}.csv")
    meta = json.loads((DATA / f"meta_{CURRENT}.json").read_text())
    trained_through = tr.loc[tr["season"] == int(CURRENT), "date"].max().strftime("%Y-%m-%d")
    out = pd.DataFrame({
        "PlayerKey": te["player"].values,
        "PlayerName": te["player"].map(dict(zip(players["PlayerKey"], players["PlayerName"]))).values,
        "Round": te["round"].astype(int).values,
        "GameDate": te["date"].dt.strftime("%Y-%m-%d").values,
        "Team": te["team"].values, "Opp": te["opp"].values, "Home": te["home"].astype(int).values,
        "fpt": te["fpt"].round(2).values, "p_play": te["p_play"].round(3).values,
        **{name: te[name].round(2).values for name in BLENDS[MODEL]},
    })
    out["model"] = MODEL
    out["made_for"] = meta["next_round"]
    out["trained_through"] = trained_through
    out["made_at"] = datetime.now(timezone.utc).isoformat(timespec="seconds")

    # The file the app trusts: checked before it is written.
    problems = []
    bad = out[~out["PlayerKey"].astype(str).str.fullmatch(r"id:\d+") | ~out["PlayerKey"].isin(players["PlayerKey"])]
    if len(bad):
        problems.append(f"{len(bad)} rows with a key outside the priced pool")
    if out["fpt"].isna().any() or not out["fpt"].between(-5, 60).all():
        problems.append(f"fpt out of range or missing: {out['fpt'].describe().to_dict()}")
    if trained_through != meta["latest_game"]:
        problems.append(f"trained through {trained_through} but the latest stored game is {meta['latest_game']}")
    if meta["next_round"] not in set(out["Round"]):
        problems.append(f"no predictions for the round ahead ({meta['next_round']})")
    played = players[pd.to_numeric(players["GamesPlayed"], errors="coerce").fillna(0) >= 1]
    coverage = played["PlayerKey"].isin(out["PlayerKey"]).mean()
    if coverage < 0.95:
        problems.append(f"only {coverage:.0%} of the priced players who have played have a prediction")
    if problems:
        print("NOT WRITTEN:\n  " + "\n  ".join(problems))
        sys.exit(1)

    out.sort_values(["Round", "fpt"], ascending=[True, False]).to_csv(OUT, index=False)
    print(f"-> {OUT.relative_to(DATA.parent)}: {len(out)} rows, rounds {sorted(int(r) for r in out["Round"].unique())}, "
          f"{out['PlayerKey'].nunique()} players ({coverage:.0%} of those who have played), "
          f"made for round {meta['next_round']}, games through {trained_through}")
    top = out[out["Round"] == meta["next_round"]].nlargest(10, "fpt")
    print(f"Top 10, round {meta['next_round']}:")
    for r in top.itertuples(index=False):
        print(f"  {r.PlayerName:22s} {r.Team} {'vs' if r.Home else '@'} {r.Opp}  {r.fpt:5.1f}  (plays {r.p_play:.0%})")


def backtest(as_of, te):
    """The predictions against what happened, per round ahead, beside the app's other methods
    - scored as REPORT.md does, on players who played one of their club's last 10 games."""
    full = pd.read_csv(DATA / "dataset.csv", parse_dates=["date"]).set_index(["player", "gid"])[["y"]]
    rows = te.join(full.rename(columns={"y": "actual"}), on=["player", "gid"])
    rows = rows[rows["actual"].notna() & (rows["avail_l10"] > 0)]
    print(f"Backtest from before round {as_of} - RMSE on what happened:")
    for r, g in rows.groupby("round"):
        rmse = {c: float(np.sqrt(np.mean((g[c] - g["actual"]) ** 2))) for c in ("fpt", "m_current", "m_form", "m_avg")}
        print(f"  round {r} (+{r - as_of}): {len(g):4d} rows   research {rmse['fpt']:.2f}   EuroGuru model {rmse['m_current']:.2f}"
              f"   your formula {rmse['m_form']:.2f}   season average {rmse['m_avg']:.2f}")
    path = DATA / "preds_T26.csv"
    if path.exists():
        wf = pd.read_csv(path)
        wf["walk_forward"] = wf[BLENDS[MODEL]].mean(axis=1)
        same = te[te["round"] == as_of].merge(wf[["player", "gid", "walk_forward"]], on=["player", "gid"])
        if len(same):
            print(f"Round {as_of} against the walk-forward blend (preds_T26.csv): {len(same)} rows, "
                  f"correlation {np.corrcoef(same['fpt'], same['walk_forward'])[0, 1]:.4f}, "
                  f"largest difference {np.abs(same['fpt'] - same['walk_forward']).max():.2f}")


def main():
    as_of = int(sys.argv[sys.argv.index("--as-of") + 1]) if "--as-of" in sys.argv else None
    tag = f"_asof_{as_of}" if as_of else ""
    dataset = pd.read_csv(DATA / f"dataset{tag}.csv", parse_dates=["date"])
    upcoming = pd.read_csv(DATA / f"upcoming{tag}.csv", parse_dates=["date"])
    started = time.time()
    print(f"Fitting the {len(BLENDS[MODEL])} models of {MODEL} on {len(dataset)} rows, predicting {len(upcoming)}:")
    tr, te = fitted(dataset, upcoming)
    print(f"done in {time.time() - started:.0f}s")
    if as_of:
        backtest(as_of, te)
    else:
        write(tr, te)


if __name__ == "__main__":
    main()
