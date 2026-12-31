// How many lands to play (landcount.js), decks of more than 60 cards, key cards, and the results
// that come in before the search is done.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { withLands, countsToTry, adviseLandCount } from '../public/lib/landcount.js';
import { recommendLandCount, sourcesNeeded, deckStats } from '../public/lib/recommend.js';
import { buildModel, runAnalysis } from '../public/lib/analysis.js';
import { normalizeCard } from '../public/lib/cards.js';
import { indexCards, parseDecklist } from '../public/lib/decklist.js';
import { rememberGames } from '../public/lib/optimize.js';
import { inlineSimulator } from '../public/lib/pool.js';
import { simulate, score } from '../public/lib/sim.js';
import { createDeckStore } from '../public/lib/deckstore.js';
import { getFormat } from '../public/lib/formats.js';
import { spell, basicLandDef, standard } from './helpers.js';

const count = (cards) => cards.reduce((a, d) => a + (d.land ? d.count : 0), 0);

test('a deck of 80 cards gets a land count and color needs for 80 cards', () => {
  const deck = (k) => [spell('A', '{R}', 1, 12 * k), spell('B', '{1}{R}', 2, 12 * k), spell('C', '{2}{R}', 3, 12 * k), basicLandDef('R', 24 * k)];
  const sixty = recommendLandCount(standard, deckStats(deck(1))), more = recommendLandCount(standard, deckStats(deck(4 / 3)));
  assert.ok(Math.abs(more.exact - sixty.exact * 4 / 3) < 1e-9);
  // As large a share of the lands has to make red, so more of them do.
  assert.ok(sourcesNeeded(standard, 32, deck(4 / 3)).need.R > sourcesNeeded(standard, 24, deck(1)).need.R + 2);
  // A list that is still short is a 60-card deck in the making.
  assert.equal(recommendLandCount(standard, deckStats(deck(1 / 2))).exact, sixty.exact);
  // 250 cards are legal too.
  assert.ok(sourcesNeeded(standard, 100, [spell('A', '{R}', 1, 150), basicLandDef('R', 100)]).need.R > 0);
  const commander = getFormat('commander');
  assert.equal(commander.landFormula(3, 10, 100), commander.landFormula(3, 10));
});

test('trading lands for spells keeps the deck size, the mana curve and what has to stay', () => {
  const cards = [spell('One', '{R}', 1, 10), spell('Three', '{2}{R}', 3, 16), { ...spell('Key', '{2}{R}', 3, 4), key: true }, spell('Five', '{4}{R}', 5, 6), basicLandDef('R', 24)];
  const orig = cards.map((d) => d.count);
  const avg = (c) => { let n = 0, t = 0; cards.forEach((d, i) => { if (d.spell) { n += c[i]; t += c[i] * d.spell.cmc; } }); return t / n; };
  for (const delta of [-4, -1, 0, 1, 4]) {
    const c = withLands(cards, orig, delta);
    assert.equal(c.reduce((a, b) => a + b), 60);
    assert.equal(c[4], 24 + delta);
    assert.equal(c[2], 4);
    assert.ok(Math.abs(avg(c) - avg(orig)) < 0.1);
  }
  assert.equal(withLands(cards, orig, -1, { stays: (i) => i === 4 }), null); // its only land is locked
});

test('in Commander the advice aims between the formula and what people play', () => {
  const commander = getFormat('commander');
  const casual = { avgCmc: 3.3, cheapDrawOrRamp: 8, mdfc: 0, freeMana: 0 };
  const rec = recommendLandCount(commander, casual);
  assert.deepEqual([rec.count, rec.usual, Math.round(rec.anchor)], [40, 36, 38]);
  // Free mana (Moxen, Lotus Petal) takes the place of lands, up to the four that real decks play.
  const usual = (freeMana, mdfc = 0) => recommendLandCount(commander, { avgCmc: 2, cheapDrawOrRamp: 12, mdfc, freeMana }).usual;
  assert.deepEqual([usual(0), usual(4), usual(9), usual(4, 2)], [35, 26, 26, 25]);
  // Elsewhere the formula is the anchor, one-on-one Duel Commander included.
  for (const id of ['standard', 'modern', 'duel', 'limited']) {
    const r = recommendLandCount(getFormat(id), casual);
    assert.equal(r.usual, null);
    assert.equal(r.anchor, r.exact);
  }
  const mox = normalizeCard({ name: 'Free Mox', type_line: 'Artifact', mana_cost: '{0}', cmc: 0, oracle_text: '{T}: Add {U}.' }, 1);
  const signet = normalizeCard({ name: 'Two Rock', type_line: 'Artifact', mana_cost: '{2}', cmc: 2, oracle_text: '{T}: Add {U}.' }, 1);
  assert.equal(deckStats([mox, signet, spell('A', '{U}', 1, 5)]).freeMana, 1);
});

