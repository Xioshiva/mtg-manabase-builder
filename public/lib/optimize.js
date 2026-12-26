// Hill-climbing search over the land slots. Each step tries swapping one land for
// another (basic for basic, basic for a dual, ...) and keeps the swap that scores
// best in simulation. All candidates are simulated on the same shuffles (same seed)
// so differences come from the lands, not from luck. `sim` (see pool.js) runs the
// simulations, on several threads when it can.
import { score, landsWanted } from './sim.js';
import { inlineSimulator } from './pool.js';
import { COLOR_ORDER, COLOR_BITS, popcount } from './mana.js';
import { landColors, isKeeper } from './cards.js';
import { keepsFloor } from './recommend.js';

function cloneCards(cards) {
  return cards.map((d) => ({ ...d }));
}

export function landMaskOf(L) {
  return landColors(L);
}

// Rough prior so the search tries the most promising duals first.
export function candidateQuality(L, deckMask) {
  const useful = popcount(landMaskOf(L) & deckMask);
  const etb = { untapped: 3, shock: 3, fast: 2.5, fastTwo: 2.2, earlyTurns: 2.5, slow: 2, check: 2, reveal: 2, basic: 2, controlPerm: 1.5, behold: 1.5, lowLife: 1.2, multiplayer: 1, opponentLands: 1.1, tapped: 1, unknown: 0.5 }[L.etb] ?? 1;
  // Lotus Field, bounce lands and Urza's Saga cost you lands; offer them after real duals.
  const drawback = (L.sacrifice ? 15 : 0) + (L.leavesAfter ? 15 : 0) + (L.bounce ? 2 : 0);
  return useful * 10 + etb + (L.surveil ? 0.5 : 0) + (L.fetch ? 1 : 0) - drawback;
}

// Lands the search may add. Not those with a drawback the simulator doesn't play, those that hand
// an opponent creatures (Forbidden Orchard), nor, outside Commander, those that need a commander or
// the opponent's lands (Command Tower, Exotic Orchard).
export function isOfferable(L, format) {
  return !L.catch && !L.helpsOpponent && !(L.identity && !format?.commander);
}

// In a deck of single copies, one good dual for another moves the score by a fraction of a point,
// which isn't worth a new card. The deck's own duals that usually enter untapped are only swapped
// out for this much.
export const WORTH_A_CARD = 0.01;
export function isGoodDual(L, deckColors, format) {
  if (format.maxCopies !== 1 || !L || L.isBasic || isKeeper(L)) return false;
  if (['tapped', 'unknown'].includes(L.etb) || (['multiplayer', 'opponentLands'].includes(L.etb) && !format.multiplayer)) return false;
  return popcount(landMaskOf(L) & deckColors.reduce((m, c) => m | COLOR_BITS[c], 0)) >= 2;
}

// Puts the deck's own good duals (`own`: its counts) back into the lands a search found, in place
// of a land it added, wherever that costs less than WORTH_A_CARD. Resolves to the new counts.
export async function keepOwnDuals(model, own, found, { deckColors, games, seed = 779, sim, simOpts, floor = null, budget = null }) {
  const { cards, format } = model;
  let counts = found.slice();
  for (;;) {
    const back = [];
    cards.forEach((d, i) => {
      if (counts[i] >= own[i] || !isGoodDual(d.land, deckColors, format)) return;
      cards.forEach((e, j) => {
        if (!e.land || counts[j] <= own[j]) return;
        const c = counts.slice();
        c[i]++; c[j]--;
        if (keepsFloor(cards, counts, c, floor) && (!budget || budget.fits(c))) back.push(c);
      });
    });
    if (!back.length) return counts;
    const [now, ...rs] = await sim.simulateMany(model, [counts, ...back], { ...simOpts, games, seed });
    const best = rs.map((r, k) => ({ c: back[k], gain: pairedGain(now, r).gain })).sort((a, b) => b.gain - a.gain)[0];
    if (best.gain <= -WORTH_A_CARD) return counts;
    counts = best.c;
  }
}

