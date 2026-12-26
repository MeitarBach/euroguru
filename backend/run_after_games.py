"""
The after-game data run with nobody watching: when games have finished that prod does not
have yet, fetch them into dev, check them, refresh the research model, and promote.

The same stages, scripts and checks as the /euroguru-data skill, with the decisions a
person makes there written down. Anything that is not clean stops before the promote.

    python run_after_games.py              # the whole run, promote included
    python run_after_games.py --dry-run    # everything up to the promote
    python run_after_games.py --rehearse   # a dry run on the latest finished games, as if
                                           # prod did not have them: tests a new setup

Run it as often as you like (scripts/after_games.sh, on a schedule through game nights):
it compares prod with the official schedule, so a run with nothing to do ends in seconds,
and one that was held or failed is picked up by the next. The last line says how it ended:

    AFTER_GAMES=NOTHING    prod has every finished game
    AFTER_GAMES=WAITING    a game is still on; it runs once that one is over
    AFTER_GAMES=HOLD       a source has not caught up with the games yet; the next run retries
    AFTER_GAMES=READY      --dry-run and --rehearse only: passed, would have promoted
    AFTER_GAMES=PROMOTED   prod is updated
    AFTER_GAMES=FAILED     a step or check failed; the reason is printed above
    AFTER_GAMES=UNCONFIRMED   promoted, but the live API did not show it, or the SQL failed

NOTHING, WAITING, HOLD, READY and PROMOTED exit 0; the rest exit 1.
"""

import contextlib
import io
import os
import re
import subprocess
import sys
import tempfile
import time
import urllib.parse
from datetime import datetime, timedelta, timezone

import pandas as pd
import requests

from run_dev_fetch import CURRENT_SEASON, _refuse_to_write_to_prod, run_fetch
from utils.data_fetchers import fetch_schedule
from utils.data_processing import DUNKEST_TEAM_CODES
from utils.rounds import _tipoffs
from utils.s3_utils import load_from_s3

SEASON = CURRENT_SEASON
BACKEND = os.path.dirname(os.path.abspath(__file__))
RESEARCH = os.path.join(BACKEND, "..", "research", "expected_model")
VERIFY = os.path.join(BACKEND, "..", ".claude", "skills", "euroguru-data", "verify.py")
PROD_BUCKET = os.environ.get("PROD_BUCKET_NAME", "euroguru-prod")
PROD_API = "https://euroguru-api.vercel.app/api"
SQL_FILE = os.path.join(tempfile.gettempdir(), "euroguru-rounds.sql")

# A game not marked played this long after its tip-off was postponed, not still on.
GAME_LENGTH = timedelta(hours=4)

# What the fetch prints when a section fails; it carries on and still exits 0.
FETCH_ERROR = re.compile(r"^(Error |Failed to |Unexpected error|Timeout for|No stats found)")


class Stop(Exception):
    """Ends the run with this outcome."""

    def __init__(self, outcome, reason):
        super().__init__(reason)
        self.outcome, self.reason = outcome, reason


def quiet_load(name, bucket=None):
    with contextlib.redirect_stdout(io.StringIO()):
        return load_from_s3(name, bucket) if bucket else load_from_s3(name)


# -------------------------------------------------------------------------- is it time


def find_games(schedule, stored, now):
    """(finished games prod does not have, games on right now), both schedule rows."""
    waiting = schedule[schedule["Played"] & ~schedule["GameCode"].isin(stored)]
    timed = _tipoffs(schedule[~schedule["Played"]])
    live = timed[(timed["tipoff"] <= now) & (now < timed["tipoff"] + GAME_LENGTH)]
    return waiting, live


def games_text(games):
    return ", ".join(f"{g.HomeCode}-{g.AwayCode} (game {g.GameCode}, round {int(g.Round)})"
                     for g in games.itertuples())


# ------------------------------------------------------------------------- the stages


def fetch(waiting):
    """run_dev_fetch for exactly these games. Its sections catch their own errors, so what
    it prints is read back for them."""
    out = io.StringIO()

    class Tee(io.TextIOBase):
        def write(self, text):
            out.write(text)
            return sys.__stdout__.write(text)

        def flush(self):
            sys.__stdout__.flush()

    with contextlib.redirect_stdout(Tee()):
        code = run_fetch(game_codes=[int(g) for g in waiting["GameCode"]], from_round=int(waiting["Round"].min()))
    errors = [line for line in out.getvalue().splitlines() if FETCH_ERROR.match(line.strip())]
    if code or errors:
        raise Stop("FAILED", "the fetch reported errors:\n  " + "\n  ".join(errors or [f"exit code {code}"]))


