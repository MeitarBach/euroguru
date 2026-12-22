/**
 * A round's turns: its game days, in order. Between turns a lineup can still be
 * rearranged (only toward players yet to play), so the team optimizer lays a lineup out
 * by turn - see lineup.js turnLineup.
 *
 * Pure, so Node can run it (frontend/scripts/check-optimizer.mjs).
 */

/** A tip-off's day in Europe/Paris, where Euroleague's schedule lives: "2026-11-24". */
const parisDay = (ms) => new Date(ms).toLocaleDateString('en-CA', { timeZone: 'Europe/Paris' });

/**
 * { turnOf: Map(club -> turn), days: [{ turn, day, first }] } for `round`, from
 * lib/live/schedule.js loadSchedule's games ({ round, tipoff, homeCode, awayCode }).
 * Turn 1 is the round's first game day; `first` is that day's first tip-off (ms).
 */
export function roundTurns(games, round) {
    const mine = (games ?? []).filter(g => g.round === round && Number.isFinite(g.tipoff));
    const days = [...new Set(mine.map(g => parisDay(g.tipoff)))].sort();
    const turnOf = new Map();
    for (const g of [...mine].sort((a, b) => a.tipoff - b.tipoff)) {
        const turn = days.indexOf(parisDay(g.tipoff)) + 1;
        for (const club of [g.homeCode, g.awayCode]) {
            if (club && !turnOf.has(club)) turnOf.set(club, turn);
        }
    }
    const first = (day) => Math.min(...mine.filter(g => parisDay(g.tipoff) === day).map(g => g.tipoff));
    return { turnOf, days: days.map((day, i) => ({ turn: i + 1, day, first: first(day) })) };
}

/**
 * "Tue" for a turn, null without one. The weekday is Europe/Paris's, as the turns
 * themselves are: in the viewer's own zone two game days can fall on one date (Asia) and
 * both read "Wed".
 */
export function turnDay(turn, days) {
    const day = days?.find(d => d.turn === turn);
    return day ? new Date(day.first).toLocaleDateString(undefined, { weekday: 'short', timeZone: 'Europe/Paris' }) : null;
}
