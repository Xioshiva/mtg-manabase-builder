// What the builder page (app.js) and the Tune page (tune.js) share: the card data kept in this
// browser, the simulation threads and a few formatting helpers.
import { cardKey } from './lib/decklist.js';
import { fetchCollection, searchLands, trimCard, landPrices, fetchPrices, cardImage, fetchOriginals, ORIGINALS_PER_SEARCH } from './lib/scryfall.js';
import { normalizeCard, landColors } from './lib/cards.js';
import { colorDemand } from './lib/sim.js';
import { COLOR_ORDER, COLOR_BITS } from './lib/mana.js';
import { landOptions } from './lib/lands.js';
import { createSimPool } from './lib/pool.js';

const CACHE_KEY = 'manabase-card-cache-v4'; // v4 keeps the artist
try { for (const v of [1, 2, 3]) localStorage.removeItem(`manabase-card-cache-v${v}`); } catch {}
export const SAMPLE = `Deck
4 Opt
4 Sleight of Hand
2 Stock Up
2 Quick Study
4 Seasoned Cryomancer
4 Shock
2 Burst Lightning
4 Lightning Strike
4 Slickshot Show-Off
4 Prismari Charm
2 Ral, Crackling Wit
8 Island
6 Mountain
4 Spirebluff Canal
4 Thundering Falls
2 Riverpyre Verge`;

// A sealed pool from an MTGO qualifier (Dominaria United): the deck, then the rest of the pool.
export const LIMITED_SAMPLE = `Deck
1 Balmor, Battlemage Captain
1 Defiler of Dreams
1 Djinn of the Fountain
1 Elfhame Wurm
1 Elvish Hydromancer
1 Ghitu Amplifier
1 Hexbane Tortoise
1 Micromancer
1 Nishoba Brawler
1 Radha, Coalition Warlord
1 Rulik Mons, Warren Chief
1 Soaring Drake
1 Tolarian Terror
1 Yavimaya Iconoclast
1 Jaya's Firenado
1 Colossal Growth
1 Fires of Victory
1 Gaea's Might
1 Impulse
2 Joint Exploration
1 Tail Swipe
1 Timely Interference
1 Crystal Grotto
4 Forest
5 Island
1 Karplusan Forest
1 Molten Tributary
3 Mountain
1 Tangled Islet
1 Yavimaya Coast

Sideboard
2 Hexbane Tortoise
3 Forest
1 Argivian Cavalier
1 Broken Wings
1 Citizen's Arrest
1 Hammerhand
1 Jodah's Codex
2 Scout the Wilderness
1 Sheoldred's Restoration
1 Smash to Dust
1 Snarespinner
2 Tidepool Turtle`;

function loadCache() {
  try { return JSON.parse(localStorage.getItem(CACHE_KEY) || '{}'); } catch { return {}; }
}
function saveCache(cache) {
  try { localStorage.setItem(CACHE_KEY, JSON.stringify(cache)); } catch {}
}

// Names Scryfall didn't know this visit, so they aren't asked for again (cardKey).
export const notOnScryfall = new Set();

// onStatus(text) hears about a lookup, and '' once it is over.
export async function getCards(names, onStatus = () => {}) {
  let cache = loadCache();
  const missing = [...new Set(names.filter((n) => !cache[cardKey(n)] && !notOnScryfall.has(cardKey(n))))];
  if (missing.length) {
    onStatus(`Fetching ${missing.length} card${missing.length === 1 ? '' : 's'} from Scryfall…`);
    try {
      const res = await fetchCollection(missing);
      // Re-read: another lookup may have saved cards while this one waited.
      cache = loadCache();
      for (const [k, c] of res.cards) cache[k] = trimCard(c);
      for (const n of res.notFound) notOnScryfall.add(cardKey(n));
      saveCache(cache);
    } finally {
      onStatus('');
    }
  }
  const map = new Map();
  for (const n of names) if (cache[cardKey(n)]) map.set(cardKey(n), cache[cardKey(n)]);
  return { map, notFound: names.filter((n) => notOnScryfall.has(cardKey(n))) };
}

// The cards this browser already has, without asking Scryfall.
export function cachedCards(names) {
  const cache = loadCache();
  const map = new Map();
  for (const n of names) if (cache[cardKey(n)]) map.set(cardKey(n), cache[cardKey(n)]);
  return map;
}

// Saves Scryfall cards we already have (the legal land search) so adding one needs no lookup.
export function addToCache(cards) {
  const cache = loadCache();
  for (const c of cards) {
    cache[cardKey(c.name)] ??= c;
    for (const f of c.card_faces || []) cache[cardKey(f.name)] ??= c;
  }
  saveCache(cache);
}

