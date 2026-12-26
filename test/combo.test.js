import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { simulate, deckSlots, reslot, score } from '../public/lib/sim.js';
import { normalizeCard, basicLandDef, describeEffect, canFind } from '../public/lib/cards.js';
import { parseCombos, resolveCombos, payAll, formatCombos, readMana, manaText } from '../public/lib/combo.js';
import { parseCost } from '../public/lib/mana.js';
import { FORMATS } from '../public/lib/formats.js';

const noMulligans = { ...FORMATS.modern, keepRanges: {} };
const spell = (name, mana_cost, count, text = '', type_line = 'Instant', more = {}) => {
  const c = parseCost(mana_cost);
  return normalizeCard({ name, mana_cost, cmc: c.generic + c.pips.length, type_line, oracle_text: text, ...more }, count);
};
const run = (cards, combo, opts = {}) => {
  const { lines, problems } = resolveCombos(parseCombos(combo), cards);
  assert.deepEqual(problems, []);
  return simulate({ cards, format: noMulligans }, { games: 20000, turns: 6, seed: 11, combo: { lines, mulligan: 'lands' }, ...opts }).combo;
};
const near = (a, p, n = 20000, what = '') => assert.ok(Math.abs(a - p) < 4 * Math.sqrt(p * (1 - p) / n) + 1e-9, `${what}: simulated ${a}, exact ${p}`);

const lf = [0]; for (let i = 1; i < 200; i++) lf[i] = lf[i - 1] + Math.log(i);
const C = (n, k) => (k < 0 || k > n ? 0 : Math.exp(lf[n] - lf[k] - lf[n - k]));
// P(condition on the number drawn of each group), exact, for a 60-card library.
function exact(groups, seen, ok) {
  const rest = 60 - groups.reduce((a, b) => a + b, 0);
  let p = 0;
  const go = (i, left, ways, got) => {
    if (i === groups.length) { if (ok(...got)) p += ways * C(rest, left); return; }
    for (let k = 0; k <= Math.min(groups[i], left); k++) go(i + 1, left - k, ways * C(groups[i], k), [...got, k]);
  };
  go(0, seen, 1, []);
  return p / C(60, seen);
}

test('two free pieces: the odds by turn are the hypergeometric ones', () => {
  const cards = [spell('A', '{0}', 4), spell('B', '{0}', 4), spell('Blank', '{9}', 28), basicLandDef('U', 24)];
  const r = run(cards, 'A + B', { play: 'play' });
  for (let t = 1; t <= 6; t++) near(r.turns[t - 1].win, exact([4, 4], 6 + t, (a, b) => a && b), 20000, `turn ${t}`);
});

test('a tutor counts as whichever piece is missing', () => {
  const cards = [spell('A', '{0}', 4), spell('B', '{0}', 4), spell('Tutor', '{0}', 4, 'Search your library for a card, put that card into your hand, then shuffle.'), spell('Blank', '{9}', 24), basicLandDef('U', 24)];
  const r = run(cards, 'A + B', { play: 'draw' });
  const ok = (a, b, t) => (a ? 0 : 1) + (b ? 0 : 1) <= t;
  for (let t = 1; t <= 6; t++) near(r.turns[t - 1].win, exact([4, 4, 4], 7 + t, ok), 20000, `turn ${t}`);
});

test('a tutor to the top of the library is a turn slower than one to hand', () => {
  const deck = (text) => [spell('A', '{0}', 4), spell('B', '{0}', 4), spell('Tutor', '{0}', 4, text), spell('Blank', '{9}', 24), basicLandDef('U', 24)];
  const top = run(deck('Search your library for a card, then shuffle and put that card on top.'), 'A + B', { play: 'draw' });
  // One tutor in the opening turn's cards still needs the next draw.
  near(top.turns[0].win, exact([4, 4], 8, (a, b) => a && b));
  assert.ok(top.turns[1].win > exact([4, 4], 9, (a, b) => a && b) + 0.1);
});

test('mana: both pieces must be paid for on the winning turn, colors included', () => {
  const cards = [spell('A', '{U}', 4), spell('B', '{R}', 4), spell('Blank', '{9}', 28), basicLandDef('U', 12), basicLandDef('R', 12)];
  const r = run(cards, 'A + B', { play: 'play' });
  // Turn 2 on the play: 8 cards seen with an Island, a Mountain and both pieces.
  near(r.turns[1].win, exact([4, 4, 12, 12], 8, (a, b, u, m) => a && b && u && m), 20000, 'turn 2');
  assert.equal(r.turns[0].win, 0);
  near(r.turns[1].have, exact([4, 4], 8, (a, b) => a && b), 20000, 'pieces found');
});