// The most promising lands for the deck's colors, best first. `ok(i)` can leave some out.
export function pickCandidates(cards, deckColors, max = 10, ok = () => true) {
  const deckMask = deckColors.reduce((m, c) => m | COLOR_BITS[c], 0);
  const scored = [];
  for (let i = 0; i < cards.length; i++) {
    const d = cards[i];
    if (!d.land || d.land.isBasic || !ok(i)) continue;
    const m = landMaskOf(d.land);
    const useful = popcount(m & deckMask);
    if (useful < 2 && !(d.land.fetch && deckColors.length > 1)) continue;
    scored.push({ i, q: candidateQuality(d.land, deckMask) + (d.count ? 100 : 0) });
  }
  scored.sort((a, b) => b.q - a.q);
  return scored.slice(0, max).map((s) => s.i);
}

// How much better `b` is than `a`, and the standard error of that difference. Both played the
// same games, so the batch-by-batch differences are far steadier than either score.
export function pairedGain(a, b) {
  return paired(score(b) - score(a), a.batchScores, b.batchScores);
}
// The same for the mana spent.
export function pairedMana(a, b) {
  return paired(b.manaSpent - a.manaSpent, a.batchMana, b.batchMana);
}
function paired(gain, xs, ys) {
  const n = Math.min(xs?.length ?? 0, ys?.length ?? 0);
  if (n < 5) return { gain, se: 0 };
  const d = Array.from({ length: n }, (_, k) => ys[k] - xs[k]);
  const m = d.reduce((x, y) => x + y, 0) / n;
  return { gain, se: Math.sqrt(d.reduce((x, y) => x + (y - m) ** 2, 0) / (n - 1) / n) };
}

// The lands to search with a budget: half the best-looking ones, half the best-looking cheap ones
// (at most an even share of the budget each). Among equals the cheapest comes first, and in
// four-copy formats two lands that play the same are enough.
export function pickOnBudget(cards, deckColors, max, budget, landCount, maxCopies = 4) {
  const price = (i) => budget.next(i, cards[i].count);
  const deckMask = deckColors.reduce((m, c) => m | COLOR_BITS[c], 0);
  const alike = new Map();
  const order = pickCandidates(cards, deckColors, cards.length, (i) => cards[i].count > 0 || price(i) <= budget.max)
    .sort((a, b) => (cards[b].count > 0) - (cards[a].count > 0) || candidateQuality(cards[b].land, deckMask) - candidateQuality(cards[a].land, deckMask) || price(a) - price(b))
    .filter((i) => {
      if (cards[i].count > 0 || maxCopies < 4) return true;
      const { utility, sink, notes, typeLine, legendary, ...plays } = cards[i].land;
      const key = JSON.stringify(plays);
      alike.set(key, (alike.get(key) ?? 0) + 1);
      return alike.get(key) <= 2;
    });
  const share = budget.max / Math.max(1, landCount);
  // The deck's own lands are always in; they don't use up the places of new ones.
  const own = order.filter((i) => cards[i].count > 0);
  const fresh = order.filter((i) => !cards[i].count);
  const cheap = fresh.filter((i) => price(i) <= share).slice(0, Math.ceil(max / 2));
  return [...own, ...[...new Set([...cheap, ...fresh])].slice(0, max)];
}

