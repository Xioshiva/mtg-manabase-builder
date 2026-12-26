// Cards that tournament decks play and the simulator used to misread (audit of 2026-12-26:
// every card in recent Standard, Pioneer, Modern, Duel Commander and cEDH decks on MTGTop8,
// plus the 2,500 most played Commander cards). One test for each kind of misreading.
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeCard, landSummary } from '../public/lib/cards.js';
import { simulate } from '../public/lib/sim.js';
import { sourcesNeeded } from '../public/lib/recommend.js';
import { COLOR_BITS as C, ANY_COLOR } from '../public/lib/mana.js';
import { spell, standard, basicLandDef } from './helpers.js';

const make = (name, type, text, count = 1, cost = '', cmc = 0, more = {}) => normalizeCard({ name, type_line: type, oracle_text: text, mana_cost: cost, cmc, legalities: {}, ...more }, count);
const land = (name, text, count = 1, more = {}) => make(name, more.type || 'Land', text, count, '', 0, more);
const sim = (cards, opts = {}) => simulate({ cards, format: standard }, { games: 2000, seed: 5, ...opts });
const row = (r, name) => r.spells.find((s) => s.name === name);
const near = (a, b, d, msg) => assert.ok(Math.abs(a - b) <= d, `${msg ?? ''} ${a} vs ${b}`);

const SWAMP = basicLandDef('B', 1), RAMP_TAIL = 'put it onto the battlefield tapped, then shuffle.';
const drum = (n) => make('Springleaf Drum', 'Artifact', '{T}, Tap an untapped creature you control: Add one mana of any color.', n, '{1}', 1);

test('reveal lands enter untapped when the hand shows the right land', () => {
  const estuary = land('Choked Estuary', "As this land enters, you may reveal an Island or Swamp card from your hand. If you don't, this land enters tapped.\n{T}: Add {U} or {B}.", 12);
  assert.equal(estuary.land.etb, 'reveal');
  assert.equal(estuary.land.etbTypes, C.U | C.B);
  // An Island in hand lets it make {B} on turn 1. A land that always enters tapped can't.
  const tapped = land('Tapped', 'This land enters tapped.\n{T}: Add {U} or {B}.', 12);
  const cast = (l, cost, mv) => row(sim([l, basicLandDef('U', 12), spell('Spell', cost, mv, 36)]), 'Spell').onCurve;
  assert.equal(cast(tapped, '{B}', 1), 0);
  assert.ok(cast(estuary, '{B}', 1) > 0.5, `${cast(estuary, '{B}', 1)}`);
  // And the bot plays it while there is an Island to show, so it never does worse.
  assert.ok(cast(estuary, '{2}{U}', 3) >= cast(tapped, '{2}{U}', 3));
});

test("New Capenna's family lands fetch a basic", () => {
  const overlook = land('Riveteers Overlook', `When this land enters, sacrifice it. When you do, search your library for a basic Swamp, Mountain, or Forest card, ${RAMP_TAIL.replace('.', '')} and you gain 1 life.`, 12);
  assert.deepEqual(overlook.land.fetch, { types: C.B | C.R | C.G, basicOnly: true, tapped: true, untapAt: 0, life: 0, untapIfBehold: null });
  assert.equal(overlook.land.utility, false);
  const two = row(sim([overlook, basicLandDef('R', 8), basicLandDef('B', 4), spell('Two', '{B}{R}', 2, 36)]), 'Two');
  assert.ok(two.onCurve > 0.7, `${two.onCurve}`);
});

