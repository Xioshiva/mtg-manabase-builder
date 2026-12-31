// Tuning a manabase by hand (the Tune page): one fixed list of cards, any number of versions of
// it (count per card), and the same shuffled games for all of them, so a change of one land shows
// up as the difference it makes and not as luck.
import { buildModel, deckColors, markKeyCards } from './analysis.js';
import { ensureBasics, countSources, sourcesNeeded, recommendLandCount, deckStats, sourceFloor, keepsFloor } from './recommend.js';
import { fillerSpell, isOfferable, isGoodDual, WORTH_A_CARD, pairedGain, pickCandidates, pickOnBudget } from './optimize.js';
import { createBudget, priceOf } from './budget.js';
import { deckSlots, landsWanted, score } from './sim.js';
import { parseCombos, resolveCombos } from './combo.js';
import { commanderOdds } from './commander.js';
import { isKeeper } from './cards.js';
import { cardKey, changeCount, keepPool } from './decklist.js';
import { copyLimit } from './formats.js';

const sum = (xs) => xs.reduce((a, b) => a + b, 0);

// parsed: from parseDecklist. extras: Scryfall cards that aren't in the deck but may be added.
// The deck's own cards come first and keep their order, so adding extras never changes the
// games an existing version plays.
// keyCards: names of the player's key cards (see withKeys in sim.js).
export function createTuner({ parsed, cardData, format, extras = [], keyCards = [] }) {
  const built = buildModel(parsed, cardData, format);
  const cards = ensureBasics(built.model.cards, deckColors(built.model.cards));
  const filler = cards.push(fillerSpell()) - 1;
  const known = new Set(cards.map((d) => cardKey(d.name)));
  const fresh = extras.filter((c) => !known.has(cardKey(c.name)) && known.add(cardKey(c.name)));
  if (fresh.length) {
    // Built together with the deck, so the commander's color identity applies to them too.
    const data = new Map(cardData);
    for (const c of fresh) data.set(cardKey(c.name), c);
    const wide = buildModel({ ...parsed, main: [...parsed.main, ...fresh.map((c) => ({ name: c.name, count: 0 }))] }, data, format).model.cards;
    const names = new Set(fresh.map((c) => c.name));
    cards.push(...wide.filter((d) => !d.count && names.has(d.name)));
  }
  markKeyCards(cards, keyCards);
  const start = cards.map((d) => d.count);
  return {
    cards, filler, start, format,
    colors: deckColors(cards),
    size: sum(start),
    wantLands: landsWanted(cards),
    unknown: built.unknown, illegal: built.illegal, warnings: built.warnings,
    model: { cards, format, slots: deckSlots(cards) },
  };
}

// Versions are kept by name, { cardKey: count }, so they outlive a change of the card list.
export function toNames(tuner, counts) {
  return Object.fromEntries(tuner.cards.map((d, i) => [cardKey(d.name), counts[i]]).filter(([, n], i) => n > 0 && i !== tuner.filler));
}
export function fromNames(tuner, names) {
  return tuner.cards.map((d, i) => (i === tuner.filler ? 0 : names[cardKey(d.name)] ?? 0));
}

export const landTotal = (tuner, counts) => sum(counts.filter((_, i) => tuner.cards[i].land));

// How many cards the version is short of the deck it started from (negative: too many).
export const missing = (tuner, counts) => tuner.size - sum(counts.filter((_, i) => i !== tuner.filler));

// What is really played: empty slots become a colorless two-mana spell, so taking a land out
// doesn't also make the deck smaller.
export function playedCounts(tuner, counts) {
  const gap = Math.max(0, missing(tuner, counts));
  return counts.map((n, i) => (i === tuner.filler ? gap : n));
}

const withCounts = (tuner, counts) => tuner.cards.map((d, i) => ({ ...d, count: counts[i] }));

// Colored sources against what the spells need, and the land count formula. No simulation.
export function sourceCheck(tuner, counts) {
  const cards = withCounts(tuner, counts);
  const have = countSources(cards);
  const { need, why } = sourcesNeeded(tuner.format, landTotal(tuner, counts), cards);
  const { count: recommended, usual } = recommendLandCount(tuner.format, deckStats(cards));
  return {
    rows: tuner.colors.map((c) => ({ color: c, have: have[c], need: need[c], why: why[c] ?? '' })),
    recommended, usual,
  };
}

