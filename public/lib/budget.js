// What a manabase costs, and whether it fits a budget. Prices are per copy, in euros or dollars.
// Basic lands (snow basics too) are free. Sums are kept in cents so they add up exactly.
import { cardKey } from './decklist.js';

export const CURRENCIES = { eur: { id: 'eur', sign: '€' }, usd: { id: 'usd', sign: '$' } };

export function formatMoney(amount, currency = 'eur') {
  return (CURRENCIES[currency] ?? CURRENCIES.eur).sign + amount.toFixed(2);
}

// What was typed as a budget: a number of 0 or more ("12.50" or "12,50"), or null for no budget.
export function parseBudget(text) {
  const t = String(text ?? '').trim().replace(/^[€$]\s*|\s*[€$]$/g, '').replace(',', '.');
  if (!t) return null;
  const n = Number(t);
  if (!Number.isFinite(n) || n < 0) throw new Error(`"${text}" isn't a budget. Type an amount such as 25 or 12.50.`);
  return n;
}

// Price of one copy of the card (0 for basics), or null when Scryfall has none.
export function priceOf(d, prices) {
  if (d.land?.isBasic) return 0;
  return prices[cardKey(d.name)] ?? prices[cardKey(d.frontName || d.name.split(' // ')[0])] ?? null;
}

// cards: the full card list; every counts array below follows its order.
// limit: the most to spend. prices: { cardKey(name): price }.
// owned: copies already owned per card, which cost nothing (all 0 by default).
export function createBudget(cards, { limit, prices, owned = null }) {
  const cents = cards.map((d) => {
    const p = priceOf(d, prices);
    // Without a price a land can't be shown to fit, unless the user insists on it.
    return p === null ? (d.locked ? 0 : Infinity) : Math.round(p * 100);
  });
  let max = Math.round(limit * 100);
  const toPay = (i, count) => { const n = count - (owned?.[i] ?? 0); return n > 0 ? n * cents[i] : 0; };
  const spend = (counts) => counts.reduce((sum, n, i) => (cards[i].land ? sum + toPay(i, n) : sum), 0);
  return {
    spend,
    fits: (counts) => spend(counts) <= max,
    left: (counts) => max - spend(counts),
    // Cost of the last of `count` copies, and of one more.
    last: (i, count) => (count > (owned?.[i] ?? 0) ? cents[i] : 0),
    next: (i, count) => (count >= (owned?.[i] ?? 0) ? cents[i] : 0),
    get max() { return max; },
    // Locked lands can cost more than the limit; then nothing else may add to it.
    raiseTo(amount) { max = Math.max(max, amount); },
  };
}

const countsOf = (list) => list.map((d) => d.count);

// Fills up to `slots` with the best-looking lands that share out what is left of the budget, so
// one expensive land doesn't use it all up. `order`: card indexes, best first; `maxCount` on a card caps
// its copies. Returns how many it filled.
export function fillWithin(list, order, slots, budget) {
  for (let k = 0; k < slots; k++) {
    const share = budget.left(countsOf(list)) / (slots - k);
    const i = order.find((j) => !list[j].locked && list[j].count < list[j].maxCount && budget.next(j, list[j].count) <= share);
    if (i === undefined) return k;
    list[i].count++;
  }
  return slots;
}

// Takes out the most expensive unlocked copies until the rest fits. Returns the indexes taken out.
export function cutToFit(list, budget) {
  const out = [];
  while (!budget.fits(countsOf(list))) {
    let worst = -1;
    list.forEach((d, i) => {
      if (!d.land || d.locked || !d.count || !budget.last(i, d.count)) return;
      if (worst < 0 || budget.last(i, d.count) > budget.last(worst, list[worst].count)) worst = i;
    });
    if (worst < 0) break;
    list[worst].count--;
    out.push(worst);
  }
  return out;
}
