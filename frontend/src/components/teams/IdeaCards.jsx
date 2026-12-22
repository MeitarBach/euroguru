import React, { useEffect, useRef, useState } from 'react';
import {
    Trophy, Crown, Sparkles, Scale, Zap, Shuffle, Crosshair, Heart, Target, Check, MousePointerClick, Layers, Plus,
} from 'lucide-react';
import AnimatedNumber from '../live/AnimatedNumber';
import { photoUrl } from '../../lib/live/photos';

const signed = (x) => `${x >= 0 ? '+' : '−'}${Math.abs(x).toFixed(1)}`;
const initials = (name) => String(name ?? '?').split(/[\s.]+/).filter(Boolean).map(w => w[0]).slice(0, 2).join('').toUpperCase();

const ICONS = {
    max: Trophy, best: Trophy, stay: Check, captain: Crown, stars: Sparkles, balanced: Scale, now: Zap,
    others: Shuffle, one: MousePointerClick, two: Layers, keep: Heart,
};
const iconOf = (id) => ICONS[id] ?? (id.startsWith('get-') ? Target : Crosshair);

/** A round headshot, or a coach's crest (drawn for a light background), or initials. */
export function Face({ item, photos, crests, className = 'w-9 h-9', captain = false }) {
    const [broken, setBroken] = useState(false);
    const crest = item.kind === 'coach';
    const url = crest ? crests[item.club] : photos[item.key];
    const ok = url && !broken;
    return (
        <span title={item.name} className={`relative shrink-0 inline-block ${className}`}>
            <span className={`w-full h-full rounded-full overflow-hidden flex justify-center ${crest || !ok ? 'items-center' : 'items-start'} text-[11px] font-bold text-violet-200 ring-2
                ${captain ? 'ring-amber-300' : 'ring-[#15131f]'} ${crest && ok ? 'bg-white' : 'bg-[#2b2350]'}`}>
                {ok
                    ? <img src={photoUrl(url, 160)} alt="" loading="lazy" onError={() => setBroken(true)}
                        className={crest ? 'w-2/3 h-2/3 object-contain' : 'w-[190%] max-w-none shrink-0 -mt-[4%]'} />
                    : initials(item.name)}
            </span>
            {captain && <Crown size={12} fill="currentColor" className="absolute -top-2 left-1/2 -translate-x-1/2 text-amber-300" aria-label="Captain" />}
        </span>
    );
}

/** Who tells an idea apart: a squad's three biggest names, captain first; a plan's buys. */
function facesOf(idea, fielded, trades) {
    const captain = fielded.captain.key;
    if (trades && idea.squad.trades) return [...idea.squad.ins, ...(idea.squad.coachChange ? [idea.squad.coach] : [])].slice(0, 4);
    return idea.squad.players.map(p => p.item)
        .sort((a, b) => Number(b.key === captain) - Number(a.key === captain) || (b.perRound[0] ?? 0) - (a.perRound[0] ?? 0)).slice(0, 4);
}

/**
 * The ideas to choose between, a radio group: a row to swipe on a phone, a column beside
 * the court on a wide screen. Each shows what it is, who is in it, what it is expected to
 * score this round and - trades - what it gains. `ideas` = [{ idea, result }], best first.
 */