test('real Commander decks are advised a middle ground', async () => {
  const real = new URL('./fixtures/real/', import.meta.url);
  const cardData = indexCards(JSON.parse(readFileSync(new URL('cards.json', real), 'utf8')));
  const advise = async (file) => {
    const { model } = buildModel(parseDecklist(readFileSync(new URL(`commander/${file}`, real), 'utf8')), cardData, getFormat('commander'));
    const r = await runAnalysis({ model, games: 1000, optimize: false });
    return [r.currentLands, r.landAdvice.count, r.recommendedLands.count];
  };
  // [the deck's own, advised, the formula]
  const [own, advised] = await advise('scions-spellcraft-precon.txt'); // the formula alone led to 40 or 41
  assert.ok(own === 37 && advised >= 37 && advised <= 39, `${advised} lands for a precon with ${own}`);
  const [few, some, formula] = await advise('kraum-tymna-900288.txt'); // cEDH, and here to 31
  assert.ok(few === 25 && some > 26 && some <= 30 && some < formula, `${some} lands for a cEDH deck with ${few}`);
});

test('the counts to try reach the deck\'s own and the formula\'s', () => {
  assert.deepEqual(countsToTry(24, 24.2), [-2, -1, 0, 1, 2]);
  assert.deepEqual(countsToTry(27, 23), [-5, -4, -3, -2, -1, 0, 1, 2]);
  assert.deepEqual(countsToTry(20, 40), [-2, -1, 0, 1, 2, 3, 4, 5, 6]);
});

const row = (lands, delta, x = {}) => ({ lands, delta, castOnCurve: 0.9, goal: 0.9, earlyMana: 10, floodRate: 0.1, ...x });

test('the advice keeps the deck\'s count when it is about as good, and moves when it is not', () => {
  const flat = [22, 23, 24, 25, 26].map((n, k) => row(n, k - 2));
  assert.deepEqual(adviseLandCount(flat, { anchor: 24.4 }), { count: 24, low: 24, high: 25, best: 24, why: 'keep' });
  const floods = flat.map((r) => ({ ...r, floodRate: 0.1 + 0.1 * (r.lands - 22) }));
  const fewer = adviseLandCount(floods, { anchor: 24 });
  assert.equal(fewer.why, 'fewer');
  assert.ok(fewer.count < 24 && fewer.low <= fewer.count && fewer.count <= fewer.high);
  const hungry = flat.map((r) => ({ ...r, earlyMana: 10 + 0.3 * r.delta }));
  assert.equal(adviseLandCount(hungry, { anchor: 24 }).why, 'more');
});

test('the advice never contradicts "can you cut a land"', () => {
  const rows = [22, 23, 24, 25, 26].map((n, k) => row(n, k - 2, { floodRate: 0.1 * k }));
  const both = (answer) => ({ play: { answer }, draw: { answer } });
  assert.deepEqual(adviseLandCount(rows, { anchor: 22, cut: both('no') }), { count: 24, low: 24, high: 24, best: 22, why: 'keep' });
  const hungry = rows.map((r) => ({ ...r, floodRate: 0, earlyMana: 10 + 0.3 * r.delta }));
  const yes = adviseLandCount(hungry, { anchor: 25, cut: both('yes') });
  assert.equal(yes.count, 24);
  assert.equal(yes.low, 23);
  assert.equal(adviseLandCount(hungry, { anchor: 25, cut: both('no') }).why, 'more');
});

