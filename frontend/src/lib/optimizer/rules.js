/**
 * The EuroLeague Fantasy Challenge rules the team optimizer plays by (2026-27 Classic).
 *
 * Pure and import-free, so the optimizer's checks can run it under Node
 * (frontend/scripts/check-optimizer.mjs). The same rules drive the coach skill
 * (.claude/skills/euroguru-coach) and the social skill's team builds (generate.py).
 */

// A squad: 4 guards, 4 forwards, 2 centers - and a head coach.
export const SQUAD = Object.freeze({ G: 4, F: 4, C: 2 });
export const POSITIONS = Object.freeze(['G', 'F', 'C']);
export const SQUAD_SIZE = 10;

// The starting five's legal shapes, as [guards, forwards, centers].
export const FORMATIONS = Object.freeze([[2, 1, 2], [1, 2, 2], [2, 2, 1], [1, 3, 1], [3, 1, 1]]);
export const legalFive = (g, f, c) => FORMATIONS.some(([a, b, d]) => a === g && b === f && d === c);

// No more than six players from one club (the coach does not count).
export const MAX_PER_CLUB = 6;

// What a role counts for in a round: the captain twice, the other starters and the
// sixth man in full, the rest of the bench half.
export const ROLE_WEIGHT = Object.freeze({ captain: 2, full: 1, half: 0.5 });

// Looking ahead: the next round in full, the two after it less and less (the coach
// skill's HORIZON_W) - a squad is kept for weeks, and trades are scarce.
export const HORIZON_W = Object.freeze([1, 0.6, 0.35]);

// A trade has to earn its keep: worth at least this many FPT over the horizon.
export const TRADE_MARGIN = 1;

// Four trades a round (a coach change is one); unlimited in the wildcard windows - the
// rounds after 6, 13, 18, 23, 28 and 34 - and all through the postseason.
export const TRADES_PER_ROUND = 4;
export const UNLIMITED = SQUAD_SIZE + 1;
export const UNLIMITED_AFTER = Object.freeze([6, 13, 18, 23, 28, 34]);
export const REGULAR_ROUNDS = 38;
export const isUnlimited = (round) => UNLIMITED_AFTER.includes(round - 1) || round > REGULAR_ROUNDS;
export const tradesAllowed = (round) => (isUnlimited(round) ? UNLIMITED : TRADES_PER_ROUND);

// Who is worth buying: a player with a record to judge (MIN_GAMES - the coach skill's bar,
// lower early in a season) whose scores are steady when he plays: the standard deviation
// of his FPT is at most MAX_VARIATION of his average. Relative, so a star who scores a
// lot is not called erratic for swinging by a few points more than a bench player.
// How often he plays does not matter here. (MIN_AVAIL is the coach skill's.)
export const MIN_GAMES = 5;
export const MIN_AVAIL = 0.6;
export const MAX_VARIATION = 0.7;
export const minGames = (round) => Math.min(MIN_GAMES, Math.max(1, (round ?? 1) - 2));

// Prices have one decimal; the optimizer counts them in tenths, as whole numbers.
export const tenths = (cr) => Math.round(Number(cr) * 10);

/** An injury report status that rules a player out ("OUT", "Out"); a game-time call is not. */
export const isOut = (status) => typeof status === 'string' && status.trim().toUpperCase().startsWith('OUT');
/** A game-time call ("Game Time Decision", or "GTD"): he may play or not. */
export const isGtd = (status) => typeof status === 'string' && ['game time decision', 'gtd'].includes(status.trim().toLowerCase());
