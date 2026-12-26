// What the land search leaves alone in a Commander deck, from Alexey's Winota list (2026-12-26).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeCard, isKeeper, landColors, basicLandDef } from '../public/lib/cards.js';
import { isOfferable, isGoodDual, keepOwnDuals, WORTH_A_CARD, pairedGain } from '../public/lib/optimize.js';
import { inlineSimulator } from '../public/lib/pool.js';
import { getFormat } from '../public/lib/formats.js';
import { card, spell } from './helpers.js';

const commander = getFormat('commander');
const land = (name, oracle_text, count = 1) => normalizeCard({ name, type_line: 'Land', mana_cost: '', cmc: 0, oracle_text }, count);

test('lands that make two or more mana are kept', () => {
  for (const [name, text] of [
    ['Ancient Tomb', '{T}: Add {C}{C}. This land deals 2 damage to you.'],
    ['City of Traitors', 'When you play another land, sacrifice this land.\n{T}: Add {C}{C}.'],
    ['Eldrazi Temple', '{T}: Add {C}.\n{T}: Add {C}{C}. Spend this mana only to cast colorless Eldrazi spells or activate abilities of colorless Eldrazi.'],
  ]) assert.ok(isKeeper(land(name, text).land), name);
  for (const name of ['Riverglide Pathway', 'Steam Vents']) assert.ok(!isKeeper(card(name).land), name);
});

test('Plaza of Harmony only makes colorless mana without Gates and is never offered', () => {
  const plaza = land('Plaza of Harmony', 'When this land enters, if you control two or more Gates, you gain 3 life.\n{T}: Add {C}.\n{T}: Add one mana of any type that a Gate you control could produce.').land;
  assert.equal(landColors(plaza), 32);
  assert.equal(isOfferable(plaza, commander), false);
});

test('good duals are untapped duals in formats of single copies', () => {
  const pathway = card('Riverglide Pathway').land;
  assert.ok(isGoodDual(pathway, ['U', 'R'], commander));
  assert.ok(!isGoodDual(pathway, ['U', 'B'], commander), 'makes one of the colors');
  assert.ok(!isGoodDual(pathway, ['U', 'R'], getFormat('modern')));
  assert.ok(!isGoodDual(land('Izzet Guildgate', 'This land enters tapped.\n{T}: Add {U} or {R}.').land, ['U', 'R'], commander), 'enters tapped');
});

test('a Pathway comes back for a slightly better dual, but not when it costs a point', async () => {
  const deck = (blue, red, dual) => ({
    format: commander,
    cards: [card('Riverglide Pathway', 1), land('True Dual', '{T}: Add {U} or {R}.', 0), { ...basicLandDef('U'), count: blue }, { ...basicLandDef('R'), count: red },
      spell('Blue', '{1}{U}', 2, 31), spell('Red', '{1}{R}', 2, 31), ...(dual ?? [])],
  });
  const opts = { deckColors: ['U', 'R'], games: 2000, sim: inlineSimulator, simOpts: {} };
  const model = deck(18, 18);
  const own = model.cards.map((d) => d.count);
  const swapped = own.slice(); swapped[0] = 0; swapped[1] = 1;
  assert.deepEqual(await keepOwnDuals(model, own, swapped, opts), own);
  // Every red source gone but the added Mountains: taking one back costs far more than a point.
  const poor = deck(36, 0);
  const had = poor.cards.map((d) => d.count);
  const better = had.slice(); better[0] = 0; better[2] -= 17; better[3] += 18;
  const kept = await keepOwnDuals(poor, had, better, opts);
  const [a, b] = await inlineSimulator.simulateMany(poor, [better, kept], { games: 2000, seed: 779 });
  assert.ok(pairedGain(a, b).gain > -WORTH_A_CARD);
  assert.equal(kept.reduce((x, y) => x + y), better.reduce((x, y) => x + y), 'the same number of cards');
});