test('permanents can be cast ahead of the winning turn, "now:" pieces cannot', () => {
  const cards = [spell('Druid', '{1}{G}', 12, '', 'Creature — Elf'), spell('Vizier', '{1}{G}', 12, '', 'Creature — Human'), spell('Blank', '{9}', 6), basicLandDef('G', 30)];
  const free = run(cards, 'Druid + Vizier'), held = run(cards, 'now: Druid + now: Vizier'), early = run(cards, 'early: Druid + Vizier');
  assert.ok(free.turns[2].win > 0.5); // turn 2 and turn 3
  assert.equal(held.turns[2].win, 0); // needs four lands
  assert.ok(held.turns[3].win > 0.3);
  assert.ok(early.turns[2].win > 0 && early.turns[2].win <= free.turns[2].win);
});

test('cards that win as they enter are held; "hand:" pieces cost nothing', () => {
  const oracle = spell("Thassa's Oracle", '{U}{U}', 4, 'When this creature enters, look at the top X cards of your library, where X is your devotion to blue. If X is greater than or equal to the number of cards in your library, you win the game.', 'Creature — Merfolk Wizard');
  const cards = [oracle, spell('Show', '{2}{U}', 4), spell('Emrakul', '{15}', 4, '', 'Legendary Creature — Eldrazi'), basicLandDef('U', 48)];
  const { lines, pieces } = resolveCombos(parseCombos("Thassa's Oracle + Show\nShow + hand: Emrakul"), cards);
  assert.deepEqual(lines.map((l) => l.needs.map((n) => n.mode)), [['now', 'now'], ['now', 'hand']]);
  assert.equal(pieces.length, 2);
  const r = run(cards, 'Show + hand: Emrakul', { play: 'play' });
  assert.equal(r.turns[1].win, 0);
  assert.ok(r.turns[2].win > 0.1);
});

test('rituals and Spirit Guides pay for the winning turn', () => {
  const base = (x) => [spell('A', '{2}{B}{B}', 20), x, basicLandDef('B', 25), spell('Blank', '{9}', 15 - x.count)];
  const slow = run(base(spell('Nothing', '{9}', 8)), 'A');
  const fast = run(base(spell('Dark Ritual', '{B}', 8, 'Add {B}{B}{B}.')), 'A');
  assert.equal(slow.turns[2].win, 0);
  assert.ok(fast.turns[1].win > 0.4, `turn 2 with a ritual: ${fast.turns[1].win}`);
});

test('digging finds the combo sooner, and pays the extra mana asked for', () => {
  const deck = (x) => [spell('A', '{1}', 4), spell('B', '{1}', 4), x, basicLandDef('U', 24), spell('Blank', '{9}', 16)];
  const blank = run(deck(spell('Nothing', '{U}', 12)), 'A + B');
  const ponder = run(deck(spell('Ponder', '{U}', 12, 'Look at the top three cards of your library, then put them back in any order. You may shuffle.\nDraw a card.', 'Sorcery')), 'A + B');
  assert.ok(ponder.turns[5].win > blank.turns[5].win + 0.12);
  assert.equal(run(deck(spell('Nothing', '{U}', 12)), 'A + B + {3}').turns[3].win, 0);
});