export function deckColorsOf(entries, map) {
  const defs = entries.map((e) => map.get(cardKey(e.name))).filter(Boolean).map((c) => normalizeCard(c, 1));
  const demand = colorDemand(defs);
  return COLOR_ORDER.filter((c) => demand[c] > 0);
}

// The duals and fetches legal in the format for the deck's colors (cached for the session).
export async function legalLands(format, colors) {
  const key = `manabase-lands-v5-${format.legalityKey}-${colors.join('')}`;
  let lands = null;
  try { lands = JSON.parse(sessionStorage.getItem(key) || 'null'); } catch {}
  if (!lands) {
    lands = landOptions(await searchLands(colors, format.legalityKey), colors, format).map((o) => trimCard(o.card));
    try { sessionStorage.setItem(key, JSON.stringify(lands)); } catch {}
    addToCache(lands);
  }
  return lands;
}

// The same lands with the price of their cheapest printing: { lands, prices }. `own` are the
// deck's lands, which may not be among them. Prices are kept for the session.
export async function pricedLands(format, colors, own, currency) {
  const key = `manabase-prices-v2-${format.legalityKey}-${colors.join('')}-${currency}`;
  let saved = null;
  try { saved = JSON.parse(sessionStorage.getItem(key) || 'null'); } catch {}
  if (!saved) {
    saved = { lands: [], prices: {} };
    if (colors.length > 1) {
      const lands = landOptions(await searchLands(colors, format.legalityKey, { currency }), colors, format).map((o) => o.card);
      saved = { lands: lands.map(trimCard), prices: landPrices(lands, currency) };
    }
  }
  const missing = own.filter((n) => !(cardKey(n) in saved.prices));
  // null marks a land Scryfall has no price for, so it isn't asked for again.
  if (missing.length) saved.prices = { ...saved.prices, ...Object.fromEntries(missing.map((n) => [cardKey(n), null])), ...await fetchPrices(missing, currency) };
  try { sessionStorage.setItem(key, JSON.stringify(saved)); } catch {}
  return saved;
}

// Every nonbasic land legal in the format that fits the deck's colors, one-color and utility lands
// included, with prices: { lands, prices }. Kept for the session.
export async function everyLand(format, colors, currency) {
  const key = `manabase-all-lands-v2-${format.legalityKey}-${colors.join('')}-${currency}`;
  try { const saved = JSON.parse(sessionStorage.getItem(key) || 'null'); if (saved) return saved; } catch {}
  const found = await searchLands(colors, format.legalityKey, { currency });
  const out = { lands: found.map(trimCard), prices: landPrices(found, currency) };
  try { sessionStorage.setItem(key, JSON.stringify(out)); } catch {}
  return out;
}

export const pct = (x) => (x * 100).toFixed(1) + '%';
export const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
export const pips = (colors) => [...colors].map((c) => `<span class="pip ${c}">${c}</span>`).join('');

// ---- Card pictures: each card's original printing ----
const ORIGINALS_KEY = 'manabase-originals-v2'; // v2 is English only
try { localStorage.removeItem('manabase-originals-v1'); } catch {}
let originals = {}; // cardKey -> { src, artist }, or null for a card that keeps Scryfall's usual picture
try { originals = JSON.parse(localStorage.getItem(ORIGINALS_KEY)) ?? {}; } catch {}
const wanted = new Set(); // names to look up
const failed = new Set(); // cardKeys whose lookup failed this visit; they show the usual picture
let looking = false;
let picturesChanged = () => {};
// Calls fn whenever pictures that were still being looked up are known.
export function onPictures(fn) { picturesChanged = fn; }

// { src, artist } for a Scryfall card, with src null if it has no picture or its original
// printing is still being looked up.
export function picture(card) {
  if (!card) return { src: null, artist: null };
  const key = cardKey(card.name);
  if (originals[key]) return originals[key];
  if (originals[key] === null || failed.has(key)) return { src: cardImage(card, 'normal'), artist: card.artist };
  wanted.add(card.name);
  if (!looking) { looking = true; setTimeout(lookUpOriginals); }
  return { src: null, artist: null };
}

