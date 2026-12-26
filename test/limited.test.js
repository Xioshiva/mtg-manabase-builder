// Limited: 40 cards, any number of basics, and no other lands than the ones in the pool.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { getFormat } from '../public/lib/formats.js';
import { parseDecklist, indexCards, cardKey, changeCount, keepPool, looksLimited } from '../public/lib/decklist.js';
import { buildModel, runAnalysis, namesToLookUp } from '../public/lib/analysis.js';
import { recommendLandCount, countSources, sourceFloor, keepsFloor } from '../public/lib/recommend.js';
import { isOfferable } from '../public/lib/optimize.js';
import { createTuner, suggestSwaps, toDeck } from '../public/lib/tune.js';
import { findCut } from '../public/lib/playdraw.js';
import { inlineSimulator } from '../public/lib/pool.js';
import { parseMtgtop8Url } from '../public/lib/mtgtop8.js';
import { normalizeCard, isBasicName } from '../public/lib/cards.js';
import { COLOR_BITS as C } from '../public/lib/mana.js';
import { standard } from './helpers.js';

const limited = getFormat('limited');
const card = (name, cost, cmc, text = '', type = 'Creature — Test') => ({ name, mana_cost: cost, cmc, type_line: type, oracle_text: text, color_identity: [] });
const land = (name, text) => card(name, '', 0, text, 'Land');
const cards = indexCards([
  card('Blue Two', '{1}{U}', 2), card('Red Two', '{1}{R}', 2), card('Blue Four', '{3}{U}', 4), card('Splash', '{3}{B}', 4), card('Bench Bear', '{1}{G}', 2),
  card('Island', '', 0, '({T}: Add {U}.)', 'Basic Land — Island'), card('Mountain', '', 0, '({T}: Add {R}.)', 'Basic Land — Mountain'), card('Swamp', '', 0, '({T}: Add {B}.)', 'Basic Land — Swamp'),
  land('Pool Dual', '{T}: Add {U} or {R}.'), land('Shop Dual', '{T}: Add {U} or {R}.'),
  land('Cryptic Spires', 'As you create your deck, circle two of the colors below.\nCryptic Spires enters tapped.\n{T}: Add one mana of either of the circled colors.'),
  land('Forbidden Orchard', '{T}: Add one mana of any color.\nWhenever you tap Forbidden Orchard for mana, target opponent creates a 1/1 colorless Spirit creature token.'),
]);
const list = (lands, side = '', spells = '9 Blue Two\n9 Red Two\n5 Blue Four') => parseDecklist(`Deck\n${spells}\n${lands}\n\nSideboard\n${side}`);
const model = (parsed) => buildModel(parsed, cards, limited);
const inLands = (rows, name) => rows.find((l) => l.name === name)?.count ?? 0;

test('the land count formula gives 17 for an average Limited deck', () => {
  assert.equal(recommendLandCount(limited, { avgCmc: 3, cheapDrawOrRamp: 0, mdfc: 0 }).count, 17);
  assert.equal(recommendLandCount(limited, { avgCmc: 2.2, cheapDrawOrRamp: 1, mdfc: 0 }).count, 16);
});

test('the sideboard\'s lands join the pool, and any number of copies is fine', () => {
  const parsed = list('8 Island\n8 Mountain\n1 Pool Dual', '2 Pool Dual\n1 Shop Dual\n3 Bench Bear\n4 Swamp');
  assert.ok(namesToLookUp(parsed, limited).includes('Shop Dual'));
  assert.ok(!namesToLookUp(parsed, standard).includes('Shop Dual'));
  const built = model(parsed);
  assert.deepEqual([built.unknown, built.illegal, built.warnings], [[], [], []]);
  const pool = Object.fromEntries(built.model.cards.filter((d) => d.land).map((d) => [d.name, [d.count, d.poolCount]]));
  assert.deepEqual(pool, { Island: [8, undefined], Mountain: [8, undefined], 'Pool Dual': [1, 3], 'Shop Dual': [0, 1] });
});

test('the search plays the pool\'s duals, no more than there are, and no land from outside it', async () => {
  const { model: m } = model(list('9 Island\n8 Mountain', '2 Pool Dual'));
  const r = await runAnalysis({ model: m, games: 1000, candidateCards: [cards.get(cardKey('Shop Dual'))] });
  assert.equal(inLands(r.suggested.lands, 'Pool Dual'), 2);
  assert.equal(inLands(r.suggested.lands, 'Shop Dual'), 0);
  assert.equal(r.suggested.lands.reduce((n, l) => n + l.count, 0), 17);
});