test('mana for one kind of spell pays for that kind only, all of it', () => {
  const temple = land('Eldrazi Temple', '{T}: Add {C}.\n{T}: Add {C}{C}. Spend this mana only to cast colorless Eldrazi spells or activate abilities of colorless Eldrazi.', 24);
  assert.deepEqual(temple.land.restricted, [{ mask: C.C, kind: 'colorless eldrazi', life: 0, extra: [C.C] }]);
  assert.match(landSummary(temple.land), /2 mana only for colorless Eldrazi spells/);
  const deck = (type) => sim([temple, spell('Four', '{4}', 4, 36, { type })]);
  // Two Temples cast a four-drop Eldrazi on turn 2, and nothing else that costs four.
  assert.ok(deck('Creature — Eldrazi').turns[1].manaSpent > 3, 'Eldrazi on turn 2');
  assert.equal(deck('Creature — Bear').turns[1].manaSpent, 0);

  const halfling = make('Delighted Halfling', 'Creature — Halfling Citizen', "{T}: Add {C}.\n{T}: Add one mana of any color. Spend this mana only to cast a legendary spell, and that spell can't be countered.", 4, '{G}', 1);
  assert.equal(halfling.spell.mana.restricted[0].kind, 'legendary');
  for (const [text, kind] of [['a Dragon spell or an Omen spell', 'dragon|omen'], ['artifact spells or activate abilities of artifacts', 'artifact'], ['instant and sorcery spells', 'spell'],
    ['a creature spell of the chosen type', 'creature'], ['a spell of the chosen type or activate an ability of a source of the chosen type', 'creature'], ['spells from exile', 'unknown']]) {
    assert.equal(land('X', `{T}: Add one mana of any color. Spend this mana only to cast ${text}.`).land.restricted[0].kind, kind, text);
  }
  const depot = land('Power Depot', '{T}: Add one mana of any color. Spend this mana only to cast artifact spells or activate abilities of artifacts.', 24);
  const r = sim([depot, spell('Robot', '{U}', 1, 18, { type: 'Artifact Creature — Construct' }), spell('Fish', '{U}', 1, 18)]);
  assert.ok(row(r, 'Robot').onCurve > 0.95);
  assert.equal(row(r, 'Fish').onCurve, 0);
});

test("Reflecting Pool makes only what the other lands make", () => {
  const pool = land('Reflecting Pool', '{T}: Add one mana of any type that a land you control could produce.', 12);
  assert.equal(pool.land.catch, false);
  const r = sim([pool, basicLandDef('U', 12), spell('Blue', '{U}{U}', 2, 18), spell('Red', '{R}', 1, 18)]);
  assert.equal(row(r, 'Red').onCurve, 0);
  assert.ok(row(r, 'Blue').onCurve > 0.7, `${row(r, 'Blue').onCurve}`);
});

test('lands whose mana needs mana, many lands or max speed are not free sources', () => {
  const coffers = land('Cabal Coffers', '{2}, {T}: Add {B} for each Swamp you control.', 1, { produced_mana: ['B'] }).land;
  assert.equal(coffers.mask, 0);
  const shrine = land('Shrine of the Forsaken Gods', '{T}: Add {C}.\n{T}: Add {C}{C}. Spend this mana only to cast colorless spells. Activate only if you control seven or more lands.').land;
  assert.deepEqual([shrine.mask, shrine.minLands, shrine.extra], [C.C, 0, []]);
  const raceway = land('Muraganda Raceway', 'Start your engines!\n{T}: Add {C}.\nMax speed — {T}: Add {C}{C}.').land;
  assert.deepEqual([raceway.mask, raceway.extra], [C.C, []]);
  const mirrex = land('Mirrex', '{T}: Add {C}.\n{T}: Add one mana of any color. Activate only if this land entered this turn.').land;
  assert.deepEqual(mirrex.cond, [{ mask: ANY_COLOR, types: 0, fresh: true }]);
  const spire = land('Spire of Industry', '{T}: Add {C}.\n{T}, Pay 1 life: Add one mana of any color. Activate only if you control an artifact.').land;
  assert.deepEqual(spire.cond, [{ mask: ANY_COLOR, types: 0, artifacts: 1 }]);
});

test('Gemstone Caverns starts in play on the draw', () => {
  const caverns = land('Gemstone Caverns', "If this card is in your opening hand and you're not the starting player, you may begin the game with Gemstone Caverns on the battlefield with a luck counter on it. If you do, exile a card from your hand.\n{T}: Add {C}. If this land has a luck counter on it, instead add one mana of any color.", 1);
  const cards = [caverns, basicLandDef('U', 23), spell('Red', '{R}', 1, 36)];
  const draw = sim(cards, { play: 'draw', games: 8000 }), play = sim(cards, { play: 'play', games: 8000 });
  assert.equal(row(play, 'Red').onCurve, 0);
  // It is in the opening seven 7 times in 60, a little more often once hands with too few
  // lands go back, and that is the only way to cast a red card.
  near(row(draw, 'Red').onCurve, 7 / 60, 0.03);
});

