/**
 * The team optimizer's search: the best squad and coach for a budget - exactly - and,
 * given the squad you have, the best one with at most 0, 1, ... K trades, all from one
 * search.
 *
 * A port of the social skill's best_squad (.claude/skills/euroguru-social/generate.py),
 * which the coach skill's trade search calls once per set of players to sell
 * (.claude/skills/euroguru-coach/coach.py). Here the trades are a dimension of the
 * search itself: every partial squad also counts the players it brings in.
 *
 * How (prices in tenths of a credit, so costs are whole numbers):
 * - A round counts the captain twice, the other four starters and the sixth man in full,
 *   the other four half. Players and roles are picked together: for each position, the
 *   best (cost, points) sets for every mix of (captain, full, half, new players); then
 *   guards and forwards are joined into best-within-every-cost tables, and so are centers
 *   and the coach; then the two halves meet under the budget.
 * - Legal: one captain and five more counted in full, with every position among those
 *   six - such six always contain a legal starting five (a formation) with the captain in
 *   it and the sixth man left over, so nothing is lost by not tracking formations.
 * - Pruning: a player beaten on price and value by as many others as his position has
 *   spots can always be swapped for one of them, so he is left out - never a player you
 *   own or locked (owning one changes what he costs in trades).
 * - The six-per-club cap: the answer is checked, and when a club breaks it the search is
 *   run again counting that club's players too, at most six (`capClubs`) - exact, and
 *   rarely needed (seven from one club is far from typical).
 *
 * Pure, with explicit .js imports, so Node can run it (frontend/scripts/check-optimizer.mjs).
 */
import { SQUAD, POSITIONS, MAX_PER_CLUB, ROLE_WEIGHT, SQUAD_SIZE } from './rules.js';

const EPS = 1e-9;
const ROLES = [['captain', 1, 0, 0], ['full', 0, 1, 0], ['half', 0, 0, 1]];
const MAX_CAP_CLUBS = 3; // clubs counted at once before giving up on the cap (never seen)

// A partial squad's state in one position: captains (0-1), full, half and new players
// (0-4 each), and how many of each capped club's players it has (one base-5 digit each).
const enc = (c, f, h, n) => ((c * 5 + f) * 5 + h) * 5 + n;
const dec = (s) => ({ n: s % 5, h: Math.floor(s / 5) % 5, f: Math.floor(s / 25) % 5, c: Math.floor(s / 125) });
const digits = (x, m) => {
    const out = [];
    for (let i = 0; i < m; i++) {
        out.push(x % 5);
        x = Math.floor(x / 5);
    }
    return out;
};

/** Cheapest first, keeping only entries worth more than every cheaper one. */
function pareto(entries) {
    entries.sort((a, b) => a.t - b.t || b.v - a.v);
    const out = [];
    let top = -Infinity;
    for (const e of entries) {
        if (e.v > top + EPS) {
            out.push(e);
            top = e.v;
        }
    }
    return out;
}

const now = () => (globalThis.performance?.now ? globalThis.performance.now() : Date.now());

/**
 * The best squads.
 *
 * players / coaches: optimizer items (values.js) - { key, pos, club, t, value, out, reliable }.
 * options:
 *   budget        credits to spend on 10 players and a coach (the official CREDITS total)
 *   owned         Set of the keys you have (players and coach) - null to build from scratch
 *   maxTrades     K: answers for 0..K trades (a coach change is one); ignored when owned is null
 *   locks         keys that must be in the squad
 *   excludes      keys that must not be
 *   reliableOnly  leave out players you don't own whose FPT swings a lot from game to game (item.reliable)
 *   skipOut       leave out players you don't own who are OUT (item.out); default true
 *   skipGtd       leave out players you don't own who are a game-time decision (item.gtd)
 *
 * Returns { results, reason, ms, approximate }: results[k] is the best squad with at most k
 * trades (null when none fits) - { value, cost, trades, players: [{item, role}], coach,
 * ins, outs, coachChange } - and `reason` says why nothing fits when results are all null.
 */
