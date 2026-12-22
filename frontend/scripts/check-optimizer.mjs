#!/usr/bin/env node
/**
 * Checks the team optimizer (src/lib/optimizer) - there is no test runner, so this is it.
 *
 *   node scripts/check-optimizer.mjs                 brute force + lineups + consistency
 *   node scripts/check-optimizer.mjs --api URL       also time it on the live pool (e.g. http://localhost:8000/api)
 *   node scripts/check-optimizer.mjs --dump FILE     write the live pool for optimizer_reference.py
 *
 * 1. Brute force: hundreds of seeded tiny pools (6 G, 6 F, 3 C, 3 coaches; clubs skewed so
 *    the six-per-club cap binds; random squads owned, locks, excludes, OUT and unreliable
 *    players, budgets), every possible squad and role scored, against bestSquads for
 *    k = 0..4 trades (game-time decisions skipped or not).
 * 2. Lineups: bestLineup against every legal five; turnLineup's promises.
 *    Game days: their labels name Euroleague's days wherever the viewer is.
 * 3. Consistency on the live pool: never worse with more trades; unlimited trades = Build;
 *    0 trades = the squad you have, best fielded.
 * 4. Ideas on the live pool: at least three, all legal, all different, none beating the best.
 */
import { writeFileSync } from 'node:fs';
import { bestSquads } from '../src/lib/optimizer/squad.js';
import { bestLineup, turnLineup, toLineup } from '../src/lib/optimizer/lineup.js';
import { buildIdeas, tradeIdeas, MIN_IDEAS } from '../src/lib/optimizer/ideas.js';
import { roundTurns, turnDay } from '../src/lib/optimizer/turns.js';
import { optimizerItems } from '../src/lib/optimizer/values.js';
import { SQUAD, MAX_PER_CLUB, legalFive, UNLIMITED } from '../src/lib/optimizer/rules.js';

const EPS = 1e-6;
let failures = 0;
const fail = (msg) => { failures += 1; if (failures <= 15) console.log(`  FAIL ${msg}`); };