test("Ugin's Labyrinth makes two mana when there is a big colorless card to exile", () => {
  const lab = land("Ugin's Labyrinth", 'Imprint — When this land enters, you may exile a colorless card with mana value 7 or greater from your hand.\n{T}: Add {C}. If a card is exiled with this land, add {C}{C} instead.\n{T}: Return the exiled card to its owner\'s hand.', 24);
  assert.equal(lab.land.imprint, 7);
  const deck = (big) => sim([lab, spell('Two', '{2}', 2, 18), spell('Big', big, 7, 18)]).turns[0].manaSpent;
  assert.ok(deck('{7}') > 1.5, `${deck('{7}')}`);
  assert.equal(deck('{6}{R}'), 0);
});

test('a Room or split card costs what its front half costs', () => {
  const face = (name, mana_cost, oracle_text, type_line = 'Enchantment — Room') => ({ name, mana_cost, oracle_text, type_line });
  const annex = normalizeCard({ name: 'Unholy Annex // Ritual Chamber', layout: 'split', cmc: 8, mana_cost: '{2}{B} // {3}{B}{B}', type_line: 'Enchantment — Room // Enchantment — Room',
    card_faces: [face('Unholy Annex', '{2}{B}', 'At the beginning of your end step, draw a card. If you control a Demon, each opponent loses 2 life and you gain 2 life. Otherwise, you lose 2 life.'), face('Ritual Chamber', '{3}{B}{B}', 'When you unlock this door, create a 6/6 black Demon creature token with flying.')] }, 4);
  assert.deepEqual([annex.spell.cmc, annex.spell.curveTurn, annex.spell.turnDraw], [3, 3, 1]);
  assert.ok(row(sim([annex, basicLandDef('B', 24), spell('One', '{B}', 1, 32)]), annex.name).onCurve > 0.7);
});

test('warp, impending and evoke are checked on the turn of the cheaper cost', () => {
  const riddler = (n) => make('Quantum Riddler', 'Creature — Sphinx', 'Flying\nWarp {1}{U} (You may cast this card from your hand for its warp cost.)', n, '{3}{U}{U}', 5);
  assert.deepEqual([riddler(1).spell.altCost.kind, riddler(1).spell.curveTurn], ['warp', 2]);
  // Exactly as often as a two-drop with that cost.
  const warp = sim([riddler(12), basicLandDef('U', 14), basicLandDef('B', 10), spell('Filler', '{B}', 1, 24)]);
  const bear = sim([spell('Bear', '{1}{U}', 2, 12), basicLandDef('U', 14), basicLandDef('B', 10), spell('Filler', '{B}', 1, 24)]);
  near(row(warp, 'Quantum Riddler').onCurve, row(bear, 'Bear').onCurve, 0.02);
  // It is cast again for its full cost later: five more mana by turn 7.
  assert.ok(warp.turns[6].manaSpent > bear.turns[6].manaSpent + 1, `${warp.turns[6].manaSpent} vs ${bear.turns[6].manaSpent}`);
  const kinds = { Impending: ['Impending 5—{1}{B}', 'impending', 2], Evoke: ['Evoke {2}{U} (You may cast this spell for its evoke cost.)', 'evoke', 3], Prototype: ['Prototype {1}{W}{W} — 3/3', 'prototype', 3], Suspend: ['Suspend 1—{R}', 'suspend', 1] };
  for (const [name, [text, kind, turn]] of Object.entries(kinds)) {
    const sp = make(name, 'Creature — Test', text, 1, '{4}{U}{U}', 6).spell;
    assert.deepEqual([sp.altCost.kind, sp.curveTurn], [kind, turn], name);
  }
  // Evoke that costs a card, not mana, changes nothing.
  assert.equal(make('Solitude', 'Creature — Elemental', 'Evoke—Exile a white card from your hand.', 1, '{3}{W}{W}', 5).spell.altCost, null);
  // The advice on sources follows the early cost: one blue on turn 2.
  assert.match(sourcesNeeded(standard, 24, [riddler(4)]).why.U, /\{U\} on turn 2/);
});

test('spells that are usually free are left out of the average', () => {
  const force = make('Force of Will', 'Instant', "You may pay 1 life and exile a blue card from your hand rather than pay this spell's mana cost.\nCounter target spell.", 12, '{3}{U}{U}', 5);
  assert.equal(force.spell.free, true);
  const r = sim([force, basicLandDef('U', 24), spell('One', '{U}', 1, 24)]);
  near(r.castOnCurve, row(r, 'One').onCurve, 1e-9);
  assert.equal(make('Fierce Guardianship', 'Instant', 'If you control a commander, you may cast this spell without paying its mana cost.\nCounter target noncreature spell.', 1, '{2}{U}', 3).spell.free, true);
});

