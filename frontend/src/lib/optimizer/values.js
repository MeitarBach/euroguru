/**
 * What the team optimizer optimizes on: every priced player and coach as an item, with
 * his price and his expected score in each round it looks at, from /api/expected with
 * a horizon (backend/utils/expected.py) - whichever "Expected by" method My Teams uses.
 *
 * Pure, with explicit .js imports, so Node can run it (frontend/scripts/check-optimizer.mjs).
 */
import { HORIZON_W, isOut, isGtd, minGames, MAX_VARIATION, tenths } from './rules.js';
import { euroleagueCode } from '../live/teams.js';

/** A roster row's club as the schedule spells it. */
export const clubOf = (row) => euroleagueCode(row) ?? (row?.Team || null);

/**
 * The rounds the optimizer weighs and how much: the target round in full, then up to
 * `ahead - 1` more at HORIZON_W. Only rounds the payload has numbers for count - near the
 * season's end there are fewer.
 */
export function horizonOf(expected, target, ahead) {
    const rounds = (expected.rounds?.length ? expected.rounds : [expected.round]).filter(r => r !== null && r >= target);
    return rounds.slice(0, ahead).map((round, i) => ({ round, weight: HORIZON_W[i] ?? 0 }));
}

/** A player's or coach's number in `round`: its own when the payload has it, else the round ahead's. */
function inRound(entry, round, expected, coach = false) {
    if (!entry) return 0;
    const own = entry.by_round;
    if (own && expected.rounds?.includes(round)) {
        const v = own[String(round)];
        if (v === undefined) return 0; // his club has no game that round
        return coach ? (v?.proj ?? 0) : (v ?? 0);
    }
    return coach ? (entry.proj ?? 0) : (entry.fpt ?? 0);
}

/**
 * {players, coaches, horizon} - the optimizer's items:
 *   { key, kind, pos, club, name, cr, t (price in tenths), perRound[], value (weighted
 *     over the horizon), now (round-ahead number, as the Summary counts him), out, gtd
 *     (a game-time decision), injury, reliable, games, avail }
 * An OUT player counts 0 in every round he is looked at: the report gives no return
 * date, so the optimizer plans as if he stays out (a squad's player can be kept with a lock).
 * A coach counts his mean (`proj`) - over many rounds that is what a coach adds - where
 * My Teams' total shows the score he most likely makes.
 */
export function optimizerItems({ roster, coaches, expected, target, ahead = 3 }) {
    const horizon = horizonOf(expected, target, ahead);
    const bar = minGames(target);
    const players = [];
    for (const row of roster ?? []) {
        const key = row?.PlayerKey;
        const pos = row?.position;
        if (!key || !['G', 'F', 'C'].includes(pos) || typeof row.CR !== 'number') continue;
        const info = expected.players?.[key];
        const injury = info?.injury ?? (row.InjuryStatus || null);
        const out = isOut(injury);
        const perRound = horizon.map(h => (out ? 0 : inRound(info, h.round, expected)));
        const avail = info?.avail ?? null;
        const games = Number(row.GamesPlayed ?? 0);
        const sd = Number(row.StdDev_Score);
        const mean = Number(row.Average_Score);
        const steady = Number.isFinite(sd) && row.StdDev_Score !== null && mean > 0 && sd / mean <= MAX_VARIATION;
        players.push({
            key, kind: 'player', pos, club: clubOf(row), name: row.PlayerName, cr: row.CR, t: tenths(row.CR),
            perRound, value: perRound.reduce((s, v, i) => s + v * horizon[i].weight, 0),
            now: out ? 0 : (info?.fpt ?? 0), out, gtd: isGtd(injury), injury, games, avail,
            reliable: games >= bar && steady,
        });
    }
    const coachItems = [];
    for (const c of coaches ?? []) {
        const key = `coach:${c.CoachID}`;
        if (typeof c.CR !== 'number') continue;
        const info = expected.coaches?.[key];
        const perRound = horizon.map(h => inRound(info, h.round, expected, true));
        coachItems.push({
            key, kind: 'coach', pos: 'HC', club: c.TeamCode || c.Team, name: c.CoachName, cr: c.CR, t: tenths(c.CR),
            perRound, value: perRound.reduce((s, v, i) => s + v * horizon[i].weight, 0),
            now: info?.proj ?? 0, likely: info?.likely ?? null, out: false, gtd: false, injury: null, reliable: true,
        });
    }
    return { players, coaches: coachItems, horizon };
}

/**
 * The payload as it would read for round `round`: every player's and coach's number for
 * that round in place of the round ahead's, so teamOutlook can score a lineup there. The
 * payload itself when `round` is the round ahead - the Summary's own numbers.
 */
export function expectedForRound(expected, round) {
    if (round === expected.round || !expected.rounds?.includes(round)) return expected;
    const r = String(round);
    const players = {};
    for (const [key, p] of Object.entries(expected.players ?? {})) {
        players[key] = { ...p, fpt: p.by_round ? (p.by_round[r] ?? 0) : p.fpt };
    }
    const coaches = {};
    for (const [key, c] of Object.entries(expected.coaches ?? {})) {
        coaches[key] = c.by_round?.[r] ? { ...c, ...c.by_round[r] } : c;
    }
    return { ...expected, round, players, coaches };
}