// --------------------------------------------------------------- seeded randomness
function rng(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
const choose = (arr, k) => {
    const out = [];
    const rec = (start, acc) => {
        if (acc.length === k) { out.push(acc); return; }
        for (let i = start; i < arr.length; i++) rec(i + 1, [...acc, arr[i]]);
    };
    rec(0, []);
    return out;
};

// ------------------------------------------------------------------ brute force
/** The most a squad scores in any legal fielding: 1 captain + 5 full covering G, F and C, 4 half. */
function squadValue(players) {
    let best = -Infinity;
    for (let cap = 0; cap < 10; cap++) {
        const others = players.map((_, i) => i).filter(i => i !== cap);
        for (const full of choose(others, 5)) {
            const six = [cap, ...full].map(i => players[i]);
            if (!['G', 'F', 'C'].every(pos => six.some(p => p.pos === pos))) continue;
            const half = others.filter(i => !full.includes(i)).map(i => players[i]);
            const v = 2 * players[cap].value + full.reduce((s, i) => s + players[i].value, 0) + half.reduce((s, p) => s + p.value, 0) / 2;
            if (v > best) best = v;
        }
    }
    return best;
}

function bruteForce(players, coaches, { budget, owned, K, locks, excludes, reliableOnly, skipGtd }) {
    const limit = Math.floor(budget * 10 + 1e-9);
    const keep = (p) => locks.has(p.key) || Boolean(owned?.has(p.key));
    const ok = (p) => !excludes.has(p.key) && (keep(p) || (!p.out && !(skipGtd && p.gtd) && (!reliableOnly || p.reliable)));
    const byPos = { G: [], F: [], C: [] };
    for (const p of players) if (ok(p)) byPos[p.pos].push(p);
    const lockedCoach = coaches.find(c => locks.has(c.key) && !excludes.has(c.key));
    const coachPool = lockedCoach ? [lockedCoach] : coaches.filter(c => !excludes.has(c.key));
    const best = Array(K + 1).fill(-Infinity);
    for (const gs of choose(byPos.G, SQUAD.G)) {
        for (const fs of choose(byPos.F, SQUAD.F)) {
            for (const cs of choose(byPos.C, SQUAD.C)) {
                const squad = [...gs, ...fs, ...cs];
                if ([...locks].some(k => !k.startsWith('coach:') && !squad.some(p => p.key === k))) continue;
                const clubs = new Map();
                let capped = false;
                for (const p of squad) { const n = (clubs.get(p.club) ?? 0) + 1; clubs.set(p.club, n); if (n > MAX_PER_CLUB) capped = true; }
                if (capped) continue;
                const cost = squad.reduce((s, p) => s + p.t, 0);
                if (cost > limit) continue;
                const v = squadValue(squad);
                const newPlayers = owned ? squad.filter(p => !owned.has(p.key)).length : 0;
                for (const c of coachPool) {
                    if (cost + c.t > limit) continue;
                    const trades = owned ? newPlayers + (owned.has(c.key) ? 0 : 1) : 0;
                    for (let k = trades; k <= K; k++) best[k] = Math.max(best[k], v + c.value);
                }
            }
        }
    }
    return best;
}

function checkSquad(sq, setup, label) {
    const { budget, owned, locks, excludes } = setup;
    const count = { G: 0, F: 0, C: 0 };
    const clubs = new Map();
    for (const { item } of sq.players) {
        count[item.pos] += 1;
        clubs.set(item.club, (clubs.get(item.club) ?? 0) + 1);
        if (excludes.has(item.key)) fail(`${label}: excluded ${item.key} picked`);
    }
    if (count.G !== 4 || count.F !== 4 || count.C !== 2) fail(`${label}: squad ${JSON.stringify(count)}`);
    if (new Set(sq.players.map(p => p.item.key)).size !== 10) fail(`${label}: a player twice`);
    if ([...clubs.values()].some(n => n > MAX_PER_CLUB)) fail(`${label}: over the club cap`);
    if (sq.cost > budget + 1e-9) fail(`${label}: cost ${sq.cost} > budget ${budget}`);
    for (const k of locks) {
        if (k.startsWith('coach:') ? sq.coach.key !== k : !sq.players.some(p => p.item.key === k)) fail(`${label}: lock ${k} missing`);
    }
    if (owned) {
        const trades = sq.players.filter(p => !owned.has(p.item.key)).length + (owned.has(sq.coach.key) ? 0 : 1);
        if (trades !== sq.trades) fail(`${label}: trades says ${sq.trades}, really ${trades}`);
    }
    const roles = sq.players.reduce((m, p) => ({ ...m, [p.role]: (m[p.role] ?? 0) + 1 }), {});
    if (roles.captain !== 1 || roles.full !== 5 || roles.half !== 4) fail(`${label}: roles ${JSON.stringify(roles)}`);
    const v = sq.players.reduce((s, p) => s + p.item.value * { captain: 2, full: 1, half: 0.5 }[p.role], 0) + sq.coach.value;
    if (Math.abs(v - sq.value) > EPS) fail(`${label}: value ${sq.value} but its picks make ${v}`);
}

function tinyPool(rand) {
    // One club much more common than the rest, so the cap binds in a share of pools - as it
    // could with a dominant club - while a legal squad still exists.
    const clubs = ['AAA', 'AAA', 'AAA', 'BBB', 'BBB', 'CCC', 'DDD', 'EEE'];
    const players = [];
    let id = 1;
    for (const [pos, n] of [['G', 6], ['F', 6], ['C', 3]]) {
        for (let i = 0; i < n; i++) {
            const cr = Math.round((4 + rand() * 14) * 10) / 10;
            const value = Math.round((cr * (0.8 + rand() * 0.8) + rand() * 4) * 100) / 100;
            players.push({
                key: `id:${id++}`, pos, club: clubs[Math.floor(rand() * clubs.length)], cr, t: Math.round(cr * 10),
                value: rand() < 0.08 ? value : value, out: rand() < 0.07, gtd: rand() < 0.08, reliable: rand() > 0.12,
            });
        }
    }
    // Exact ties now and then, so tie-breaking is exercised.
    if (rand() < 0.3) { const a = players[0]; players[1] = { ...players[1], t: a.t, cr: a.cr, value: a.value }; }
    const coaches = [0, 1, 2].map(i => {
        const cr = Math.round((3 + rand() * 5) * 10) / 10;
        return { key: `coach:${i + 1}`, pos: 'HC', club: ['AAA', 'BBB', 'CCC'][i], cr, t: Math.round(cr * 10), value: Math.round((rand() * 30 - 8) * 100) / 100 };
    });
    return { players, coaches };
}

function bruteForceSuite(runs = 300) {
    console.log(`1. Brute force: ${runs} tiny pools, k = 0..4 trades`);
    let compared = 0;
    let capRepairs = 0;
    for (let seed = 1; seed <= runs; seed++) {
        const rand = rng(seed);
        const { players, coaches } = tinyPool(rand);
        const mode = seed % 3; // 0 build, 1 trades, 2 trades with locks/excludes
        let owned = null;
        if (mode) {
            const pick = (pos, n) => players.filter(p => p.pos === pos).sort(() => rand() - 0.5).slice(0, n);
            owned = new Set([...pick('G', 4), ...pick('F', 4), ...pick('C', 2)].map(p => p.key));
            owned.add(coaches[Math.floor(rand() * 3)].key);
        }
        const locks = new Set();
        const excludes = new Set();
        if (mode === 2 || (mode === 0 && rand() < 0.3)) {
            const any = players[Math.floor(rand() * players.length)];
            if (rand() < 0.5) locks.add(any.key); else excludes.add(any.key);
            if (rand() < 0.3) locks.add(coaches[Math.floor(rand() * 3)].key);
        }
        const K = mode ? 4 : 0;
        const budget = Math.round((70 + rand() * 50) * 10) / 10;
        const setup = { budget, owned, K, locks, excludes, reliableOnly: rand() < 0.5, skipGtd: rand() < 0.5 };
        const out = bestSquads(players, coaches, { ...setup, maxTrades: K });
        const truth = bruteForce(players, coaches, setup);
        for (let k = 0; k <= K; k++) {
            const got = out.results[k];
            if (truth[k] === -Infinity) {
                if (got) fail(`seed ${seed} k=${k}: brute force finds nothing, optimizer found ${got.value.toFixed(3)}`);
                continue;
            }
            if (!got) { fail(`seed ${seed} k=${k}: optimizer found nothing, brute force ${truth[k].toFixed(3)}`); continue; }
            compared += 1;
            if (Math.abs(got.value - truth[k]) > EPS) fail(`seed ${seed} k=${k}: optimizer ${got.value.toFixed(4)} vs brute force ${truth[k].toFixed(4)}`);
            checkSquad(got, setup, `seed ${seed} k=${k}`);
            if (got.trades > k) fail(`seed ${seed} k=${k}: uses ${got.trades} trades`);
        }
        if (out.approximate) fail(`seed ${seed}: cap repair ran out of searches`);
        // Did the cap bind? (the unconstrained best breaks it)
        const loose = bestSquadsNoCap(players, coaches, { ...setup, maxTrades: K });
        if (loose && out.results.some((r, k) => r && loose[k] && loose[k] > r.value + EPS)) capRepairs += 1;
    }
    console.log(`   ${compared} answers compared, the cap bound in ${capRepairs} pools`);
}

/** The best values if the cap did not exist - only to report how often it bound. */
function bestSquadsNoCap(players, coaches, setup) {
    const spread = players.map((p, i) => ({ ...p, club: `X${i}` }));
    return bestSquads(spread, coaches, setup).results.map(r => (r ? r.value : null));
}

// ---------------------------------------------------------------------- lineups
function lineupSuite(runs = 300) {
    console.log(`2. Lineups: ${runs} random squads`);
    for (let seed = 1; seed <= runs; seed++) {
        const rand = rng(1000 + seed);
        const squad = [];
        for (const [pos, n] of [['G', 4], ['F', 4], ['C', 2]]) {
            for (let i = 0; i < n; i++) squad.push({ key: `${pos}${i}`, pos, v: Math.round(rand() * 300) / 10, turn: rand() < 0.1 ? null : 1 + Math.floor(rand() * 2) });
        }
        // bestLineup against squadValue's exhaustive fielding.
        const best = bestLineup(squad);
        const truth = squadValue(squad.map(p => ({ ...p, value: p.v })));
        if (Math.abs(best.expected - truth) > EPS) fail(`lineup seed ${seed}: bestLineup ${best.expected} vs ${truth}`);
        const t = turnLineup(squad);
        const count = (five, pos) => five.filter(p => p.pos === pos).length;
        if (!legalFive(count(t.starters, 'G'), count(t.starters, 'F'), count(t.starters, 'C'))) fail(`lineup seed ${seed}: illegal five`);
        const keys = new Set([...t.starters, t.sixth, ...t.bench].map(p => p.key));
        if (keys.size !== 10) fail(`lineup seed ${seed}: not all ten placed`);
        if (!t.starters.includes(t.captain)) fail(`lineup seed ${seed}: captain not starting`);
        if (t.byTurn) {
            const first = Math.min(...squad.map(p => p.turn).filter(x => x !== null));
            const early = squad.filter(p => p.turn === first);
            // The most day-1 players a legal five can hold.
            let most = 0;
            for (const five of choose(squad, 5)) {
                if (legalFive(count(five, 'G'), count(five, 'F'), count(five, 'C'))) most = Math.max(most, five.filter(p => p.turn === first).length);
            }
            if (t.starters.filter(p => p.turn === first).length !== most) fail(`lineup seed ${seed}: not the most day-1 starters`);
            if (t.captain.turn !== first) fail(`lineup seed ${seed}: captain not on day 1`);
            const earlyBench = early.filter(p => !t.starters.includes(p));
            if (earlyBench.length && t.sixth.turn !== first) fail(`lineup seed ${seed}: a day-1 player on the bench but not sixth man`);
            if (t.expected > t.best + EPS) fail(`lineup seed ${seed}: by-turn beats the best static order`);
        }
        const l = toLineup(t, 'coach:1');
        if (l.keys.length !== 10 || l.bench.length !== 5 || l.bench[0] !== t.sixth.key || l.captain !== t.captain.key) fail(`lineup seed ${seed}: toLineup shape`);
    }
}

// ------------------------------------------------------------------- live pool
async function livePool(api) {
    const get = async (path, body) => {
        const res = await fetch(`${api}${path}`, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
        if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
        return res.json();
    };
    const [roster, coaches, expected] = await Promise.all([
        get('/stats', { season: '2026', position: 'All', min_cr: 0, max_cr: 100, last_x_games: 100 }),
        get('/coaches?season=2026'),
        get('/expected?season=2026&method=model&horizon=4'),
    ]);
    return { roster, coaches, expected };
}

function consistencySuite({ roster, coaches, expected }) {
    console.log('3. Live pool: timing and consistency');
    const items = optimizerItems({ roster, coaches, expected, target: expected.round, ahead: 3 });
    for (const budget of [100, 105, 110, 115.7, 120]) {
        const out = bestSquads(items.players, items.coaches, { budget });
        const sq = out.results[0];
        console.log(`   Build ${budget} CR: ${sq ? sq.value.toFixed(2) : 'none'} in ${out.ms.toFixed(0)} ms, cost ${sq?.cost.toFixed(1)}`);
        if (sq) checkSquad(sq, { budget, owned: null, locks: new Set(), excludes: new Set() }, `build ${budget}`);
    }
    // A plausible owned squad: the 100 CR build. Trades from it at 105.
    const start = bestSquads(items.players, items.coaches, { budget: 100 }).results[0];
    const owned = new Set([...start.players.map(p => p.item.key), start.coach.key]);
    const t = bestSquads(items.players, items.coaches, { budget: 105, owned, maxTrades: 4 });
    console.log(`   Trades k=0..4 from the 100 CR squad at 105 CR: ${t.results.map(r => r?.value.toFixed(2)).join(' / ')} in ${t.ms.toFixed(0)} ms`);
    for (let k = 1; k <= 4; k++) if (t.results[k].value < t.results[k - 1].value - EPS) fail(`trades: k=${k} worse than k=${k - 1}`);
    const keepValue = squadValue(start.players.map(p => p.item)) + start.coach.value;
    if (Math.abs(t.results[0].value - keepValue) > EPS) fail(`trades: k=0 ${t.results[0].value} is not the owned squad (${keepValue})`);
    const unlimited = bestSquads(items.players, items.coaches, { budget: 105, owned, maxTrades: UNLIMITED });
    const build = bestSquads(items.players, items.coaches, { budget: 105 });
    console.log(`   Unlimited trades ${unlimited.results[UNLIMITED].value.toFixed(2)} (${unlimited.ms.toFixed(0)} ms) vs Build ${build.results[0].value.toFixed(2)}`);
    if (Math.abs(unlimited.results[UNLIMITED].value - build.results[0].value) > EPS) fail('unlimited trades != build');
    return items;
}

// ------------------------------------------------------------------------- main
/** Tue 19:00 and Wed 18:30 in Paris are one date in Bangkok: still two days, Tue and Wed. */
function turnSuite() {
    const zone = process.env.TZ;
    const games = [
        { round: 1, tipoff: Date.UTC(2026, 11, 22, 18, 0), homeCode: 'AAA', awayCode: 'BBB' },
        { round: 1, tipoff: Date.UTC(2026, 11, 23, 16, 30), homeCode: 'CCC', awayCode: 'DDD' },
    ];
    for (const tz of ['Asia/Bangkok', 'Europe/Athens', 'America/Los_Angeles']) {
        process.env.TZ = tz;
        const { turnOf, days } = roundTurns(games, 1);
        if (turnOf.get('AAA') !== 1 || turnOf.get('CCC') !== 2) fail(`turns in ${tz}: ${JSON.stringify([...turnOf])}`);
        const want = days.map(d => new Date(`${d.day}T12:00Z`).toLocaleDateString(undefined, { weekday: 'short', timeZone: 'UTC' }));
        const got = days.map(d => turnDay(d.turn, days));
        if (got.join() !== want.join()) fail(`turn labels in ${tz}: ${got} instead of ${want}`);
    }
    if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone;
}

function ideasSuite({ players, coaches }) {
    console.log('4. Ideas');
    // By game day, half the clubs on each, so the captain fielded is often not the search's.
    const field = (sq) => {
        const f = turnLineup(sq.players.map(({ item }) => ({ key: item.key, pos: item.pos, v: item.perRound[0] ?? 0, turn: 1 + (item.club.charCodeAt(0) % 2) })));
        return { expected: f.expected, captain: f.captain.key };
    };
    const take = (steps, n) => {
        const out = [];
        for (let i = 0; i < 60 && out.length < n; i++) {
            const { value, done } = steps.next();
            if (done) break;
            if (value) out.push(value);
        }
        return out;
    };
    const check = (label, ideas, setup) => {
        if (ideas.length < MIN_IDEAS) fail(`${label}: only ${ideas.length} ideas`);
        if (new Set(ideas.map(i => i.id)).size !== ideas.length) fail(`${label}: an id twice`);
        const sets = ideas.map(i => [...i.squad.players.map(p => p.item.key), i.squad.coach.key].sort().join());
        if (new Set(sets).size !== sets.length) fail(`${label}: a squad twice`);
        for (const i of ideas) {
            // "All in this round" keeps the roles it was found with: its value is checked by ideas.js's revalue.
            if (i.id !== 'now') checkSquad(i.squad, setup, `${label} ${i.id}`);
            if (i.value > ideas[0].value + EPS && !setup.owned) fail(`${label} ${i.id}: ${i.value} beats the best ${ideas[0].value}`);
            if (setup.owned && i.squad.trades > setup.maxTrades) fail(`${label} ${i.id}: ${i.squad.trades} trades`);
        }
        const other = ideas.find(i => i.id === 'captain');
        if (other && field(other.squad).captain === field(ideas[0].squad).captain) fail(`${label}: New captain is the same captain`);
        console.log(`   ${label}: ${ideas.map(i => `${i.title} ${i.expected.toFixed(1)}${i.gain === null ? '' : ` (${i.gain.toFixed(1)}, ${i.squad.trades}t)`}`).join(' | ')}`);
    };
    const none = { locks: new Set(), excludes: new Set() };
    for (const budget of [95, 105, 120]) {
        const t = performance.now();
        const ideas = take(buildIdeas(players, coaches, { budget, field }), 7);
        check(`Build ${budget} CR (${Math.round(performance.now() - t)} ms)`, ideas, { budget, owned: null, ...none });
    }
    const optimal = bestSquads(players, coaches, { budget: 105 }).results[0];
    const poor = bestSquads(players, coaches, { budget: 85 }).results[0];
    for (const [name, sq, budget] of [['a weak squad', poor, 100], ['the best squad already', optimal, 105]]) {
        const owned = new Set([...sq.players.map(p => p.item.key), sq.coach.key]);
        for (const maxTrades of [1, 2, 4, UNLIMITED]) {
            const t = performance.now();
            const ideas = take(tradeIdeas(players, coaches, { budget, owned, maxTrades, field }), 5);
            check(`${name}, ${maxTrades} trades (${Math.round(performance.now() - t)} ms)`, ideas, { budget, owned, maxTrades, ...none });
        }
    }
}

const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
bruteForceSuite(Number(flag('--runs') ?? 300));
lineupSuite();
turnSuite();
const api = flag('--api');
if (api) {
    const pool = await livePool(api);
    const items = consistencySuite(pool);
    ideasSuite(items);
    const dump = flag('--dump');
    if (dump) {
        writeFileSync(dump, JSON.stringify({ players: items.players, coaches: items.coaches, round: pool.expected.round }));
        console.log(`   pool written to ${dump}`);
    }
}
console.log(failures ? `\n${failures} FAILURE(S)` : '\nALL CHECKS PASS');
process.exit(failures ? 1 : 0);
