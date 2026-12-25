// Deck link importers, tried in order. Each returns { name, format, text } or throws.
import { moxfieldId, fetchMoxfieldDeck } from './moxfield.js';
import { parseMtgtop8Url, fetchMtgtop8Deck } from './mtgtop8.js';

export function recognizeDeckLink(input) {
  const s = (input || '').trim();
  const top8 = parseMtgtop8Url(s);
  if (top8) return { site: 'MTGTop8', fetch: (opts) => fetchMtgtop8Deck(top8, opts) };
  if (/moxfield\.com\/decks\//i.test(s)) {
    const id = moxfieldId(s);
    return { site: 'Moxfield', fetch: (opts) => fetchMoxfieldDeck(id, opts) };
  }
  return null;
}

// What to tell someone whose link recognizeDeckLink doesn't take.
export function linkProblem(input) {
  const s = (input || '').trim();
  if (!s) return 'Paste a link to a Moxfield or MTGTop8 deck first.';
  if (/mtgtop8/i.test(s)) return 'That MTGTop8 link is for a whole event. Click a deck in it, then copy the address again (it has "d=" in it).';
  if (/moxfield/i.test(s)) return 'That Moxfield link isn\'t for a deck. Open the deck, then copy the address (moxfield.com/decks/…).';
  return 'Only Moxfield and MTGTop8 deck links work here. For any other deck, paste the list in the Text tab.';
}

export async function importDeckLink(input, opts) {
  const link = recognizeDeckLink(input);
  if (!link) throw new Error('Not a Moxfield or MTGTop8 deck link');
  return { site: link.site, ...(await link.fetch(opts)) };
}

// The answer to /api/deck?url=<link>, for server.js and worker.js: { status, body }. Only deck
// links are fetched, and only from their own site, so this can't be used to reach other addresses.
export async function deckApi(link, opts) {
  if (!recognizeDeckLink(link)) return { status: 400, body: { error: 'Not a Moxfield or MTGTop8 deck link' } };
  try {
    return { status: 200, body: await importDeckLink(link, opts) };
  } catch (err) {
    return { status: 502, body: { error: err.message } };
  }
}