export function bestSquads(players, coaches, options = {}) {
    const started = now();
    const {
        budget, owned = null, maxTrades = 0, locks = new Set(), excludes = new Set(), reliableOnly = true, skipGtd = false, skipOut = true,
    } = options;
    const K = owned ? Math.max(0, Math.min(Number(maxTrades) || 0, SQUAD_SIZE + 1)) : 0;
    const limit = Math.floor(Number(budget) * 10 + EPS);
    const empty = (reason) => ({ results: Array(K + 1).fill(null), reason, ms: now() - started, approximate: false });
    if (!(limit > 0)) return empty('Enter a budget');

    const memo = new Map();
    const solve = (capClubs) => {
        const id = capClubs.join('|');
        if (!memo.has(id)) memo.set(id, search(players, coaches, { limit, owned, K, locks, excludes, reliableOnly, skipGtd, skipOut, capClubs }));
        return memo.get(id);
    };
    const root = solve([]);
    if (root.reason) return { ...empty(root.reason), ms: now() - started };

    // The cap, checked on each answer; a club that breaks it is counted from then on.
    let approximate = false;
    const results = root.results.map((squad, k) => {
        let clubs = [];
        let current = squad;
        while (current) {
            const club = overCap(current);
            if (!club) return current;
            if (clubs.length >= MAX_CAP_CLUBS) {
                approximate = true;
                return null;
            }
            clubs = [...clubs, club].sort();
            current = solve(clubs).results?.[k] ?? null;
        }
        return null;
    });
    // At most k trades: a later answer is never worse than an earlier one.
    for (let k = 1; k <= K; k++) {
        if (results[k - 1] && (!results[k] || results[k].value < results[k - 1].value - EPS)) results[k] = results[k - 1];
    }
    const reason = results.some(Boolean) ? null : 'Nothing fits: raise the budget or allow more trades';
    return { results, reason, ms: now() - started, approximate };
}

/** The club breaking the cap, or null. */
function overCap(squad) {
    const count = new Map();
    for (const { item } of squad.players) {
        const n = (count.get(item.club) ?? 0) + 1;
        if (n > MAX_PER_CLUB) return item.club;
        count.set(item.club, n);
    }
    return null;
}

