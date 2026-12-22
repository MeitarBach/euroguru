import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { X, Sparkles, Hammer, ArrowLeftRight, Lock, Info, Plus, Minus, Search, SlidersHorizontal, ChevronDown, Pin, Ban } from 'lucide-react';
import { bestSquads } from '../../lib/optimizer/squad';
import { buildIdeas, tradeIdeas } from '../../lib/optimizer/ideas';
import { optimizerItems, expectedForRound } from '../../lib/optimizer/values';
import { turnLineup, toLineup, bestLineup } from '../../lib/optimizer/lineup';
import { roundTurns } from '../../lib/optimizer/turns';
import { isUnlimited, UNLIMITED, TRADES_PER_ROUND, HORIZON_W, MIN_GAMES, MAX_VARIATION } from '../../lib/optimizer/rules';
import { teamOutlook } from '../../lib/optimizer/score';
import { loadSchedule } from '../../lib/live/schedule';
import useDebouncedValue from '../../hooks/useDebouncedValue';
import useIdeas from '../../hooks/useIdeas';
import OptimizerResult, { Headline } from './OptimizerResult';
import IdeaCards from './IdeaCards';
import { TradeMoves } from './TradeList';
import ViewSwitch from '../live/ViewSwitch';
import { primaryBtn, softBtn } from '../live/hub/ui';

const TABS = [['build', 'Build a squad', Hammer], ['trades', 'Improve my team', ArrowLeftRight]];
const FIRST_IDEAS = 5;
const MORE_IDEAS = 3;
const AHEAD = [[1, 'This round'], [3, 'Next 3 rounds']];
const label = 'text-xs font-medium text-gray-400';
const field44 = 'h-11 rounded-xl border border-white/10 bg-white/[0.04]';
const toggled = (set, key) => {
    const next = new Set(set);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
};
const without = (set, key) => {
    if (!set.has(key)) return set;
    const next = new Set(set);
    next.delete(key);
    return next;
};

/** A switch with a label and, optionally, an (i) that explains the setting on hover, focus or tap. */
function Toggle({ checked, onChange, label: text, help }) {
    return (
        <div className="group relative inline-flex items-center gap-2 pb-1.5">
            <button type="button" role="switch" aria-checked={checked} aria-label={text} onClick={() => onChange(!checked)}
                className={`press relative h-5 w-9 shrink-0 rounded-full border transition-colors ${checked ? 'border-purple-400/60 bg-purple-500' : 'border-white/15 bg-white/10'}`}>
                <span className={`absolute top-0.5 left-0.5 h-3.5 w-3.5 rounded-full bg-white shadow transition-transform ${checked ? 'translate-x-4' : ''}`} />
            </button>
            <span className="text-xs text-gray-300 select-none cursor-pointer" onClick={() => onChange(!checked)}>{text}</span>
            {help && (
                <>
                    <button type="button" aria-label={`About: ${text}`} className="text-gray-500 can-hover:hover:text-gray-200 focus:text-gray-200 outline-none">
                        <Info size={13} />
                    </button>
                    <span role="tooltip" className="pointer-events-none invisible absolute left-0 bottom-full z-30 mb-1.5 w-64 rounded-xl border border-white/10 bg-[#1a1824] p-2.5 text-[11px] leading-snug text-gray-300 opacity-0 shadow-2xl transition-opacity group-hover:visible group-hover:opacity-100 group-focus-within:visible group-focus-within:opacity-100">
                        {help}
                    </span>
                </>
            )}
        </div>
    );
}

