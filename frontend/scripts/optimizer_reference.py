"""
The team optimizer against its Python original, on the same pool.

  node scripts/check-optimizer.mjs --api http://localhost:8000/api --dump /tmp/pool.json
  python3 scripts/optimizer_reference.py /tmp/pool.json

Builds at 100-120 CR with the social skill's best_squad (.claude/skills/euroguru-social/
generate.py) and with the JS optimizer (src/lib/optimizer/squad.js, run through Node),
and trades the coach skill's way - best_squad once per set of up to 2 players (or the
coach) to sell - against the JS answer for 0, 1 and 2 trades. The values must match;
where best_squad's six-per-club check misses a better squad, the JS one may be higher.
Standard library only, like generate.py.
"""
import itertools
import json
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
sys.path.insert(0, str(REPO / ".claude" / "skills" / "euroguru-social"))
import generate as g  # noqa: E402

JS = """
import { bestSquads } from '%s';
const { players, coaches, owned, budget, maxTrades } = JSON.parse(process.argv[1]);
const out = bestSquads(players, coaches, { budget, owned: owned ? new Set(owned) : null, maxTrades });
console.log(JSON.stringify(out.results.map(r => r && r.value)));
""" % (HERE.parent / "src" / "lib" / "optimizer" / "squad.js").as_posix()


def js(players, coaches, budget, owned=None, max_trades=0):
    arg = json.dumps({"players": players, "coaches": coaches, "owned": owned, "budget": budget, "maxTrades": max_trades})
    run = subprocess.run(["node", "--input-type=module", "-e", JS, arg], capture_output=True, text=True, check=True)
    return json.loads(run.stdout)


def py_pool(players, owned=()):
    """generate.best_squad's shape; new players as the JS optimizer allows them by default."""
    owned = set(owned)
    return [{"key": p["key"], "name": p["name"], "pos": p["pos"], "cr": p["cr"], "value": p["value"],
             "fpt": p["value"], "out": False, "games": 99, "club": p["club"]}
            for p in players if p["key"] in owned or (p["reliable"] and not p["out"])]


def py_coaches(coaches):
    return [{"key": c["key"], "name": c["name"], "cr": c["cr"], "proj": c["value"], "club": c["club"]} for c in coaches]


def main():
    data = json.loads(Path(sys.argv[1]).read_text())
    players, coaches = data["players"], data["coaches"]
    ok = True

    print("Build, best_squad vs JS:")
    for budget in (100, 103.5, 105, 110, 115.7, 120):
        ref = g.best_squad(py_pool(players), py_coaches(coaches), budget)
        mine = js(players, coaches, budget)[0]
        same = abs(ref["objective"] - mine) < 1e-6
        ok &= same or mine > ref["objective"]
        print(f"  {budget:6.1f} CR  python {ref['objective']:.4f}  js {mine:.4f}  {'same' if same else ('JS better (cap)' if mine > ref['objective'] else 'MISMATCH')}")

    # Trades from the 100 CR squad at 105 CR, the coach skill's way.
    start = g.best_squad(py_pool(players), py_coaches(coaches), 100)
    squad = start["starters"] + [start["sixth"]] + start["bench"]
    owned_players = [p["key"] for p in squad]
    owned = owned_players + [start["coach"]["key"]]
    budget = 105
    mine = js(players, coaches, budget, owned, 2)
    print(f"Trades from the 100 CR squad at {budget} CR (sell sets of up to 2, coach included):")
    pool = py_pool(players, owned)
    by_key = {p["key"]: p for p in pool}
    all_coaches = py_coaches(coaches)
    for k in range(3):
        best = None
        for sold in itertools.chain.from_iterable(itertools.combinations(owned, r) for r in range(k + 1)):
            keep = [by_key[x] for x in owned_players if x not in sold]
            cs = all_coaches if start["coach"]["key"] in sold else [c for c in all_coaches if c["key"] == start["coach"]["key"]]
            # The sold players may not come straight back: the JS count would call that 0 trades.
            rest = [p for p in pool if p["key"] not in sold]
            try:
                r = g.best_squad(rest, cs, budget, lock=keep)
            except SystemExit:
                continue
            if r and (best is None or r["objective"] > best):
                best = r["objective"]
        same = best is not None and abs(best - mine[k]) < 1e-6
        ok &= same or (best is not None and mine[k] > best)
        print(f"  k={k}  python {best:.4f}  js {mine[k]:.4f}  {'same' if same else ('JS better (cap)' if mine[k] > best else 'MISMATCH')}")

    print("PASS" if ok else "FAIL")
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
