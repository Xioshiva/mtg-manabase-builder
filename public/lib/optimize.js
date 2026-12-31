// Hill-climbing search over the land slots. Each step tries swapping one land for
// another (basic for basic, basic for a dual, ...) and keeps the swap that scores
// best in simulation. All candidates are simulated on the same shuffles (same seed)
// so differences come from the lands, not from luck. `sim` (see pool.js) runs the
// simulations, on several threads when it can.
import { score } from './sim.js';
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

// Playing every swap of a big land list takes too long: 30 lands make 900 of them. This plays each
// land against the deck's main basic instead, once going out (`outs`) and once coming in (`ins`),
// and adds the two up. Resolves to a function that guesses the gain of a swap (from, to), or to
// null when the deck has no basic to compare with. `run` plays a list of land counts.
async function sketchSwaps(cards, counts, outs, ins, run) {
  const ref = cards.map((d, i) => i).filter((i) => cards[i].land?.isBasic && counts[i] > 0).sort((a, b) => counts[b] - counts[a])[0];
  if (ref === undefined) return null;
  const moved = (from, to) => { const c = counts.slice(); c[from]--; c[to]++; return c; };
  outs = outs.filter((i) => i !== ref && counts[i] > 0);
  ins = ins.filter((i) => i !== ref);
  const [now, ...rs] = (await run([counts, ...outs.map((i) => moved(i, ref)), ...ins.map((i) => moved(ref, i))])).map(score);
  const out = new Map(outs.map((i, k) => [i, rs[k] - now]));
  const into = new Map(ins.map((i, k) => [i, rs[outs.length + k] - now]));
  return (from, to) => (out.get(from) ?? 0) + (into.get(to) ?? 0);
}

