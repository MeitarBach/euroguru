import React, { useMemo } from 'react';
import { Crown } from 'lucide-react';
import TeamCourt from '../live/TeamCourt';
import AnimatedNumber from '../live/AnimatedNumber';
import { courtGroup } from '../../lib/courtGroup';
import { turnDay } from '../../lib/optimizer/turns';
import { clubOf } from '../../lib/optimizer/values';

const one = (x) => (Number.isFinite(x) ? x.toFixed(1) : '–');
const signed = (x) => `${x >= 0 ? '+' : '−'}${Math.abs(x).toFixed(1)}`;
const NO_MARKS = new Map();

/** What an idea is expected to score, what it gains, and how much of the budget it uses. */
export function Headline({ idea, result, target, ahead, budget }) {
    const { squad, outlook } = result;
    const left = Number(budget) - squad.cost;
    const share = Math.max(0, Math.min(1, squad.cost / Number(budget) || 0));
    return (
        <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
            <div className="min-w-0">
                <h3 className="text-sm font-semibold text-purple-200">{idea.title}</h3>
                <p className="flex items-baseline gap-2">
                    <span className="text-5xl leading-none font-extrabold tracking-tight text-white"><AnimatedNumber value={outlook.expected} duration={300} flash={false} /></span>
                    <span className="text-sm text-gray-400">points expected in Round {target}</span>
                </p>
                {idea.gain !== null && squad.trades > 0 && (
                    <p className={`mt-1.5 text-sm font-semibold ${idea.gain > 0 ? 'text-emerald-300' : 'text-rose-300'}`}
                        title={ahead > 1 ? 'Later rounds count less: 1 / 0.6 / 0.35' : undefined}>
                        {signed(idea.gain)} on your squad as it is{ahead > 1 ? `, over ${ahead} rounds` : ''}
                    </p>
                )}
            </div>
            <div className="w-full sm:w-44">
                <div className="flex justify-between text-xs">
                    <span className="text-gray-300 tabular-nums">{one(squad.cost)} CR</span>
                    <span className={left < -0.04 ? 'text-red-300' : 'text-gray-500'}>{left < -0.04 ? `${one(-left)} over` : `${one(Math.abs(left))} left`}</span>
                </div>
                <div className="mt-1.5 h-1.5 rounded-full bg-white/10 overflow-hidden">
                    <div className="h-full w-full origin-left rounded-full bg-gradient-to-r from-purple-500 to-fuchsia-400 transition-transform duration-300 ease-out" style={{ transform: `scaleX(${share})` }} />
                </div>
            </div>
        </div>
    );
}

/** The armband over the round's game days: who starts with it, and when to move it. */
function CaptainPlan({ fielded, turns, names }) {
    const captain = fielded.captain && names.get(fielded.captain.key);
    if (!captain) return null;
    const { backup } = fielded;
    const step = (day, text) => (
        <li className="flex gap-2.5">
            <span className="w-10 shrink-0 text-xs leading-5 font-bold text-amber-300">{day}</span>
            <span className="text-sm leading-5 text-gray-300">{text}</span>
        </li>
    );
    return (
        <section className="rounded-2xl border border-amber-300/20 bg-amber-300/[0.06] px-3.5 py-3">
            <h4 className="flex items-center gap-1.5 text-sm font-semibold text-amber-200"><Crown size={14} fill="currentColor" /> Captain plan</h4>
            <ol className="mt-1.5 space-y-1">
                {step(turnDay(fielded.captain.turn, turns?.days) ?? 'Start', <><b className="text-white">{captain}</b> wears the armband.</>)}
                {backup && step(turnDay(backup.turn, turns?.days) ?? 'Later', (
                    <>If he scored under {one(backup.threshold)}, {backup.starts ? '' : 'start and '}captain <b className="text-white">{names.get(backup.key)}</b> instead.</>
                ))}
            </ol>
        </section>
    );
}

/**
 * The squad an idea ends with, on the court as My Teams draws it, each player tagged with
 * his game day, and the captain plan under it.
 *
 * `result` = { squad, fielded, lineup, outlook } from OptimizerSheet's field(); `marks`
 * the players to flag (key -> 'in' | 'out'); `onBan(key)` is the x on every player
 * (leave him out and search again). `board` replaces the court's squad (the Now view of a
 * trade plan): { outlook, lineup }.
 */
export default function OptimizerResult({ result, board = null, turns, photos, crests, marks = NO_MARKS, onBan, onOpenPlayer, toolbar }) {
    const { squad, fielded } = result;
    const names = useMemo(() => new Map(squad.players.map(p => [p.item.key, p.item.name])), [squad]);
    const group = useMemo(() => {
        const shown = board ?? result;
        const g = courtGroup(shown.outlook, shown.lineup);
        return {
            ...g,
            rows: g.rows.map(r => ({
                ...r,
                tag: turns ? turnDay(turns.turnOf.get(clubOf(r.player)), turns.days) ?? 'no game' : null,
            })),
        };
    }, [board, result, turns]);

    return (
        <div className="space-y-3">
            {toolbar}
            <TeamCourt
                group={group}
                photos={photos}
                crests={crests}
                expected
                editable={Boolean(onBan)}
                onRemove={onBan}
                removeTitle="Leave him out: search again without him"
                marks={marks}
                onOpenPlayer={onOpenPlayer}
            />
            <p className="text-center text-xs text-gray-500">Don&apos;t like someone? Tap his x and the ideas change.</p>
            {!board && <CaptainPlan fielded={fielded} turns={turns} names={names} />}
        </div>
    );
}
