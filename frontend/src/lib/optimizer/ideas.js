/**
 * Several good answers instead of one: the best squad (or trades), then others worth
 * thinking about - another captain, more stars, nobody expensive, all in on this round...
 * Each idea is a bestSquads answer to the same question with one more condition, so it is
 * the best there is of its kind.
 *
 * Both are generators, a search a step, so the screen can draw between them: a step yields
 * an idea, or null when that theme gave nothing new. They go on with fillers until nothing
 * fits; the caller stops when it has enough.
 *
 * An idea: { id, title, why, squad (a bestSquads answer), value (over the horizon),
 * expected (this round, as fielded), gain (trades: value over
 * keeping the squad, null when that does not fit the budget) }.
 *
 * Pure, with explicit .js imports, so Node can run it (frontend/scripts/check-optimizer.mjs).
 */
import { SQUAD } from './rules.js';
import { bestSquads } from './squad.js';
import { bestLineup } from './lineup.js';
import { tradeCards } from './trades.js';

export const MIN_IDEAS = 3;
const EXPENSIVE = 14; // CR: "No superstars" buys nobody above it
const STARS = 3;
const GAIN = 0.05; // less than this is no gain on the screen either

const byValue = (a, b) => b.value - a.value;
const names = (items) => {
    const n = items.map(i => i.name);
    return n.length < 2 ? n.join('') : `${n.slice(0, -1).join(', ')} and ${n[n.length - 1]}`;
};
const union = (set, keys) => new Set([...set, ...keys]);
const keysOf = (squad) => [...squad.players.map(p => p.item.key), squad.coach.key];
const buysOf = (squad) => [...squad.ins, ...(squad.coachChange ? [squad.coach] : [])];

/** The same question for the target round alone. */
const thisRoundOnly = (list) => list.map(i => ({ ...i, value: i.perRound[0] ?? 0 }));

/** A squad found on other values, back on the real ones: what it is worth over the horizon. */
function revalue(squad, byKey) {
    const players = squad.players.map(p => ({ ...p, item: byKey.get(p.item.key) }));
    const coach = byKey.get(squad.coach.key);
    const best = bestLineup(players.map(({ item }) => ({ key: item.key, pos: item.pos, v: item.value })));
    return { ...squad, players, coach, ins: squad.ins.map(p => byKey.get(p.key)), value: best.expected + coach.value };
}

/** Who a search may buy (squad.js holds the same rules), best first. */
function buyable(players, { excludes, locks, reliableOnly, skipGtd, skipOut }) {
    return players.filter(p => !(skipOut && p.out) && p.value > 0 && !excludes.has(p.key) && !locks.has(p.key)
        && !(skipGtd && p.gtd) && (!reliableOnly || p.reliable)).sort(byValue);
}

function settings(options) {
    return { locks: new Set(), excludes: new Set(), reliableOnly: true, skipGtd: false, skipOut: true, ...options };
}

/**
 * Squads from scratch. `options` are bestSquads' (no `owned`), and `field(squad)`: how the
 * squad would line up this round, by game day - { expected, captain (his key) }. Its captain
 * is the one on the screen, not always the one the search doubled.
 */
export function* buildIdeas(players, coaches, options) {
    const opts = settings(options);
    const { locks, excludes, field } = opts;
    const byKey = new Map([...players, ...coaches].map(i => [i.key, i]));
    const find = (more = {}, pool = players, staff = coaches) => bestSquads(pool, staff, { ...opts, ...more }).results[0];
    const seen = [];
    // Two players apart from every idea before it, or it is the same squad again.
    const idea = (id, title, why, squad) => {
        if (!squad) return null;
        const keys = new Set(squad.players.map(p => p.item.key));
        if (seen.some(s => [...keys].filter(k => !s.has(k)).length < 2)) return null;
        seen.push(keys);
        return { id, title, why, squad, value: squad.value, expected: field(squad).expected, gain: null };
    };

    // Over the horizon: for this round alone another idea can be expected to score more.
    const rounds = players[0]?.perRound.length ?? 0;
    const best = idea('max', 'Best overall', rounds > 1 ? `The most points over the next ${rounds} rounds` : 'The strongest squad for this round', find());
    if (!best) return;
    yield best;

    const captain = byKey.get(field(best.squad).captain);
    if (!locks.has(captain.key)) {
        const squad = find({ excludes: union(excludes, [captain.key]) });
        yield squad && idea('captain', 'New captain', `${byKey.get(field(squad).captain).name} leads, no ${captain.name}`, squad);
    }

    const stars = [];
    const spots = { ...SQUAD };
    for (const p of players) if (locks.has(p.key)) spots[p.pos] -= 1;
    for (const p of buyable(players, opts)) {
        if (stars.length === STARS) break;
        if (spots[p.pos] > 0) { stars.push(p); spots[p.pos] -= 1; }
    }
    for (let n = stars.length; n >= 2; n--) {
        const picked = stars.slice(0, n);
        const squad = find({ locks: union(locks, picked.map(p => p.key)) });
        const found = squad && idea('stars', 'Star power', `${names(picked)} together`, squad);
        yield found;
        if (squad) break;
    }

    const pricey = players.filter(p => p.cr > EXPENSIVE && !locks.has(p.key)).map(p => p.key);
    yield idea('balanced', 'No superstars', `Depth over names: nobody new above ${EXPENSIVE} CR`, find({ excludes: union(excludes, pricey) }));

    if (rounds > 1) {
        const squad = find({}, thisRoundOnly(players), thisRoundOnly(coaches));
        // Fielded by game day it can come out no better this round: then it has no point.
        if (squad && field(squad).expected > best.expected + GAIN) yield idea('now', 'All in this round', 'Forget next week: the most for this round', revalue(squad, byKey));
        else yield null;
    }

    // From here on, without the biggest names of the ideas so far.
    const gone = new Set();
    let last = best.squad;
    for (let i = 1; ; i++) {
        const drop = last.players.map(p => p.item).filter(p => !locks.has(p.key)).sort(byValue).slice(0, 2);
        if (!drop.length) return;
        for (const p of drop) gone.add(p.key);
        const squad = find({ excludes: union(excludes, gone) });
        if (!squad) return;
        const [lead, second] = squad.players.map(p => p.item).sort(byValue);
        yield idea(`fresh-${i}`, `Around ${lead.name}`, `With ${second.name}, without ${names(drop)}`, squad);
        last = squad;
    }
}