/** Settings shared by both tabs: the Expected-by method, how far ahead, who may be bought. */
function Settings({ methods, method, onMethod, ahead, onAhead, reliable, onReliable, skipGtd, onSkipGtd, skipOut, onSkipOut }) {
    return (
        <div className="flex flex-wrap items-end gap-x-4 gap-y-2">
            <label className="min-w-0">
                <span className={label}>Expected by</span>
                <select value={method} onChange={(e) => onMethod(e.target.value)} className="input-dark mt-1 block py-1.5 text-sm">
                    {methods.map(m => <option key={m.id} value={m.id}>{m.label}</option>)}
                </select>
            </label>
            <div>
                <span className={label}>Plan for</span>
                <div className="mt-1 flex rounded-lg border border-white/10 overflow-hidden text-xs">
                    {AHEAD.map(([n, text]) => (
                        <button key={n} type="button" onClick={() => onAhead(n)} aria-pressed={ahead === n}
                            className={`px-2.5 py-1.5 ${ahead === n ? 'bg-purple-500/20 text-white' : 'text-gray-400 hover:text-white'}`}
                            title={n > 1 ? `Weighted ${HORIZON_W.join(' / ')} - a squad is kept for weeks` : 'Only the coming round'}>
                            {text}
                        </button>
                    ))}
                </div>
            </div>
            <Toggle checked={reliable} onChange={onReliable} label="Reliable players only"
                help={`Reliable = steady scorers: when he plays, his fantasy points (FPT) vary little from game to game - the standard deviation is at most ${Math.round(MAX_VARIATION * 100)}% of his average, with at least ${MIN_GAMES} games to judge (fewer early on). How often he plays doesn't count. Players you own are always kept.`} />
            <Toggle checked={skipGtd} onChange={onSkipGtd} label="Skip GTD players"
                help="Leave out players you don't own who are a game-time decision (GTD) on the injury report." />
            <Toggle checked={skipOut} onChange={onSkipOut} label="Skip OUT players"
                help="Leave out players you don't own who are ruled OUT on the injury report. Turn it off to see them as options." />
        </div>
    );
}

const SQUAD_VIEWS = [['after', 'After'], ['now', 'Now']];

/** Credits, typed or stepped half a credit at a time. */
function BudgetInput({ value, onChange }) {
    const step = (d) => onChange((Math.max(0, Math.round(((Number(value) || 0) + d) * 10)) / 10).toFixed(1));
    const btn = 'press w-9 sm:w-11 h-full shrink-0 flex items-center justify-center text-gray-400 can-hover:text-white';
    return (
        <div>
            <label htmlFor="optimizer-budget" className={label}>Budget</label>
            <div className={`mt-1 flex items-center ${field44} focus-within:border-purple-400/60`}>
                <button type="button" onClick={() => step(-0.5)} aria-label="Half a credit less" className={btn}><Minus size={16} /></button>
                <input id="optimizer-budget" type="number" inputMode="decimal" min="0" step="0.1" value={value} onChange={(e) => onChange(e.target.value)}
                    className="no-spin w-14 sm:w-16 bg-transparent text-center text-lg font-bold text-white tabular-nums outline-none" />
                <span className="text-xs text-gray-500">CR</span>
                <button type="button" onClick={() => step(0.5)} aria-label="Half a credit more" className={btn}><Plus size={16} /></button>
            </div>
        </div>
    );
}

/** How many trades are left: 0-4, or unlimited in a wildcard window. */
function TradesPicker({ value, onChange }) {
    const options = [...Array.from({ length: TRADES_PER_ROUND + 1 }, (_, n) => [n, String(n), `${n} trades`]), [UNLIMITED, '∞', 'Unlimited (wildcard)']];
    return (
        <div>
            <span className={label}>Trades left</span>
            <div role="radiogroup" aria-label="Trades left" className={`mt-1 flex p-1 ${field44}`}>
                {options.map(([n, text, title]) => (
                    <button key={n} type="button" role="radio" aria-checked={value === n} aria-label={title} title={title} onClick={() => onChange(n)}
                        className={`press w-[27px] sm:w-9 rounded-lg text-sm font-semibold ${value === n ? 'bg-purple-500 text-white' : 'text-gray-400 can-hover:text-white'}`}>
                        {text}
                    </button>
                ))}
            </div>
        </div>
    );
}

