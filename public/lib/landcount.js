// How many lands to play. The deck is played with a few more and a few fewer lands, and the counts
// are judged on the spells it casts on curve, the mana it spends early and how often it floods,
// with Frank Karsten's formula as the anchor (in Commander, a number between it and what real decks
// play). No single number of these can pick a count: the more lands, the more spells are castable on
// curve, and the fewer, the less a deck floods.
import { inlineSimulator } from './pool.js';
import { landsWanted, withKeys } from './sim.js';
import { isKeeper } from './cards.js';
import { pairedGain } from './optimize.js';

// The weights, against one point of castable spells. They were picked on the real decks in
// test/fixtures/real, so that the suggested counts come close to what those decks play.
const EARLY_MANA = 3; // mana spent by turn 5, as a share of what the deck spends now
const FLOOD = 0.4;
const FROM_ANCHOR = 0.01; // times the square of the distance to the anchor, in lands
export const ABOUT_AS_GOOD = 0.015; // a count this close to the best one is no reason to change

// The deck's card counts with `delta` more lands. Lands trade places with the spells that keep the
// average mana value where it is, so the counts differ in lands and not in how heavy the deck is.
// `orig`: the counts to start from. Returns null when nothing is left to trade.
export function withLands(cards, orig, delta, { stays = () => false, pieces = new Set() } = {}) {
  const c = orig.slice();
  const spells = cards.map((_, i) => i).filter((i) => cards[i].spell && !cards[i].land && !cards[i].filler && orig[i] > 0);
  const sums = () => spells.reduce(([n, t], i) => [n + c[i], t + c[i] * cards[i].spell.cmc], [0, 0]);
  const [n0, t0] = sums();
  if (!n0) return delta ? null : c;
  const avg = t0 / n0;
  const free = spells.filter((i) => !cards[i].commander);
  // Cards that dig, make mana or matter most to the player stay, if anything else can go.
  const plain = free.filter((i) => { const s = cards[i].spell; return !s.effect && !s.find && !s.mana && !s.ramp && !cards[i].mdfcLand && !s.costReduction && !s.free && !cards[i].key && !pieces.has(i); });
  const sign = Math.sign(delta);
  for (let k = 0; k < Math.abs(delta); k++) {
    const [n, t] = sums();
    const usable = (list) => list.filter((i) => sign < 0 || c[i] > 0);
    const from = [plain, free.filter((i) => !pieces.has(i)), free].map(usable).find((l) => l.length);
    if (!from || n - sign <= 0) return null;
    const off = (i) => Math.abs((t - sign * cards[i].spell.cmc) / (n - sign) - avg) + (sign > 0 && c[i] === 1 ? 0.001 : 0);
    const spell = from.reduce((a, b) => (off(b) < off(a) ? b : a));
    // Basics come and go first: more of the one the deck has most of.
    const lands = cards.map((_, i) => i).filter((i) => cards[i].land && (sign > 0 ? !!cards[i].basicColor : c[i] > 0 && !stays(i) && !isKeeper(cards[i].land)));
    const basics = lands.filter((i) => cards[i].basicColor);
    const pool = basics.length ? basics : lands;
    if (!pool.length) return null;
    const land = pool.reduce((a, b) => (c[b] > c[a] ? b : a));
    c[spell] -= sign;
    c[land] += sign;
  }
  return c;
}

// The counts worth trying: two either side of the deck's own, and as far as the anchor (see
// recommendLandCount).
export function countsToTry(lands, anchor) {
  const to = Math.round(anchor) - lands;
  const lo = Math.max(-6, Math.min(-2, to - 1)), hi = Math.min(6, Math.max(2, to + 1));
  return Array.from({ length: hi - lo + 1 }, (_, k) => lo + k);
}

