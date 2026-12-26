// The Tune page's engine: versions of a deck, their cost, and the best single swaps.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTuner, toNames, fromNames, playedCounts, missing, landTotal, sourceCheck, landCost, playVersion, verdict, suggestSwaps, toDeck } from '../public/lib/tune.js';
import { inlineSimulator, createSimPool, createWorkerHandler } from '../public/lib/pool.js';
import { parseDecklist, formatDecklist, indexCards } from '../public/lib/decklist.js';
import { getFormat } from '../public/lib/formats.js';
import { raw, byName, standard, izzetText } from './helpers.js';

const cardData = indexCards(raw);
const parsed = parseDecklist(izzetText);
const make = (extras = []) => createTuner({ parsed, cardData, format: standard, extras });
const at = (t, name) => t.cards.findIndex((d) => d.name === name);
const change = (t, counts, changes) => { const c = counts.slice(); for (const [n, d] of Object.entries(changes)) c[at(t, n)] += d; return c; };
const quick = { games: 1000 };
const extraLand = raw.find((c) => /\bLand\b/.test(c.type_line) && !/Basic/.test(c.type_line) && !parsed.main.some((e) => c.name.startsWith(e.name)));

test('adding a land to the list leaves the numbers of existing versions alone', async () => {
  const a = make(), b = make([extraLand]);
  assert.equal(b.cards.length, a.cards.length + 1);
  const ra = await playVersion(a, a.start, quick, inlineSimulator);
  const rb = await playVersion(b, b.start, quick, inlineSimulator);
  assert.deepEqual(rb.curve, ra.curve);
});

test('a land the deck already plays is not listed twice', () => {
  assert.equal(make([byName.get('island'), byName.get('spirebluff canal')]).cards.length, make().cards.length);
});

test('empty slots are played as a filler spell, so the deck keeps its size', () => {
  const t = make();
  const cut = change(t, t.start, { Island: -2 });
  assert.equal(missing(t, cut), 2);
  assert.equal(playedCounts(t, cut).reduce((a, b) => a + b, 0), t.size);
  assert.equal(landTotal(t, cut), landTotal(t, t.start) - 2);
  assert.equal(missing(t, change(t, t.start, { Island: 1 })), -1);
});

test('versions survive a round trip by name, and write back to the decklist', () => {
  const t = make([extraLand]);
  const v = change(t, t.start, { Island: -8, Mountain: 1, [extraLand.name]: 2 });
  assert.deepEqual(fromNames(t, toNames(t, v)), v);
  const deck = parseDecklist(formatDecklist(toDeck(t, v, parsed)));
  const count = (n) => deck.main.find((e) => e.name === n)?.count ?? 0;
  assert.equal(count('Island'), 0);
  assert.equal(count(extraLand.name.split(' // ')[0]), 2);
  assert.equal(count('Opt'), 4);
  assert.deepEqual(toDeck(t, t.start, parsed), parsed);
});

test('taking blue sources out is clearly worse, and the source count shows it at once', async () => {
  const t = make();
  const v = change(t, t.start, { Island: -6, Mountain: 6 });
  const blue = (c) => sourceCheck(t, c).rows.find((r) => r.color === 'U').have;
  assert.equal(blue(v), blue(t.start) - 6);
  const a = await playVersion(t, t.start, { games: 4000 }, inlineSimulator);
  const b = await playVersion(t, v, { games: 4000 }, inlineSimulator);
  assert.equal(verdict(a.curve, b.curve), 'worse');
  assert.equal(verdict(b.curve, a.curve), 'better');
  assert.equal(verdict(a.curve, a.curve), 'close');
});

test('land cost counts copies past the owned ones, and names lands without a price', () => {
  const t = make();
  const prices = { 'spirebluff canal': 2.5, 'thundering falls': 10 };
  const c = landCost(t, t.start, prices);
  assert.equal(c.total, 4 * 2.5 + 4 * 10);
  assert.deepEqual(c.unpriced, ['Riverpyre Verge']);
  assert.equal(landCost(t, change(t, t.start, { 'Spirebluff Canal': -1 }), prices, t.start).total, 0);
});