test('X spells are cast for X of at least 1', () => {
  const ending = make('Prismatic Ending', 'Sorcery', 'Converge — Exile target nonland permanent if its mana value is less than or equal to the number of colors of mana spent to cast this spell.', 12, '{X}{W}', 1);
  assert.equal(ending.spell.curveTurn, 2);
  assert.equal(make('Walking Ballista', 'Artifact Creature — Construct', 'This creature enters with X +1/+1 counters on it.', 1, '{X}{X}', 0).spell.curveTurn, 2);
  const r = sim([ending, basicLandDef('W', 24), spell('Filler', '{8}', 8, 24)]);
  assert.equal(r.turns[0].manaSpent, 0);
  assert.ok(row(r, 'Prismatic Ending').onCurve > 0.85);
});

test('cards that make other spells cheaper', () => {
  const medallion = make('Ruby Medallion', 'Artifact', 'Red spells you cast cost {1} less to cast.', 12, '{2}', 2);
  assert.deepEqual(medallion.spell.reduces, [{ kind: 'red', amount: 1 }]);
  const by = (cost) => sim([medallion, basicLandDef('R', 24), spell('Four', cost, 4, 24)]).turns[2].manaSpent;
  const without = sim([make('Rock', 'Artifact', '', 12, '{2}', 2), basicLandDef('R', 24), spell('Four', '{3}{R}', 4, 24)]).turns[2].manaSpent;
  assert.ok(by('{3}{R}') > without + 0.3, 'red four-drops come down on turn 3');
  near(by('{4}'), without, 1e-9, 'colorless ones do not');
  const kinds = { 'Instant and sorcery spells you cast cost {1} less to cast.': 'spell', 'Creature spells you cast of the chosen type cost {1} less to cast.': 'creature', "Each spell you cast that's red or green costs {1} less to cast.": 'red|green', 'Blue spells and red spells you cast cost {1} less to cast.': 'blue|red' };
  for (const [text, kind] of Object.entries(kinds)) assert.equal(make('X', 'Artifact', text).spell.reduces[0]?.kind, kind, text);
});

test('mana sources that need another card', () => {
  const guys = spell('Guy', '{0}', 0, 12);
  const off = (mana, creatures = guys) => row(sim([mana, basicLandDef('G', 20), creatures, spell('Off', '{1}{R}', 2, 16)]), 'Off').onCurve;
  // Springleaf Drum: any color with a creature to tap.
  assert.ok(off(drum(12)) > 0.3, `${off(drum(12))}`);
  assert.equal(off(drum(12), spell('Rock', '{0}', 0, 12, { type: 'Artifact' })), 0);
  // Arbor Elf untaps a Forest, not a Swamp.
  const elf = make('Arbor Elf', 'Creature — Elf Druid', '{T}: Untap target Forest.', 12, '{G}', 1);
  const spent = (l) => sim([elf, basicLandDef('G', 12), basicLandDef(l, 12), spell('Two', '{2}', 2, 24)]).turns[2].manaSpent;
  assert.ok(spent('G') > spent('B') + 0.2, `${spent('G')} vs ${spent('B')}`);
  // Deathrite Shaman needs a used fetchland.
  const shaman = make('Deathrite Shaman', 'Creature — Elf Shaman', '{T}: Exile target land card from a graveyard. Add one mana of any color.', 12, '{G}', 1);
  const wilds = land('Evolving Wilds', `{T}, Sacrifice this land: Search your library for a basic land card, ${RAMP_TAIL}`, 8);
  const red = (lands) => row(sim([shaman, ...lands, spell('Red', '{1}{R}', 2, 24)]), 'Red').onCurve;
  assert.equal(red([basicLandDef('G', 24)]), 0);
  assert.ok(red([basicLandDef('G', 16), wilds]) > 0.05);
  // Everflowing Chalice is a two-mana rock.
  const chalice = make('Everflowing Chalice', 'Artifact', 'Multikicker {2}\nThis artifact enters with a charge counter on it for each time it was kicked.\n{T}: Add {C} for each charge counter on this artifact.', 12, '{0}', 0);
  assert.deepEqual([chalice.spell.curveTurn, chalice.spell.mana.mask], [2, C.C]);
});

