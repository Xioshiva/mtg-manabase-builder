// On the play against on the draw, and whether a land can go.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { playAndDraw, findCut, judgeCut } from '../public/lib/playdraw.js';
import { runAnalysis, buildModel } from '../public/lib/analysis.js';
import { fillerSpell } from '../public/lib/optimize.js';
import { inlineSimulator } from '../public/lib/pool.js';
import { parseDecklist, indexCards } from '../public/lib/decklist.js';
import { getFormat } from '../public/lib/formats.js';
import { raw, card, spell, basicLandDef, standard, izzetText } from './helpers.js';

const toy = (cards) => {
  const all = [...cards, fillerSpell()];
  return { model: { cards: all, format: standard }, counts: all.map((d) => d.count), filler: all.length - 1 };
};
const cutOf = (t, opts = {}) => findCut(t.model, t.counts, { filler: t.filler, games: 4000, ...opts }, inlineSimulator);
const bears = (n) => spell('Bear', '{1}{G}', 2, n);

test('the draw sees a card more, so it hits more land drops and floods more', async () => {
  const t = toy([bears(36), basicLandDef('G', 24)]);
  const { play, draw } = await playAndDraw(t.model, t.counts, { games: 4000 }, inlineSimulator);
  assert.ok(draw.curve.turns[3].hitLandDrop > play.curve.turns[3].hitLandDrop + 0.03);
  assert.ok(draw.curve.floodRate > play.curve.floodRate);
  assert.equal(play.combo, null);
});

test('a flooded cheap deck can cut a land, a land-light expensive one cannot', async () => {
  const many = await cutOf(toy([bears(30), basicLandDef('G', 30)]));
  assert.equal(many.play.answer, 'yes');
  assert.equal(many.draw.answer, 'yes');
  const few = await cutOf(toy([spell('Giant', '{4}{G}', 5, 40), basicLandDef('G', 20)]));
  assert.equal(few.play.answer, 'no');
  assert.equal(few.draw.answer, 'no');
});

test('the off-color land is the one to cut, unless it is locked', async () => {
  const t = toy([bears(36), basicLandDef('G', 20), basicLandDef('U', 4)]);
  for (const s of Object.values(await cutOf(t))) assert.equal(t.model.cards[s.cut].name, 'Island');
  for (const s of Object.values(await cutOf(t, { games: 1000, stays: (i) => i === 2 }))) assert.equal(t.model.cards[s.cut].name, 'Forest');
});

test('surveil lands are never cut, and nothing is when they are all there is', async () => {
  const t = toy([spell('Bolt', '{R}', 1, 36), card('Thundering Falls', 4), basicLandDef('U', 10), basicLandDef('R', 10)]);
  for (const s of Object.values(await cutOf(t, { games: 1000 }))) for (const i of [s.cut, ...s.others]) assert.ok(!t.model.cards[i].land.surveil);
  assert.deepEqual(await cutOf(toy([spell('Bolt', '{R}', 1, 56), card('Thundering Falls', 4)])), { play: null, draw: null });
});

test('the answer weighs mana, then castable spells, then the combo', () => {
  const r = (mana, onCurve, combo) => ({
    curve: { manaSpent: mana, castOnCurve: onCurve, batchMana: Array(10).fill(mana) },
    combo: combo === undefined ? null : { combo: { score: combo }, batchScores: Array(10).fill(combo) },
  });
  const from = r(20, 0.9, 0.5);
  assert.deepEqual(judgeCut(from, r(19.8, 0.9, 0.5)), { answer: 'no', why: 'mana' });
  assert.deepEqual(judgeCut(from, r(19.95, 0.9, 0.5)), { answer: 'close', why: 'mana' });
  assert.deepEqual(judgeCut(from, r(20.1, 0.88, 0.5)), { answer: 'close', why: 'curve' });
  assert.deepEqual(judgeCut(from, r(20.1, 0.89, 0.48)), { answer: 'close', why: 'combo' });
  assert.deepEqual(judgeCut(from, r(20, 0.89, 0.5)), { answer: 'yes', why: null });
});

test('an analysis reports both sides by land name, with the combo when there is one', async () => {
  const { model } = buildModel(parseDecklist(izzetText), indexCards(raw), standard);
  const r = await runAnalysis({ model, games: 500, optimize: false, lockedLands: ['Island'], combo: { text: 'Opt + Shock', turns: 6 } });
  for (const s of ['play', 'draw']) {
    assert.equal(r.playDraw.sides[s].combo.combo.turns.length, 6);
    assert.ok(r.current.lands.some((l) => l.name === r.playDraw.cut[s].cut));
    assert.notEqual(r.playDraw.cut[s].cut, 'Island');
  }
});

test('the commander formats have no play or draw report', async () => {
  const { model } = buildModel(parseDecklist(izzetText), indexCards(raw), standard);
  for (const id of ['commander', 'duel']) {
    const r = await runAnalysis({ model: { ...model, format: getFormat(id) }, games: 200, optimize: false });
    assert.equal(r.playDraw, null);
    assert.ok(r.current);
  }
});
