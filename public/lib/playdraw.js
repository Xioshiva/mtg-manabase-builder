// On the play against on the draw: how the odds differ, and for each one whether the deck can go
// down a land and which land is the best one to cut.
import { fillerSpell, pairedGain, pairedMana } from './optimize.js';
import { landsWanted } from './sim.js';
import { isKeeper } from './cards.js';
import { sourcesNeeded, sourceFloor, keepsFloor } from './recommend.js';

export const SIDES = ['play', 'draw'];
// One land less always makes spells a little harder to cast on curve. Up to this much is a fair
// price for a spell in its place, as long as the deck spends as much mana as before.
export const FAIR_LOSS = 0.015;
const NEEDED = 0.005; // the share of its mana a deck must lose to need the land

// The results of one manabase on the play and on the draw: { play: { curve, combo }, draw: ... }.
// combo is null without one. comboOpts: { turns, combo: { lines } }.
export async function playAndDraw(model, counts, { games = 10000, wantLands, comboOpts = null } = {}, sim) {
  const run = async (play) => {
    const [curve, combo] = await Promise.all([
      sim.simulateMany(model, [counts], { games, play, wantLands }),
      comboOpts ? sim.simulateMany(model, [counts], { ...comboOpts, games, play }) : null,
    ]);
    return { curve: curve[0], combo: combo ? combo[0] : null };
  };
  const [play, draw] = await Promise.all(SIDES.map(run));
  return { play, draw };
}

// What one land less does, from the results before and after: { answer, why }.
// 'no'    the deck spends clearly less mana by the last turn, so it needs the land
// 'close' it spends a little less mana, or as much but gives up more than a fair share of its
//         castable spells or its combo (why: 'mana', 'curve' or 'combo')
// 'yes'   it spends as much or more, and the spells stay about as castable
export function judgeCut(before, after) {
  const mana = pairedMana(before.curve, after.curve);
  const drop = -mana.gain / before.curve.manaSpent;
  const clear = -mana.gain > 2 * mana.se;
  if (clear && drop > NEEDED) return { answer: 'no', why: 'mana' };
  if (before.curve.castOnCurve - after.curve.castOnCurve > FAIR_LOSS) return { answer: 'close', why: 'curve' };
  if (before.combo && after.combo) {
    const { gain, se } = pairedGain(before.combo, after.combo);
    if (gain < -Math.max(0.005, 2 * se)) return { answer: 'close', why: 'combo' };
  }
  return clear && drop > NEEDED / 5 ? { answer: 'close', why: 'mana' } : { answer: 'yes', why: null };
}

// Tries taking out one copy of each land, with a blank two-mana spell in its place, on the play
// and on the draw. Resolves to { play, draw }, each { answer, why, cut, others, before, after } with
// indexes into model.cards (cut: the best land to take out, others: the ones about as good), or
// null when every land has to stay. Surveil lands and lands that do more than make mana always
// stay, as do those stays(i) names and, in Limited, the last sources of a splash.
// The model needs a filler card: `filler` is its index.
export async function findCut(model, counts, { filler, stays = () => false, games = 10000, quickGames = 2000, confirm = 5, wantLands, comboOpts = null, onProgress = () => {} }, sim) {
  const without = (i) => { const c = counts.slice(); c[i]--; c[filler]++; return c; };
  // In Limited the last sources of a splash stay too.
  const played = model.cards.map((d, i) => ({ ...d, count: counts[i] }));
  const floor = sourceFloor(model.format, sourcesNeeded(model.format, played.reduce((n, d) => n + (d.land ? d.count : 0), 0), played).need);
  const lands = model.cards.map((_, i) => i).filter((i) => {
    const L = model.cards[i].land;
    return L && counts[i] > 0 && !isKeeper(L) && !stays(i) && keepsFloor(model.cards, counts, without(i), floor);
  });
  if (!lands.length) return { play: null, draw: null };
  const out = {};
  for (const play of SIDES) {
    const where = play === 'play' ? 'on the play' : 'on the draw';
    let top = lands;
    if (lands.length > confirm) {
      onProgress(`Trying ${lands.length} cuts ${where}`);
      const quick = await sim.simulateMany(model, [counts, ...lands.map(without)], { games: quickGames, play, wantLands, seed: 777 });
      top = lands.map((i, k) => ({ i, gain: pairedGain(quick[0], quick[k + 1]).gain })).sort((a, b) => b.gain - a.gain).slice(0, confirm).map((x) => x.i);
    }
    // Checked on other games than the quick look, so a lucky cut doesn't win.
    onProgress(`Checking the best ${top.length === 1 ? 'cut' : `${top.length} cuts`} ${where}`);
    const [before, ...after] = await sim.simulateMany(model, [counts, ...top.map(without)], { games, play, wantLands, seed: 778 });
    const ranked = top.map((i, k) => ({ i, r: after[k], gain: pairedGain(before, after[k]).gain })).sort((a, b) => b.gain - a.gain);
    // Among cuts that are about as good, the one that leaves the most mana to spend.
    const [best, ...others] = ranked.filter((x) => { const { gain, se } = pairedGain(ranked[0].r, x.r); return x === ranked[0] || gain > -Math.max(0.001, 2 * se); })
      .sort((a, b) => b.r.manaSpent - a.r.manaSpent);
    const combo = comboOpts ? await sim.simulateMany(model, [counts, without(best.i)], { ...comboOpts, games, play, seed: 778 }) : [null, null];
    const was = { curve: before, combo: combo[0] }, is = { curve: best.r, combo: combo[1] };
    out[play] = { ...judgeCut(was, is), cut: best.i, others: others.map((x) => x.i), before: was, after: is };
  }
  return out;
}

// The whole section for a deck that isn't in a tuner: cards as runAnalysis has them.
export async function playDrawReport({ cards, format }, opts, sim) {
  const model = { cards: [...cards, fillerSpell()], format };
  const counts = model.cards.map((d) => d.count);
  const o = { wantLands: landsWanted(cards), ...opts };
  const cut = await findCut(model, counts, { ...o, filler: counts.length - 1 }, sim);
  // The search already played the deck on both sides.
  const sides = cut.play ? { play: cut.play.before, draw: cut.draw.before } : await playAndDraw(model, counts, o, sim);
  const name = (i) => cards[i].name;
  return { sides, cut: Object.fromEntries(SIDES.map((s) => [s, cut[s] && { ...cut[s], cut: name(cut[s].cut), others: cut[s].others.map(name) }])) };
}
