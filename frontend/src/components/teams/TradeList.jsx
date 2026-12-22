import React from 'react';
import { ArrowRight, Pin, Ban } from 'lucide-react';
import InjuryBadge from '../InjuryBadge';
import { Face } from './IdeaCards';

const one = (x) => (Number.isFinite(x) ? x.toFixed(1) : '–');

/** One side of a trade: face, name, what he costs and is expected to score. */
function Side({ item, photos, crests, tone, label, action }) {
    if (!item) return <div className="min-w-0 text-xs text-gray-600">–</div>;
    const exp = item.perRound?.[0];
    return (
        <div className="min-w-0 flex items-center gap-2.5">
            <span className="sm:hidden w-6 shrink-0 text-[10px] uppercase tracking-wider font-semibold text-gray-500">{label}</span>
            <Face item={item} photos={photos} crests={crests} className="w-10 h-10" />
            <div className="min-w-0 flex-1">
                <div className={`flex items-center gap-1 min-w-0 text-sm font-semibold ${tone}`}>
                    <span className="truncate">{item.name}</span>
                    {item.kind !== 'coach' && <InjuryBadge name={item.name} status={item.injury ?? ''} size="xs" />}
                </div>
                <div className="text-[11px] text-gray-500 truncate">
                    {item.pos}{item.club ? ` · ${item.club}` : ''}{Number.isFinite(item.cr) ? ` · ${one(item.cr)}` : ''}
                    {Number.isFinite(exp) && <> · <span className="text-gray-300">{one(exp)}</span> exp</>}
                </div>
            </div>
            {action}
        </div>
    );
}

const actionBtn = 'press shrink-0 inline-flex items-center gap-1 px-2 py-1.5 rounded-lg text-[11px] text-gray-400 bg-white/[0.04]';

/**
 * The trades a plan makes, sale beside buy (on a phone, above it) by position. "Keep" on a
 * sale holds him in the squad and "Not him" on a buy leaves him out - either searches
 * again. `squad` is a bestSquads answer; `itemsByKey` holds every player and coach by
 * key, `ownedCoach` the coach you have.
 */
export function TradeMoves({ squad, itemsByKey, ownedCoach, photos = {}, crests = {}, onPin, onBan }) {
    const pairs = pairUp(squad, itemsByKey, ownedCoach);
    if (!pairs.length) return null;
    const spent = squad.ins.reduce((s, p) => s + p.cr, 0) + (squad.coachChange ? squad.coach.cr : 0)
        - pairs.reduce((s, p) => s + (Number.isFinite(p.out?.cr) ? p.out.cr : 0), 0);
    return (
        <section className="space-y-2">
            <div className="flex items-baseline justify-between text-sm">
                <h4 className="font-semibold text-white">{pairs.length === 1 ? 'The trade' : `The ${pairs.length} trades`}</h4>
                <span className="text-xs text-gray-500">
                    {spent > 0.05 ? `spends ${one(spent)} CR` : spent < -0.05 ? `frees ${one(-spent)} CR` : 'same money'}
                </span>
            </div>
            <ol className="space-y-2">
                {pairs.map((pair, i) => (
                    <li key={`${pair.out?.key}-${pair.in?.key}`} style={{ '--i': i }} className="idea-in grid grid-cols-1 sm:grid-cols-[1fr_auto_1fr] items-center gap-2.5 rounded-2xl border border-white/10 bg-white/[0.03] px-3 py-2.5">
                        <Side item={pair.out} photos={photos} crests={crests} tone="text-rose-200" label="Out"
                            action={pair.out?.pos && onPin && (
                                <button type="button" onClick={() => onPin(pair.out.key)} title="Keep him: search again with him in" className={`${actionBtn} can-hover:text-purple-200`}>
                                    <Pin size={12} /> Keep
                                </button>
                            )} />
                        <ArrowRight size={16} className="hidden sm:block text-gray-600" />
                        <Side item={pair.in} photos={photos} crests={crests} tone="text-emerald-200" label="In"
                            action={pair.in && onBan && (
                                <button type="button" onClick={() => onBan(pair.in.key)} title="Not him: search again without him" className={`${actionBtn} can-hover:text-red-300`}>
                                    <Ban size={12} /> Not him
                                </button>
                            )} />
                    </li>
                ))}
            </ol>
        </section>
    );
}

/**
 * Sales and buys side by side, by position; a player no longer priced (gone from the
 * game) on a line of his own, and a coach change last.
 */
function pairUp(squad, itemsByKey, ownedCoach) {
    const pairs = [];
    const sold = squad.outs.map(k => itemsByKey.get(k) ?? { key: k, name: 'A player no longer priced', cr: NaN, pos: null });
    for (const pos of ['G', 'F', 'C']) {
        const outs = sold.filter(p => p.pos === pos);
        const ins = squad.ins.filter(p => p.pos === pos);
        const n = Math.max(outs.length, ins.length);
        for (let i = 0; i < n; i++) pairs.push({ pos, out: outs[i], in: ins[i] });
    }
    for (const gone of sold.filter(p => !p.pos)) pairs.push({ pos: '', out: gone, in: null });
    if (squad.coachChange) pairs.push({ pos: 'HC', out: ownedCoach ?? null, in: squad.coach });
    return pairs;
}
