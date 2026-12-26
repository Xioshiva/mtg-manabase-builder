import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { parseDecklist, indexCards, cardKey } from '../public/lib/decklist.js';
import { detectFormat, describeDetected } from '../public/lib/detect.js';

const dir = new URL('./fixtures/real/', import.meta.url);
const read = (f) => readFileSync(new URL(f, dir), 'utf8');
const realCards = indexCards([...JSON.parse(read('cards.json')), ...JSON.parse(read('limited/cards.json'))]);
const legal = (...formats) => ({ legalities: Object.fromEntries(formats.map((f) => [f, 'legal'])) });
const cards = new Map(Object.entries({
  New: legal('standard', 'pioneer', 'modern', 'commander', 'duel'),
  Older: legal('pioneer', 'modern', 'commander', 'duel'),
  Old: legal('modern', 'commander', 'duel'),
  Ancient: legal('commander'),
  Broken: { legalities: { standard: 'banned', pioneer: 'legal', modern: 'legal' } },
  Boss: { legalities: { commander: 'legal', duel: 'restricted' } },
}).map(([n, c]) => [cardKey(n), c]));
const detect = (text, current = 'standard') => detectFormat(parseDecklist(text), cards, current);

test('finds the format of the real test decks', () => {
  for (const [folder, format] of [['decks', 'standard'], ['pioneer', 'pioneer'], ['modern', 'modern'], ['duel', 'duel'], ['commander', 'commander'], ['limited', 'limited']]) {
    for (const file of readdirSync(new URL(folder, dir)).filter((f) => f.endsWith('.txt'))) {
      // Most Commander decks fit both Commander formats, where the chosen one stays.
      const found = detectFormat(parseDecklist(read(`${folder}/${file}`)), realCards, format === 'duel' ? 'duel' : 'commander');
      assert.equal(found?.format, format, `${file}: ${JSON.stringify(found)}`);
    }
  }
});

test('picks the smallest 60-card format where every card is legal, sideboard included', () => {
  assert.equal(detect('4 New\n56 Island', 'modern').format, 'standard');
  assert.equal(detect('4 New\n56 Island\n\nSideboard\n2 Older').format, 'pioneer');
  assert.equal(detect('4 New\n4 Old\n52 Island').format, 'modern');
  const banned = detect('4 New\n4 Broken\n52 Island');
  assert.equal(describeDetected(banned), 'Format set to Pioneer. It would be Standard, but Broken is banned there.');
  assert.equal(detect('4 Older\n4 Broken\n52 Island').nearly, undefined);
  const far = detect('4 New\n4 Ancient\n4 Old\n48 Island');
  assert.deepEqual([far.format, far.illegal], ['modern', ['Ancient']]);
  assert.match(describeDetected(far), /closest fit, but Ancient isn't legal/);
});

test('keeps a chosen Commander format when both fit', () => {
  const list = 'Commander\n1 New\n\nDeck\n1 Old\n98 Island';
  assert.deepEqual([detect(list).format, detect(list).also], ['commander', ['duel']]);
  assert.equal(detect(list, 'duel').format, 'duel');
  // "Restricted" is banned as a commander, but fine in the deck.
  assert.equal(detect('Commander\n1 Boss\n\nDeck\n99 Island', 'duel').format, 'commander');
  assert.equal(detect('Commander\n1 New\n\nDeck\n1 Boss\n98 Island', 'duel').format, 'duel');
  // MTGO style: the commander is the sideboard.
  assert.equal(detect('1 Old\n98 Island\n\n1 New').format, 'commander');
  assert.equal(detect('1 Old\n98 Snow-Covered Island\n\n1 New').format, 'commander');
  assert.equal(detect('4 New\n96 Island').format, 'standard');
});

test('does not guess from too little', () => {
  assert.equal(detect('4 New\n20 Island'), null);
  assert.equal(detect('4 Nobody\n4 Unknown\n52 Island'), null);
  assert.equal(detect('2 New\n3 Older\n60 Island', 'limited'), null); // a sealed pool, not cut down yet
  assert.equal(detect('4 New\n56 Island', 'limited').format, 'standard');
  assert.equal(detect('16 New\n24 Island').format, 'limited');
});