// What the lands cost: { total, unpriced }. owned: copies per card that are free.
export function landCost(tuner, counts, prices, owned = null) {
  const unpriced = [];
  let cents = 0;
  tuner.cards.forEach((d, i) => {
    const pay = d.land ? Math.max(0, counts[i] - (owned?.[i] ?? 0)) : 0;
    if (!pay) return;
    const p = priceOf(d, prices);
    if (p === null) unpriced.push(d.name);
    else cents += Math.round(p * 100) * pay;
  });
  return { total: cents / 100, unpriced };
}

export function readCombo(tuner, counts, text) {
  if (!text?.trim()) return null;
  return resolveCombos(parseCombos(text), withCounts(tuner, counts));
}

// Plays one version: { curve, combo, commanders }, where combo is null without one (or when this
// version can't complete it), and commanders (see commander.js) without a commander.
export async function playVersion(tuner, counts, { games = 10000, play = 'both', combo = '', turns = 8 } = {}, sim) {
  const played = [playedCounts(tuner, counts)];
  const read = readCombo(tuner, counts, combo);
  const [curve, forCombo, commanders] = await Promise.all([
    sim.simulateMany(tuner.model, played, { games, play, wantLands: tuner.wantLands }),
    read?.lines.length ? sim.simulateMany(tuner.model, played, { games, play, turns, combo: { lines: read.lines } }) : null,
    commanderOdds(tuner.model, played, { games, play, wantLands: tuner.wantLands }, sim),
  ]);
  return { curve: curve[0], combo: forCombo ? forCombo[0] : null, commanders: commanders ? commanders[0] : null };
}

// 'better', 'worse' or 'close': whether b clearly beats a on the games they both played.
export function verdict(a, b) {
  const { gain, se } = pairedGain(a, b);
  if (Math.abs(gain) <= Math.max(0.0005, 2 * se)) return 'close';
  return gain > 0 ? 'better' : 'worse';
}

