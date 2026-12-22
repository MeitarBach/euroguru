import { useCallback, useState } from 'react';
import { loadStored, storeValue } from '../columns';
import usePrefsSynced from './usePrefsSynced';

/**
 * My Teams' budgets and the team optimizer's settings, remembered and synced with the
 * account (lib/prefs.js):
 *
 *   { teams: { <team id> | "draft": { budget, tradesLeft, tradesRound } },
 *     build: { budget, ahead, reliable, skipGtd, skipOut } }
 *
 * A team's budget is its CREDITS total on the official site - its players' value plus
 * the bank - which only you know; `tradesLeft` counts down as trades are applied, for
 * `tradesRound` only. `teamIds` (your teams' ids) lets a write drop deleted teams.
 */
const KEY = 'euroguru.teamsOptimizer';
const LEGACY_BUDGET = 'euroguru.optimizerBudget'; // the one budget My Teams had before

function load() {
    const stored = loadStored(KEY, null);
    if (stored && typeof stored === 'object') return { teams: stored.teams ?? {}, build: stored.build ?? {} };
    let legacy = null;
    try {
        legacy = window.localStorage.getItem(LEGACY_BUDGET);
    } catch { /* none */ }
    return legacy ? { teams: { draft: { budget: legacy } }, build: { budget: legacy } } : { teams: {}, build: {} };
}

export default function useOptimizerPrefs(teamIds = null) {
    const [doc, setDoc] = useState(load);
    usePrefsSynced(() => setDoc(load()));

    const write = useCallback((next) => {
        setDoc(next);
        storeValue(KEY, next);
    }, []);

    const forTeam = useCallback((id) => doc.teams?.[id ?? 'draft'] ?? {}, [doc]);
    const setTeam = useCallback((id, patch) => {
        const key = id ?? 'draft';
        const teams = { ...doc.teams, [key]: { ...doc.teams?.[key], ...patch } };
        if (teamIds) {
            for (const k of Object.keys(teams)) if (k !== 'draft' && !teamIds.includes(k)) delete teams[k];
        }
        write({ ...doc, teams });
    }, [doc, teamIds, write]);
    const setBuild = useCallback((patch) => write({ ...doc, build: { ...doc.build, ...patch } }), [doc, write]);

    return { forTeam, setTeam, build: doc.build ?? {}, setBuild };
}