// Puts the deck's own good duals (`own`: its counts) back into the lands a search found, in place
// of a land it added, wherever that costs less than WORTH_A_CARD. Resolves to the new counts.
export async function keepOwnDuals(model, own, found, { deckColors, games, seed = 779, sim, simOpts, floor = null, budget = null }) {
  const { cards, format } = model;
  const run = (variants, n) => sim.simulateMany(model, variants, { ...simOpts, games: n, seed });
  let counts = found.slice();
  const moved = (c, [from, to]) => { const next = c.slice(); next[from]--; next[to]++; return next; };
  const allowed = (c, step) => { const next = moved(c, step); return keepsFloor(cards, c, next, floor) && (!budget || budget.fits(next)); };
  // The swaps [added land, own dual] that are still open.
  const open = (c) => {
    const backs = [];
    cards.forEach((d, to) => {
      if (c[to] >= own[to] || !isGoodDual(d.land, deckColors, format)) return;
      cards.forEach((e, from) => { if (e.land && c[from] > own[from] && allowed(c, [from, to])) backs.push([from, to]); });
    });
    return backs;
  };
  for (;;) {
    const backs = open(counts);
    if (!backs.length) return counts;
    const unique = (k) => [...new Set(backs.map((x) => x[k]))];
    const guess = backs.length > 5 ? await sketchSwaps(cards, counts, unique(0), unique(1), (v) => run(v, Math.ceil(games / 10))) : null;
    const best = (list) => (guess ? list.map((x) => ({ x, g: guess(...x) })).sort((a, b) => b.g - a.g).map((y) => y.x) : list);
    // The best-looking swaps on top of each other: keep them up to the first that costs too much.
    const chain = [counts];
    while (chain.length <= 6) {
      const [step] = best(open(chain.at(-1)));
      if (!step) break;
      chain.push(moved(chain.at(-1), step));
    }
    const rs = await run(chain, games);
    let k = 0;
    while (k + 1 < chain.length && pairedGain(rs[k], rs[k + 1]).gain > -WORTH_A_CARD) k++;
    if (!k) {
      // Not even the first. The guess can be off, so look at the runners-up before giving up.
      const others = (guess ? best(backs).slice(1, 8) : backs.slice(1)).map((x) => moved(counts, x));
      const gains = others.length ? (await run(others, games)).map((r, j) => ({ c: others[j], gain: pairedGain(rs[0], r).gain })).sort((a, b) => b.gain - a.gain) : [];
      if (!gains.length || gains[0].gain <= -WORTH_A_CARD) return counts;
      counts = gains[0].c;
    } else counts = chain[k];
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

// The same simulator, but it remembers what it has played. Two searches of one deck often end in
// the same place, and then the second one gets its last steps for free. Only for one `model` card
// list and one set of slots: the memory goes by card counts.
export function rememberGames(sim) {
  const known = new Map();
  return {
    ...sim,
    async simulateMany(model, variants, opts) {
      const { games, seed, play, turns, combo } = opts;
      const settings = `${games}|${seed}|${play}|${turns}|${!!combo}|`;
      const keys = variants.map((counts) => settings + counts.join());
      const fresh = [...new Set(keys)].filter((k) => !known.has(k));
      const played = fresh.length ? await sim.simulateMany(model, fresh.map((k) => variants[keys.indexOf(k)]), opts) : [];
      fresh.forEach((k, i) => known.set(k, played[i]));
      return keys.map((k) => known.get(k));
    },
  };
}

const SKETCH_KEEP = 60;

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
      : pickCandidates(cards, deckColors, max, (i) => !cards[i].locked && (cards[i].count > 0 || isOfferable(cards[i].land, model.format)));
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
  const rank = async (steps, n) => {
    const s = (await run(steps.map(apply), n, seed)).map(score);
    return steps.map((step, k) => ({ step, s: s[k] })).sort((a, b) => b.s - a.s).map((x) => x.step);
  };
  // Commander decks have the longest lists, so there only the swaps that look best in a sketch are
  // played themselves. With four copies the lists are shorter, and playing them all finds slightly
  // better lands (0.2 points on a five-color deck).
  const sketch = async (swaps, flexList) => {
    const guess = maxCopies > 1 || flexList.length * 8 > swaps.length ? null : await sketchSwaps(cards, counts, flexList, flexList, (v) => run(v, quickGames, seed));
    if (!guess) return screen(swaps);
    const ranked = swaps.map((step) => ({ step, g: guess(...step[0]) })).sort((a, b) => b.g - a.g).map((x) => x.step);
    return [...await rank(ranked.slice(0, SKETCH_KEEP), quickGames), ...ranked.slice(SKETCH_KEEP)];
  };
  // A long list gets half the games first, and only its better part the rest.
  const screen = async (steps) => {
    const keep = Math.max(24, Math.ceil(steps.length / 3));
    if (steps.length < keep * 1.5) return rank(steps, quickGames);
    const rough = await rank(steps, Math.ceil(quickGames / 2));
    return [...await rank(rough.slice(0, keep), quickGames), ...rough.slice(keep)];
  };
  const bestOf = async (steps) => {
    // Most steps are no better, and a quarter of the games is enough to see that for the clear
    // cases and to pick the few that deserve all of them.
    if (steps.length && games >= 2000) {
      const n = Math.ceil(games / 4);
      const [now, ...tries] = await run([counts, ...steps.map(apply)], n, seed + 1);
      steps = steps.map((step, k) => ({ step, ...pairedGain(now, tries[k]) })).filter((x) => x.gain + 2 * x.se > minGain)
        .sort((a, b) => b.gain - a.gain).slice(0, confirm).map((x) => x.step);
    }
    const good = [];
    (steps.length ? await run(steps.map(apply), games, seed + 1) : []).forEach((r, k) => {
      const { gain, se } = pairedGain(current, r);
      if (gain > Math.max(minGain, 2 * se)) good.push({ gain, r, step: steps[k] });
    });
    good.sort((a, b) => b.gain - a.gain);
    return good.length ? { ...good[0], others: good.slice(1).map((x) => x.step) } : null;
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
    const ranked = await sketch(swaps, flexList);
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
    // A swap worth making once is often worth making again: try up to three more of it right away.
    // Where it can't be repeated (single copies), try the other good swaps on top of it instead.
    const more = [];
    for (let k = 1; k <= 3; k++) {
      const step = Array(k).fill(best.step).flat();
      if (!allowed(step) || !fits(step)) break;
      more.push(step);
    }
    if (!more.length) {
      let step = [];
      for (const x of best.others) if (allowed([...step, ...x]) && fits([...step, ...x])) more.push(step = [...step, ...x]);
    }
    const again = more.length ? await run(more.map(apply), games, seed + 1) : [];
    let next = counts;
    for (let k = 0; k < again.length; k++) {
      const { gain, se } = pairedGain(current, again[k]);
      if (gain <= Math.max(minGain, 2 * se)) break;
      next = apply(more[k]);
      current = again[k];
    }
    counts = next;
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
