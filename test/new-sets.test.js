// Cards of new sets the simulator used to misread, one test for each kind of misreading.
// Reality Fracture, Star Trek and Mystery Booster Commander Edition: read card by card on 2026-12-26.
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeCard, landSummary } from '../public/lib/cards.js';
import { simulate } from '../public/lib/sim.js';
import { getFormat } from '../public/lib/formats.js';
import { COLOR_BITS as C, ANY_COLOR } from '../public/lib/mana.js';
import { spell, standard, basicLandDef } from './helpers.js';

const make = (name, type, text, count = 1, cost = '', cmc = 0) => normalizeCard({ name, type_line: type, oracle_text: text, mana_cost: cost, cmc, legalities: {} }, count);
const sim = (cards, format = standard, opts = {}) => simulate({ cards, format }, { games: 2000, seed: 5, ...opts });
const row = (r, name) => r.spells.find((s) => s.name === name);
const draws = (type, text) => { const e = make('X', type, text, 1, '{2}{U}', 3).spell.effect; return e && [e.draw, e.discard]; };
const REMINDER = '(Put two loyalty counters on a Jace token you control. If you don\'t control one, first create a blue Jace planeswalker token with "[−1]: Surveil 1" and "[−3]: Draw a card.")';

test('Turbulent lands enter untapped from turn 4 against three opponents, never against one', () => {
  const shore = make('Turbulent Shore', 'Land — Plains Island', '({T}: Add {W} or {U}.)\nThis land enters tapped unless your opponents control eight or more lands.', 40);
  const tapped = make('Tapped', 'Land — Plains Island', '({T}: Add {W} or {U}.)\nThis land enters tapped.', 40);
  assert.equal(shore.land.etb, 'opponentLands');
  assert.match(landSummary(shore.land), /untapped from turn 4 in multiplayer/);
  const cast = (l, mv, id) => row(sim([l, spell('Spell', `{${mv - 1}}{U}`, mv, 59)], getFormat(id)), 'Spell').onCurve;
  assert.equal(cast(shore, 3, 'commander'), cast(tapped, 3, 'commander'));
  assert.ok(cast(shore, 4, 'commander') > cast(tapped, 4, 'commander') + 0.2);
  assert.equal(cast(shore, 4, 'duel'), cast(tapped, 4, 'duel'));
});

test('empower Jace makes a planeswalker, which untaps the lands that ask for one', () => {
  const annex = make('Fatehold Annex', 'Land', 'This land enters tapped unless you control a planeswalker.\n{T}: Add {W} or {U}.', 24);
  assert.match(landSummary(annex.land), /untapped with a planeswalker/);
  const proxy = (text) => make('Proxy', 'Creature — Illusion', text, 18, '{1}{U}', 2);
  const jace = proxy(`Flash\nWhen this creature enters, empower Jace 3. ${REMINDER}`);
  assert.equal(jace.spell.empowers, true);
  assert.equal(proxy(`{6}: Empower Jace 2. ${REMINDER}`).spell.empowers, false);
  assert.equal(proxy(`Whenever this creature attacks, empower Jace 2. ${REMINDER}`).spell.empowers, false);
  assert.equal(make('X', 'Sorcery', 'Exile all creatures. Empower Jace X, where X is the number of creatures exiled this way.').spell.empowers, false);
  const four = (p) => row(sim([annex, p, spell('Four', '{3}{U}', 4, 18)]), 'Four').onCurve;
  assert.ok(four(jace) > four(proxy('Flash')) + 0.05, `${four(jace)} vs ${four(proxy('Flash'))}`);
});