test('an analysis advises fewer lands for a cheap deck with too many, and shows the deck\'s own numbers first', async () => {
  const model = { cards: [spell('One', '{R}', 1, 16), spell('Two', '{1}{R}', 2, 16), basicLandDef('R', 28)], format: standard };
  const seen = [];
  const r = await runAnalysis({ model, games: 1000, onCurrent: (p) => seen.push(p), onProgress: (p) => seen.push(p.stage) });
  assert.equal(r.landAdvice.why, 'fewer');
  assert.ok(r.landAdvice.count < 26, String(r.landAdvice.count));
  const at = seen.findIndex((x) => x.partial);
  assert.ok(at >= 0 && at < seen.indexOf('Searching for a better manabase'));
  assert.deepEqual(seen[at].current.sim, r.current.sim);
  assert.equal(seen[at].suggested, null);
  // Built from scratch, the deck gets such a count right away.
  const built = await runAnalysis({ model, mode: 'build', games: 1000 });
  assert.equal(built.landCount, count(built.suggested.lands.map((l) => ({ land: true, count: l.count }))));
  assert.equal(built.landAdvice.count, built.landCount);
  assert.ok(built.landCount < 24);
});

test('key cards are half of the score, and the search follows them', async () => {
  const cards = () => [spell('Red', '{R}', 1, 32), spell('Blue', '{U}{U}', 2, 4), basicLandDef('R', 18), basicLandDef('U', 6)];
  const plain = simulate({ cards: cards(), format: standard }, { games: 2000 });
  const starred = cards(); starred[1].key = true;
  const keyed = simulate({ cards: starred, format: standard }, { games: 2000 });
  assert.equal(keyed.castOnCurve, plain.castOnCurve); // the headline number stays what it was
  assert.equal(plain.goal, plain.castOnCurve);
  const blue = keyed.spells.find((s) => s.name === 'Blue');
  assert.ok(blue.key && Math.abs(keyed.goal - (keyed.castOnCurve + blue.onCurve) / 2) < 1e-9);
  assert.ok(score(keyed) < score(plain));

  const islands = (r) => r.suggested.lands.find((l) => l.name === 'Island').count;
  const model = { cards: cards(), format: standard };
  const without = await runAnalysis({ model, games: 1000 });
  const with_ = await runAnalysis({ model, games: 1000, keyCards: ['blue'] });
  assert.ok(islands(with_) > islands(without), `${islands(with_)} vs ${islands(without)}`);
  assert.deepEqual(with_.keyCards, ['Blue']);
  assert.ok(!model.cards.some((d) => d.key)); // the model it was given is left alone
});

test('remembered games are the same games, and are played once', async () => {
  let played = 0;
  const sim = { ...inlineSimulator, simulateMany(m, v, o) { played += v.length; return inlineSimulator.simulateMany(m, v, o); } };
  const memory = rememberGames(sim);
  const model = { cards: [spell('One', '{R}', 1, 36), basicLandDef('R', 24), basicLandDef('U', 0)], format: standard };
  const a = [36, 24, 0], b = [36, 23, 1];
  const [first, , again] = await memory.simulateMany(model, [a, b, a], { games: 200, seed: 1 });
  assert.equal(played, 2);
  assert.deepEqual(first, again);
  assert.deepEqual(await memory.simulateMany(model, [b, a], { games: 200, seed: 1 }), await inlineSimulator.simulateMany(model, [b, a], { games: 200, seed: 1 }));
  assert.equal(played, 2);
  await memory.simulateMany(model, [a], { games: 200, seed: 2 });
  assert.equal(played, 3);
});

test('a saved deck keeps its key cards, and older ones open without any', () => {
  const data = {};
  const store = createDeckStore({ getItem: (k) => data[k] ?? null, setItem: (k, v) => { data[k] = v; } });
  store.save({ name: 'A', text: '4 Opt', keys: ['Opt'] });
  assert.deepEqual(store.get('A').keys, ['Opt']);
  store.save({ name: 'B', text: '4 Opt' });
  assert.deepEqual(store.get('B').keys, []);
});