def missing_from_dev(waiting, stats, fantasy):
    """What dev still lacks for these games: a boxscore, or a club's fantasy scores."""
    stored = set(pd.to_numeric(stats["GameCode"], errors="coerce").dropna().astype(int)) if not stats.empty else set()
    scored = set()
    if not fantasy.empty:
        clubs = fantasy["Team"].astype(str).str.strip().str.upper().map(DUNKEST_TEAM_CODES)
        scored = set(zip(fantasy["GameCode"].astype(int), clubs))
    missing = []
    for g in waiting.itertuples():
        if int(g.GameCode) not in stored:
            missing.append(f"no boxscore for game {g.GameCode} ({g.HomeCode}-{g.AwayCode})")
        missing += [f"no round {int(g.Round)} fantasy scores for {club}"
                    for club in (g.HomeCode, g.AwayCode) if (int(g.Round), club) not in scored]
    return missing


def run(*cmd, env=None):
    """One step as its own process, its output shown and returned. A failure ends the run."""
    print(f"\n$ {' '.join(os.path.relpath(c, BACKEND) if os.path.isabs(c) else c for c in cmd)}", flush=True)
    done = subprocess.run(cmd, cwd=BACKEND, env={**os.environ, **(env or {})}, text=True,
                          stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    print(done.stdout, flush=True)
    if done.returncode:
        raise Stop("FAILED", f"{os.path.basename(cmd[-1] if len(cmd) == 1 else cmd[1])} failed (output above)")
    return done.stdout


@contextlib.contextmanager
def local_api():
    """The API serving dev on :8000, for verify.py's --local-api."""
    server = subprocess.Popen([sys.executable, "-m", "uvicorn", "main:app", "--port", "8000"],
                              cwd=BACKEND, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        for _ in range(60):
            if server.poll() is not None:
                raise Stop("FAILED", "the local API did not start (is something else on port 8000?)")
            with contextlib.suppress(requests.RequestException):
                requests.get("http://127.0.0.1:8000/docs", timeout=2)
                break
            time.sleep(1)
        yield
    finally:
        server.terminate()
        server.wait(timeout=20)


def check_data():
    """verify.py's table. Returns {TOP_SCORER, TOP_ROUND}."""
    with local_api():
        out = run(sys.executable, VERIFY, "check", "--local-api")
    # The win bonus is what says the fantasy site has settled a game. A person can judge
    # that WARN; here it means come back later.
    unsettled = [line.strip() for line in out.splitlines() if re.match(r"\s*WARN\s+FPT round", line)]
    if unsettled:
        raise Stop("HOLD", "the fantasy site has not settled every game: " + "; ".join(unsettled))
    return dict(re.findall(r"^(TOP_SCORER|TOP_ROUND)=(.+)$", out, re.M))


def research():
    run("bash", os.path.join(BACKEND, "..", "scripts", "after_games.sh"), "--research-env")
    data = os.path.join(RESEARCH, "data")
    os.makedirs(data, exist_ok=True)
    archive = all(os.path.exists(os.path.join(data, f"games_{s}.csv")) for s in ("2023", "2024", "2025"))
    run(sys.executable, os.path.join(RESEARCH, "dump_data.py"), data, *(["--current"] if archive else []))
    run(os.path.join(RESEARCH, "run.sh"), "build_dataset.py")
    run(os.path.join(RESEARCH, "run.sh"), "predict.py")
    run(sys.executable, "run_dev_fetch.py", "--research", os.path.join(data, f"expected_research_{SEASON}.csv"))
    run(sys.executable, VERIFY, "research")


# -------------------------------------------------------------------- Supabase's rounds


def rounds_sql(bucket=None):
    """utils.rounds' upserts, made from this bucket's files."""
    done = subprocess.run([sys.executable, "-m", "utils.rounds", SEASON], cwd=BACKEND, text=True, capture_output=True,
                          env={**os.environ, **({"BUCKET_NAME": bucket} if bucket else {})})
    if done.returncode:
        raise RuntimeError(done.stderr.strip().splitlines()[-1] if done.stderr.strip() else "utils.rounds failed")
    return done.stdout


def changed_sql(before, after):
    """`after`, keeping only the rows `before` does not have. Every row is a line of its
    own ("  (…)"), and a statement with none left goes."""
    def rows(text):
        return [line.rstrip(",") for line in text.splitlines() if line.startswith("  (")]

    old, statements = set(rows(before)), []
    for statement in after.strip().split("\n\n"):
        lines = statement.splitlines()
        new = [r for r in rows(statement) if r not in old]
        if new:
            head = lines[0]
            tail = lines[max(i for i, line in enumerate(lines) if line.startswith("  (")) + 1:]
            statements.append("\n".join([head, ",\n".join(new), *tail]))
    return "\n\n".join(statements)


# ------------------------------------------------------------------------------- prod


def confirm_prod(top, attempts=8, wait=60):
    """The live API serves the new round and fresh predictions. It caches for 5 minutes,
    so this gives it a few tries. Returns what is still wrong, or None."""
    problem = None
    for attempt in range(attempts):
        if attempt:
            time.sleep(wait)
        try:
            player = requests.get(f"{PROD_API}/player", timeout=30,
                                  params={"name": top["TOP_SCORER"], "season": SEASON})
            player.raise_for_status()
            expected = requests.get(f"{PROD_API}/expected", timeout=30,
                                    params={"season": SEASON, "method": "research", "horizon": 4})
            expected.raise_for_status()
            rounds = [g.get("Round") for g in player.json().get("games", [])]
            if int(top["TOP_ROUND"]) not in rounds:
                problem = f"{top['TOP_SCORER']} has no round {top['TOP_ROUND']} on the live API"
            elif (expected.json().get("research") or {}).get("stale") is not False:
                problem = "the live API still calls the research predictions out of date"
            else:
                return None
        except (requests.RequestException, ValueError) as e:
            problem = f"the live API did not answer properly: {e}"
    return problem


# -------------------------------------------------------------------------------- main


def after_games(dry_run=False, rehearse=False):
    schedule = fetch_schedule(SEASON)
    prod_stats = quiet_load(f"player_stats_{SEASON}.csv", PROD_BUCKET)
    if prod_stats.empty:
        # load_from_s3 answers a refused or failed read with an empty frame.
        raise Stop("FAILED", f"could not read player_stats_{SEASON}.csv from {PROD_BUCKET}")
    stored = set(prod_stats["GameCode"].astype(int))
    snapshot = ["snapshot", "--prod"]
    if rehearse:
        dry_run = True
        played = schedule[schedule["Played"]]
        latest = played.loc[played["Date"] == played["Date"].max(), "GameCode"].astype(int).tolist()
        stored -= set(latest)
        snapshot += ["--without", ",".join(map(str, latest))]
    waiting, live = find_games(schedule, stored, datetime.now(timezone.utc))
    if waiting.empty:
        raise Stop("NOTHING", "prod has every finished game")
    print(f"Finished and not in prod: {games_text(waiting)}")
    if not live.empty:
        raise Stop("WAITING", f"still on: {games_text(live)}")

    run(sys.executable, VERIFY, *snapshot)
    fetch(waiting)
    missing = missing_from_dev(waiting, quiet_load(f"player_stats_{SEASON}.csv"),
                               quiet_load(f"player_stats_fantasy_{SEASON}.csv"))
    if missing:
        raise Stop("HOLD", "; ".join(missing))
    top = check_data()
    research()
    if dry_run:
        run(sys.executable, "promote.py", "--plan")
        raise Stop("READY", f"passed, not promoted (a dry run): {games_text(waiting)}")

    before = rounds_sql(PROD_BUCKET)
    run(sys.executable, "promote.py", "--yes")

    # From here prod is changed: whatever goes wrong is reported as that, not as a failure.
    problems = []
    try:
        sql = changed_sql(before, rounds_sql())
        with open(SQL_FILE, "w") as f:
            f.write(sql)
        print(f"ROUNDS_SQL={SQL_FILE if sql else 'none'}")
    except Exception as e:
        problems.append(f"the Supabase rounds and fixtures upserts were not made: {e}")
    problem = confirm_prod(top)
    if problem:
        problems.append(problem)
    if problems:
        raise Stop("UNCONFIRMED", "; ".join(problems))
    raise Stop("PROMOTED", games_text(waiting))


def main():
    _refuse_to_write_to_prod()
    try:
        after_games(dry_run="--dry-run" in sys.argv, rehearse="--rehearse" in sys.argv)
    except Stop as stop:
        outcome, reason = stop.outcome, stop.reason
    except Exception as e:
        outcome, reason = "FAILED", f"{type(e).__name__}: {e}"
    print(f"\n{reason}\nAFTER_GAMES={outcome}")
    return 1 if outcome in ("FAILED", "UNCONFIRMED") else 0


if __name__ == "__main__":
    sys.exit(main())
