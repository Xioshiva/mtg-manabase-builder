import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { shareLink, readShareHash, isShareHash } from '../public/lib/sharelink.js';
import { parseDecklist } from '../public/lib/decklist.js';

const PAGE = 'https://example.test/';
const open = (link) => readShareHash(new URL(link).hash);
const pack = (value) => `#deck=${deflateSync(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url')}`;

test('a shared link gives back the deck, its name, format and combo', async () => {
  const text = 'Commander\n1 Kíli\n\nDeck\n4 Opt (M21) 59\n20 Island\n\nSideboard\n2 Negate\n';
  const link = await shareLink(`${PAGE}#r-lands`, { name: ' Élan & <b> ', format: 'pioneer', text, combo: 'Opt + Island' });
  assert.match(link, /^https:\/\/example\.test\/#deck=[\w-]+$/);
  const deck = await open(link);
  assert.deepEqual({ ...deck, text: parseDecklist(deck.text) }, { name: 'Élan & <b>', format: 'pioneer', combo: 'Opt + Island', text: parseDecklist(text) });
});

test('every real deck survives a link short enough for a Discord message', async () => {
  const dir = new URL('./fixtures/real/', import.meta.url);
  const files = readdirSync(dir, { recursive: true }).filter((f) => f.endsWith('.txt'));
  assert.ok(files.length >= 57);
  for (const f of files) {
    const text = readFileSync(new URL(f.replaceAll('\\', '/'), dir), 'utf8');
    const link = await shareLink('https://mtg-manabase-builder.manabase.workers.dev/', { name: 'My deck', format: 'commander', text });
    assert.ok(link.length < 2000, `${f}: ${link.length}`);
    assert.deepEqual(parseDecklist((await open(link)).text), parseDecklist(text), f);
  }
});

test('damaged and hostile links are refused', async () => {
  const good = await shareLink(PAGE, { format: 'modern', text: '4 Opt\n20 Island' });
  const bad = [good.slice(PAGE.length, -9), '#deck=', '#deck=%%%', '#other', pack('not json'), pack({}), pack([1, 'modern', 'x', 5, '']),
    pack([1, 'modern', 'x', '', '']), pack([1, 'modern', 'x', '4 Opt']), pack([1, 'modern', 'x', `4 Opt${' '.repeat(5e6)}`, '']), `#deck=${'A'.repeat(30000)}`];
  for (const hash of bad) await assert.rejects(readShareHash(hash), /deck link/, hash.slice(0, 40));
  assert.equal(isShareHash('#r-lands'), false);
  assert.equal((await readShareHash(pack([1, 'constructor', 'x', '4 Opt', '']))).format, null);
});