// The best single swaps of one land for another, best first:
// [{ from, to, gain, clear, cost, shown, helps, hurts }], with indexes into tuner.cards. cost is
// the change in price, shown the change in the headline number, helps and hurts the spells it
// changes the most (see spellChanges). Surveil lands, lands that make two or more mana and lands
// that do more than make mana are never swapped out, a single-copy deck's good duals only for a
// gain worth a card, and lands with a drawback the simulator doesn't play are never swapped in.
// locked: cardKeys of lands that must stay.
// limit, prices, owned: only swaps that fit the budget. Over the budget already, only swaps that
// save real money, however they score.
// combo with forCombo: judge by the combo instead of the curve.
export async function suggestSwaps(tuner, counts, opts, sim) {
  const { play = 'both', combo = '', turns = 8, forCombo = false, prices = null, limit = null, owned = null, locked = new Set(),
    games = 10000, quickGames = 400, pool = 16, confirm = 10, show = 5, onProgress = () => {} } = opts;
  const { format, colors } = tuner;
  const cards = withCounts(tuner, counts);
  const lands = landTotal(tuner, counts);
  const room = (i) => cards[i].land.isBasic || (counts[i] < copyLimit(cards[i], format) && isOfferable(cards[i].land, format));
  // Only lands with room for another copy take a place: a Commander deck's own duals would fill the pool.
  const picks = limit === null ? pickCandidates(cards, colors, pool, room)
    : pickOnBudget(cards, colors, pool, createBudget(cards, { limit, prices, owned }), lands, format.maxCopies).filter(room);
  const into = new Set(picks);
  cards.forEach((d, i) => { if (d.land && (d.basicColor ? colors.includes(d.basicColor) : counts[i] > 0)) into.add(i); });

  const cost = (c) => (prices ? landCost(tuner, c, prices, owned).total : 0);
  const now = cost(counts);
  const over = limit === null ? 0 : now - limit;
  const floor = sourceFloor(format, sourcesNeeded(format, lands, cards).need);
  let swaps = [];
  cards.forEach((d, from) => {
    if (!d.land || !counts[from] || isKeeper(d.land) || locked.has(cardKey(d.name)) || locked.has(cardKey(d.frontName || d.name))) return;
    for (const to of into) {
      if (to === from || !room(to)) continue;
      if (limit !== null && priceOf(cards[to], prices) === null) continue;
      const next = counts.slice();
      next[from]--; next[to]++;
      if (!keepsFloor(cards, counts, next, floor)) continue;
      swaps.push({ from, to, next, cost: cost(next) - now });
    }
  });
  if (over > 0) {
    const most = Math.max(0, ...swaps.map((s) => -s.cost));
    swaps = swaps.filter((s) => s.cost < 0 && -s.cost >= Math.min(over, most / 2) - 1e-9);
  } else if (limit !== null) swaps = swaps.filter((s) => s.cost <= -over + 1e-9);
  if (!swaps.length) return [];

  const lines = forCombo ? readCombo(tuner, counts, combo)?.lines : null;
  const simOpts = lines?.length ? { play, turns, combo: { lines } } : { play, wantLands: tuner.wantLands };
  const run = (list, n, seed) => sim.simulateMany(tuner.model, list.map((c) => playedCounts(tuner, c)), { ...simOpts, games: n, seed });
  onProgress(`Trying ${swaps.length} swaps`);
  // Screened on one set of games and checked on another, so a lucky swap doesn't pass.
  const [start, ...quick] = (await run([counts, ...swaps.map((s) => s.next)], quickGames, 777)).map(score);
  const ranked = swaps.map((s, k) => ({ ...s, quick: quick[k] })).sort((a, b) => b.quick - a.quick);
  // Swaps that have to gain more get places of their own, so they don't crowd out the others,
  // and are only checked when the quick look shows at least half of it.
  const strict = (s) => over <= 0 && isGoodDual(cards[s.from].land, colors, format);
  const top = [...ranked.filter((s) => !strict(s)).slice(0, confirm), ...ranked.filter((s) => strict(s) && s.quick - start >= WORTH_A_CARD / 2).slice(0, Math.ceil(confirm / 2))];
  onProgress(`Checking the best ${top.length}`);
  const [before, ...after] = await run([counts, ...top.map((s) => s.next)], games, 778);
  return top.map(({ from, to, cost: c }, k) => {
    const { gain } = pairedGain(before, after[k]);
    return { from, to, cost: c, gain, clear: verdict(before, after[k]) === 'better', shown: headline(after[k]) - headline(before), ...spellChanges(before, after[k]) };
  }).filter((s) => !strict(s) || s.gain >= WORTH_A_CARD)
    .sort((a, b) => b.gain - a.gain).slice(0, show);
}

// The spell a swap makes castable on curve more often, and the one it costs the most, as
// { name, by }, or null when no spell moves by a point. A small average gain can hide both.
function spellChanges(before, after) {
  if (before.combo) return { helps: null, hurts: null };
  const old = new Map(before.spells.map((s) => [s.name, s.onCurve]));
  const moves = after.spells.map((s) => ({ name: s.name, by: s.onCurve - old.get(s.name) })).sort((a, b) => b.by - a.by);
  const best = moves[0], worst = moves[moves.length - 1];
  return { helps: best?.by >= 0.01 ? best : null, hurts: worst?.by <= -0.01 ? worst : null };
}

// The number a swap is shown by: spells castable on curve, or the combo by the last turn.
const headline = (r) => (r.combo ? r.combo.turns[r.combo.turns.length - 1].win : r.castOnCurve);

// The decklist with the version's counts. Sideboard and commander stay as they are, except in
// Limited, where the sideboard holds the rest of the pool.
export function toDeck(tuner, counts, deck) {
  let out = deck;
  tuner.cards.forEach((d, i) => {
    const delta = i === tuner.filler ? 0 : counts[i] - tuner.start[i];
    if (delta) out = changeCount(out, 'main', d.name, delta);
  });
  if (tuner.format.fromPool) {
    const basics = new Set(tuner.cards.filter((d) => d.land?.isBasic).map((d) => cardKey(d.name)));
    out = keepPool(deck, out, (name) => basics.has(cardKey(name)));
  }
  return out;
}