export async function optimizeLands(model, opts = {}) {
  const {
    games = 4000, quickGames = 400, seed = 777, maxIter = 40, maxCopies = 4, confirm = 5, pairFrom = 12,
    minGain = 0.0005, // smaller gains aren't worth changing a card for
    deckColors = [], onProgress = () => {}, sim = inlineSimulator, simOpts = {},
    floor = null, // from sourceFloor(): colored sources the swaps have to leave
    budget = null, // from createBudget(): every manabase it keeps fits in it
  } = opts;
  const cards = cloneCards(model.cards);
  const base = { ...model, cards }; // counts vary, the card list and its slots stay
  let counts = cards.map((d) => d.count);
  // Search the most promising lands first. When no swap among them helps any more, widen the
  // pool, so a land the rough ranking undervalues still gets its chance.
  const pools = [].concat(opts.maxCandidates ?? [10, 30]).map((max) => {
    const flex = new Set();
    cards.forEach((d, i) => { if (d.land && !d.locked && (d.land.isBasic || d.count > 0)) flex.add(i); });
    const picks = budget ? pickOnBudget(cards, deckColors, max, budget, cards.reduce((n, d) => n + (d.land ? d.count : 0), 0), maxCopies)
      : pickCandidates(cards, deckColors, max, (i) => cards[i].count > 0 || isOfferable(cards[i].land, model.format));
    for (const i of picks) if (!cards[i].locked) flex.add(i);
    return [...flex];
  });
  let pool = 0;
  const cap = (i) => (cards[i].land.isBasic ? Infinity : cards[i].maxCount ?? maxCopies);
  // A step is one swap [from, to], or two made together.
  const apply = (step) => { const c = counts.slice(); for (const [from, to] of step) { c[from]--; c[to]++; } return c; };
  const allowed = (step) => { const c = apply(step); return step.every(([from, to]) => c[from] >= 0 && c[to] <= cap(to)) && keepsFloor(cards, counts, c, floor); };
  const fits = (step) => !budget || budget.fits(apply(step));
  const saves = ([from, to]) => budget.last(from, counts[from]) > budget.next(to, counts[to]);
  // Steps are screened on one set of shuffles and confirmed on another, so a step
  // that only looked good by luck in the screen doesn't get accepted.
  const run = (variants, n, sd) => sim.simulateMany(base, variants, { ...simOpts, games: n, seed: sd });
  const screen = async (steps) => {
    const s = (await run(steps.map(apply), quickGames, seed)).map(score);
    return steps.map((step, k) => ({ step, s: s[k] })).sort((a, b) => b.s - a.s).map((x) => x.step);
  };
  const bestOf = async (steps) => {
    let best = null;
    (await run(steps.map(apply), games, seed + 1)).forEach((r, k) => {
      const { gain, se } = pairedGain(current, r);
      if (gain > Math.max(minGain, 2 * se) && (!best || gain > best.gain)) best = { gain, r, step: steps[k] };
    });
    return best;
  };

  let [current] = await run([counts], games, seed + 1);
  const start = score(current);
  // Bounded by steps, not time, so a slow machine or fewer threads still finds the same lands.
  for (let iter = 0; iter < maxIter; iter++) {
    onProgress({ iter: iter + 1, maxIter, score: score(current) });
    const flexList = pools[pool];
    const swaps = [];
    for (const from of flexList) {
      for (const to of flexList) {
        const tl = cards[to].land;
        if (to === from || (tl.isBasic && !deckColors.some((c) => tl.mask === COLOR_BITS[c]))) continue;
        if (allowed([[from, to]])) swaps.push([[from, to]]);
      }
    }
    if (!swaps.length) break;
    const ranked = await screen(swaps);
    let best = await bestOf(ranked.filter(fits).slice(0, confirm));
    if (!best) {
      // No single swap helps. Two together still can: a second check land pays off only once
      // there are more lands of its types.
      // Pair up the best swap into each land, so the pairs aren't ten versions of one idea.
      const near = [];
      for (const [x] of ranked) if (near.length < pairFrom && !near.some((y) => y[1] === x[1])) near.push(x);
      const pairs = near.flatMap((x, i) => near.slice(i).map((y) => [x, y]));
      if (budget) {
        // Swaps that free money pay for the ones that don't fit: the best one out of each land.
        const savers = [];
        for (const [x] of ranked) if (savers.length < pairFrom && saves(x) && !savers.some((y) => y[0] === x[0])) savers.push(x);
        for (const x of near) if (!fits([x])) for (const y of savers) if (!near.includes(y)) pairs.push([x, y]);
      }
      const steps = pairs.filter((p) => allowed(p) && fits(p));
      if (steps.length) best = await bestOf((await screen(steps)).slice(0, confirm));
    }
    if (!best && (pool + 1 >= pools.length || pools[pool + 1].length <= flexList.length)) {
      // The quick screen can miss a small but real gain, so before stopping, play the best swap
      // into each land in full.
      const into = [];
      for (const step of ranked) if (fits(step) && !into.some((x) => x[0][1] === step[0][1])) into.push(step);
      best = await bestOf(into.slice(confirm));
    }
    if (!best) {
      if (pool + 1 < pools.length && pools[pool + 1].length > flexList.length) { pool++; continue; }
      break;
    }
    counts = apply(best.step);
    current = best.r;
  }
  cards.forEach((d, i) => { d.count = counts[i]; });
  return { cards, startScore: start, finalScore: score(current) };
}