// Plays the deck with each number of lands. Resolves to one row per count that could be made:
// { delta, lands, castOnCurve, goal, fourthLandOnTurn4, floodRate, manaSpent, earlyMana, combo }.
export async function landCountSweep(model, deltas, opts = {}) {
  const { cards } = model;
  const orig = cards.map((d) => d.count);
  const pieces = new Set((opts.comboOpts?.combo.lines ?? []).flatMap((l) => l.needs.map((n) => n.ci)));
  const lands = cards.reduce((a, d) => a + (d.land ? d.count : 0), 0);
  const tried = deltas.map((delta) => ({ delta, counts: withLands(cards, orig, delta, { stays: opts.stays, pieces }) })).filter((x) => x.counts);
  const sim = opts.sim ?? inlineSimulator;
  const games = opts.games ?? 3000, seed = opts.seed ?? 99;
  const variants = tried.map((t) => t.counts);
  const results = await sim.simulateMany(model, variants, { turns: 7, play: 'both', ...opts.simOpts, games, seed, wantLands: landsWanted(cards) });
  const forCombo = opts.comboOpts ? await sim.simulateMany(model, variants, { ...opts.comboOpts, games, seed }) : null;
  const now = tried.findIndex((t) => t.delta === 0);
  return tried.map(({ delta }, k) => {
    const r = results[k];
    return {
      delta, lands: lands + delta,
      ...sameSpells(r, cards),
      fourthLandOnTurn4: r.turns[3] ? r.turns[3].hitLandDrop : 0,
      floodRate: r.floodRate,
      manaSpent: r.manaSpent,
      earlyMana: r.turns[4]?.manaSpent ?? r.manaSpent,
      ...(forCombo ? { combo: forCombo[k].combo, comboGain: now < 0 ? null : pairedGain(forCombo[now], forCombo[k]) } : {}),
    };
  });
}

// The on-curve average with every spell weighing what it does in the deck itself, so a count isn't
// better or worse for the spell it was traded with.
function sameSpells(r, cards) {
  const copies = new Map(cards.filter((d) => d.spell && !(d.spell.costReduction && !d.spell.domain) && !d.spell.free).map((d) => [d.name, d.count]));
  const keys = new Map(cards.filter((d) => d.spell && d.key).map((d) => [d.name, d.count]));
  const average = (weights) => {
    let n = 0, sum = 0;
    for (const s of r.spells ?? []) { const w = weights.get(s.name) ?? 0; n += w; sum += w * s.onCurve; }
    return n ? sum / n : null;
  };
  const castOnCurve = average(copies) ?? 0;
  return { castOnCurve, goal: withKeys(castOnCurve, average(keys)) };
}

// The count to play, from the rows of landCountSweep: { count, low, high, why, best }. Every count
// from low to high is about as good. The deck's own count wins when it is one of them.
// anchor: from recommendLandCount. forCombo: judge by the combo instead.
// cut: what findCut says about one land less, { play, draw }, so the two never contradict.
// why: 'keep' (yours is best or as good), 'more' or 'fewer'.
export function adviseLandCount(rows, { anchor, forCombo = false, cut = null }) {
  const now = rows.find((r) => r.delta === 0);
  if (!now) return null;
  let good;
  if (forCombo && now.combo) {
    // Counts whose lead over the deck's own could be luck are no better.
    const lead = (r) => (r.comboGain.gain > Math.max(0.003, 2 * r.comboGain.se) ? r.comboGain.gain : 0);
    const top = Math.max(...rows.map(lead));
    good = rows.filter((r) => (top ? lead(r) >= top - 0.003 : r === now || Math.abs(r.comboGain.gain) <= Math.max(0.003, 2 * r.comboGain.se)));
    good.best = rows.find((r) => lead(r) === top && (top || r === now));
  } else {
    const value = (r) => r.goal + EARLY_MANA * (now.earlyMana ? r.earlyMana / now.earlyMana : 1) - FLOOD * r.floodRate - FROM_ANCHOR * (r.lands - anchor) ** 2;
    const best = rows.reduce((a, b) => (value(b) > value(a) ? b : a));
    good = rows.filter((r) => value(best) - value(r) <= ABOUT_AS_GOOD);
    good.best = best;
  }
  let low = Math.min(...good.map((r) => r.lands)), high = Math.max(...good.map((r) => r.lands));
  let count = good.includes(now) ? now.lands : good.best.lands;
  const answers = cut && [cut.play, cut.draw].filter(Boolean).map((c) => c.answer);
  if (answers?.length && !forCombo) {
    if (answers.every((a) => a === 'no')) { count = Math.max(count, now.lands); low = Math.max(low, now.lands); }
    // More lands only when the deck would miss the ones it has.
    if (count > now.lands && !answers.includes('no')) { count = high = now.lands; low = Math.min(low, count); }
    if (count === now.lands && answers.every((a) => a === 'yes')) low = Math.min(low, now.lands - 1);
    high = Math.max(high, count);
  }
  return { count, low, high, best: good.best.lands, why: count === now.lands ? 'keep' : count > now.lands ? 'more' : 'fewer' };
}