async function lookUpOriginals() {
  while (wanted.size) {
    const names = [...wanted].slice(0, ORIGINALS_PER_SEARCH);
    try {
      Object.assign(originals, await fetchOriginals(names));
      // The other page may have saved pictures in the meantime.
      try { localStorage.setItem(ORIGINALS_KEY, JSON.stringify({ ...JSON.parse(localStorage.getItem(ORIGINALS_KEY) || '{}'), ...originals })); } catch {}
    } catch {
      for (const n of names) failed.add(cardKey(n));
    }
    for (const n of names) wanted.delete(n);
    picturesChanged();
    if (wanted.size) await new Promise((r) => setTimeout(r, 100));
  }
  looking = false;
}

// ---- The strip of land art at the top of both pages ----
const slices = new Map(); // cardKey -> element, kept so a changed count slides instead of jumping

// lands: [{ name, count, card }] with the Scryfall card, if known. Each land is as wide as its
// share of the manabase. With no lands the strip shows the five colors.
export function drawStrip(lands) {
  const strip = document.getElementById('strip');
  const shown = new Map();
  for (const l of lands) if (l.count > 0) {
    const old = shown.get(cardKey(l.name));
    if (old) old.count += l.count; else shown.set(cardKey(l.name), { ...l });
  }
  const none = !shown.size;
  strip.classList.toggle('none', none);
  if (none) for (const c of COLOR_ORDER) shown.set(`color ${c}`, { count: 1, color: c });
  for (const [k, el] of slices) if (!shown.has(k)) { el.remove(); slices.delete(k); }
  for (const [k, l] of shown) {
    l.pic = picture(l.card);
    let el = slices.get(k);
    if (!el) {
      el = document.createElement('div');
      el.className = 'slice';
      el.innerHTML = l.color ? pips(l.color) : `<b></b><span>${esc(l.name.split(' // ')[0])}</span>`;
      slices.set(k, el);
    }
    const art = l.pic.src?.replace('/normal/', '/art_crop/');
    if (el.dataset.art !== String(art)) {
      el.dataset.art = String(art);
      const L = l.card && normalizeCard(l.card, 1).land;
      const mask = L ? landColors(L, { restricted: true }) : 0;
      const cs = l.color ? [l.color] : COLOR_ORDER.filter((c) => mask & COLOR_BITS[c]);
      const stops = (cs.length ? cs : ['C']).map((c) => `var(--${c})`);
      el.style.backgroundImage = `${art ? `url("${encodeURI(decodeURI(art))}"), ` : ''}linear-gradient(100deg, ${stops.length > 1 ? stops.join(', ') : `${stops[0]}, ${stops[0]}`})`;
    }
    el.style.flexGrow = l.count;
    if (!none) {
      el.title = `${l.count} ${l.name}${l.pic.artist ? `, art by ${l.pic.artist}` : ''}`;
      el.firstChild.textContent = l.count;
    }
    if (strip.children[[...shown.keys()].indexOf(k)] !== el) strip.insertBefore(el, strip.children[[...shown.keys()].indexOf(k)] ?? null);
  }
  const total = none ? 0 : [...shown.values()].reduce((a, l) => a + l.count, 0);
  strip.setAttribute('aria-label', none ? 'No lands yet' : `${total} lands: ${[...shown.values()].map((l) => `${l.count} ${l.name}`).join(', ')}`);
  const artists = [...new Set([...shown.values()].map((l) => l.pic.artist).filter(Boolean))];
  document.getElementById('credit').textContent = artists.length ? `Art by ${artists.join(', ')}. © Wizards of the Coast.` : '';
}

// Simulations run on one worker per CPU thread (at most 16; each simulation has only 20
// chunks to share out); the page itself only hands out the work and adds up the results.
export const THREADS = Math.max(1, Math.min(navigator.hardwareConcurrency || 4, 16));
export function startPool() {
  return createSimPool({
    size: THREADS,
    spawn(onMessage, onError) {
      const w = new Worker(new URL('./sim-worker.js', import.meta.url), { type: 'module' });
      w.onmessage = (e) => onMessage(e.data);
      w.onerror = (e) => { e.preventDefault(); onError(new Error(e.message || 'a simulation worker failed to start')); };
      return { post: (msg) => w.postMessage(msg), terminate: () => w.terminate() };
    },
  });
}

// The change from b to a, green when it is for the better.
export function change(a, b, isPct, lowerIsBetter, digits = 1) {
  const d = (a - b) * (isPct ? 100 : 1);
  if (Math.abs(d) < 0.5 / 10 ** digits) return '<span class="muted">same</span>';
  return `<span class="${(d > 0) !== !!lowerIsBetter ? 'up' : 'down'}">${d > 0 ? '+' : '−'}${Math.abs(d).toFixed(digits)}${isPct ? ' pts' : ''}</span>`;
}