export default function IdeaCards({ ideas, photos, crests, selected, onSelect, trades = false, round, ahead, averageAhead, busy, stale, ended, onMore }) {
    // On a phone, the row goes to the chosen idea: when it is tapped, and when new ideas come in.
    const row = useRef(null);
    useEffect(() => {
        const el = row.current;
        const card = el?.querySelector('[aria-checked="true"]');
        if (stale || !card || el.scrollWidth <= el.clientWidth) return;
        const calm = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
        el.scrollTo({ left: card.offsetLeft - el.firstElementChild.offsetLeft, behavior: calm ? 'auto' : 'smooth' });
    }, [selected, stale]);
    const top = ideas[0]?.idea.value ?? 0;
    return (
        <div className="min-w-0">
            <div ref={row} role="radiogroup" aria-label="Ideas"
                className={`flex lg:flex-col gap-3 lg:gap-2.5 no-scrollbar overflow-x-auto lg:overflow-visible snap-x snap-mandatory scroll-px-4 -mx-4 px-4 lg:mx-0 lg:px-0 pt-1 pb-2 transition-opacity duration-200 ${stale ? 'opacity-50' : ''}`}>
                {ideas.map(({ idea, result }, i) => {
                    const on = idea.id === selected;
                    const Icon = iconOf(idea.id);
                    const { expected } = result.outlook;
                    const captain = result.fielded.captain.key;
                    const diff = idea.value - top;
                    const avg = averageAhead?.(idea.squad) ?? null;
                    return (
                        <button key={idea.id} type="button" role="radio" aria-checked={on} onClick={() => onSelect(idea.id)}
                            style={{ '--i': i }}
                            className={`idea-card group relative snap-start shrink-0 w-[min(76vw,290px)] lg:w-full rounded-2xl border p-3.5 text-left
                                ${on ? 'border-purple-400/70 bg-purple-500/15 shadow-[0_8px_30px_rgba(124,58,237,0.25)]' : 'border-white/10 bg-white/[0.03] can-hover:border-white/25'}`}>
                            <span className="flex items-start gap-2.5">
                                <span className={`w-8 h-8 shrink-0 rounded-xl flex items-center justify-center ${i === 0 ? 'bg-amber-300/15 text-amber-300' : 'bg-purple-500/20 text-purple-200'}`}>
                                    <Icon size={16} />
                                </span>
                                <span className="min-w-0 flex-1">
                                    <span className="block text-[15px] leading-tight font-bold text-white truncate">{idea.title}</span>
                                    <span className="block mt-0.5 text-xs leading-snug text-gray-400 line-clamp-2 min-h-[2.1rem]">{idea.why}</span>
                                </span>
                            </span>
                            <span className="mt-2.5 flex items-end justify-between gap-2">
                                <span className="flex -space-x-2 pt-2">
                                    {facesOf(idea, result.fielded, trades).map(p => (
                                        <Face key={p.key} item={p} photos={photos} crests={crests} captain={p.key === captain} />
                                    ))}
                                </span>
                                <span className="text-right shrink-0">
                                    <span className="block text-2xl leading-none font-extrabold text-white"><AnimatedNumber value={expected} duration={300} flash={false} /></span>
                                    <span className="block mt-1 text-[11px] text-gray-500">expected in R{round}</span>
                                    {avg && (
                                        <span className="block mt-0.5 text-[10px] text-gray-500" title={`The average of what this squad is expected to score a round over the next ${avg.rounds} rounds, each fielded at its best`}>
                                            <b className="font-semibold tabular-nums text-gray-300">{avg.value.toFixed(1)}</b> avg next {avg.rounds} rounds
                                        </span>
                                    )}
                                </span>
                            </span>
                            <span className="mt-2 flex items-center justify-between gap-2 text-[11px] text-gray-400">
                                <span>
                                    {trades ? (idea.squad.trades ? `${idea.squad.trades} trade${idea.squad.trades === 1 ? '' : 's'}` : 'No trades') : `${idea.squad.cost.toFixed(1)} CR`}
                                </span>
                                {trades && idea.gain !== null && idea.squad.trades > 0 && (
                                    <span className={`font-semibold tabular-nums ${idea.gain > 0 ? 'text-emerald-300' : 'text-rose-300'}`}>{signed(idea.gain)} {ahead > 1 ? `over ${ahead} rounds` : 'this round'}</span>
                                )}
                                {!trades && ahead > 1 && i > 0 && Math.abs(diff) >= 0.05 && (
                                    <span className="tabular-nums">{signed(diff)} over {ahead} rounds</span>
                                )}
                            </span>
                        </button>
                    );
                })}
                {busy && [0, 1].map(i => <div key={i} aria-hidden="true" className="snap-start shrink-0 w-[min(76vw,290px)] lg:w-full h-[154px] rounded-2xl border border-white/5 bg-white/[0.03] animate-pulse" />)}
                {!busy && !ended && (
                    <button type="button" onClick={onMore}
                        className="press snap-start shrink-0 w-32 lg:w-full lg:py-3 rounded-2xl border border-dashed border-white/20 text-sm font-medium text-purple-200 can-hover:border-purple-400/60 can-hover:bg-purple-500/10 inline-flex flex-col lg:flex-row items-center justify-center gap-1.5">
                        <Plus size={16} /> More ideas
                    </button>
                )}
            </div>
        </div>
    );
}
