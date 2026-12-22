import { coachExpected, pct } from './optimizer/score';
import { marginText } from './live/format';

const NO_KEYS = new Set();

/**
 * teamOutlook's rows in the shape TeamCourt draws (its `expected` mode): each player's
 * counted expected FPT where the Live tab has his live points. With `past`, the rows
 * are teamRound's replay of a played round: what each scored, and the coach's result.
 * `started` holds the players whose game this round has tipped off (while it's on).
 */
export function courtGroup(outlook, lineup, past = false, started = NO_KEYS) {
    const rows = outlook.rows.filter(r => r.player).map(r => ({
        ...r,
        started: started.has(r.key),
        captain: r.role === 'captain',
        benched: r.role === 'bench' || r.role === 'sixth',
        sixth: r.role === 'sixth',
        score: r.fpt ?? 0,
        countedAvg: r.counted,
        state: past ? (r.fpt === null ? 'dnp' : 'final') : 'expected',
    }));
    const c = outlook.coach;
    const o = c?.outlook;
    const coachRow = c && c.coach ? {
        key: c.key,
        code: c.coach.TeamCode,
        player: { PlayerName: c.coach.CoachName },
        counted: past ? c.points : coachExpected(o),
        cr: c.cr,
        state: past ? 'final' : 'expected',
        note: past
            ? (c.game ? marginText(c.game.margin, true) : 'no game')
            : o?.opp ? `${o.home ? 'vs' : '@'} ${o.opp} · ${pct(o.chance)}` : 'no game',
    } : null;
    // The bench in the lineup's own order: its first is the sixth man.
    const shown = new Set(rows.map(r => r.key));
    return { rows, bench: (lineup.bench ?? []).filter(k => shown.has(k)), coachRow };
}
