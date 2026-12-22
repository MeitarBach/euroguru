"""Dump every season's merged game rows, schedule and price history from the bucket to
data/ (read-only on the bucket). Run with the backend venv from backend/:

    python ../research/expected_model/dump_data.py ../research/expected_model/data [--current]

--current re-dumps only this season (the archive seasons never change) - the data run's
step before the research model's predictions (predict.py). This season also gets:
  schedule_2026.csv   every fixture, played or not (the upcoming ones are predicted)
  players_2026.csv    the app's priced pool - who gets a prediction, and his club now
  meta_2026.json      the round the app plans next and the latest stored game
"""
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, ".")
import main  # noqa: E402
from utils.cr_history import cr_history_payload  # noqa: E402

CURRENT = "2026"

out = Path(sys.argv[1])
seasons = [CURRENT] if "--current" in sys.argv else ["2023", "2024", "2025", CURRENT]
for season in seasons:
    df = main.get_data(season)
    df.to_csv(out / f"games_{season}.csv", index=False)
    print(season, df.shape, sorted(df["Round"].dropna().unique())[-3:] if "Round" in df else "no Round")
    try:
        (out / f"cr_{season}.json").write_text(json.dumps(cr_history_payload(season)))
    except Exception as e:
        print("cr", season, e)
    if season != CURRENT:
        continue
    from utils.expected import next_round, player_pool
    from utils.s3_utils import BUCKET_NAME, load_from_s3

    schedule = load_from_s3(f"schedule_{season}.csv")
    schedule.to_csv(out / f"schedule_{season}.csv", index=False)
    pool = player_pool(df)
    cols = ["PlayerKey", "PlayerName", "position", "TeamCode", "CR", "InjuryStatus", "GamesPlayed"]
    pool[[c for c in cols if c in pool.columns]].dropna(subset=["PlayerKey"]).to_csv(out / f"players_{season}.csv", index=False)
    rnd, _ = next_round(df, schedule)
    meta = {
        "season": season,
        "next_round": rnd,
        "latest_game": str(df["GameDate"].dropna().astype(str).max()),
        "bucket": BUCKET_NAME,
        "dumped_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
    }
    (out / f"meta_{season}.json").write_text(json.dumps(meta, indent=1))
    print("meta", meta, "|", len(pool), "priced players,", len(schedule), "fixtures")