test('"a basic land card or Planet card" finds either, and other new land searches are read', () => {
  const frontier = make('Final Frontier', 'Sorcery', 'Search your library for a basic land card or Planet card, put it onto the battlefield tapped, then shuffle.', 20, '{2}{G}', 3);
  assert.deepEqual(frontier.spell.ramp, { types: ANY_COLOR, basicOnly: true, anyLand: false, orType: 'planet', count: 1, toHand: 0, tapped: true });
  const land = (type) => make('Vulcan', type, '{T}: Add {G}.', 24);
  const five = (l) => sim([l, frontier, spell('Five', '{4}{G}', 5, 16)]).turns[4].manaSpent;
  assert.ok(five(land('Land — Planet')) > five(land('Land')) + 0.2);
  const voyager = make('Voyager', 'Artifact — Spacecraft', 'When Voyager enters, reveal cards from the top of your library until you reveal two land cards. Put those land cards onto the battlefield tapped and the rest on the bottom of your library in a random order.');
  assert.equal(voyager.spell.ramp.count, 2);
  const rand = make('Janice Rand', 'Creature — Human', 'Whenever a commander you control enters or attacks, put a +1/+1 counter on it, then reveal cards from the top of your library until you reveal a land card. Put that card onto the battlefield tapped and the rest on the bottom of your library in a random order.');
  assert.equal(rand.spell.ramp, null);
  const kirk = make('Kirk', 'Creature — Human', 'Whenever Kirk enters or attacks, search your library and/or graveyard for a basic land card or a card named Starship Enterprise, reveal it, and put it into your hand. If you search your library this way, shuffle.');
  assert.equal(kirk.spell.ramp.toHand, 1);
});

test('mana tokens and land tokens that make mana count from the next turn', () => {
  const beast = make('Puppetbeast', 'Creature — Beast', 'When this creature enters, create a Heartwood token. (It\'s a red and green artifact with "{T}: Add {R} or {G}.")', 18, '{1}{G}', 2);
  assert.equal(beast.spell.manaToken, C.R | C.G);
  const marcus = make('Marcus', 'Creature — Human', 'When Marcus enters, create a tapped Planet land token named New Planet with "{T}: Add one mana of any color."', 18, '{1}{G}', 2);
  assert.equal(marcus.spell.landToken.mask, ANY_COLOR);
  assert.equal(marcus.spell.landToken.etb, 'tapped');
  const plain = make('Bear', 'Creature — Bear', '', 18, '{1}{G}', 2);
  const spent = (c) => sim([basicLandDef('G', 24), c, spell('Four', '{2}{R}{G}', 4, 18)]).turns[3].manaSpent;
  assert.ok(spent(beast) > spent(plain) + 0.3);
  assert.ok(spent(marcus) > spent(plain) + 0.3);
});

test('mana that is not for your hand is ignored, and Loot always makes one mana', () => {
  assert.equal(make('Crafter', 'Creature — Elf', '{T}: Add {C}. This mana can\'t be spent to cast spells from your hand.').spell.mana?.mask ?? 0, 0);
  assert.equal(make('Loot', 'Creature — Beast', '{T}: Choose a color. Add one mana of that color for each different power among creatures you control.').spell.mana.mask, ANY_COLOR);
});

test('"choose one" draws with one mode only', () => {
  assert.deepEqual(draws('Sorcery', 'Choose one —\n• Untap target permanent you control. Target player draws two cards.\n• Create a 1/1 red Officer creature token and draw two cards.'), [2, 0]);
  assert.deepEqual(draws('Sorcery', 'Choose one —\n• That opponent draws three cards.\n• If they do, you draw three cards.'), [3, 0]);
  assert.deepEqual(draws('Sorcery', 'Choose one or both —\n• Draw a card.\n• Draw two cards.'), [3, 0]);
});

test('discards that pay for a draw are counted', () => {
  assert.deepEqual(draws('Instant', 'Discard a card. If you do, draw two cards.'), [2, 1]);
  assert.deepEqual(draws('Sorcery', 'Target player draws two cards, then discards two cards.'), [2, 2]);
});

test('draws that need an opponent, a death or a board are left out', () => {
  for (const text of ["Target creature gets +2/+0 until end of turn. When that creature dies this turn, you draw a card.", 'Draw a card if you control a permanent with a counter on it.', 'Draw a card for each attacking creature.',
    'You may discard your hand. If you do, draw a card for each card discarded this way.', 'Sacrifice three creatures and have target opponent draw three cards.', 'Target opponent may have you draw a card.']) assert.equal(draws('Instant', text), null, text);
});

test("The Theorist draws on each opponent's turn, and Nog's land drop needs his ability", () => {
  const jace = make('Jace', 'Legendary Planeswalker — Jace', "At the beginning of each opponent's draw step, you draw a card.", 40, '{1}', 1);
  assert.equal(jace.spell.opponentsDraw, 1);
  const nog = make('Nog', 'Creature — Ferengi', '{3}: If Nog is a Scout, he becomes a Ferengi Officer and gains "You may play lands from your graveyard" and "You may play an additional land on each of your turns."');
  assert.equal(nog.spell.extraLandDrops, 0);
});