/** One search: { results (exactly k trades, cap held only for `capClubs`), reason }. */
function search(players, coaches, { limit, owned, K, locks, excludes, reliableOnly, skipGtd, skipOut, capClubs }) {
    const isNew = (item) => (owned ? (owned.has(item.key) ? 0 : 1) : 0);
    const keep = (item) => locks.has(item.key) || Boolean(owned?.has(item.key));

    // Who may be picked: you can always keep what you own or locked; anyone new must be
    // not OUT (unless `skipOut` is off), (by default) reliable and, with `skipGtd`, not a game-time decision.
    const allowed = {};
    for (const pos of POSITIONS) allowed[pos] = [];
    for (const p of players) {
        if (!allowed[p.pos] || excludes.has(p.key) || !(p.t >= 0)) continue;
        if (!keep(p) && ((skipOut && p.out) || (skipGtd && p.gtd) || (reliableOnly && !p.reliable))) continue;
        allowed[p.pos].push({ ...p, isNew: isNew(p), forced: locks.has(p.key) });
    }
    const lockedCoach = coaches.find(c => locks.has(c.key) && !excludes.has(c.key));
    const coachPool = (lockedCoach ? [lockedCoach] : coaches.filter(c => !excludes.has(c.key) && c.t >= 0))
        .map(c => ({ ...c, isNew: isNew(c) }));
    if (!coachPool.length) return { reason: 'No coach can be picked' };
    for (const pos of POSITIONS) {
        const forced = allowed[pos].filter(p => p.forced).length;
        if (forced > SQUAD[pos]) return { reason: `Too many ${pos} locked: ${forced} for ${SQUAD[pos]} spots` };
        if (allowed[pos].length < SQUAD[pos]) return { reason: `Not enough ${pos} to pick from` };
    }

    // Pruning (see the module note). A capped club's player can only stand in for one of
    // his own club, or of a club nobody counts, without breaking its count.
    const capped = new Set(capClubs);
    const cand = {};
    for (const pos of POSITIONS) {
        const list = allowed[pos];
        cand[pos] = list.filter((p, i) => {
            if (p.forced || (owned && !p.isNew)) return true;
            let beaten = 0;
            for (let j = 0; j < list.length; j++) {
                const q = list[j];
                if (j === i || q.t > p.t || q.value < p.value - EPS) continue;
                if (capped.has(q.club) && q.club !== p.club) continue;
                if (q.t < p.t || q.value > p.value + EPS || j < i) {
                    beaten += 1;
                    if (beaten >= SQUAD[pos]) return false;
                }
            }
            return true;
        });
    }
    // Coaches: only those no cheaper coach beats, plus the one you have.
    let top = -Infinity;
    const coachCand = [...coachPool].sort((a, b) => a.t - b.t || b.value - a.value).filter(c => {
        if (owned && !c.isNew) return true;
        if (c.value > top + EPS) { top = c.value; return true; }
        return false;
    });

    // The least each position (and the coach) can cost, to trim partial squads that
    // could never be completed within the budget.
    const cheapest = {};
    for (const pos of POSITIONS) {
        const forced = cand[pos].filter(p => p.forced);
        const rest = cand[pos].filter(p => !p.forced).map(p => p.t).sort((a, b) => a - b);
        cheapest[pos] = forced.reduce((s, p) => s + p.t, 0) + rest.slice(0, SQUAD[pos] - forced.length).reduce((s, t) => s + t, 0);
    }
    const coachMin = Math.min(...coachCand.map(c => c.t));
    const total = cheapest.G + cheapest.F + cheapest.C + coachMin;
    if (total > limit) return { reason: `The cheapest legal squad costs ${(total / 10).toFixed(1)} CR` };

    const fronts = {};
    for (const pos of POSITIONS) {
        fronts[pos] = positionFronts(cand[pos], SQUAD[pos], K, limit - (total - cheapest[pos]), capClubs);
    }

    // Centers and coach: for each (captains, full, new, capped counts) the best within every cost.
    const tailLimit = limit - cheapest.G - cheapest.F;
    const tails = new Map();
    for (const st of fronts.C) {
        if (st.c + st.f < 1) continue;
        for (const e of st.entries) {
            for (const coach of coachCand) {
                const t = e.t + coach.t;
                const n = st.n + coach.isNew;
                if (t > tailLimit || n > K) continue;
                const id = `${st.c}|${st.f}|${n}|${st.x}`;
                let tail = tails.get(id);
                if (!tail) {
                    tail = { c: st.c, f: st.f, n, x: st.x, table: denseTable(tailLimit) };
                    tails.set(id, tail);
                }
                const v = e.v + coach.value;
                if (v > tail.table.v[t] + EPS) { tail.table.v[t] = v; tail.table.a[t] = e; tail.table.b[t] = coach; }
            }
        }
    }
    // Guards and forwards: the same.
    const headLimit = limit - cheapest.C - coachMin;
    const heads = new Map();
    for (const g of fronts.G) {
        if (g.c + g.f < 1) continue;
        for (const f of fronts.F) {
            if (f.c + f.f < 1) continue;
            const c = g.c + f.c;
            const full = g.f + f.f;
            const n = g.n + f.n;
            const fullC = 5 - full;
            if (c > 1 || n > K || fullC < 0 || (1 - c) + fullC < 1 || (1 - c) + fullC > SQUAD.C) continue;
            const x = g.x.map((v, i) => v + f.x[i]);
            if (x.some(v => v > MAX_PER_CLUB)) continue;
            const id = `${c}|${full}|${n}|${x}`;
            let head = heads.get(id);
            if (!head) {
                head = { c, full, n, x, table: denseTable(headLimit) };
                heads.set(id, head);
            }
            const table = head.table;
            const fs = f.entries;
            for (const eg of g.entries) {
                if (eg.t + fs[0].t > headLimit) break;
                for (const ef of fs) {
                    const t = eg.t + ef.t;
                    if (t > headLimit) break;
                    const v = eg.v + ef.v;
                    if (v > table.v[t] + EPS) { table.v[t] = v; table.a[t] = eg; table.b[t] = ef; }
                }
            }
        }
    }
    const tailsBy = new Map();
    for (const tail of tails.values()) {
        runningBest(tail.table);
        const id = `${tail.c}|${tail.f}`;
        if (!tailsBy.has(id)) tailsBy.set(id, []);
        tailsBy.get(id).push(tail);
    }
    for (const head of heads.values()) runningBest(head.table);

    // The two halves under the budget, for each number of new players.
    const exact = Array(K + 1).fill(null);
    for (const head of heads.values()) {
        const h = head.table;
        for (const tail of tailsBy.get(`${1 - head.c}|${5 - head.full}`) ?? []) {
            const k = head.n + tail.n;
            if (k > K || head.x.some((v, i) => v + tail.x[i] > MAX_PER_CLUB)) continue;
            const t = tail.table;
            for (let b = 0; b <= headLimit; b++) {
                const rest = Math.min(limit - b, tailLimit);
                if (rest < 0) break;
                const hv = h.v[b];
                const tv = t.v[rest];
                if (hv === -Infinity || tv === -Infinity) continue;
                if (!exact[k] || hv + tv > exact[k].v + EPS) exact[k] = { v: hv + tv, h, hb: h.from[b], t, tb: t.from[rest] };
            }
        }
    }
    const ownedKeys = owned ? [...owned] : [];
    return { results: exact.map(x => (x ? assemble(x, ownedKeys, owned) : null)), reason: null };
}

