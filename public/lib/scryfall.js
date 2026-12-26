// Scryfall client. Works in the browser (Scryfall allows cross-origin requests)
// and in Node 18+.
import { cardKey, indexCards } from './decklist.js';

const API = 'https://api.scryfall.com';
// Scryfall refuses the default User-Agent of Node's fetch. Browsers send their own, and setting
// one there would only add a preflight request.
const AGENT = typeof window === 'undefined' && globalThis.process?.versions?.node ? { 'User-Agent': 'ManabaseBuilder/1.0' } : {};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJson(url, init, fetchImpl) {
  const res = await fetchImpl(url, { ...init, headers: { Accept: 'application/json', ...AGENT, ...(init && init.headers) } });
  if (!res.ok && res.status !== 404) throw new Error(`Scryfall returned ${res.status} for ${url}`);
  return res.json();
}

// names -> { cards: Map(cardKey(requested name) -> scryfall card), notFound: [name] }
export async function fetchCollection(names, { fetchImpl = globalThis.fetch, onProgress } = {}) {
  const cards = new Map();
  const notFound = [];
  const unique = [...new Set(names)];
  for (let i = 0; i < unique.length; i += 75) {
    const batch = unique.slice(i, i + 75);
    const body = await getJson(`${API}/cards/collection`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifiers: batch.map((name) => ({ name })) }),
    }, fetchImpl);
    const byName = new Map();
    for (const c of body.data || []) {
      byName.set(cardKey(c.name), c);
      for (const f of c.card_faces || []) byName.set(cardKey(f.name), c);
    }
    for (const n of batch) {
      const c = byName.get(cardKey(n));
      if (c) cards.set(cardKey(n), c); else notFound.push(n);
    }
    if (onProgress) onProgress(Math.min(i + 75, unique.length), unique.length);
    if (i + 75 < unique.length) await sleep(100);
  }
  return { cards, notFound };
}

// Every page of a card search.
async function searchAll(q, { fetchImpl, limit }) {
  let url = `${API}/cards/search?order=edhrec&unique=cards&q=${encodeURIComponent(q)}`;
  const out = [];
  while (url && out.length < limit) {
    const body = await getJson(url, {}, fetchImpl);
    if (body.object === 'error') break;
    out.push(...(body.data || []));
    url = body.has_more ? body.next_page : null;
    if (url) await sleep(100);
  }
  return out;
}

// Asks for each card's cheapest printing. Summer Magic (sum) is left out: its few sales give
// prices such as a 0.02 euro Badlands.
const cheapest = (currency) => ` prefer:${currency}-low -e:sum`;

// Nonbasic lands legal in the format whose color identity fits the deck. With a currency ('eur'
// or 'usd') they come as their cheapest printing, for landPrices.
export async function searchLands(colors, legalityKey, { fetchImpl = globalThis.fetch, limit = 1500, currency = null } = {}) {
  const id = colors.length ? colors.join('').toLowerCase() : 'c';
  return searchAll(`t:land -t:basic f:${legalityKey} id<=${id}${currency ? cheapest(currency) : ''}`, { fetchImpl, limit });
}

// Scryfall cards -> { cardKey(name): price of the cheapest version, foil included }. Cards
// without a price are left out.
export function landPrices(cards, currency = 'eur') {
  const out = {};
  for (const [key, c] of indexCards(cards)) {
    const found = [c.prices?.[currency], c.prices?.[`${currency}_foil`]].filter(Boolean).map(Number);
    if (found.length) out[key] = Math.min(...found);
  }
  return out;
}

// Prices for cards by name (the deck's own lands), in the same shape as landPrices.
export async function fetchPrices(names, currency = 'eur', { fetchImpl = globalThis.fetch } = {}) {
  const unique = [...new Set(names)];
  const cards = [];
  for (let i = 0; i < unique.length; i += 15) {
    if (i) await sleep(100);
    const q = unique.slice(i, i + 15).map((n) => `!"${n.replace(/"/g, '')}"`).join(' or ');
    cards.push(...await searchAll(`(${q})${cheapest(currency)}`, { fetchImpl, limit: 100 }));
  }
  return landPrices(cards, currency);
}

// The picture of each card's first paper printing in English, the regular version rather than a showcase or
// borderless one: { cardKey(name): { src, artist } }, or null for a card without such a printing.
// Takes full names ("Front // Back"); at most 20 fit in one search.
export const ORIGINALS_PER_SEARCH = 20;
export async function fetchOriginals(names, { fetchImpl = globalThis.fetch } = {}) {
  const out = Object.fromEntries(names.map((n) => [cardKey(n), null]));
  const q = names.map((n) => `!"${n.replace(/"/g, '')}"`).join(' or ');
  for (const c of await searchAll(`(${q}) prefer:oldest game:paper is:default lang:en`, { fetchImpl, limit: 200 })) {
    // Another card can have one of these names on its back face; only a full match counts.
    const key = cardKey(c.name);
    const src = cardImage(c, 'normal');
    if (key in out && src) out[key] = { src, artist: c.artist ?? null };
  }
  return out;
}

// Keep only the fields the builder reads, so card data is small enough to cache.
const FIELDS = ['name', 'layout', 'mana_cost', 'cmc', 'type_line', 'oracle_text', 'produced_mana', 'color_identity', 'legalities', 'power', 'toughness', 'artist'];
const IMAGE_SIZES = ['small', 'normal'];

// { small, normal } from Scryfall's image_uris, or undefined when it has neither.
function trimImages(uris) {
  if (!uris) return undefined;
  const out = {};
  for (const s of IMAGE_SIZES) if (uris[s]) out[s] = uris[s];
  return Object.keys(out).length ? out : undefined;
}

export function trimCard(c) {
  const out = {};
  for (const f of FIELDS) if (c[f] !== undefined) out[f] = c[f];
  const images = trimImages(c.image_uris);
  if (images) out.image_uris = images;
  if (c.card_faces) {
    out.card_faces = c.card_faces.map((f) => {
      const face = { name: f.name, mana_cost: f.mana_cost, cmc: f.cmc, type_line: f.type_line, oracle_text: f.oracle_text, power: f.power, toughness: f.toughness };
      const faceImages = trimImages(f.image_uris);
      if (faceImages) face.image_uris = faceImages;
      return face;
    });
  }
  return out;
}

// URL of the card's front image at that size ('small' or 'normal' after trimCard), or null.
// Double-faced cards keep their images on each face instead of the card.
export function cardImage(card, size = 'normal') {
  if (!card) return null;
  const uris = card.image_uris || (card.card_faces && card.card_faces[0] && card.card_faces[0].image_uris);
  return (uris && uris[size]) || null;
}
