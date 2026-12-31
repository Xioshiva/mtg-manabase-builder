// Starting-point recommendations: land count from Karsten's formula, and how many
// sources of each color the spells need, from the hypergeometric distribution.
import { COLOR_ORDER, COLOR_BITS, popcount } from './mana.js';
import { basicLandDef, landColors } from './cards.js';
import { playedSize } from './formats.js';

export function deckStats(cards) {
  let spells = 0, cmcSum = 0, cheap = 0, mdfc = 0, lands = 0, nonLandMana = 0, freeMana = 0;
  for (const d of cards) {
    if (!d.count) continue;
    if (d.land) { lands += d.count; continue; }
    if (!d.spell || d.filler) continue;
    spells += d.count;
    cmcSum += d.count * d.spell.cmc;
    if (d.spell.cmc <= 2 && (d.spell.effect || d.producesManaNonLand || d.spell.ramp?.count > 0)) cheap += d.count;
    if (d.mdfcLand) mdfc += d.count;
    if (d.producesManaNonLand) nonLandMana += d.count;
    if (d.producesManaNonLand && d.spell.cmc === 0) freeMana += d.count;
  }
  return { spells, lands, avgCmc: spells ? cmcSum / spells : 0, cheapDrawOrRamp: cheap, mdfc, nonLandMana, freeMana };
}

// In Commander the formula asks for more lands than people play, and the advice settles in between.
// This is how far the anchor moves from the formula to the real decks. It is over a half because the
// simulation leans to more lands by itself, and it grows with free mana (up to four sources),
// because the formula was made for casual decks. The advice then ends up halfway, on average.
const likeRealDecks = (freeMana) => 0.6 + 0.05 * Math.min(4, freeMana);

// Returns { exact, count, mdfcCredit, usual, anchor }: the formula's number, exact and rounded, what
// decks like this one usually play (null where that isn't known) and the number, not rounded, that
// the advice in landcount.js stays close to.
export function recommendLandCount(format, stats) {
  const exact = format.landFormula(stats.avgCmc, stats.cheapDrawOrRamp, playedSize(format, stats.spells + stats.lands));
  // Spell//land MDFCs act like roughly half a land each.
  const mdfcCredit = 0.5 * stats.mdfc;
  const formula = exact - mdfcCredit;
  const freeMana = stats.freeMana ?? 0;
  const usual = format.usualLands ? format.usualLands(stats.avgCmc, freeMana) - mdfcCredit : null;
  const anchor = usual === null ? formula : formula + likeRealDecks(freeMana) * (usual - formula);
  return { exact, count: Math.round(formula), mdfcCredit, usual: usual === null ? null : Math.round(usual), anchor };
}

const logFact = [0];
const logC = (n, k) => {
  if (k < 0 || k > n) return -Infinity;
  while (logFact.length <= n) logFact.push(logFact[logFact.length - 1] + Math.log(logFact.length));
  return logFact[n] - logFact[k] - logFact[n - k];
};

// P(at least `need` colored sources | at least `landsNeeded` lands) among `seen` cards.
export function sourceProbability(deckSize, lands, sources, seen, need, landsNeeded) {
  let joint = 0, cond = 0;
  const total = logC(deckSize, seen);
  for (let a = 0; a <= Math.min(sources, seen); a++) {
    for (let b = 0; b <= Math.min(lands - sources, seen - a); b++) {
      if (a + b < landsNeeded) continue;
      const p = Math.exp(logC(sources, a) + logC(lands - sources, b) + logC(deckSize - lands, seen - a - b) - total);
      cond += p;
      if (a >= need) joint += p;
    }
  }
  return cond ? joint / cond : 0;
}

