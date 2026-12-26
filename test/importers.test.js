import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseMtgtop8Url, fetchMtgtop8Deck } from '../public/lib/mtgtop8.js';
import { recognizeDeckLink, linkProblem, goldfishExport, deckApi } from '../public/lib/importers.js';
import { parseDecklist, cardKey, indexCards } from '../public/lib/decklist.js';

// Shape of a real MTGTop8 MTGO export (no "Deck" header, "Sideboard" line before the sideboard).
const EXPORT = '4 Seasoned Cryomancer\r\n4 Watery Grave\r\n3 Swamp\r\nSideboard\r\n2 Negate\r\n';

test('reads MTGTop8 deck and export links', () => {
  assert.deepEqual(parseMtgtop8Url('https://www.mtgtop8.com/event?e=92141&d=899834&f=ST'), { id: '899834', format: 'standard' });
  assert.deepEqual(parseMtgtop8Url('https://www.mtgtop8.com/mtgo?d=899834&f=Standard_Dimir_Control'), { id: '899834', format: null });
  assert.deepEqual(parseMtgtop8Url('https://mtgtop8.com/event?e=1&d=42&f=PI'), { id: '42', format: 'pioneer' });
  assert.equal(parseMtgtop8Url('https://www.mtgtop8.com/format?f=ST'), null);
});

test('routes links to the right importer', () => {
  assert.equal(recognizeDeckLink('https://www.mtgtop8.com/event?e=92141&d=899834&f=ST').site, 'MTGTop8');
  assert.equal(recognizeDeckLink('https://moxfield.com/decks/AbC123xyz').site, 'Moxfield');
  assert.equal(recognizeDeckLink('https://archidekt.com/decks/1'), null);
});

test('says what is wrong with a link it cannot import', () => {
  for (const [link, why] of [['', /first/], ['https://www.mtggoldfish.com/deck/7840407#paper', /arena_download\/7840407 and paste/], ['https://www.mtggoldfish.com/archetype/standard-izzet', /isn't for a single deck/], ['https://www.mtgtop8.com/event?e=92058&f=ST', /whole event/], ['https://moxfield.com/users/me', /isn't for a deck/], ['https://archidekt.com/decks/1', /paste the list/]]) {
    assert.equal(recognizeDeckLink(link), null, link);
    assert.match(linkProblem(link), why);
  }
});

test('fetches the MTGO export and parses it as a decklist', async () => {
  let asked;
  const fetchImpl = async (url) => { asked = url; return { ok: true, status: 200, text: async () => EXPORT }; };
  const deck = await fetchMtgtop8Deck({ id: '899834', format: 'standard' }, { fetchImpl });
  assert.equal(asked, 'https://www.mtgtop8.com/mtgo?d=899834');
  assert.equal(deck.format, 'standard');
  assert.deepEqual(parseDecklist(deck.text).main, [
    { name: 'Seasoned Cryomancer', count: 4 }, { name: 'Watery Grave', count: 4 }, { name: 'Swamp', count: 3 },
  ]);
  await assert.rejects(fetchMtgtop8Deck({ id: '1' }, { fetchImpl: async () => ({ ok: true, status: 200, text: async () => '<html>error</html>' }) }), /not a decklist/);
  await assert.rejects(fetchMtgtop8Deck({ id: '1' }, { fetchImpl: async () => { throw new Error('x'); } }), /couldn't reach/);
});

test('matches MTGTop8 split names and names typed without accents', () => {
  const parsed = parseDecklist('1 Unholy Annex/Ritual Chamber\n2 Fire // Ice\n1 Kili the Resourceful');
  assert.deepEqual(parsed.main.map((c) => c.name), ['Unholy Annex', 'Fire', 'Kili the Resourceful']);
  const index = indexCards([
    { name: 'Unholy Annex // Ritual Chamber', card_faces: [{ name: 'Unholy Annex' }, { name: 'Ritual Chamber' }] },
    { name: 'Kíli the Resourceful' },
  ]);
  assert.equal(index.get(cardKey('Unholy Annex')).name, 'Unholy Annex // Ritual Chamber');
  assert.equal(index.get(cardKey('Kili the Resourceful')).name, 'Kíli the Resourceful');
});

test('sends MTGGoldfish links to the page to copy the list from, and never fetches them', async () => {
  const page = 'https://www.mtggoldfish.com/deck/arena_download/7840407';
  for (const link of ['https://www.mtggoldfish.com/deck/7840407#paper', 'mtggoldfish.com/deck/visual/7840407', page]) assert.equal(goldfishExport(link), page);
  assert.equal(goldfishExport('https://www.mtggoldfish.com/archetype/standard-izzet'), null);
  assert.equal(goldfishExport('https://moxfield.com/decks/7840407'), null);
  const { status } = await deckApi(page, { fetchImpl: () => assert.fail('fetched') });
  assert.equal(status, 400);
});

test('reads lists with an Arena About section or MTGGoldfish card versions', () => {
  const arena = parseDecklist('About\nName 4 Color Control\n\nDeck\n4 Opt\n\nSideboard\n2 Negate\n');
  assert.deepEqual([arena.main, arena.sideboard], [[{ name: 'Opt', count: 4 }], [{ name: 'Negate', count: 2 }]]);
  const versions = parseDecklist('4 Opt <extended> [ELD] (F)\n2 Island <251> [THB]\n\n2 Negate [M20]');
  assert.deepEqual(versions.main, [{ name: 'Opt', count: 4 }, { name: 'Island', count: 2 }]);
  assert.deepEqual(versions.sideboard, [{ name: 'Negate', count: 2 }]);
});
