/**
 * Turning bestSquads' answers for 0..K trades into the choices worth showing.
 * Pure, so Node can run it.
 */
import { TRADE_MARGIN } from './rules.js';

/**
 * { cards, recommended }: one card per number of trades that does better than fewer -
 * { k, squad, gain (over the first card, usually keeping the squad), marginal (over the
 * card before) } - and the recommended card: the most value once each trade has paid
 * TRADE_MARGIN. `results[k]` is the best squad with at most k trades, or null.
 */
export function tradeCards(results) {
    const cards = [];
    for (let k = 0; k < (results?.length ?? 0); k++) {
        const squad = results[k];
        if (!squad) continue;
        const prev = cards[cards.length - 1];
        if (prev && squad.value <= prev.squad.value + 1e-6) continue; // no better with more trades
        cards.push({ k, squad });
    }
    const base = cards[0]?.squad.value ?? 0;
    cards.forEach((card, i) => {
        card.gain = card.squad.value - base;
        card.marginal = i ? card.squad.value - cards[i - 1].squad.value : 0;
    });
    const worth = (card) => card.squad.value - TRADE_MARGIN * card.squad.trades;
    const recommended = cards.reduce((best, card) => (!best || worth(card) > worth(best) + 1e-9 ? card : best), null);
    return { cards, recommended };
}