test('zero-cost mana comes down first, and Chrome Mox imprints', () => {
  const petal = make('Lotus Petal', 'Artifact', '{T}, Sacrifice Lotus Petal: Add one mana of any color.', 12, '{0}', 0);
  const r = sim([petal, basicLandDef('G', 24), spell('Red', '{R}', 1, 24)]);
  assert.ok(row(r, 'Red').onCurve > 0.6, `${row(r, 'Red').onCurve}`); // a Petal in hand casts it on turn 1
  const mox = make('Chrome Mox', 'Artifact', 'Imprint — When this artifact enters, you may exile a nonartifact, nonland card from your hand.\n{T}: Add one mana of any of the exiled card\'s colors.', 12, '{0}', 0);
  const m = sim([mox, basicLandDef('G', 24), spell('Big', '{6}{R}', 7, 12), spell('Red', '{R}', 1, 12)]);
  assert.ok(row(m, 'Red').onCurve > 0.4, `${row(m, 'Red').onCurve}`);
});

test('Chromatic Lantern and Cryptolith Rite give other permanents mana', () => {
  const lantern = make('Chromatic Lantern', 'Artifact', 'Lands you control have "{T}: Add one mana of any color."\n{T}: Add one mana of any color.', 12, '{3}', 3);
  const five = (rock) => row(sim([rock, basicLandDef('G', 24), spell('Red', '{3}{R}{R}', 5, 24)]), 'Red').onCurve;
  assert.ok(five(lantern) > 0.3, `${five(lantern)}`);
  const rite = make('Cryptolith Rite', 'Enchantment', 'Creatures you control have "{T}: Add one mana of any color."', 12, '{1}{G}', 2);
  assert.ok(row(sim([rite, basicLandDef('G', 24), spell('Bear', '{G}', 1, 12), spell('Red', '{2}{R}', 3, 12)]), 'Red').onCurve > 0.15);
  assert.ok(!rite.notes.some((n) => /not modelled/.test(n)));
});

test('land ramp that was not read: Farseek, Sakura-Tribe Elder, Explore, Starfield Shepherd', () => {
  const farseek = make('Farseek', 'Sorcery', `Search your library for a Plains, Island, Swamp, or Mountain card, ${RAMP_TAIL}`, 1, '{1}{G}', 2).spell.ramp;
  assert.deepEqual(farseek, { types: C.W | C.U | C.B | C.R, basicOnly: false, anyLand: false, count: 1, toHand: 0, tapped: true });
  assert.equal(make('Sakura-Tribe Elder', 'Creature — Snake Shaman', 'Sacrifice this creature: Search your library for a basic land card, put that card onto the battlefield tapped, then shuffle.', 1, '{1}{G}', 2).spell.ramp.count, 1);
  const shepherd = make('Starfield Shepherd', 'Creature — Angel', 'When this creature enters, search your library for a basic Plains card or a creature card with mana value 1 or less, reveal it, put it into your hand, then shuffle.', 1, '{3}{W}{W}', 5).spell.ramp;
  assert.deepEqual([shepherd.toHand, shepherd.types, shepherd.basicOnly], [1, C.W, true]);
  // A search for several kinds of cards is still not a land search.
  assert.equal(make('Any', 'Sorcery', 'Search your library for an artifact, creature, or land card, put it into your hand, then shuffle.').spell.ramp, null);
  const explore = make('Explore', 'Sorcery', 'You may play an additional land this turn.\nDraw a card.', 16, '{1}{G}', 2);
  const lands = (c) => sim([c, basicLandDef('G', 30), spell('Big', '{7}', 7, 14)]).turns[1].avgLands;
  assert.equal(explore.spell.extraLandNow, 1);
  assert.ok(sim([explore, basicLandDef('G', 30), spell('Big', '{7}', 7, 14)]).turns[2].avgLands > lands(spell('Bear', '{1}{G}', 2, 16)) + 0.9);
});