/** Must-haves: type a player's or coach's name, pick one, he is in every idea. */
function MustHave({ players, coaches = [], pins, onPin }) {
    const [text, setText] = useState('');
    const q = text.trim().toLowerCase();
    const hits = q.length < 2 ? [] : [...players, ...coaches].filter(p => !pins.has(p.key) && p.name.toLowerCase().includes(q)).slice(0, 6);
    return (
        <div className="relative flex-1 min-w-[10rem]">
            <label htmlFor="optimizer-must" className={label}>Must have</label>
            <div className={`mt-1 flex items-center gap-2 px-3 ${field44} focus-within:border-purple-400/60`}>
                <Search size={15} className="text-gray-500 shrink-0" />
                <input id="optimizer-must" value={text} onChange={(e) => setText(e.target.value)} placeholder="Add a player or coach" autoComplete="off" className="bg-transparent outline-none w-full min-w-0 text-base sm:text-sm text-white placeholder:text-gray-500" />
            </div>
            {hits.length > 0 && (
                <ul className="absolute z-20 mt-1 w-full rounded-xl border border-white/10 bg-[#1a1824] shadow-2xl overflow-hidden">
                    {hits.map(p => (
                        <li key={p.key}>
                            <button type="button" onClick={() => { onPin(p.key); setText(''); }} className="w-full flex items-center gap-2 px-3 py-2.5 text-left text-sm text-gray-200 can-hover:bg-white/5">
                                <Plus size={13} className="text-purple-300" /> {p.name}
                                <span className="ml-auto text-xs text-gray-500">{p.pos} · {p.club} · {p.cr.toFixed(1)}</span>
                            </button>
                        </li>
                    ))}
                </ul>
            )}
        </div>
    );
}

/** The players held in or kept out of every idea, each removable. */
function Chips({ pins, bans, itemsByKey, onPin, onBan }) {
    if (!pins.size && !bans.size) return null;
    const chip = (key, Icon, tone, onClick) => (
        <button key={key} type="button" onClick={() => onClick(key)} title="Undo" className={`press inline-flex items-center gap-1.5 pl-2.5 pr-2 py-1.5 rounded-full text-xs font-medium border ${tone}`}>
            <Icon size={11} /> {itemsByKey.get(key)?.name ?? key} <X size={12} className="opacity-60" />
        </button>
    );
    return (
        <div className="flex flex-wrap gap-1.5">
            {[...pins].map(k => chip(k, Pin, 'border-purple-400/40 bg-purple-500/10 text-purple-100', onPin))}
            {[...bans].map(k => chip(k, Ban, 'border-rose-400/30 bg-rose-500/10 text-rose-100', onBan))}
        </div>
    );
}

/**
 * The team optimizer, over My Teams: Build (the best squad from scratch for a budget) and
 * Trades (the best way to change the squad you have, for each number of trades).
 *
 * Both plan the round after a round that is on now (or the next one), on the Expected-by
 * method My Teams uses, one round or three ahead; the squad is laid out by game day
 * (lib/optimizer/lineup.js turnLineup). What it finds can go to the Draft, a new team, or
 * the open team - the last two not while a round is on, as the database allows.
 * `lock` is the lock edits obey (the dev server can lift it); `roundLock` the real one.
 * Each search gives several ideas (lib/optimizer/ideas.js); the chosen one is shown on the
 * court, as My Teams draws a team (`photos` and `crests` from /api/headshots), a trade plan's
 * trades above it.
 */
