// Links that carry a whole deck: the page's address with "#deck=" and the deck, compressed.
// Browsers don't send what follows the # to the server, so shared decks are stored nowhere and
// the links never expire.
import { parseDecklist, formatDecklist } from './decklist.js';
import { FORMATS } from './formats.js';

const PREFIX = '#deck=';
const MAX_LINK = 20000; // characters; a Commander deck takes about 1,500
const MAX_TEXT = 200000; // bytes once unpacked, so a tiny link can't fill the memory

const BROKEN = 'This deck link is incomplete or damaged. Ask for it again, or for the decklist as text.';

export const isShareHash = (hash) => hash.startsWith(PREFIX);

// { name, format, text, combo } -> the address to share. `page` is the Build page's address.
export async function shareLink(page, { name = '', format, text, combo = '' }) {
  // Written out again, the list loses the set codes and comments that would make the link longer.
  const deck = [1, format, name.trim(), formatDecklist(parseDecklist(text)), combo.trim()];
  const packed = await through(new TextEncoder().encode(JSON.stringify(deck)), new CompressionStream('deflate'));
  const link = page.split('#')[0] + PREFIX + toBase64Url(packed);
  if (link.length > MAX_LINK) throw new Error('This deck is too long for a link. Use Download .txt instead.');
  return link;
}

// The part of the address from the # on -> { name, format, text, combo }. Anyone can write a
// link, so everything in it is checked. `format` is null if this version doesn't know it.
export async function readShareHash(hash) {
  if (!isShareHash(hash) || hash.length > MAX_LINK) throw new Error(BROKEN);
  let deck;
  try {
    const packed = fromBase64Url(hash.slice(PREFIX.length));
    deck = JSON.parse(new TextDecoder().decode(await through(packed, new DecompressionStream('deflate'))));
  } catch {
    throw new Error(BROKEN);
  }
  if (!Array.isArray(deck) || deck.slice(1, 5).some((x) => typeof x !== 'string') || deck.length < 5) throw new Error(BROKEN);
  const [, format, name, text, combo] = deck;
  if (!parseDecklist(text).main.length) throw new Error(BROKEN);
  return { name: name.slice(0, 100), format: Object.hasOwn(FORMATS, format) ? format : null, text, combo };
}

async function through(bytes, stream) {
  const reader = new Blob([bytes]).stream().pipeThrough(stream).getReader();
  const parts = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_TEXT) { reader.cancel().catch(() => {}); throw new Error(BROKEN); }
    parts.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

const toBase64Url = (bytes) => btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join('')).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromBase64Url = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