test('alternatives, unknown names and the text format', () => {
  const cards = [spell('A', '{1}', 4), spell('B', '{1}', 4), spell('C', '{1}', 1)];
  const ok = resolveCombos(parseCombos('A + B / C\n\n# a note\nC + C'), cards);
  assert.equal(ok.lines.length, 2);
  assert.equal(ok.problems.length, 1); // one C can't be two pieces
  assert.match(resolveCombos(parseCombos('A + Missing Card'), cards).problems[0], /Missing Card isn't in the main deck/);
});

test('payAll finds the assignment that paying one spell after another would miss', () => {
  const unit = (m, creature = m) => ({ creature, spell: m, other: m, ability: m });
  const cost = (c, kind = 'spell') => ({ cost: parseCost(c), kind });
  const U = 2, R = 8;
  assert.ok(payAll([unit(U | R), unit(U), unit(R)], [cost('{1}{U}'), cost('{R}')]));
  assert.equal(payAll([unit(U), unit(U), unit(U)], [cost('{1}{U}'), cost('{R}')]), null);
  assert.ok(payAll([unit(0, U), unit(R)], [cost('{U}', 'creature'), cost('{R}')])); // creature-only mana
  assert.equal(payAll([unit(0, U), unit(R)], [cost('{U}'), cost('{R}')]), null);
});

test('Brainstorm and Ponder are not card advantage', () => {
  const eff = (text) => describeEffect(spell('X', '{U}', 1, text).spell.effect);
  assert.equal(eff('Draw three cards, then put two cards from your hand on top of your library in any order.'), 'draw 3, then put 2 back on top');
  assert.equal(eff('Look at the top three cards of your library, then put them back in any order. You may shuffle.\nDraw a card.'), 'reorder the top 3 or shuffle, then draw 1');
  assert.equal(eff('As an additional cost to cast this spell, discard a card.\nDraw two cards.'), 'discard 1, then draw 2');
});

test('tutors read what they can find', () => {
  const real = JSON.parse(readFileSync(new URL('./fixtures/real/cards.json', import.meta.url), 'utf8'));
  const get = (n) => normalizeCard(real.find((c) => c.name === n), 1);
  assert.equal(get('Demonic Tutor').spell.find.to, 'hand');
  assert.equal(get('Mystical Tutor').spell.find.to, 'top');
  assert.ok(get('Chord of Calling').spell.find.byX);
  assert.ok(get("Summoner's Pact").spell.find.pact);
  assert.ok(canFind(get('Mystical Tutor').spell.find, get('Demonic Tutor')));
  assert.ok(!canFind(get('Worldly Tutor').spell.find, get('Demonic Tutor')));
  assert.equal(get('Cultivate')?.spell.find ?? null, null); // lands only: ramp
  assert.ok(get('Eagles of the North').fromHand[0].land);
});

test('two manabases that share cards are dealt the same games', () => {
  const cards = [basicLandDef('U', 12), spell('Blank', '{U}', 36), basicLandDef('R', 12)];
  const slots = deckSlots(cards);
  const next = reslot(slots, cards, [11, 36, 13]);
  assert.equal(next.filter((x, i) => x !== slots[i]).length, 1);
  assert.equal(next.length, 60);
  // A swap between lands that do the same thing changes nothing at all.
  const twin = [{ ...basicLandDef('U', 12), name: 'Island A' }, spell('Blank', '{U}', 36), { ...basicLandDef('U', 12), name: 'Island B' }];
  const model = { cards: twin, format: FORMATS.modern };
  const swapped = { ...model, cards: twin.map((d, i) => ({ ...d, count: [11, 36, 13][i] })), slots: reslot(deckSlots(twin), twin, [11, 36, 13]) };
  assert.equal(score(simulate(model, { games: 1000 })), score(simulate(swapped, { games: 1000 })));
});

test('the search improves the combo odds, never cuts a piece, and threads agree', async () => {
  const { runAnalysis } = await import('../public/lib/analysis.js');
  const { createNodeSimulator } = await import('../node-pool.js');
  // Both pieces cost {R}{R}, but the deck starts with mostly Islands.
  const cards = [spell('A', '{R}{R}', 4, '', 'Creature — Goblin'), spell('B', '{1}{R}', 4), spell('Opt', '{U}', 8, 'Scry 1.\nDraw a card.'), spell('Blank', '{4}{U}', 20), basicLandDef('U', 18), basicLandDef('R', 6)];
  const go = (sim) => runAnalysis({ model: { cards, format: FORMATS.modern }, games: 1000, combo: { text: 'A + B', turns: 6 }, ...(sim ? { sim } : {}) });
  const one = await go();
  assert.ok(one.suggested.combo.score > one.current.combo.score + 0.05);
  assert.ok(one.suggested.sources.R > one.current.sources.R);
  assert.equal(one.sweep.length, 5);
  assert.ok(one.sweep.every((s) => s.combo.turns.length === 6));
  const sim = createNodeSimulator(3);
  try { assert.deepEqual((await go(sim)).suggested, one.suggested); } finally { sim.close(); }
  const curve = await runAnalysis({ model: { cards, format: FORMATS.modern }, games: 1000, optimize: false });
  assert.equal(curve.combo, null);
  assert.equal(curve.current.combo, undefined);
});

test('a combo can need two copies of a card, one already in play', () => {
  const cards = [spell('A', '{1}', 8, '', 'Creature — Shapeshifter'), spell('Tutor', '{1}', 8, 'Search your library for a card, put that card into your hand, then shuffle.'), basicLandDef('U', 24), spell('Blank', '{9}', 20)];
  const r = run(cards, 'A + A');
  assert.equal(r.turns[0].win, 0);
  assert.ok(r.turns[3].win > 0.5);
});

test('Karoo returns a land, like Simic Growth Chamber', () => {
  const L = normalizeCard({ name: 'Karoo', type_line: 'Land', oracle_text: "This land enters tapped.\nWhen this land enters, sacrifice it unless you return an untapped Plains you control to its owner's hand.\n{T}: Add {C}{W}." }, 1).land;
  assert.ok(L.bounce);
  assert.equal(L.etb, 'tapped');
});

test('combos survive a trip through the builder: text, pieces, text', () => {
  const text = "Thassa's Oracle + Demonic Consultation / Tainted Pact\nearly: Deceiver Exarch / Pestermite + Splinter Twin\nShow and Tell + hand: Emrakul, the Aeons Torn + {3}{G}\nFire + now: Walking Ballista";
  assert.equal(formatCombos(parseCombos(text)), text);
});

test('extra mana can be written short or with braces', () => {
  assert.equal(readMana('3g'), '{3}{G}');
  assert.equal(readMana(' {10}{U/R} '), '{10}{U/R}');
  assert.equal(readMana(''), '');
  assert.equal(readMana('three'), null);
  assert.equal(manaText('{3}{G}'), '3G');
  assert.equal(readMana(manaText('{3}{U/R}{G}')), '{3}{U/R}{G}');
});
