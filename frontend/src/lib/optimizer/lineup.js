/**
 * Fielding a squad: who starts, who captains, who is the sixth man.
 *
 * - bestLineup: the most expected points in one go (the social skill's lineup() in
 *   generate.py).
 * - turnLineup: by turn, the way the coach skill fields StringUtils. A player who has
 *   played can only move down the lineup, so the first game day's players go on the
 *   floor (and the sixth man's slot) - their scores count in full - and later players
 *   wait on the bench, ready to come up for whoever flops. The armband starts on the best
 *   day-1 starter; the best later player is the backup - keep the armband only if the
 *   captain beats what the backup is expected to score.
 *
 * Players are { key, pos, v, turn }: `v` his expected FPT this round, `turn` his club's
 * game day (null: no game this round). Pure, so Node can run it.
 */
import { legalFive } from './rules.js';

/** Every way to choose 5 of n indexes. */
function* fives(n) {
    for (let a = 0; a < n; a++)
        for (let b = a + 1; b < n; b++)
            for (let c = b + 1; c < n; c++)
                for (let d = c + 1; d < n; d++)
                    for (let e = d + 1; e < n; e++) yield [a, b, c, d, e];
}

function legal(five) {
    let g = 0, f = 0, c = 0;
    for (const p of five) {
        if (p.pos === 'G') g += 1;
        else if (p.pos === 'F') f += 1;
        else if (p.pos === 'C') c += 1;
    }
    return legalFive(g, f, c);
}

const byValue = (a, b) => b.v - a.v;

/** Captain x2, the other starters and the sixth man x1, the rest x0.5. */
function score(starters, captain, sixth, bench) {
    return starters.reduce((s, p) => s + p.v, 0) + captain.v + (sixth?.v ?? 0) + bench.reduce((s, p) => s + p.v, 0) / 2;
}

/**
 * { starters, captain, sixth, bench, expected } - the five, armband and sixth man worth
 * the most. `bench` is the other four, best first.
 */
export function bestLineup(players) {
    let best = null;
    for (const idx of fives(players.length)) {
        const starters = idx.map(i => players[i]);
        if (!legal(starters)) continue;
        const rest = players.filter((_, i) => !idx.includes(i)).sort(byValue);
        const captain = [...starters].sort(byValue)[0];
        const expected = score(starters, captain, rest[0], rest.slice(1));
        if (!best || expected > best.expected + 1e-9) best = { starters, captain, sixth: rest[0], bench: rest.slice(1), expected };
    }
    return best;
}

/**
 * The lineup by turn (module note), with { byTurn, best, backup }: `best` is what
 * bestLineup would expect, for comparison; `backup` = { key, threshold, starts } - the
 * best player of a later turn and his expected score, the line the captain has to beat
 * to keep the armband. With every player on one game day it is bestLineup.
 */
export function turnLineup(players) {
    const best = bestLineup(players);
    const days = players.map(p => p.turn).filter(t => t !== null && t !== undefined);
    const first = days.length ? Math.min(...days) : null;
    if (first === null || days.every(t => t === first)) return best && { ...best, byTurn: false, best: best.expected, backup: null };

    const early = (p) => p.turn === first;
    let pick = null;
    let most = -1;
    for (const idx of fives(players.length)) {
        const starters = idx.map(i => players[i]);
        if (!legal(starters)) continue;
        const count = starters.filter(early).length;
        if (count < most) continue;
        const rest = players.filter((_, i) => !idx.includes(i));
        const captain = [...starters].sort((a, b) => Number(early(b)) - Number(early(a)) || b.v - a.v)[0];
        // The sixth man counts in full: a day-1 player if one is left - his score is final
        // once played - else the best of the rest.
        const sixth = [...rest].sort((a, b) => Number(early(b)) - Number(early(a)) || b.v - a.v)[0];
        const bench = rest.filter(p => p !== sixth).sort(byValue);
        const expected = score(starters, captain, sixth, bench);
        if (count > most || expected > pick.expected + 1e-9) {
            pick = { starters, captain, sixth, bench, expected };
            most = count;
        }
    }
    const later = players.filter(p => p.turn !== null && p.turn !== undefined && p.turn > first).sort(byValue)[0];
    const backup = later && pick.captain !== later
        ? { key: later.key, threshold: later.v, turn: later.turn, starts: pick.starters.includes(later) }
        : null;
    return { ...pick, byTurn: true, best: best.expected, backup };
}

/** A fielded squad as the app's lineup: { keys, bench (sixth man first), captain, coach }. */
export function toLineup(fielded, coachKey = null) {
    const bench = [fielded.sixth, ...fielded.bench].filter(Boolean).map(p => p.key);
    return {
        keys: [...fielded.starters.map(p => p.key), ...bench],
        bench,
        captain: fielded.captain.key,
        coach: coachKey,
    };
}