/**
 * Every best (cost, points) set of one position: [{ c, f, h, n, x, entries }] for each
 * complete mix, `x` the capped clubs' counts in it, `entries` cheapest first.
 */
function positionFronts(list, slots, K, limit, capClubs) {
    const m = capClubs.length;
    const M = 5 ** m;
    let front = new Map([[0, [{ t: 0, v: 0, picks: null }]]]);
    for (const p of list) {
        const club = capClubs.indexOf(p.club);
        const dx = club >= 0 ? 5 ** club : 0;
        const next = new Map();
        if (!p.forced) for (const [s, entries] of front) next.set(s, entries.slice());
        for (const [s, entries] of front) {
            const { c, f, h, n } = dec(Math.floor(s / M));
            const x = s % M;
            if (c + f + h >= slots) continue;
            const nn = n + p.isNew;
            if (nn > Math.min(K, 4)) continue;
            for (const [role, dc, df, dh] of ROLES) {
                if (c + dc > 1) continue;
                const s2 = enc(c + dc, f + df, h + dh, nn) * M + x + dx;
                const w = ROLE_WEIGHT[role];
                let bucket = next.get(s2);
                if (!bucket) { bucket = []; next.set(s2, bucket); }
                for (const e of entries) {
                    const t = e.t + p.t;
                    if (t > limit) break; // entries are cheapest first
                    bucket.push({ t, v: e.v + w * p.value, picks: { item: p, role, prev: e.picks } });
                }
            }
        }
        front = new Map();
        for (const [s, entries] of next) {
            const kept = pareto(entries);
            if (kept.length) front.set(s, kept);
        }
    }
    const out = [];
    for (const [s, entries] of front) {
        const { c, f, h, n } = dec(Math.floor(s / M));
        if (c + f + h === slots) out.push({ c, f, h, n, x: digits(s % M, m), entries });
    }
    return out;
}

function denseTable(size) {
    return { v: new Float64Array(size + 1).fill(-Infinity), a: Array(size + 1).fill(null), b: Array(size + 1).fill(null), from: null };
}

/** Best within each cost: v[b] becomes the best at cost <= b; from[b] the cost it came from. */
function runningBest(table) {
    const from = new Int32Array(table.v.length).fill(-1);
    let best = -Infinity;
    let at = -1;
    for (let b = 0; b < table.v.length; b++) {
        if (table.v[b] > best + EPS) { best = table.v[b]; at = b; }
        table.v[b] = best;
        from[b] = at;
    }
    table.from = from;
}

function picksOf(entry) {
    const out = [];
    for (let p = entry?.picks; p; p = p.prev) out.push({ item: p.item, role: p.role });
    return out;
}

function assemble(x, ownedKeys, owned) {
    const players = [...picksOf(x.h.a[x.hb]), ...picksOf(x.h.b[x.hb]), ...picksOf(x.t.a[x.tb])];
    const coach = x.t.b[x.tb];
    const keys = new Set(players.map(p => p.item.key));
    const ins = owned ? players.filter(p => !owned.has(p.item.key)).map(p => p.item) : [];
    const outs = owned ? ownedKeys.filter(k => !k.startsWith('coach:') && !keys.has(k)) : [];
    const coachChange = Boolean(owned) && !owned.has(coach.key);
    const cost = players.reduce((s, p) => s + p.item.t, 0) + coach.t;
    return {
        value: x.v,
        cost: cost / 10,
        trades: ins.length + (coachChange ? 1 : 0),
        players,
        coach,
        ins,
        outs,
        coachChange,
    };
}
