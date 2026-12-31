// What the land search leaves alone in a Commander deck, from Alexey's Winota list (2026-12-26).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeCard, isKeeper, landColors, basicLandDef } from '../public/lib/cards.js';
import { isOfferable, isGoodDual, keepOwnDuals, WORTH_A_CARD, pairedGain } from '../public/lib/optimize.js';
import { inlineSimulator } from '../public/lib/pool.js';
import { createTuner, suggestSwaps } from '../public/lib/tune.js';
import { runAnalysis } from '../public/lib/analysis.js';
import { parseDecklist, cardKey } from '../public/lib/decklist.js';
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

test('a whole set of own duals comes back, with few games played, with and without basics', async () => {
  for (const basics of [12, 0]) {
    const duals = (kind, count) => Array.from({ length: 8 }, (_, i) => land(`${kind} Dual ${i}`, kind === 'Own' ? 'This land enters tapped unless you control two or more other lands.\n{T}: Add {U} or {R}.' : '{T}: Add {U} or {R}.', count));
    const cards = [...duals('Own', 1), ...duals('New', 0), { ...basicLandDef('U'), count: basics }, { ...basicLandDef('R'), count: basics },
      land('Filler Land', '{T}: Add {U} or {R}.', 28 - 2 * basics), spell('Blue', '{1}{U}', 2, 32), spell('Red', '{1}{R}', 2, 31)];
    const own = cards.map((d) => d.count);
    const found = own.map((n, i) => (i < 8 ? 0 : i < 16 ? 1 : n));
    let games = 0;
    const sim = { ...inlineSimulator, simulateMany: (m, v, o) => { games += v.length * o.games; return inlineSimulator.simulateMany(m, v, o); } };
    const kept = await keepOwnDuals({ cards, format: commander }, own, found, { deckColors: ['U', 'R'], games: 1000, sim, simOpts: {} });
    assert.deepEqual(kept, own, `${basics} basics of each color`);
    assert.ok(games <= 30000, `${games} games`); // every pair in full would be 204,000
  }
});

test('the suggestion keeps the own duals and fits the other lands around them', async () => {
  const dual = (kind, i) => ({ name: `${kind} Dual ${i}`, type_line: 'Land', mana_cost: '', cmc: 0, oracle_text: '{T}: Add {U} or {R}.', color_identity: ['U', 'R'] });
  const own = [0, 1, 2, 3, 4, 5].map((i) => normalizeCard(dual('Own', i), 1));
  const model = { format: getFormat('duel'), cards: [...own, { ...basicLandDef('U'), count: 32 }, spell('Blue', '{1}{U}', 2, 31), spell('Red', '{1}{R}', 2, 31)] };
  const stages = [];
  const r = await runAnalysis({ model, games: 400, candidateCards: [0, 1, 2, 3].map((i) => dual('New', i)), onProgress: (p) => stages.push(p.stage) });
  const count = (name) => r.suggested.lands.find((l) => l.name === name)?.count ?? 0;
  for (const d of own) assert.equal(count(d.name), 1, `${d.name} stays`);
  for (const i of [0, 1, 2, 3]) assert.equal(count(`New Dual ${i}`), 1, `New Dual ${i} replaces a basic`);
  assert.ok(count('Mountain') > 5, `${count('Mountain')} Mountains`);
  assert.equal(r.suggested.lands.reduce((n, l) => n + l.count, 0), 38);
  assert.ok(stages.includes('Fitting the other lands around your own duals'));
  assert.deepEqual(r.suggested.locked, [], 'holding the duals in place is not reported as a lock');
});

test('Find swaps offers new duals to a deck that already plays more duals than it considers', async () => {
  const sc = (name, type_line, extra = {}) => ({ name, type_line, mana_cost: '', cmc: 0, oracle_text: '', color_identity: ['U', 'R'], legalities: { commander: 'legal' }, ...extra });
  const dual = (name) => sc(name, 'Land', { oracle_text: '{T}: Add {U} or {R}.' });
  const bear = (name, mana_cost) => sc(name, 'Creature', { mana_cost, cmc: 2, power: '2', toughness: '2' });
  const own = ['A', 'B', 'C', 'D'].map((x) => `Own Dual ${x}`);
  const cards = [...own.map(dual), sc('Boss', 'Legendary Creature', { mana_cost: '{U}{R}', cmc: 2, power: '2', toughness: '2' }), bear('Blue', '{U}{U}'), bear('Red', '{R}{R}')];
  const deck = parseDecklist(`Commander\n1 Boss\n\nDeck\n${own.map((n) => `1 ${n}`).join('\n')}\n16 Island\n16 Mountain\n32 Blue\n31 Red`);
  const t = createTuner({ parsed: deck, cardData: new Map(cards.map((c) => [cardKey(c.name), c])), format: commander, extras: [dual('New Dual')] });
  const swaps = await suggestSwaps(t, t.start, { games: 1000, quickGames: 200, pool: 4 }, inlineSimulator);
  assert.equal(t.cards[swaps[0].to].name, 'New Dual');
  assert.ok(swaps.every((s) => !own.includes(t.cards[s.from].name)), 'one good dual for another is not worth a card');
});