test('the combo is played along, and is null once a version cut a piece', async () => {
  const t = make();
  const opts = { games: 1000, combo: 'Opt + Shock', turns: 6 };
  const r = await playVersion(t, t.start, opts, inlineSimulator);
  assert.equal(r.combo.combo.turns.length, 6);
  assert.equal((await playVersion(t, change(t, t.start, { Shock: -4 }), opts, inlineSimulator)).combo, null);
});

test('swap suggestions fix an off-color manabase and never break the budget', async () => {
  const t = make();
  const bad = change(t, t.start, { Island: -8, Mountain: 8 });
  const swaps = await suggestSwaps(t, bad, { games: 2000, quickGames: 200 }, inlineSimulator);
  assert.ok(swaps[0].clear && swaps[0].gain > 0);
  assert.ok(swaps[0].helps.by >= 0.01, 'names the spell it helps');
  assert.ok(swaps.every((s) => !s.hurts || s.hurts.by <= -0.01));
  assert.ok(sourceCheck(t, change(t, bad, { [t.cards[swaps[0].from].name]: -1, [t.cards[swaps[0].to].name]: 1 })).rows[0].have > sourceCheck(t, bad).rows[0].have);

  const held = await suggestSwaps(t, bad, { games: 400, quickGames: 200, locked: new Set(['mountain']) }, inlineSimulator);
  assert.ok(held.length && held.every((s) => t.cards[s.from].name !== 'Mountain'), 'locked lands stay');

  const kept = await suggestSwaps(t, bad, { games: 400, quickGames: 200, show: 50, confirm: 50 }, inlineSimulator);
  assert.ok(kept.every((s) => !t.cards[s.from].land.surveil), 'surveil lands stay');

  const prices = { 'spirebluff canal': 10, 'thundering falls': 10, 'riverpyre verge': 5 };
  const now = landCost(t, t.start, prices).total;
  const opts = { games: 400, quickGames: 200, prices };
  for (const s of await suggestSwaps(t, t.start, { ...opts, limit: now }, inlineSimulator)) assert.ok(s.cost <= 0);
  const saving = await suggestSwaps(t, t.start, { ...opts, limit: 10 }, inlineSimulator);
  assert.ok(saving.length && saving.every((s) => s.cost <= -5), 'over the budget, swaps save real money');
});

test('a Commander deck keeps its commander, and lands added later follow its colors', async () => {
  const sc = (name, type_line, extra = {}) => ({ name, type_line, mana_cost: '', cmc: 0, oracle_text: '', color_identity: [], legalities: { commander: 'legal' }, ...extra });
  const boss = sc('Boss', 'Legendary Creature — Test', { mana_cost: '{1}{U}{R}', cmc: 3, color_identity: ['U', 'R'], power: '3', toughness: '3' });
  const tower = sc('Command Tower', 'Land', { oracle_text: "{T}: Add one mana of any color in your commander's color identity.", produced_mana: ['W', 'U', 'B', 'R', 'G'] });
  const deck = parseDecklist('Commander\n1 Boss\n\nDeck\n50 Island\n49 Mountain');
  const t = createTuner({ parsed: deck, cardData: new Map([...cardData, ['boss', boss]]), format: getFormat('commander'), extras: [tower] });
  const i = at(t, 'Command Tower');
  assert.equal(t.cards[i].count, 0);
  assert.equal(t.cards[i].land.mask & ~(2 | 8 | 32), 0, 'only blue, red and colorless');
  const v = change(t, t.start, { Island: -1, 'Command Tower': 1 });
  assert.ok((await playVersion(t, v, { games: 200 }, inlineSimulator)).curve.spells.some((s) => s.commander));
  assert.equal(toDeck(t, v, deck).commander[0].name, 'Boss');
});

test('cancelling a pool drops the running work and leaves it usable', async () => {
  const spawn = (onMessage) => {
    const handle = createWorkerHandler((m) => setImmediate(() => onMessage(m)));
    return { post: (m) => setImmediate(() => handle(m)), terminate() {} };
  };
  const pool = createSimPool({ size: 2, spawn });
  const t = make();
  const dropped = pool.simulateMany(t.model, [null], { games: 2000 });
  pool.cancel();
  await assert.rejects(dropped, (e) => e.cancelled);
  const [r] = await pool.simulateMany(t.model, [null], { games: 400 });
  assert.deepEqual(r, (await inlineSimulator.simulateMany(t.model, [null], { games: 400 }))[0]);
  pool.close();
});
