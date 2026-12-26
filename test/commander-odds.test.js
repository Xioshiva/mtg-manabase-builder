// The odds of casting the commander by each turn, checked against exact probabilities.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeCard, basicLandDef } from '../public/lib/cards.js';
import { simulate } from '../public/lib/sim.js';
import { commanderOdds, COMMANDER_TURNS } from '../public/lib/commander.js';
import { runAnalysis } from '../public/lib/analysis.js';
import { inlineSimulator as sim } from '../public/lib/pool.js';
import { getFormat } from '../public/lib/formats.js';
import { spell } from './helpers.js';

const duel = getFormat('duel');
const anyHand = { ...duel, keepRanges: { 7: [0, 7] }, keepCountsRocks: false };
const lead = (name, cost, cmc) => ({ ...spell(name, cost, cmc, 1, { type: 'Legendary Creature — Test' }), commander: 1 });
const filler = (n) => spell('Filler', '{9}{9}', 18, n);

// The chance of at least k hits among n cards from a library of N with K hits.
function atLeast(k, n, K, N) {
  const lf = (x) => { let s = 0; for (let i = 2; i <= x; i++) s += Math.log(i); return s; };
  const C = (a, b) => (b < 0 || b > a ? -Infinity : lf(a) - lf(b) - lf(a - b));
  let p = 0;
  for (let h = k; h <= Math.min(n, K); h++) p += Math.exp(C(K, h) + C(N - K, n - h) - C(N, n));
  return p;
}

test('a mono-colored commander matches the exact odds of drawing its lands', async () => {
  // Hands without a land always go back, so the odds are those of a hand that has one.
  const cards = [lead('Leader', '{2}{R}', 3), basicLandDef('R', 40), filler(59)];
  const [[c]] = await commanderOdds({ cards, format: anyHand }, [null], { games: 20000, play: 'play' }, sim);
  assert.equal(c.name, 'Leader');
  assert.equal(c.turns.length, COMMANDER_TURNS);
  const landless = 1 - atLeast(1, 7, 40, 99);
  for (const { turn, cast } of c.turns) {
    // Three lands among 7 + (turn - 1) cards, less the games whose first seven had none.
    let late = 0;
    if (turn >= 4) late = landless * atLeast(3, turn - 1, 40, 92);
    const exact = turn < 3 ? 0 : (atLeast(3, 6 + turn, 40, 99) - late) / (1 - landless);
    assert.ok(Math.abs(cast - exact) < 0.012, `turn ${turn}: ${cast} vs ${exact}`);
  }
});

test('the odds never fall, agree with the on-curve number, and leave the other results alone', async () => {
  const cards = [lead('Leader', '{1}{R}{G}', 3), basicLandDef('R', 19), basicLandDef('G', 19), spell('Rock', '{2}', 2, 10, { type: 'Artifact', text: '{T}: Add one mana of any color.' }), spell('Two', '{1}{G}', 2, 51)];
  const opts = { games: 3000, seed: 12345 };
  const [[c]] = await commanderOdds({ cards, format: duel }, [null], opts, sim);
  for (let k = 1; k < c.turns.length; k++) assert.ok(c.turns[k].cast >= c.turns[k - 1].cast);
  assert.equal(c.turns[0].cast, 0);
  const usual = simulate({ cards, format: duel }, opts);
  assert.equal(usual.commanders, undefined);
  const onCurve = usual.spells.find((s) => s.name === 'Leader').onCurve;
  assert.ok(c.turns[2].cast >= onCurve - 1e-9 && c.turns[2].cast < onCurve + 0.02, `${c.turns[2].cast} vs ${onCurve}`);
});

test('mana made earlier in the same turn counts', async () => {
  // Turn 2: two lands, a rock that costs one and makes two, then a three-mana commander.
  const ring = spell('Ring', '{1}', 1, 59, { type: 'Artifact', text: '{T}: Add {C}{C}.' });
  const [[c]] = await commanderOdds({ cards: [lead('Leader', '{3}{R}', 4), basicLandDef('R', 40), ring], format: duel }, [null], { games: 1000 }, sim);
  assert.ok(c.turns[1].cast > 0.8, `${c.turns[1].cast}`);
});

test('partners each get their odds, also in Duel Commander, where only one is cast', async () => {
  const cards = [lead('Left', '{1}{R}', 2), lead('Right', '{3}{R}', 4), basicLandDef('R', 40), filler(58)];
  const [both] = await commanderOdds({ cards, format: duel }, [null], { games: 2000 }, sim);
  assert.deepEqual(both.map((c) => c.name), ['Left', 'Right']);
  assert.ok(both[0].turns[1].cast > 0.8);
  assert.ok(both[1].turns[9].cast > 0.8, `${both[1].turns[9].cast}`);
});

test('the analysis reports them for Commander formats only', async () => {
  const cards = [lead('Leader', '{1}{R}', 2), basicLandDef('R', 38), spell('Two', '{1}{R}', 2, 61)];
  const r = await runAnalysis({ model: { cards, format: duel }, games: 200, optimize: false });
  assert.equal(r.current.commanders[0].turns.length, COMMANDER_TURNS);
  assert.equal(await commanderOdds({ cards: cards.slice(1), format: duel }, [null], {}, sim), null);
  assert.equal(await commanderOdds({ cards, format: getFormat('modern') }, [null], {}, sim), null);
});