export function sourcesNeeded(format, landCount, cards, target = 0.9) {
  const need = { W: 0, U: 0, B: 0, R: 0, G: 0 };
  const why = {};
  // The library is what's left after the commander; partners leave 98 cards.
  const commanders = cards.reduce((a, d) => a + (d.count && d.commander ? d.commander : 0), 0);
  const spells = cards.reduce((a, d) => a + (d.land || d.filler ? 0 : d.count), 0);
  const library = (format.librarySize ?? playedSize(format, spells + landCount)) - Math.max(0, commanders - 1);
  for (const d of cards) {
    if (!d.count || !d.spell || d.filler) continue;
    // A card played for a cheaper cost first (warp, evoke) needs that cost's colors early.
    const { altCost } = d.spell;
    const turn = Math.min(7, Math.max(1, Math.round(altCost ? d.spell.curveTurn : d.spell.cmc)));
    for (const c of COLOR_ORDER) {
      const k = (altCost?.cost ?? d.spell.cost).pips.filter((p) => p === COLOR_BITS[c]).length;
      if (!k) continue;
      const seen = format.handSize + turn - 1;
      let s = k;
      while (s < landCount && sourceProbability(library, landCount, s, seen, k, turn) < target) s++;
      if (s > need[c]) { need[c] = s; why[c] = `${d.name}: ${('{' + c + '}').repeat(k)} on turn ${turn}`; }
    }
  }
  return { need, why };
}

// Lands that make each color. A fetch counts for the colors of the lands in the deck it
// can find, the way Karsten counts them.
export function countSources(cards) {
  const have = { W: 0, U: 0, B: 0, R: 0, G: 0 };
  for (const d of cards) {
    if (!d.count || !d.land) continue;
    let m = landColors(d.land);
    const f = d.land.fetch;
    if (f) {
      m &= ~f.types;
      for (const t of cards) {
        if (t.count && t.land && !t.land.fetch && (t.land.types & f.types) && (!f.basicOnly || t.land.isBasic)) m |= landColors(t.land);
      }
    }
    for (const c of COLOR_ORDER) if (m & COLOR_BITS[c]) have[c] += d.count;
  }
  return have;
}

// The fewest sources of each color a suggested change may leave, for formats that protect a
// splash: on the average card the last source of a splash always looks worth a basic of the main
// color, but it leaves the splashed cards dead in hand. Null for the other formats.
export function sourceFloor(format, need) {
  return format.splashSources ? Object.fromEntries(COLOR_ORDER.map((c) => [c, Math.min(format.splashSources, need[c])])) : null;
}

// Whether going from the lands in `before` to `after` keeps every color above the floor, or at
// least takes nothing from a color that is under it already.
export function keepsFloor(cards, before, after, floor) {
  if (!floor) return true;
  const sources = (counts) => countSources(cards.map((d, i) => (d.land ? { land: d.land, count: counts[i] } : d)));
  const had = sources(before), has = sources(after);
  return COLOR_ORDER.every((c) => has[c] >= Math.min(floor[c], had[c]));
}

// Fill `basics` slots one at a time with the color furthest below its need.
export function splitBasics(cards, basics, need, demand) {
  const have = countSources(cards);
  const colors = COLOR_ORDER.filter((c) => demand[c] > 0);
  const out = Object.fromEntries(colors.map((c) => [c, 0]));
  if (!colors.length) return out;
  const totalDemand = colors.reduce((a, c) => a + demand[c], 0);
  for (let i = 0; i < basics; i++) {
    let best = colors[0], bestScore = -Infinity;
    for (const c of colors) {
      const deficit = need[c] - have[c];
      const share = demand[c] / totalDemand - (have[c] / Math.max(1, basics));
      const score = deficit > 0 ? 1000 + deficit : share;
      if (score > bestScore) { bestScore = score; best = c; }
    }
    out[best]++; have[best]++;
  }
  return out;
}

export function ensureBasics(cards, colors) {
  for (const c of colors) {
    if (!cards.some((d) => d.basicColor === c || (d.land && d.land.isBasic && d.land.mask === COLOR_BITS[c]))) {
      cards.push(basicLandDef(c, 0));
    }
  }
  for (const d of cards) {
    if (d.land && d.land.isBasic && popcount(d.land.mask) === 1 && !d.basicColor) {
      d.basicColor = COLOR_ORDER.find((c) => d.land.mask === COLOR_BITS[c]);
    }
  }
  return cards;
}