test('no suggestion takes a splash below three sources, or below what it has', async () => {
  const splash = '9 Blue Two\n8 Red Two\n5 Blue Four\n1 Splash';
  for (const [lands, least] of [['7 Island\n7 Mountain\n3 Swamp', 3], ['8 Island\n7 Mountain\n2 Swamp', 2]]) {
    const parsed = list(lands, '', splash);
    const r = await runAnalysis({ model: model(parsed).model, games: 1000 });
    assert.ok(r.suggested.sources.B >= least, `${lands}: ${r.suggested.sources.B}`);
    const t = createTuner({ parsed, cardData: cards, format: limited });
    const swaps = await suggestSwaps(t, t.start, { games: 1000 }, inlineSimulator);
    const cut = await findCut(t.model, t.start, { filler: t.filler, games: 1000 }, inlineSimulator);
    for (const side of ['play', 'draw']) assert.ok([cut[side].cut, ...cut[side].others].every((i) => t.cards[i].name !== 'Swamp'));
    assert.ok(swaps.length && swaps.every((s) => t.cards[s.from].name !== 'Swamp'));
  }
  assert.equal(sourceFloor(standard, { W: 9, U: 9, B: 9, R: 9, G: 9 }), null);
  assert.ok(keepsFloor([], [], [], null));
});

test('Cryptic Spires makes the two colors the other lands are shortest of', () => {
  const { model: m } = model(list('9 Island\n5 Mountain\n2 Cryptic Spires\n1 Swamp', '', '9 Blue Two\n8 Red Two\n5 Blue Four\n1 Splash'));
  const spires = m.cards.find((d) => d.name === 'Cryptic Spires');
  assert.equal(spires.land.mask, C.B | C.R);
  assert.equal(spires.land.utility, false);
  assert.deepEqual(spires.notes, ['Counted with {B} and {R} circled']);
  assert.deepEqual([countSources(m.cards).R, countSources(m.cards).B], [7, 3]);
});

test('Forbidden Orchard is only offered in Commander', () => {
  const orchard = normalizeCard(cards.get('forbidden orchard'), 1).land;
  assert.equal(isOfferable(orchard, limited), false);
  assert.equal(isOfferable(orchard, getFormat('commander')), true);
});

test('cards move between the deck and the rest of the pool; basics come and go', () => {
  const before = list('9 Island\n7 Mountain\n1 Pool Dual', '1 Shop Dual\n1 Island');
  let after = changeCount(changeCount(before, 'main', 'Pool Dual', -1), 'main', 'Shop Dual', 1);
  after = keepPool(before, changeCount(after, 'main', 'Island', -2), isBasicName);
  const side = Object.fromEntries(after.sideboard.map((c) => [c.name, c.count]));
  assert.deepEqual(side, { Island: 1, 'Pool Dual': 1 });
  assert.equal(after.main.find((c) => c.name === 'Shop Dual').count, 1);
  // A card that wasn't in the pool yet simply joins the deck.
  assert.deepEqual(keepPool(before, changeCount(before, 'main', 'Bench Bear', 1), isBasicName).sideboard, before.sideboard);
});

test('the Tune page writes a version back without losing pool cards', () => {
  const parsed = list('8 Island\n8 Mountain\n1 Pool Dual', '1 Shop Dual');
  const t = createTuner({ parsed, cardData: cards, format: limited });
  const v = t.start.slice();
  const at = (n) => t.cards.findIndex((d) => d.name === n);
  v[at('Pool Dual')]--; v[at('Shop Dual')]++; v[at('Island')]--; v[at('Mountain')]++;
  const out = toDeck(t, v, parsed);
  assert.deepEqual(out.sideboard, [{ name: 'Pool Dual', count: 1 }]);
  assert.equal(out.main.find((c) => c.name === 'Mountain').count, 9);
});

test('40-card lists and MTGTop8 Limited links are recognized', () => {
  assert.equal(looksLimited(list('17 Island')), true);
  assert.equal(looksLimited(list('37 Island')), false);
  assert.equal(looksLimited(list('4 Island')), false);
  assert.equal(parseMtgtop8Url('https://www.mtgtop8.com/event?e=38792&d=489495&f=LI').format, 'limited');
});
