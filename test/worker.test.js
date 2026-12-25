import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { handle } from '../worker.js';

const ask = (link, init) => new Request(`https://example.test/api/deck?url=${encodeURIComponent(link)}`, init);
const never = async (url) => { throw new Error(`fetched ${url}`); };

test('the online function imports an MTGTop8 deck', async () => {
  const calls = [];
  const fetchImpl = async (url) => { calls.push(String(url)); return new Response('4 Opt\r\n20 Island\r\n'); };
  const res = await handle(ask('https://www.mtgtop8.com/event?e=1&d=899834&f=ST'), { fetchImpl });
  assert.equal(res.status, 200);
  const deck = await res.json();
  assert.equal(deck.site, 'MTGTop8');
  assert.equal(deck.format, 'standard');
  assert.match(deck.text, /4 Opt\n20 Island/);
  assert.deepEqual(calls.map((u) => new URL(u).host), ['www.mtgtop8.com']);
});

test('the online function fetches nothing but deck links', async () => {
  for (const link of ['', 'https://example.com/', 'http://169.254.169.254/latest', 'https://www.mtgtop8.com/event?e=1', 'https://www.moxfield.com/users/x']) {
    assert.equal((await handle(ask(link), { fetchImpl: never })).status, 400, link);
  }
  // A deck link hidden in another address only ever leads to the deck site.
  const calls = [];
  const fetchImpl = async (url) => { calls.push(new URL(url).host); return new Response('no', { status: 403 }); };
  await handle(ask('https://evil.test/?x=mtgtop8&d=5'), { fetchImpl });
  await handle(ask('https://evil.test/moxfield.com/decks/abcdef'), { fetchImpl });
  assert.deepEqual([...new Set(calls)], ['www.mtgtop8.com', 'api2.moxfield.com']);
});

test('the online function says why Moxfield failed, and refuses other requests', async () => {
  const res = await handle(ask('https://moxfield.com/decks/abcdef'), { fetchImpl: async () => new Response('', { status: 403 }) });
  assert.equal(res.status, 502);
  assert.match((await res.json()).error, /Moxfield doesn't let this app read decks/);
  assert.equal((await handle(ask('mtgtop8:5', { method: 'POST' }), { fetchImpl: never })).status, 405);
  assert.equal((await handle(new Request('https://example.test/api/other'), { fetchImpl: never })).status, 404);
});

test('Cloudflare runs worker.js only for /api/', async () => {
  const text = await readFile(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
  const config = JSON.parse(text.replace(/^\s*\/\/.*$/gm, ''));
  assert.equal(config.main, 'worker.js');
  assert.deepEqual(config.assets.run_worker_first, ['/api/*']);
});
