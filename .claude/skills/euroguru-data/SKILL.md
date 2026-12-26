---
name: euroguru-data
description: EuroGuru's after-game-day data run, on demand. Fetches the latest EuroLeague games into the dev bucket, verifies them (against the official boxscores, the schedule and the FPT rule), refreshes the research model's predictions (My Teams' "Research model"), checks the local app shows them, then promotes dev to prod once the user says yes. Use when the user runs /euroguru-data, or asks to fetch / update / refresh the data, check the new games landed, or promote to prod.
---

# EuroGuru data run

Run the morning after a game night. Five stages: **fetch → check the data → the research
model's predictions → check the app → promote (after a yes)**. Stop at the first failure
and report it - never promote data that did not pass.

## Unattended (the scheduled run)
A scheduled task runs these stages after the games with nobody watching:
`scripts/after_games.sh` from the repo root (`backend/run_after_games.py`, which documents
its outcomes). It promotes on its own when every check passes - the user asked for that
for the scheduled task only. It waits while a game is on, stops on any FAIL, checks
everything prod does not have yet rather than only what this run fetched, and replaces the
browser part of stage 3 with `check --local-api`. When it prints `ROUNDS_SQL=<file>`, apply
that file as in stage 4b: it holds only the rows that changed.

The stages below are the run with the user there. If the scheduled run already promoted the
night's games, say so - there is nothing left to fetch.

## Environment (every command)
From `backend/`:
```bash
source venv/bin/activate
export AWS_CA_BUNDLE=$PWD/.ca-bundle.pem REQUESTS_CA_BUNDLE=$PWD/.ca-bundle.pem SSL_CERT_FILE=$PWD/.ca-bundle.pem
V=../.claude/skills/euroguru-data/verify.py
```
The CA bundle is needed on the work network (Cloudflare WARP); if `.ca-bundle.pem` is
missing, `./run_euroguru.sh` builds it. `backend/.env` must point `BUCKET_NAME` at the dev
bucket - `run_dev_fetch.py` refuses to write to prod anyway.

## 1. Fetch
```bash
python $V snapshot          # remember what dev holds now
python run_dev_fetch.py     # ~1 minute; writes to the dev bucket
```
Reading the fetch output:
- `Error for gameCode=N: Expecting value` for ~5 games in a row, then "Reached 5
  consecutive failures" - **normal**: those games are not played yet.
- `Error updating …` / `Error fetching …` in a section - a **real failure**. Stop, show it.

## 2. Check the data
```bash
python $V check
```
A PASS/WARN/FAIL table:
- **stats/fantasy rows** - no file shrank;
- **boxscore N** - every new game, player by player, equals the official boxscore;
- **schedule** - every played game is stored (WARN = played but not fetched yet, e.g. a
  game that finished after the fetch; re-run later);
- **FPT round N** - FPT = PIR for losers, PIR + 10% of |PIR| for winners, and as many
  teams have the bonus as games were played;
- **dvp** - the Matchups rollup (`defense_vs_position_<season>.csv`) was rebuilt: it covers
  every stored round, and every game has both sides (a FAIL means a broken opponent join);
- **coaches** - the CR fetch wrote `coaches_<season>.csv`: one head coach per club, each
  mapped to a Euroleague code (the Live tab scores a coach on that club's margin);
- **app loads** - `promote.py`'s own check that every season loads.

Any FAIL → stop, explain, do not promote. Note `TOP_SCORER` / `TOP_ROUND` and the top 5.

## 2b. Research model predictions
My Teams' "Research model" (Expected by, and the team optimizer) is the blend of 8
machine-learned models that predicted best in `research/expected_model/REPORT.md`. It
needs libraries the API does not carry, so it is trained here, on the fresh data, and
its predictions for every priced player's next 4 rounds of fixtures go to the bucket as
`expected_research_<season>.csv` (`backend/utils/expected.py` serves them). From
`backend/`, with the environment, after stage 2 passes:
```bash
R=../research/expected_model
python $R/dump_data.py $R/data --current      # this season's games, prices, schedule, priced pool (~5 s)
$R/run.sh build_dataset.py                     # features, and the upcoming fixtures' rows (~5 s)
$R/run.sh predict.py                           # fits the 8 models, scores the fixtures (~30 s)
python run_dev_fetch.py --research $R/data/expected_research_2026.csv   # to dev, after its own checks
python $V research                             # must PASS
```
- `predict.py` refuses to write a file that is not for the round ahead, from every stored
  game, covering at least 95% of the priced players who have played; `--research`
  refuses one that doesn't match what dev holds now.
- Any FAIL → stop and report. Promote without the new file only on an explicit yes: the
  app then shows the research numbers as made before the latest games.
- `$R/run.sh build_dataset.py --as-of N` then `$R/run.sh predict.py --as-of N` is the
  backtest (nothing written): the predictions from before round N against what happened,
  beside the EuroGuru model, Your formula and the season average.

## 3. Check the app
1. Start the servers as background tasks unless ports 8000/5173 already listen
   (`lsof -iTCP:8000 -iTCP:5173 -sTCP:LISTEN`):
   - backend: `uvicorn main:app --reload --port 8000` (from `backend/`, with the environment);
   - frontend: `npm run dev` (from `frontend/`).
2. `python $V check --local-api` - the local API must serve `TOP_ROUND` for `TOP_SCORER`.
3. In Claude in Chrome (new tab): open http://localhost:5173, find `TOP_SCORER` (Players
   search) and open their page. Confirm the game log shows round `TOP_ROUND` with the same
   FPT as the check printed. Then open the **Matchups** tab: it should show the current
   round, and the round's played games as Final with actual numbers. Then **My Teams** →
   Expected by → Research model: no "out of date" note under it, and **Optimize** → Build at
   105 CR returns a full squad. Take a screenshot; give the user the URL to look themselves.
4. Stop the servers after promoting unless the user wants to keep browsing (background
   tasks die after 2 hours anyway).

## 4. Promote - only after the user says yes
```bash
python promote.py --plan    # its checks + the files it would copy
```
Show the file list - it should include `expected_research_<season>.csv` - and ask:
**"Promote these N files to prod?"** Wait for an explicit yes
in chat (a yes from an earlier run does not count). Then:
```bash
python promote.py --yes
```
- `BLOCKED` (dev smaller than prod) or failed checks: stop and explain. Never add
  `--allow-shrink` or `--skip-checks` unless the user asks for it.
- "prod is already up to date" is a fine outcome - nothing to copy.

## 4b. Round locks and fixtures (after a promote)
Teams' lineups lock per round in Supabase (`public.rounds`, see
`supabase/migrations/*_teams_and_leagues.sql`), and during a round a player whose game
has started can only move down a lineup - which needs each game's tip-off and clubs
(`public.fixtures`, see `*_watch_rooms.sql`) and each player's club
(`public.player_clubs`, see `*_round_subs.sql`). After a
promote, refresh all three - a postponed game or a transfer moves them:
```bash
python -m utils.rounds 2026 > /tmp/rounds.sql   # from backend/, with the environment
```
Apply the three printed upserts with the Supabase MCP `execute_sql` (project
`iijewijzcnjjjlasupho`). They insert new rounds, games and players and move changed ones;
nothing else.

## 5. Confirm prod and wrap up
`GET https://euroguru-api.vercel.app/api/player?name=<TOP_SCORER>&season=2026` must list
`TOP_ROUND` (retry once after a minute if not), and
`GET https://euroguru-api.vercel.app/api/expected?season=2026&method=research&horizon=4` must
show `research.stale == false` for the new round. Then a short summary: games added, rounds,
anything WARN, prod updated yes/no - and suggest `/euroguru-social` for the night's posts
(the first 3 of the top 5 above are what its game-night card shows).