export default function OptimizerSheet({
    onClose, seasonCode, expected, roster, coaches, rosterByKey, coachByKey,
    methods, method, onMethod, lineup, team, lock, roundLock = lock, prefs, signedIn, teamsFull, clock,
    photos = {}, crests = {}, onOpenPlayer, onUseInDraft, onSaveNew, onReplace,
}) {
    useEffect(() => {
        const onKey = (e) => { if (e.key === 'Escape') onClose(); };
        window.addEventListener('keydown', onKey);
        const overflow = document.body.style.overflow;
        document.body.style.overflow = 'hidden';
        return () => {
            window.removeEventListener('keydown', onKey);
            document.body.style.overflow = overflow;
        };
    }, [onClose]);

    const [games, setGames] = useState(null);
    useEffect(() => {
        let alive = true;
        loadSchedule(seasonCode).then(g => { if (alive) setGames(g ?? []); }).catch(() => { if (alive) setGames([]); });
        return () => { alive = false; };
    }, [seasonCode]);

    const [tab, setTab] = useState(lineup.keys.length ? 'trades' : 'build');
    // The round planned: the one after a round that is on, else the next - by the real
    // round lock (`roundLock`), even when the dev server lifts it for edits (`lock`).
    const target = roundLock.locked ? roundLock.round + 1 : (roundLock.nextRound ?? expected.round);
    const lagging = expected.round !== null && target !== null && expected.round < target - (roundLock.locked ? 1 : 0);
    const ahead = prefs.build.ahead ?? 3;
    const reliable = prefs.build.reliable ?? true;
    const skipGtd = prefs.build.skipGtd ?? false;
    const skipOut = prefs.build.skipOut ?? true;

    const items = useMemo(() => optimizerItems({ roster, coaches, expected, target, ahead }), [roster, coaches, expected, target, ahead]);
    // The plain average a squad scores a round over the next 3 rounds (whatever "Plan for" says):
    // each round fielded at its best, the coach included, then the mean.
    const items3 = useMemo(() => (ahead === 3 ? items : optimizerItems({ roster, coaches, expected, target, ahead: 3 })), [items, ahead, roster, coaches, expected, target]);
    const byKey3 = useMemo(() => new Map([...items3.players, ...items3.coaches].map(i => [i.key, i])), [items3]);
    const averageAhead = useCallback((squad) => {
        const rounds = items3.horizon.length;
        if (!rounds) return null;
        let sum = 0;
        for (let r = 0; r < rounds; r++) {
            const list = squad.players.map(({ item }) => ({ key: item.key, pos: item.pos, v: byKey3.get(item.key)?.perRound[r] ?? 0 }));
            sum += bestLineup(list).expected + (byKey3.get(squad.coach.key)?.perRound[r] ?? 0);
        }
        return { value: sum / rounds, rounds };
    }, [items3, byKey3]);
    const itemsByKey = useMemo(() => new Map([...items.players, ...items.coaches].map(i => [i.key, i])), [items]);
    const turns = useMemo(() => (games ? roundTurns(games, target) : null), [games, target]);
    const expectedT = useMemo(() => expectedForRound(expected, target), [expected, target]);
    const noNumbers = !items.horizon.length;

    // A squad fielded by game day, and scored as My Teams will show it.
    const field = useCallback((squad) => {
        if (!squad) return null;
        const players = squad.players.map(({ item }) => ({
            key: item.key, pos: item.pos, v: item.perRound[0] ?? 0, turn: turns?.turnOf.get(item.club) ?? null,
        }));
        const fielded = turnLineup(players);
        const next = toLineup(fielded, squad.coach.key);
        return { squad, fielded, lineup: next, outlook: teamOutlook(next, { rosterByKey, coachByKey, expected: expectedT }) };
    }, [turns, rosterByKey, coachByKey, expectedT]);

    // Players held in (pins) or kept out (bans), by both tabs.
    const [pins, setPins] = useState(() => new Set());
    const [bans, setBans] = useState(() => new Set());
    const pin = useCallback((key) => { setPins(s => toggled(s, key)); setBans(s => without(s, key)); }, []);
    const ban = useCallback((key) => { setBans(s => toggled(s, key)); setPins(s => without(s, key)); }, []);

    // ------------------------------------------------------------------- Ideas
    const [buildBudget, setBuildBudget] = useState(() => String(prefs.build.budget ?? '105'));
    const buildCr = useDebouncedValue(buildBudget, 250);
    const teamKey = team?.id ?? 'draft';
    const mine = prefs.forTeam(teamKey);
    const squadValue = useMemo(() => teamOutlook(lineup, { rosterByKey, coachByKey, expected }).cost, [lineup, rosterByKey, coachByKey, expected]);
    const [tradeBudget, setTradeBudget] = useState(() => String(mine.budget || squadValue.toFixed(1)));
    const tradeCr = useDebouncedValue(tradeBudget, 250);
    const [maxTrades, setMaxTrades] = useState(() => (mine.tradesRound === target && Number.isFinite(mine.tradesLeft) ? mine.tradesLeft : TRADES_PER_ROUND));  // 4 by default, even in a wildcard round: ∞ is one tap away
    const owned = useMemo(() => new Set([...lineup.keys, ...(lineup.coach ? [lineup.coach] : [])]), [lineup]);
    const trading = tab === 'trades';
    const budget = trading ? tradeCr : buildCr;
    const question = useMemo(() => ({
        budget: Number(budget), locks: pins, excludes: bans, reliableOnly: reliable, skipGtd, skipOut,
        ...(trading ? { owned, maxTrades } : {}),
    }), [trading, budget, owned, maxTrades, pins, bans, reliable, skipGtd, skipOut]);
    // Once the game days are known (or could not be read): the lineups go by them.
    const start = useMemo(() => {
        if (noNumbers || games === null || (trading && !owned.size)) return null;
        const options = {
            ...question,
            field: (squad) => { const f = field(squad); return { expected: f.outlook.expected, captain: f.fielded.captain.key }; },
        };
        return () => (trading ? tradeIdeas : buildIdeas)(items.players, items.coaches, options);
    }, [noNumbers, games, trading, owned, question, field, items]);
    const [want, setWant] = useState(FIRST_IDEAS);
    const { ideas: found, busy, stale, ended } = useIdeas(start, want);
    const ideas = useMemo(() => found.map(idea => ({ idea, result: field(idea.squad) })), [found, field]);
    // The idea looked at, kept by its theme while the settings change; else the first.
    const [chosenId, setChosenId] = useState(null);
    const chosen = ideas.find(i => i.idea.id === chosenId) ?? ideas[0] ?? null;
    const reason = useMemo(() => {
        if (!start || busy || ideas.length) return null;
        if (trading && !maxTrades) return 'No trades left this round. Pick a number above to see what they would bring.';
        return bestSquads(items.players, items.coaches, question).reason ?? 'Nothing fits these settings.';
    }, [start, busy, ideas.length, trading, maxTrades, items, question]);
    const switchTab = (id) => { setTab(id); setChosenId(null); setWant(FIRST_IDEAS); };
    const [tuning, setTuning] = useState(false);
    const picked = lineup.keys.length + (lineup.coach ? 1 : 0);
    // The court shows the squad after the plan's trades (its buys marked) or the one you
    // have now (its sales marked).
    const [squadView, setSquadView] = useState('after');
    const nowBoard = useMemo(
        () => ({ lineup, outlook: teamOutlook(lineup, { rosterByKey, coachByKey, expected: expectedT }) }),
        [lineup, rosterByKey, coachByKey, expectedT],
    );
    const marks = useMemo(() => {
        const sq = chosen?.idea.squad;
        if (!trading || !sq) return new Map();
        if (squadView === 'now') {
            const out = new Map(sq.outs.map(k => [k, 'out']));
            if (sq.coachChange && lineup.coach) out.set(lineup.coach, 'out');
            return out;
        }
        const ins = new Map(sq.ins.map(p => [p.key, 'in']));
        if (sq.coachChange) ins.set(sq.coach.key, 'in');
        return ins;
    }, [chosen, trading, squadView, lineup.coach]);

    // ----------------------------------------------------------------- actions
    const lockedNow = lock.locked;
    const [naming, setNaming] = useState(false);
    const [name, setName] = useState('');
    const lockNote = lockedNow && (
        <p className="flex items-start gap-1.5 text-xs text-amber-200">
            <Lock size={13} className="mt-px shrink-0" />
            Round {lock.round} is on: teams can only sub until {clock(lock.until)}. This plans Round {target} - make the trades then.
        </p>
    );
    const tradeCount = trading ? chosen?.idea.squad.trades ?? 0 : 0;
    const use = chosen?.result.lineup;
    const applyToTeam = team && trading;
    const nowView = trading && squadView === 'now' && tradeCount > 0;
    const actions = chosen && (naming ? (
        <form className="flex items-center gap-2" onSubmit={async (e) => {
            e.preventDefault();
            if (await onSaveNew(name, use)) onClose();
        }}>
            <input autoFocus value={name} maxLength={24} onChange={(e) => setName(e.target.value)} placeholder="Name your team" aria-label="Team name" className={`flex-1 min-w-0 px-3 text-base sm:text-sm text-white outline-none focus:border-purple-400/60 ${field44}`} />
            <button type="submit" className={`press ${primaryBtn} h-11`}>Save</button>
            <button type="button" onClick={() => setNaming(false)} aria-label="Cancel" className="press p-2.5 text-gray-400 can-hover:text-white"><X size={18} /></button>
        </form>
    ) : (
        <div className="flex flex-wrap items-center gap-2">
            {applyToTeam && (
                <button type="button" disabled={lockedNow || !tradeCount} className={`press ${primaryBtn} h-11 flex-1 sm:flex-none`}
                    onClick={() => {
                        if (!onReplace(use)) return;
                        if (!isUnlimited(target)) prefs.setTeam(teamKey, { tradesLeft: Math.max(0, maxTrades - tradeCount), tradesRound: target });
                        onClose();
                    }}>
                    {tradeCount ? `Make ${tradeCount === 1 ? 'this trade' : `these ${tradeCount} trades`}` : 'Nothing to change'}
                </button>
            )}
            <button type="button" className={`press h-11 ${applyToTeam ? softBtn : `${primaryBtn} flex-1 sm:flex-none`}`}
                onClick={() => { onUseInDraft(use); onClose(); }}>
                {applyToTeam ? 'Try in Draft' : 'Use this squad'}
            </button>
            {!trading && signedIn && !teamsFull && (
                <button type="button" disabled={lockedNow} className={`press h-11 ${softBtn}`} onClick={() => setNaming(true)}>Save as a new team</button>
            )}
            {!trading && team && (
                <button type="button" disabled={lockedNow} className={`press h-11 ${softBtn}`}
                    onClick={() => { if (window.confirm(`Replace ${team.name}'s lineup with this squad?`) && onReplace(use)) onClose(); }}>
                    Replace {team.name}
                </button>
            )}
            <span className="hidden sm:block ml-auto max-w-[15rem] text-right text-[11px] leading-snug text-gray-500">EuroGuru mirrors your team. Make the same moves on the official site.</span>
        </div>
    ));

    const notes = [
        lagging && 'The latest games are not in the data yet: these numbers are from before them.',
        method === 'research' && expected.research?.fallback && 'No research-model numbers for this round yet: the EuroGuru model stands in.',
        method === 'research' && !expected.research?.fallback && expected.research?.stale && 'The research model was made before the latest games.',
    ].filter(Boolean);

    return (
        <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-start justify-center p-0 sm:p-6" onClick={onClose}>
            {/* Header and actions stay put; only the body scrolls. Full screen on a phone. */}
            <div role="dialog" aria-modal="true" aria-label="Team optimizer" onClick={(e) => e.stopPropagation()}
                className="w-full max-w-5xl h-full sm:h-[calc(100vh-3rem)] flex flex-col overflow-hidden rounded-none sm:rounded-3xl bg-[#0f0d17] border border-white/10 shadow-2xl">
                <div className="shrink-0 px-4 sm:px-6 pt-4 pb-3 border-b border-white/5 flex flex-wrap items-center gap-x-6 gap-y-3">
                    <h2 className="text-lg font-bold text-white flex items-center gap-2"><Sparkles size={18} className="text-purple-300" /> Optimizer <span className="font-medium text-gray-500">Round {target ?? '–'}</span></h2>
                    <div role="tablist" className="order-last sm:order-none w-full sm:w-auto flex p-1 rounded-xl bg-white/[0.05]">
                        {TABS.map((entry) => {
                            const [id, text, Icon] = entry;
                            return (
                                <button key={id} type="button" role="tab" onClick={() => switchTab(id)} aria-selected={tab === id}
                                    className={`press flex-1 sm:flex-none inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-lg text-sm font-medium ${tab === id ? 'bg-purple-500/30 text-white' : 'text-gray-400 can-hover:text-white'}`}>
                                    <Icon size={14} /> {text}
                                </button>
                            );
                        })}
                    </div>
                    <button type="button" onClick={onClose} aria-label="Close" className="press ml-auto p-2 rounded-lg text-gray-400 can-hover:text-white can-hover:bg-white/5"><X size={20} /></button>
                </div>

                <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-4 sm:px-6 py-4 space-y-4">
                    {noNumbers && <p className="text-sm text-gray-400">No expected numbers for Round {target} yet.</p>}
                    {trading && !owned.size && !noNumbers && (
                        <div className="py-16 text-center">
                            <p className="text-base font-semibold text-white">Your lineup is empty</p>
                            <p className="mt-1 text-sm text-gray-400">Build a squad first, then come back to improve it.</p>
                            <button type="button" onClick={() => switchTab('build')} className={`press mt-4 h-11 ${primaryBtn}`}>Build a squad</button>
                        </div>
                    )}
                    {!noNumbers && (!trading || owned.size > 0) && (
                        <>
                            <div className="flex flex-wrap items-end gap-x-2 gap-y-3 sm:gap-3">
                                {trading ? (
                                    <>
                                        <BudgetInput value={tradeBudget} onChange={(v) => { setTradeBudget(v); prefs.setTeam(teamKey, { budget: v }); }} />
                                        <TradesPicker value={maxTrades} onChange={(v) => { setMaxTrades(v); prefs.setTeam(teamKey, { tradesLeft: v, tradesRound: target }); }} />
                                    </>
                                ) : (
                                    <BudgetInput value={buildBudget} onChange={(v) => { setBuildBudget(v); prefs.setBuild({ budget: v }); }} />
                                )}
                                <MustHave players={items.players} coaches={items.coaches} pins={pins} onPin={pin} />
                                <button type="button" onClick={() => setTuning(v => !v)} aria-expanded={tuning} aria-label="Fine-tune"
                                    className={`press px-3.5 inline-flex items-center gap-2 text-sm font-medium text-gray-300 can-hover:text-white ${field44}`}>
                                    <SlidersHorizontal size={15} /> <span className={trading ? 'hidden sm:inline' : ''}>Fine-tune</span>
                                    <ChevronDown size={14} className={`transition-transform duration-200 ${tuning ? 'rotate-180' : ''}`} />
                                </button>
                            </div>
                            {tuning && (
                                <div className="idea-in rounded-2xl border border-white/10 bg-white/[0.03] p-3.5">
                                    <Settings
                                        methods={methods} method={method} onMethod={onMethod}
                                        ahead={ahead} onAhead={(n) => prefs.setBuild({ ahead: n })}
                                        reliable={reliable} onReliable={(v) => prefs.setBuild({ reliable: v })}
                                        skipGtd={skipGtd} onSkipGtd={(v) => prefs.setBuild({ skipGtd: v })}
                                        skipOut={skipOut} onSkipOut={(v) => prefs.setBuild({ skipOut: v })}
                                    />
                                </div>
                            )}
                            {trading && (
                                <p className="text-xs text-gray-500">
                                    Budget is the CREDITS total on the official site: your squad ({squadValue.toFixed(1)} now) plus the bank.
                                    {isUnlimited(target) ? ` Round ${target} is a wildcard round: trade as much as you like.` : ''}
                                    {picked < 11 ? ` You have ${picked} of 11 picked (10 players and a coach): each missing one counts as a trade.` : ''}
                                </p>
                            )}
                            <Chips pins={pins} bans={bans} itemsByKey={itemsByKey} onPin={pin} onBan={ban} />
                            {notes.map(text => <p key={text} className="flex items-start gap-1.5 text-xs text-amber-200"><Info size={13} className="mt-px shrink-0" />{text}</p>)}

                            {reason ? <p className="py-10 text-center text-sm text-gray-300">{reason}</p> : (
                                <div className="grid grid-cols-1 lg:grid-cols-[300px_minmax(0,1fr)] gap-x-6 gap-y-4 items-start">
                                    <IdeaCards ideas={ideas} photos={photos} crests={crests} selected={chosen?.idea.id} onSelect={setChosenId}
                                        trades={trading} round={target} ahead={ahead} averageAhead={averageAhead} busy={busy} stale={stale} ended={ended} onMore={() => setWant(n => n + MORE_IDEAS)} />
                                    {chosen && (
                                        <div className={`min-w-0 space-y-4 transition-opacity duration-200 ${stale ? 'opacity-50' : ''}`}>
                                            <Headline idea={chosen.idea} result={chosen.result} target={target} ahead={ahead} budget={budget} />
                                            {trading && (
                                                <TradeMoves squad={chosen.idea.squad} itemsByKey={itemsByKey}
                                                    ownedCoach={lineup.coach ? itemsByKey.get(lineup.coach) : null}
                                                    photos={photos} crests={crests} onPin={pin} onBan={ban} />
                                            )}
                                            <OptimizerResult
                                                result={chosen.result} turns={turns} photos={photos} crests={crests}
                                                onBan={ban} onOpenPlayer={onOpenPlayer} marks={marks}
                                                board={nowView ? nowBoard : null}
                                                toolbar={tradeCount > 0 && (
                                                    <div className="flex items-center justify-between gap-2">
                                                        <h4 className="text-sm font-semibold text-white">{nowView ? 'Your squad now' : 'Your new squad'}</h4>
                                                        <ViewSwitch view={squadView} onChange={setSquadView} options={SQUAD_VIEWS} />
                                                    </div>
                                                )}
                                            />
                                        </div>
                                    )}
                                </div>
                            )}
                        </>
                    )}
                </div>

                {actions && !reason && (
                    <div className="shrink-0 px-4 sm:px-6 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] border-t border-white/10 bg-[#15121f] space-y-2">
                        {lockNote}
                        {actions}
                    </div>
                )}
            </div>
        </div>
    );
}