test('spare mana finds lands and cracks Clues', () => {
  const myriad = land('Myriad Landscape', 'This land enters tapped.\n{T}: Add {C}.\n{2}, {T}, Sacrifice this land: Search your library for up to two basic land cards that share a land type, put them onto the battlefield tapped, then shuffle.', 12);
  assert.deepEqual([myriad.land.search.cost.generic, myriad.land.search.ramp.count], [2, 2]);
  const big = spell('Big', '{8}', 8, 36);
  const plain = land('Tapped', 'This land enters tapped.\n{T}: Add {C}.', 12);
  const lands = (l) => sim([l, basicLandDef('G', 12), big]).turns[5].avgLands;
  assert.ok(lands(myriad) > lands(plain) + 0.4, `${lands(myriad)} vs ${lands(plain)}`);
  const bauble = make("Wayfarer's Bauble", 'Artifact', '{2}, {T}, Sacrifice this artifact: Search your library for a basic land card, put that card onto the battlefield tapped, then shuffle.', 1, '{1}', 1);
  assert.equal(bauble.spell.search.ramp.count, 1);
  const reminder = '(It\'s an artifact with "{2}, {T}, Sacrifice this token: Search your library for a basic land card, put it onto the battlefield tapped, then shuffle.")';
  const lander = make('Biotech Specialist', 'Creature — Insect Scientist', `When this creature enters, create a Lander token. ${reminder}`, 1, '{R}{G}', 2).spell;
  assert.deepEqual([lander.tokens[0].typeLine, lander.tokens[0].now], ['artifact — lander', 1]);
  const clue = make('Thraben Inspector', 'Creature — Human Soldier', 'When this creature enters, investigate.', 1, '{W}', 1).spell;
  assert.deepEqual([clue.tokens[0].typeLine, clue.tokens[0].use.draw], ['artifact — clue', 1]);
});

test('untapping lands and drawing every turn', () => {
  const search = make('Frantic Search', 'Instant', 'Draw two cards, then discard two cards. Untap up to three lands.', 12, '{2}{U}', 3);
  assert.equal(search.spell.untapsLands, 3);
  const spent = (c) => sim([c, basicLandDef('U', 24), spell('Three', '{2}{U}', 3, 24)]).turns[3].manaSpent;
  assert.ok(spent(search) > spent(make('Slow Search', 'Instant', 'Draw two cards, then discard two cards.', 12, '{2}{U}', 3)) + 0.5);
  const text = 'At the beginning of your upkeep, you draw a card and lose 1 life.';
  assert.equal(make('Phyrexian Arena', 'Enchantment', text).spell.turnDraw, 1);
  assert.equal(make('Haliya', 'Creature — Human', "At the beginning of your end step, draw a card if you've gained 3 or more life this turn.").spell.turnDraw, 0);
  const uro = make('Uro', 'Creature — Elder Giant', 'Whenever Uro enters or attacks, you gain 3 life and draw a card, then you may put a land card from your hand onto the battlefield.').spell;
  assert.equal(uro.effect.draw, 1);
  assert.equal(make('Other', 'Creature — Bird', 'Whenever another creature you control enters or attacks, draw a card.').spell.effect, null);
  assert.deepEqual((({ look, take }) => [look, take])(make('Memory Deluge', 'Instant', 'Look at the top X cards of your library, where X is the amount of mana spent to cast this spell. Put two of them into your hand and the rest on the bottom of your library in a random order.', 1, '{2}{U}{U}', 4).spell.effect), [4, 2]);
});

test('spells that sacrifice something wait until there is something to sacrifice', () => {
  const rites = make('Village Rites', 'Instant', 'As an additional cost to cast this spell, sacrifice a creature.\nDraw two cards.', 18, '{B}', 1);
  const cast = (type) => sim([rites, { ...SWAMP, count: 24 }, spell('Fodder', '{B}', 1, 18, { type })]).drawSpellsPerGame;
  assert.equal(cast('Artifact'), 0);
  assert.ok(cast('Creature — Rat') > 0.5);
  const demand = make('Demand Answers', 'Instant', 'As an additional cost to cast this spell, sacrifice an artifact or discard a card.\nDraw two cards.', 1, '{1}{R}', 2).spell;
  assert.equal(demand.effect.discard, 1);
});

test('an opponent searching their library is not our search', () => {
  const path = make('Path to Exile', 'Instant', 'Exile target creature. Its controller may search their library for a basic land card, put that card onto the battlefield tapped, then shuffle.', 1, '{W}', 1);
  assert.deepEqual(path.notes, []);
});
