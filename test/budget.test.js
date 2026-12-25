// Manabases on a budget: prices, what fits, and that the search never spends more than allowed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { normalizeCard } from '../public/lib/cards.js';
import { cardKey, indexCards } from '../public/lib/decklist.js';
import { runAnalysis } from '../public/lib/analysis.js';
import { parseBudget, formatMoney, createBudget } from '../public/lib/budget.js';
import { landPrices, searchLands, fetchPrices } from '../public/lib/scryfall.js';
import { isOfferable } from '../public/lib/optimize.js';
import { landOptions } from '../public/lib/lands.js';
import { getFormat } from '../public/lib/formats.js';
import { spell, basicLandDef, standard } from './helpers.js';

const byName = indexCards(JSON.parse(readFileSync(new URL('./fixtures/real/cards.json', import.meta.url), 'utf8')));
const scry = (name) => { const c = byName.get(cardKey(name)); assert.ok(c, `fixture is missing ${name}`); return c; };
const real = (name, count = 1) => normalizeCard(scry(name), count);
const land = (name, oracle_text, extra = {}) => ({ name, type_line: 'Land', oracle_text, ...extra });
const priceMap = (o) => Object.fromEntries(Object.entries(o).map(([n, p]) => [cardKey(n), p]));

const PRICES = priceMap({ 'Hallowed Fountain': 8, 'Meticulous Archive': 14, 'Restless Anchorage': 5, 'Cheap Dual': 0.1 });
const cheapDual = land('Cheap Dual', 'This land enters tapped.\n{T}: Add {W} or {U}.');
const candidateCards = [scry('Hallowed Fountain'), scry('Meticulous Archive'), cheapDual];
const azorius = (lands) => ({
  format: standard,
  cards: [spell('One', '{W}', 1, 8), spell('Two', '{W}{U}', 2, 10), spell('Three', '{1}{U}{U}', 3, 10), spell('Four', '{2}{W}{W}', 4, 8), ...lands],
});
const run = (lands, budget, opts = {}) => runAnalysis({ model: azorius(lands), games: 400, candidateCards, ...opts, budget: { prices: PRICES, ...budget } });
const count = (r, name) => r.suggested.lands.find((l) => l.name === name)?.count ?? 0;
const total = (r) => r.suggested.lands.reduce((n, l) => n + l.count, 0);
const bill = (r) => r.suggested.lands.reduce((n, l) => n + l.count * (l.price ?? 0), 0);