// A colorless two-mana spell that stands in for a card that was taken out.
export function fillerSpell() {
  return {
    name: '(filler spell)', filler: true, count: 0, land: null, mdfcLand: null, notes: [],
    spell: { cost: { generic: 2, pips: [], twobrid: [], x: 0 }, cmc: 2, isCreature: true, effect: null },
  };
}

// Re-run the deck with a few more or fewer lands. Extra lands replace the most
// expensive spell; fewer lands are replaced by a colorless two-mana filler spell.
export async function landCountSweep(model, deltas, opts = {}) {
  const tried = [];
  const wantLands = landsWanted(model.cards);
  const filler = fillerSpell();
  const base = [...cloneCards(model.cards), filler];
  // For a combo deck, cut a card that does nothing for the combo if there is one.
  const pieces = new Set((opts.comboOpts?.combo.lines ?? []).flatMap((l) => l.needs.map((n) => n.ci)));
  const cutOrder = (d, i) => (pieces.has(i) ? -1000 : 0) - (pieces.size && (d.spell.effect || d.spell.find || d.spell.mana || d.spell.etbMana) ? 100 : 0) + d.spell.cmc;
  for (const delta of deltas) {
    const cards = cloneCards(base);
    const fillerIdx = cards.length - 1;
    const basics = () => cards.map((d, i) => i).filter((i) => cards[i].land && cards[i].land.isBasic && cards[i].basicColor);
    let ok = true;
    for (let k = 0; k < Math.abs(delta); k++) {
      if (delta > 0) {
        const b = basics();
        if (!b.length) { ok = false; break; }
        b.sort((x, y) => cards[x].count - cards[y].count);
        cards[b[b.length - 1]].count++;
        let worst = -1;
        cards.forEach((d, i) => {
          if (d.spell && !d.filler && !d.commander && d.count > 0 && (worst < 0 || cutOrder(d, i) > cutOrder(cards[worst], worst))) worst = i;
        });
        if (worst < 0) { ok = false; break; }
        cards[worst].count--;
      } else {
        const b = basics().filter((i) => cards[i].count > 0);
        if (!b.length) { ok = false; break; }
        b.sort((x, y) => cards[y].count - cards[x].count);
        cards[b[0]].count--;
        cards[fillerIdx].count++;
      }
    }
    if (!ok) continue;
    tried.push({ delta, lands: cards.reduce((a, d) => a + (d.land ? d.count : 0), 0), counts: cards.map((d) => d.count) });
  }
  const sim = opts.sim ?? inlineSimulator;
  const results = await sim.simulateMany({ ...model, cards: base }, tried.map((t) => t.counts), {
    turns: 7, play: 'both', ...opts.simOpts, games: opts.games ?? 3000, seed: opts.seed ?? 99, wantLands,
  });
  const forCombo = opts.comboOpts ? await sim.simulateMany({ ...model, cards: base }, tried.map((t) => t.counts), {
    ...opts.comboOpts, games: opts.games ?? 3000, seed: opts.seed ?? 99,
  }) : null;
  return tried.map(({ delta, lands }, k) => {
    const r = results[k];
    return {
      delta, lands,
      castOnCurve: r.castOnCurve,
      fourthLandOnTurn4: r.turns[3] ? r.turns[3].hitLandDrop : 0,
      floodRate: r.floodRate,
      manaSpent: r.manaSpent,
      ...(forCombo ? { combo: forCombo[k].combo } : {}),
    };
  });
}