/** Trades for the squad in `options.owned`, at most `options.maxTrades`; `field` as above. */
export function* tradeIdeas(players, coaches, options) {
    const opts = settings(options);
    const { owned, maxTrades, locks, excludes, field } = opts;
    const byKey = new Map([...players, ...coaches].map(i => [i.key, i]));
    const find = (more = {}, pool = players, staff = coaches) => tradeCards(bestSquads(pool, staff, { ...opts, ...more }).results);
    const first = find();
    if (!first.recommended) return;
    const base = first.cards.find(c => c.squad.trades === 0)?.squad.value ?? null;
    const seen = new Set();
    let count = 0;
    // A plan that gains nothing is only worth showing when there is little else to show.
    const idea = (id, title, why, squad) => {
        if (!squad || (!squad.trades && id !== 'stay')) return null;
        const key = keysOf(squad).sort().join();
        const gain = base === null ? null : squad.value - base;
        if (seen.has(key) || (gain !== null && gain < GAIN && count >= MIN_IDEAS)) return null;
        seen.add(key);
        count += 1;
        return { id, title, why, squad, value: squad.value, expected: field(squad).expected, gain };
    };
    if (!maxTrades) return;

    const best = first.recommended.squad;
    yield best.trades
        ? idea('best', 'Best plan', 'The most points for the trades it takes', best)
        : idea('stay', 'Stay put', 'Your squad is already the best for this budget', best);

    const upTo = (n) => first.cards.filter(c => c.squad.trades <= n && c.squad.trades > 0).pop()?.squad;
    if (best.trades > 1) {
        const one = upTo(1);
        yield one && idea('one', 'One quick move', `Just ${buysOf(one)[0].name}, keep the rest`, one);
    }

    const buys = buysOf(best).filter(p => !locks.has(p.key));
    if (buys.length) {
        const squad = find({ excludes: union(excludes, buys.map(p => p.key)) }).recommended?.squad;
        yield squad?.trades ? idea('others', 'Different targets', `${names(buysOf(squad).sort(byValue).slice(0, 2))} instead`, squad) : null;
    }

    const sold = best.outs.map(k => byKey.get(k)).filter(p => p && !p.out).sort(byValue)[0];
    if (sold) {
        const squad = find({ locks: union(locks, [sold.key]) }).recommended?.squad;
        yield idea('keep', `Keep ${sold.name}`, 'The best plan that does not sell him', squad);
    }

    if ((players[0]?.perRound.length ?? 0) > 1) {
        const squad = find({}, thisRoundOnly(players), thisRoundOnly(coaches)).recommended?.squad;
        if (squad && field(squad).expected > field(best).expected + GAIN) yield idea('now', 'All in this round', 'Forget next week: the most for this round', revalue(squad, byKey));
        else yield null;
    }

    if (best.trades > 2) {
        const two = upTo(2);
        yield two && idea('two', 'Two smart moves', `${names(buysOf(two))} in`, two);
    }

    // Then the best players nobody has brought in yet, one at a time.
    const brought = new Set();
    for (const p of buyable(players, opts)) {
        if (owned.has(p.key) || brought.has(p.key)) continue;
        const squad = find({ locks: union(locks, [p.key]) }).recommended?.squad;
        const found = idea(`get-${p.key}`, `Go get ${p.name}`, 'The best way to fit him in', squad);
        if (found) for (const b of buysOf(found.squad)) brought.add(b.key);
        yield found;
    }
}