test('parseBudget reads amounts, commas and signs, and refuses the rest', () => {
  for (const [text, n] of [['25', 25], [' 12,50 ', 12.5], ['€ 30', 30], ['30 €', 30], ['$5.25', 5.25], ['0', 0], ['', null], [undefined, null]]) assert.equal(parseBudget(text), n, String(text));
  for (const text of ['-1', 'abc', '1.2.3', '1e999']) assert.throws(() => parseBudget(text), /isn't a budget/, text);
  assert.equal(formatMoney(3.5), '€3.50');
  assert.equal(formatMoney(3.5, 'usd'), '$3.50');
});

test('landPrices takes the cheapest version and knows cards by each face', () => {
  const p = landPrices([
    { name: 'A Land', prices: { eur: '2.00', eur_foil: '1.50', usd: '3.00' } },
    { name: 'Steam Vents // Steam Vents', card_faces: [{ name: 'Steam Vents' }, { name: 'Steam Vents' }], prices: { eur: '7.10', usd: null } },
    { name: 'No Price', prices: { eur: null, eur_foil: null, usd: '4.00' } },
  ], 'eur');
  assert.equal(p['a land'], 1.5);
  assert.equal(p['steam vents'], 7.1);
  assert.ok(!('no price' in p));
});

test('land searches ask for the cheapest printing and read every page', async () => {
  const asked = [];
  const fetchImpl = async (url) => {
    asked.push(decodeURIComponent(url));
    const more = asked.length === 1;
    return { ok: true, status: 200, json: async () => ({ data: [{ name: `Land ${asked.length}`, prices: { usd: '1.00' } }], has_more: more, next_page: 'https://next' }) };
  };
  assert.deepEqual((await searchLands(['U', 'R'], 'modern', { fetchImpl, currency: 'usd' })).map((c) => c.name), ['Land 1', 'Land 2']);
  assert.match(asked[0], /f:modern id<=ur prefer:usd-low -e:sum/);
  asked.length = 1;
  await searchLands(['U', 'R'], 'modern', { fetchImpl });
  assert.doesNotMatch(asked[1], /prefer/);
  assert.deepEqual(await fetchPrices(['Land 3'], 'usd', { fetchImpl }), { 'land 3': 1 });
  assert.match(asked[2], /\(!"Land 3"\) prefer:usd-low/);
});

test('createBudget counts paid copies only, in exact cents', () => {
  const cards = [real('Hallowed Fountain', 4), basicLandDef('W', 10), normalizeCard(land('Unpriced', '{T}: Add {W} or {U}.'), 1), normalizeCard(cheapDual, 0)];
  const b = createBudget(cards, { limit: 0.3, prices: PRICES });
  assert.equal(b.spend([4, 10, 0, 0]), 3200);
  assert.ok(b.fits([0, 20, 0, 3]), 'three times 0.10 is exactly 0.30');
  assert.ok(!b.fits([0, 20, 1, 0]), 'a land without a price never fits');
  const mine = createBudget(cards, { limit: 8, prices: PRICES, owned: [3, 10, 1, 0] });
  assert.equal(mine.spend([4, 10, 1, 0]), 800);
  assert.equal(mine.last(0, 4), 800);
  assert.equal(mine.last(0, 3), 0);
  assert.equal(mine.next(0, 2), 0);
});

test('every suggestion fits the budget and keeps the land count, in both modes', async () => {
  const lands = () => [real('Hallowed Fountain', 4), real('Meticulous Archive', 4), basicLandDef('W', 8), basicLandDef('U', 8)];
  for (const mode of ['analyze', 'build']) {
    for (const limit of [0, 0.25, 20]) {
      const r = await run(lands(), { limit }, { mode });
      assert.ok(bill(r) <= limit + 1e-9, `${mode} ${limit}: ${bill(r)}`);
      assert.ok(Math.abs(r.suggested.cost - bill(r)) < 1e-9);
      assert.equal(total(r), r.landCount);
      if (limit === 0) assert.ok(r.suggested.lands.every((l) => ['Plains', 'Island'].includes(l.name)));
    }
  }
  const r = await run(lands(), { limit: 20 });
  assert.equal(r.budget.currentCost, 88);
  assert.ok(count(r, 'Hallowed Fountain') === 2, 'the money goes to the two best lands it can buy');
  assert.ok(r.suggested.unlimited.cost > 20, 'and it says what no limit would buy');
});

test('owned lands are free, new copies are not', async () => {
  const lands = [real('Hallowed Fountain', 4), real('Meticulous Archive', 2), basicLandDef('W', 9), basicLandDef('U', 9)];
  const r = await run(lands, { limit: 0, owned: true });
  assert.equal(r.suggested.cost, 0);
  assert.equal(count(r, 'Hallowed Fountain'), 4);
  assert.ok(count(r, 'Meticulous Archive') <= 2);
  assert.equal(count(r, 'Cheap Dual'), 0);
});

test('locked lands stay even over budget; utility lands stay only if they fit', async () => {
  const lands = () => [real('Meticulous Archive', 2), real('Restless Anchorage', 4), basicLandDef('W', 9), basicLandDef('U', 9)];
  const over = await run(lands(), { limit: 10 }, { lockedLands: ['Meticulous Archive'] });
  assert.equal(count(over, 'Meticulous Archive'), 2);
  assert.equal(over.suggested.cost, 28);
  assert.ok(over.notes.some((n) => /locked lands alone cost €28\.00/.test(n)), over.notes.join('\n'));
  assert.ok(over.notes.some((n) => /Not kept.*Restless Anchorage/.test(n)));
  const fits = await run(lands(), { limit: 20 });
  assert.deepEqual(fits.suggested.kept, ['Restless Anchorage']);
  assert.equal(count(fits, 'Restless Anchorage'), 4);
  assert.ok(bill(fits) <= 20);
});

test('lands with a catch the simulator does not play are not offered', () => {
  const caught = {
    'Gemstone Mine': 'This land enters with three mining counters on it.\n{T}, Remove a mining counter from this land: Add one mana of any color. If there are no mining counters on this land, sacrifice it.',
    'Rupture Spire': 'This land enters tapped.\nWhen this land enters, sacrifice it unless you pay {1}.\n{T}: Add one mana of any color.',
    'Reflecting Pool': '{T}: Add one mana of any type that a land you control could produce.',
    'Glimmervoid': 'At the beginning of the end step, if you control no artifacts, sacrifice this land.\n{T}: Add one mana of any color.',
    'Land Cap': "This land doesn't untap during your untap step if it has a depletion counter on it.\n{T}: Add {W} or {U}. Put a depletion counter on this land.",
    'Flood Plain': 'This land enters tapped.\n{T}, Sacrifice this land: Search your library for a Plains or Island card, put it onto the battlefield, then shuffle.',
  };
  for (const [name, text] of Object.entries(caught)) assert.ok(normalizeCard(land(name, text), 0).land.catch, name);
  // Lands whose drawback is played, or that have none.
  for (const name of ['Hallowed Fountain', 'Fabled Passage', 'Starting Town', 'City of Brass', 'Flooded Strand', 'Simic Growth Chamber', 'Lotus Field', 'Cavern of Souls'].filter((n) => byName.has(cardKey(n)))) {
    assert.ok(!real(name).land.catch, name);
  }
});

test('Command Tower and Exotic Orchard are only offered in Commander', () => {
  for (const name of ['Command Tower', 'Exotic Orchard']) {
    assert.ok(!isOfferable(real(name).land, getFormat('modern')), name);
    assert.ok(isOfferable(real(name).land, getFormat('commander')), name);
    assert.deepEqual(landOptions([scry(name)], ['U', 'R'], getFormat('modern')), []);
    assert.equal(landOptions([scry(name)], ['U', 'R'], getFormat('commander')).length, 1);
  }
});
