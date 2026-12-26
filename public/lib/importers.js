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

// MTGGoldfish answers apps with a bot check and asks them not to download decks (robots.txt),
// so nothing here fetches from it. For a link to one of its decks, this returns the page where
// the person can copy the list themselves; null for any other link.
export function goldfishExport(input) {
  const m = (input || '').match(/mtggoldfish\.com\/deck\/(?:[a-z_]+\/)?(\d+)/i);
  return m ? `https://www.mtggoldfish.com/deck/arena_download/${m[1]}` : null;
}

// What to tell someone whose link recognizeDeckLink doesn't take.
export function linkProblem(input) {
  const s = (input || '').trim();
  if (!s) return 'Paste a link to a Moxfield or MTGTop8 deck first.';
  if (/mtgtop8/i.test(s)) return 'That MTGTop8 link is for a whole event. Click a deck in it, then copy the address again (it has "d=" in it).';
  if (/moxfield/i.test(s)) return 'That Moxfield link isn\'t for a deck. Open the deck, then copy the address (moxfield.com/decks/…).';
  if (goldfishExport(s)) return `MTGGoldfish doesn't let apps read its decks. Copy the list from ${goldfishExport(s)} and paste it instead.`;
  if (/mtggoldfish/i.test(s)) return 'That MTGGoldfish link isn\'t for a single deck. Open a deck there, then copy the address (mtggoldfish.com/deck/…).';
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
