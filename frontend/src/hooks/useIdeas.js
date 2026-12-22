import { useEffect, useRef, useState } from 'react';

const NONE = [];

/**
 * Ideas from a generator (lib/optimizer/ideas.js), one search at a time with a pause for
 * the screen between, until there are `want` or no more. `start` makes the generator - a
 * new `start` (memoise it) begins again, a bigger `want` goes on. While the first new idea
 * is not in, the old ones stay, `stale`.
 */
export default function useIdeas(start, want) {
    const run = useRef(null);
    const [state, setState] = useState({ start: null, ideas: NONE, busy: false, ended: false });
    useEffect(() => {
        if (!start) return undefined;
        if (run.current?.start !== start) run.current = { start, steps: start(), ideas: NONE, ended: false };
        const r = run.current;
        let timer = null;
        const step = () => {
            if (r.ideas.length < want && !r.ended) {
                const { value, done } = r.steps.next();
                if (done) r.ended = true;
                else if (value) r.ideas = [...r.ideas, value];
            }
            const busy = r.ideas.length < want && !r.ended;
            if (r.ideas.length || !busy) setState({ start, ideas: r.ideas, busy, ended: r.ended });
            if (busy) timer = setTimeout(step, 0);
        };
        timer = setTimeout(step, 0);
        return () => clearTimeout(timer);
    }, [start, want]);

    const stale = state.start !== start;
    return { ideas: start ? state.ideas : NONE, busy: Boolean(start) && (stale || state.busy), stale, ended: !stale && state.ended };
}
