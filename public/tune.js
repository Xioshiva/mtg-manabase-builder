// The Tune page: change lands by hand, see the odds, the price and the combo move, and compare
// versions. It works on the deck that is open on the Build page (both read the same browser
// storage). The numbers come from lib/tune.js.
import { parseDecklist, formatDecklist, cardKey } from './lib/decklist.js';
import { FORMATS, copyLimit } from './lib/formats.js';
import { landSummary, landColors, isBasicName } from './lib/cards.js';
import { COLOR_ORDER, COLOR_BITS } from './lib/mana.js';
import { fetchPrices } from './lib/scryfall.js';
import { namesToLookUp } from './lib/analysis.js';
import { landOptions } from './lib/lands.js';
import { priceOf, parseBudget, formatMoney } from './lib/budget.js';
import { createDeckStore } from './lib/deckstore.js';
import { createTuner, toNames, fromNames, landTotal, missing, sourceCheck, landCost, readCombo, playVersion, verdict, suggestSwaps, toDeck, playedCounts } from './lib/tune.js';
import { drawComboBox } from './combo-box.js';
import { commanderTables } from './commander-odds.js';
import { SAMPLE, getCards, addToCache, deckColorsOf, everyLand, pct, esc, pips, startPool, drawStrip, picture, onPictures, change } from './shared.js';
import { playAndDraw, findCut } from './lib/playdraw.js';
import { playDrawTable, cutCards } from './play-draw.js';

const $ = (id) => document.getElementById(id);
const STATE_KEY = 'manabase-tune-v1';
const store = createDeckStore();
const front = (name) => name.split(' // ')[0];

for (const f of Object.values(FORMATS)) $('format').add(new Option(f.label ?? f.name, f.id));

const read = (key, fallback) => { try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; } };
const write = (key, value) => { try { localStorage.setItem(key, value); } catch {} };
const readJson = (key) => { try { return JSON.parse(read(key, 'null')); } catch { return null; } };

let tuner = null; // the deck's card list; null until a deck is loaded
let deck = null; // its parsed decklist
let deckText = '';
let cards = new Map(); // cardKey -> Scryfall card, for the deck and every land added
let counts = []; // the version on the bench
let undo = [];
let versions = []; // [{ id, name, names }], names as in toNames(); the first is the deck's own list
let compareId = 0;
let lands = null; // { lands, prices } from everyLand, null until they arrive
let ownPrices = {}; // the deck's lands that the search doesn't cover
let pool = null;
let loadId = 0;
let runId = 0;
let swapList = [];
const results = new Map(); // settings + counts -> { curve, combo, commanders }

// The spells starred on the Build page, as cardKeys.
const keyCards = () => readJson('manabase-keys') ?? [];
const money = (x) => formatMoney(x, $('currency').value);
const prices = () => ({ ...ownPrices, ...(lands?.prices ?? {}) });
const owned = () => ($('owned').checked ? tuner.start : null);
const settings = () => ({ games: Number($('games').value), play: $('play').value, combo: $('combo').value.trim(), turns: Number($('comboTurns').value) });
const keyOf = (c, s) => JSON.stringify([s, c]);
const compared = () => versions.find((v) => v.id === compareId) ?? versions[0];
const same = (a, b) => a.every((n, i) => n === b[i]);

// Limited decks come from a pool: nothing to buy and no lands to look up (see formats.js).
const isPool = () => !!FORMATS[$('format').value].fromPool;

function budgetLimit() {
  if (isPool()) return { limit: null };
  try { return { limit: parseBudget($('budget').value) }; } catch (err) { return { limit: null, error: err.message }; }
}

// ---- Loading a deck ----

async function load() {
  const id = ++loadId;
  runId++;
  pool?.cancel();
  tuner = null;
  deckText = read('manabase-deck', '');
  const format = FORMATS[read('manabase-format', 'standard')] ?? FORMATS.standard;
  $('format').value = format.id;
  document.body.classList.toggle('pool', isPool());
  document.body.classList.toggle('commander', !!format.commander);
  document.body.classList.toggle('multiplayer', format.multiplayer);
  $('combo').value = read('manabase-combo', '');
  $('comboBox').open = !!$('combo').value;
  const m = readJson('manabase-budget') ?? {};
  $('budget').value = m.limit || '';
  $('currency').value = m.currency === 'usd' ? 'usd' : 'eur';
  $('owned').checked = !!m.owned;
  listSaved();

  deck = parseDecklist(deckText);
  $('empty').hidden = deck.main.length > 0;
  $('bench').hidden = true;
  $('peek').hidden = true;
  $('problems').innerHTML = '';
  if (!deck.main.length) { drawStrip([]); return; }

  // The versions of this deck from last time, if it is still the same list.
  let saved = readJson(STATE_KEY);
  if (saved?.text !== deckText || saved.format !== format.id || !Array.isArray(saved.versions)) saved = null;
  const own = namesToLookUp(deck, format);
  const extras = [...new Set((saved ? [saved.names, ...saved.versions.map((v) => v.names)] : []).flatMap((n) => Object.keys(n)))];
  try {
    cards = (await getCards([...own, ...extras.filter((n) => !isBasicName(n))], (t) => { $('problems').textContent = t; })).map;
  } catch (err) {
    if (id === loadId) $('problems').innerHTML = `<p class="bad">Couldn't reach Scryfall for card data (${esc(err.message)}). <button id="retry" class="secondary">Try again</button></p>`;
    return;
  }
  if (id !== loadId) return;
  // Every double-faced card is in there under both of its names.
  tuner = createTuner({ parsed: deck, cardData: cards, format, extras: [...new Set(extras.map((n) => cards.get(n)).filter(Boolean))], keyCards: keyCards() });
  results.clear();
  undo = [];
  swapList = [];
  versions = saved ? saved.versions : [{ id: 0, name: 'Your list', names: toNames(tuner, tuner.start) }];
  compareId = saved?.compareId ?? 0;
  counts = saved ? fromNames(tuner, saved.names) : tuner.start.slice();
  const problems = [
    tuner.unknown.length && `Not found on Scryfall (ignored): ${tuner.unknown.join(', ')}`,
    tuner.illegal.length && `Not legal in ${format.name}: ${tuner.illegal.join(', ')}`,
    ...tuner.warnings,
  ].filter(Boolean);
  $('problems').innerHTML = problems.length ? `<ul class="notes">${problems.map((p) => `<li>${esc(p)}</li>`).join('')}</ul>` : '';
  $('bench').hidden = false;
  $('swaps').innerHTML = '';
  $('swapStatus').textContent = '';
  clearCuts();
  $('playDraw').innerHTML = '';
  $('addHint').textContent = '';
  changed();
  loadLands(format);
}

// Every land legal in the format for these colors, with prices, for the add box and the swaps.
async function loadLands(format) {
  const id = loadId;
  lands = null;
  ownPrices = {};
  $('landList').innerHTML = '';
  if (format.fromPool) { lands = { lands: [], prices: {} }; return; }
  const currency = $('currency').value;
  const colors = deckColorsOf([...deck.main, ...deck.commander], cards);
  const stale = () => id !== loadId || currency !== $('currency').value;
  try {
    const found = await everyLand(format, colors, currency);
    const others = tuner && !stale() ? tuner.cards.filter((d) => d.land && !d.land.isBasic && priceOf(d, found.prices) === null).map((d) => d.name) : [];
    const extra = others.length ? await fetchPrices(others, currency) : {};
    if (stale()) return;
    lands = found;
    ownPrices = extra;
    $('landList').innerHTML = found.lands.map((c) => {
      const p = found.prices[cardKey(c.name)];
      return `<option value="${esc(front(c.name))}">${p === undefined ? '' : money(p)}</option>`;
    }).join('');
    drawBench();
    drawVersions();
  } catch (err) {
    if (!stale()) $('addHint').textContent = `Couldn't look up lands and prices (${err.message}). You can still change the lands you have.`;
  }
}

function remember() {
  write(STATE_KEY, JSON.stringify({ text: deckText, format: $('format').value, names: toNames(tuner, counts), versions, compareId }));
}

// ---- Changing the bench ----

function setCounts(next) {
  if (same(next, counts)) return;
  undo.push(counts);
  counts = next;
  swapList = [];
  $('swaps').innerHTML = '';
  $('swapStatus').textContent = '';
  clearCuts();
  changed();
}

function step(i, delta) {
  const next = counts.slice();
  next[i] = Math.max(0, next[i] + delta);
  setCounts(next);
}

function changed() {
  remember();
  drawBench();
  drawCombo();
  play();
}

// Rebuilds the card list with more lands in it. Indexes can move, so versions go by name.
function addCards(list) {
  const now = toNames(tuner, counts);
  const past = undo.map((c) => toNames(tuner, c));
  for (const c of list) {
    cards.set(cardKey(c.name), c);
    for (const f of c.card_faces || []) if (!cards.has(cardKey(f.name))) cards.set(cardKey(f.name), c);
  }
  const inDeck = new Set(tuner.cards.map((d) => d.name));
  const extras = [...new Set([...cards.values(), ...list])].filter((c) => list.includes(c) || inDeck.has(c.name));
  tuner = createTuner({ parsed: deck, cardData: cards, format: tuner.format, extras, keyCards: keyCards() });
  counts = fromNames(tuner, now);
  undo = past.map((n) => fromNames(tuner, n));
  results.clear();
}

const indexOf = (name) => tuner.cards.findIndex((d) => cardKey(d.name) === cardKey(name) || cardKey(d.frontName || front(d.name)) === cardKey(name));

$('addLand').addEventListener('submit', (e) => {
  e.preventDefault();
  const name = $('addName').value.trim();
  if (!name) return;
  let i = indexOf(name);
  if (i < 0) {
    const c = lands?.lands.find((x) => cardKey(x.name) === cardKey(name) || cardKey(front(x.name)) === cardKey(name));
    if (!c) {
      $('addHint').textContent = lands ? `No land called “${name}” is legal in ${tuner.format.name} for this deck's colors.` : 'Still looking up the legal lands. Try again in a moment.';
      return;
    }
    addToCache([c]);
    addCards([c]);
    i = indexOf(name);
  }
  if (!tuner.cards[i]?.land) { $('addHint').textContent = `${name} isn't a land.`; return; }
  $('addName').value = '';
  $('addHint').textContent = '';
  if (canAdd(i)) step(i, 1);
});

const canAdd = (i) => {
  const d = tuner.cards[i];
  return !!d.land?.isBasic || counts[i] < Math.max(copyLimit(d, tuner.format), tuner.start[i]);
};

// ---- Drawing the lands ----

function row(d, i, priceList) {
  const L = d.land;
  const before = fromNames(tuner, compared().names)[i];
  const diff = counts[i] - before;
  const p = L && !L.isBasic && lands && !isPool() ? priceOf(d, priceList) : 0;
  const mask = L ? landColors(L, { restricted: true }) : 0;
  const notes = L ? [L.catch && 'has a drawback the simulator ignores, so its odds look too good', L.utility && 'does more than make mana, which the odds leave out'].filter(Boolean) : [];
  return `<div class="cardrow${counts[i] ? '' : ' none'}" data-i="${i}">
    <button class="secondary" data-step="-1" aria-label="One ${esc(d.name)} less"${counts[i] ? '' : ' disabled'}>−</button>
    <span class="n" aria-label="copies">${counts[i]}</span>
    <button class="secondary" data-step="1" aria-label="One ${esc(d.name)} more"${canAdd(i) ? '' : ' disabled'}>+</button>
    <span class="diff">${diff ? (diff > 0 ? '+' : '−') + Math.abs(diff) : ''}</span>
    <span class="what"><span class="name" data-card="${esc(cardKey(d.name))}">${esc(front(d.name))}</span>
      ${L ? `<span class="how">${esc(landSummary(L))}${notes.map((n) => `. ${n}`).join('')}</span>` : ''}</span>
    <span class="end">${L ? `<span>${pips([...COLOR_ORDER, 'C'].filter((c) => mask & COLOR_BITS[c]))}</span>` : `<span class="muted">MV ${d.spell?.cmc ?? '–'}</span>`}${p === null ? '<span class="muted">no price</span>' : p ? `<span class="muted">${money(p)} each</span>` : ''}</span>
  </div>`;
}

function drawBench() {
  if (!tuner) return;
  const priceList = prices();
  const focus = document.activeElement?.closest?.('.cardrow') && { i: document.activeElement.closest('.cardrow').dataset.i, step: document.activeElement.dataset.step };
  const rows = tuner.cards.map((d, i) => ({ d, i })).filter(({ i }) => i !== tuner.filler);
  const kept = versions.map((v) => fromNames(tuner, v.names));
  // Lands taken out stay in sight, so they can be put back; so do the deck's basics.
  const shown = rows.filter(({ d, i }) => d.land && (counts[i] || d.poolCount || kept.some((c) => c[i]) || undo.some((c) => c[i]) || tuner.colors.includes(d.basicColor)));
  shown.sort((a, b) => !!b.d.land.isBasic - !!a.d.land.isBasic || a.i - b.i);
  $('lands').innerHTML = shown.map(({ d, i }) => row(d, i, priceList)).join('');
  $('spells').innerHTML = rows.filter(({ d }) => !d.land && d.spell && !d.commander).sort((a, b) => a.d.spell.cmc - b.d.spell.cmc || a.i - b.i).map(({ d, i }) => row(d, i, priceList)).join('');
  if (focus) document.querySelector(`.cardrow[data-i="${focus.i}"] [data-step="${focus.step}"]:not(:disabled)`)?.focus();

  const n = landTotal(tuner, counts);
  const check = sourceCheck(tuner, counts);
  const gap = missing(tuner, counts);
  drawStrip(tuner.cards.map((d, i) => ({ name: d.name, count: d.land ? counts[i] : 0, card: cards.get(cardKey(d.name)) })));
  $('landsTitle').textContent = `${n} lands`;
  $('sources').innerHTML = `<p class="sources">${check.rows.map((r) => `<span title="${esc(r.why)}">${pips(r.color)} <b class="${r.have >= r.need ? 'ok' : r.have >= r.need - 2 ? 'meh' : 'bad'}">${r.have}</b> sources, needs ${r.need}</span>`).join('')}<span class="muted">Karsten's formula: ${check.recommended} lands${check.usual === null ? '' : `, decks like this one play about ${check.usual}`}</span></p>
    ${gap > 0 ? `<p class="meh">${gap} card${gap > 1 ? 's' : ''} short of ${tuner.size}. Until you fill ${gap > 1 ? 'them, those slots are' : 'it, that slot is'} played as a blank two-mana spell.</p>` : gap < 0 ? `<p class="meh">${-gap} card${gap < -1 ? 's' : ''} over ${tuner.size}. Take ${gap < -1 ? 'some' : 'one'} out.</p>` : ''}`;
  drawCost(priceList);
  $('undo').disabled = !undo.length;
  $('reset').disabled = same(counts, tuner.start);
  $('use').disabled = same(counts, tuner.start);
  $('use').title = $('use').disabled ? 'These are the lands in your deck already.' : '';
}

function drawCost(priceList) {
  const { limit, error } = budgetLimit();
  if (error) { $('cost').innerHTML = `<p class="bad">${esc(error)}</p>`; return; }
  if (!lands) { $('cost').innerHTML = '<p class="muted">Looking up lands and prices…</p>'; return; }
  const c = landCost(tuner, counts, priceList, owned());
  const what = $('owned').checked ? 'New lands cost' : 'These lands cost';
  $('cost').innerHTML = `<p>${what} <b class="${limit === null ? '' : c.total <= limit ? 'ok' : 'bad'}">${money(c.total)}</b>${limit === null ? '' : c.total <= limit ? `, ${money(limit - c.total)} under your budget` : `, <b>${money(c.total - limit)} over</b> your budget`}.${c.unpriced.length ? ` <span class="muted">No price for ${esc(c.unpriced.map(front).join(', '))}.</span>` : ''}</p>`;
}

function drawCombo() {
  const r = tuner && readCombo(tuner, counts, $('combo').value);
  $('goalLabel').hidden = !r?.lines.length;
  const list = tuner ? tuner.cards.map((def, i) => ({ name: def.name, def, card: cards.get(cardKey(def.name)), count: counts[i] })).filter((e) => e.count && e.card) : [];
  drawComboBox(list, r?.problems);
}

// ---- Playing the games ----

function getPool() {
  return (pool ??= startPool());
}

async function result(c, s) {
  const key = keyOf(c, s);
  if (!results.has(key)) {
    const r = await playVersion(tuner, c, s, getPool());
    results.set(key, r);
  }
  return results.get(key);
}

async function playDraw(c, s) {
  const key = `sides ${keyOf(c, { ...s, play: '' })}`;
  if (!results.has(key)) results.set(key, await playAndDraw(tuner.model, playedCounts(tuner, c), { games: s.games, wantLands: tuner.wantLands, comboOpts: comboOpts(c, s) }, getPool()));
  return results.get(key);
}
function comboOpts(c, s) {
  const lines = readCombo(tuner, c, s.combo)?.lines;
  return lines?.length ? { turns: s.turns, combo: { lines } } : null;
}

// A quick look first, then the full number of games, then the versions kept for comparison,
// then the bench on the play and on the draw.
async function play() {
  const id = ++runId;
  pool?.cancel();
  $('suggest').disabled = false;
  $('findCut').disabled = false;
  const s = settings();
  const quick = { ...s, games: 2000 };
  const mine = counts;
  const base = fromNames(tuner, compared().names);
  $('odds').classList.add('stale');
  $('playDraw').classList.add('stale');
  try {
    if (!results.has(keyOf(mine, s))) {
      $('status').textContent = 'Playing…';
      const [a, b] = await Promise.all([result(mine, quick), result(base, quick)]);
      if (id !== runId) return;
      drawOdds(a, b, same(mine, base));
      $('status').textContent = `Quick look, playing ${s.games.toLocaleString()} games…`;
    }
    const [a, b] = await Promise.all([result(mine, s), result(base, s)]);
    if (id !== runId) return;
    drawOdds(a, b, same(mine, base));
    $('status').textContent = `${s.games.toLocaleString()} games each`;
    drawVersions();
    for (const v of versions) {
      await result(fromNames(tuner, v.names), s);
      if (id !== runId) return;
      drawVersions();
    }
    if (tuner.model.format.commander) return; // no play or draw section there
    const sides = await playDraw(mine, s);
    if (id !== runId) return;
    $('playDraw').innerHTML = playDrawTable(sides);
    $('playDraw').classList.remove('stale');
  } catch (err) {
    if (err.cancelled || id !== runId) return;
    // A pool that lost a worker stays broken, so the next change starts a new one.
    pool?.close();
    pool = null;
    $('status').textContent = `Error: ${err.message}`;
    console.error(err);
  }
}

const VERDICT = { better: ['up', 'Better'], worse: ['down', 'Worse'], close: ['muted', 'Too close to call'] };
function drawOdds(a, b, isSame) {
  $('odds').classList.remove('stale');
  const name = `“${esc(compared().name)}”`;
  const tiles = [
    ['Spells castable on curve', (r) => r.castOnCurve, true],
    ['Colors OK when you had the lands', (r) => r.colorConsistency, true],
    ['4th land on turn 4', (r) => r.turns[3].hitLandDrop, true],
    ['Mana spent by turn 7', (r) => r.manaSpent, false],
    ['Mulligan rate', (r) => r.mulliganRate, true, true],
    ['Flooded', (r) => r.floodRate, true, true],
    ['Life paid to lands', (r) => r.lifePaidPerGame, false, true],
  ];
  const call = (x, y, what) => { const [cls, text] = VERDICT[verdict(y, x)]; return `<b class="${cls}">${text}</b> ${what}`; };
  const calls = isSame ? `This is the version you compare with (${name}). Change a land to see the difference.`
    : `Against ${name}: ${[call(a.curve, b.curve, tuner.cards.some((d) => d.key) ? 'for casting your spells, with your key cards counting for half' : 'for casting your spells'), a.combo && b.combo && call(a.combo, b.combo, 'for the combo')].filter(Boolean).join(', ')}.`;
  $('odds').innerHTML = `<p>${calls}</p><div class="kpis">${tiles.map(([label, get, isPct, low]) => `<div class="kpi">
      <div class="l">${label}</div><div class="v">${isPct ? pct(get(a.curve)) : get(a.curve).toFixed(1)}</div>
      ${isSame ? '' : `<div class="d">${change(get(a.curve), get(b.curve), isPct, low)}</div>`}</div>`).join('')}</div>
    ${a.commanders ? commanderTables(a.commanders, isSame ? null : b.commanders, { title: 'Castable', asChange: true, onlyOne: tuner.format.oneCommanderCast }) : ''}
    ${a.combo ? comboTable(a.combo.combo, b.combo?.combo, isSame) : ''}`;
  $('peek').hidden = false;
  $('peek').innerHTML = `<b>${pct(a.curve.castOnCurve)}</b> on curve ${isSame ? '' : change(a.curve.castOnCurve, b.curve.castOnCurve, true)}${a.combo ? ` <b>${pct(a.combo.combo.turns.at(-1).win)}</b> combo` : ''}`;
  const old = new Map(b.curve.spells.map((s) => [s.name, s]));
  $('spellTable').innerHTML = `<div class="table-wrap"><table><tr><th>Spell</th><th class="n">Mana value</th><th class="n">Castable</th>${isSame ? '' : '<th class="n">Change</th>'}<th class="n">Lands but not colors</th></tr>
    ${[...a.curve.spells].sort((x, y) => x.cmc - y.cmc || x.name.localeCompare(y.name)).map((s) => `<tr><td>${esc(front(s.name))}</td><td class="n">${s.cmc}</td><td class="n ${s.onCurve >= 0.9 ? 'ok' : s.onCurve >= 0.8 ? 'meh' : 'bad'}">${pct(s.onCurve)}</td>${isSame ? '' : `<td class="n">${old.has(s.name) ? change(s.onCurve, old.get(s.name).onCurve, true) : ''}</td>`}<td class="n">${pct(s.enoughLands * (1 - s.onCurveGivenEnough))}</td></tr>`).join('')}</table></div>`;
}

function comboTable(c, old, isSame) {
  return `<h3>Combo done by turn</h3><p class="key"><span><i class="done"></i>Done</span><span><i class="have"></i>Every piece found, with or without the mana</span></p><div class="table-wrap"><table class="odds"><tr><th class="n">Turn</th><th class="n">Done</th>${isSame || !old ? '' : '<th class="n">Change</th>'}<th></th><th class="n">Pieces found</th></tr>
    ${c.turns.map((t, k) => `<tr><td class="n">${t.turn}</td><td class="n"><b>${pct(t.win)}</b></td>${isSame || !old ? '' : `<td class="n">${change(t.win, old.turns[k].win, true)}</td>`}
      <td class="wide"><div class="bar"><span class="have" style="width:${(t.have * 100).toFixed(1)}%"></span><span style="width:${(t.win * 100).toFixed(1)}%"></span></div></td><td class="n muted">${pct(t.have)}</td></tr>`).join('')}</table></div>`;
}

// ---- Versions ----

function drawVersions() {
  if (!tuner) return;
  const s = settings();
  const priceList = prices();
  const combo = !!s.combo;
  const line = (name, c, extra, cls = '') => {
    const r = results.get(keyOf(c, s));
    const last = r?.combo?.combo.turns.at(-1);
    return `<tr class="${cls}"><td>${name}</td><td class="n">${landTotal(tuner, c)}</td>${isPool() ? '' : `<td class="n">${lands ? money(landCost(tuner, c, priceList, owned()).total) : '…'}</td>`}
      <td class="n">${r ? pct(r.curve.castOnCurve) : '…'}</td>${combo ? `<td class="n">${last ? pct(last.win) : r ? '–' : '…'}</td>` : ''}<td>${extra}</td></tr>`;
  };
  $('versions').innerHTML = `<div class="table-wrap"><table><tr><th>Version</th><th class="n">Lands</th>${isPool() ? '' : '<th class="n">Cost</th>'}<th class="n">On curve</th>${combo ? `<th class="n">Combo by T${s.turns}</th>` : ''}<th></th></tr>
    ${line('The lands shown now', counts, '', 'now')}
    ${versions.map((v) => {
      const c = fromNames(tuner, v.names);
      return line(esc(v.name), c, `<span class="row" data-v="${v.id}"><button class="secondary small" data-do="compare" aria-pressed="${v.id === compareId}">${v.id === compareId ? 'Comparing' : 'Compare'}</button><button class="secondary small" data-do="open"${same(c, counts) ? ' disabled' : ''}>Open</button>${v.id ? `<button class="secondary small" data-do="remove" aria-label="Remove ${esc(v.name)}">Remove</button>` : ''}</span>`);
    }).join('')}</table></div>`;
  $('keep').disabled = versions.some((v) => same(fromNames(tuner, v.names), counts));
}

$('versions').addEventListener('click', (e) => {
  const act = e.target.dataset.do;
  const v = act && versions.find((x) => x.id === Number(e.target.closest('[data-v]').dataset.v));
  if (!v) return;
  if (act === 'open') setCounts(fromNames(tuner, v.names));
  else {
    if (act === 'compare') compareId = v.id;
    else {
      versions = versions.filter((x) => x !== v);
      if (compareId === v.id) compareId = 0;
    }
    changed();
  }
});

$('keep').addEventListener('click', () => {
  const id = Math.max(...versions.map((v) => v.id)) + 1;
  versions.push({ id, name: `Version ${id}`, names: toNames(tuner, counts) });
  remember();
  drawVersions();
});

// ---- Best next swap ----

$('suggest').addEventListener('click', async () => {
  const { limit, error } = budgetLimit();
  if (error) { $('swapStatus').textContent = error; return; }
  if (limit !== null && !lands) { $('swapStatus').textContent = 'Still looking up prices. Try again in a moment.'; return; }
  const s = settings();
  // The duals of the format join the list, so the search can pick them.
  if (lands) {
    const have = new Set(tuner.cards.map((d) => d.name));
    const fresh = landOptions(lands.lands, tuner.colors, tuner.format).map((o) => o.card).filter((c) => !have.has(c.name));
    if (fresh.length) { addCards(fresh); drawBench(); }
  }
  const id = ++runId; // takes the threads over from any game still running
  pool?.cancel();
  $('suggest').disabled = true;
  $('swaps').innerHTML = '';
  const over = limit !== null && landCost(tuner, counts, prices(), owned()).total > limit;
  try {
    const forCombo = !$('goalLabel').hidden && $('goal').value === 'combo';
    const found = await suggestSwaps(tuner, counts, { ...s, limit, prices: lands ? prices() : null, owned: owned(), locked: new Set(readJson('manabase-locks') ?? []), forCombo, onProgress: (t) => { if (id === runId) $('swapStatus').textContent = `${t}…`; } }, getPool());
    if (id !== runId) return;
    swapList = found;
    $('swapStatus').textContent = '';
    const unit = forCombo ? `combo by T${s.turns}` : 'on curve';
    const clear = found.filter((x) => x.clear);
    const list = over ? found : clear;
    const intro = over && !list.length ? 'You are over your budget, but no swap brings the cost down without taking out a land that stays.'
      : over ? 'You are over your budget. These swaps save the most money for the least loss.'
      : clear.length ? '' : `No single swap clearly helps${limit === null ? '' : ' within your budget'}. For a deeper search that also tries pairs, use Analyze on the <a href="./">Build</a> page.`;
    const effect = (x) => [x.helps, x.hurts].filter(Boolean).map((s) => `${esc(front(s.name))} ${change(s.by, 0, true)}`).join(', ');
    $('swaps').innerHTML = `${intro ? `<p>${intro}</p>` : ''}${list.map((x) => `<div class="swap"><span>− ${esc(front(tuner.cards[x.from].name))}<br>+ <span class="name" data-card="${esc(cardKey(tuner.cards[x.to].name))}">${esc(front(tuner.cards[x.to].name))}</span>${effect(x) ? `<br><span class="muted">${effect(x)}</span>` : ''}</span>
      <span class="end">${change(x.shown, 0, true)} <span class="muted">${unit}</span>${lands && Math.abs(x.cost) >= 0.005 ? `<br><span class="muted">${x.cost > 0 ? '+' : '−'}${money(Math.abs(x.cost))}</span>` : ''}</span>
      <button class="secondary small" data-swap="${found.indexOf(x)}">Swap</button></div>`).join('')}`;
    play();
  } catch (err) {
    if (err.cancelled || id !== runId) return;
    $('swapStatus').textContent = `Error: ${err.message}`;
    console.error(err);
  } finally {
    if (id === runId) $('suggest').disabled = false;
  }
});

$('swaps').addEventListener('click', (e) => {
  const x = swapList[e.target.dataset.swap];
  if (!x) return;
  const next = counts.slice();
  next[x.from]--; next[x.to]++;
  setCounts(next);
});

// ---- Cutting a land ----

function clearCuts() {
  $('cuts').innerHTML = '';
  $('cutStatus').textContent = '';
}

$('findCut').addEventListener('click', async () => {
  const s = settings();
  const id = ++runId; // takes the threads over from any game still running
  pool?.cancel();
  $('findCut').disabled = true;
  $('suggest').disabled = false;
  clearCuts();
  try {
    const locked = new Set(readJson('manabase-locks') ?? []);
    const stays = (i) => locked.has(cardKey(tuner.cards[i].name)) || locked.has(cardKey(front(tuner.cards[i].name)));
    const cut = await findCut(tuner.model, playedCounts(tuner, counts), {
      filler: tuner.filler, stays, games: s.games, wantLands: tuner.wantLands, comboOpts: comboOpts(counts, s),
      onProgress: (t) => { if (id === runId) $('cutStatus').textContent = `${t}…`; },
    }, getPool());
    if (id !== runId) return;
    $('cutStatus').textContent = '';
    $('cuts').innerHTML = cutCards(cut, { lands: landTotal(tuner, counts), name: (i) => tuner.cards[i].name, buttons: true });
    play();
  } catch (err) {
    if (err.cancelled || id !== runId) return;
    $('cutStatus').textContent = `Error: ${err.message}`;
    console.error(err);
  } finally {
    if (id === runId) $('findCut').disabled = false;
  }
});

$('cuts').addEventListener('click', (e) => {
  const i = e.target.dataset.cut ? indexOf(e.target.dataset.cut) : -1;
  if (i >= 0) step(i, -1);
});

// ---- Buttons and settings ----

for (const id of ['lands', 'spells']) $(id).addEventListener('click', (e) => {
  const d = e.target.dataset.step;
  if (d) step(Number(e.target.closest('.cardrow').dataset.i), Number(d));
});
$('undo').addEventListener('click', () => {
  if (!undo.length) return;
  const back = undo.pop();
  setCounts(back);
  undo.pop(); // setCounts filed the version just left
  drawBench();
});
$('reset').addEventListener('click', () => setCounts(tuner.start.slice()));
$('use').addEventListener('click', () => {
  deck = toDeck(tuner, counts, deck);
  deckText = formatDecklist(deck);
  write('manabase-deck', deckText);
  remember();
  load().then(() => { $('addHint').textContent = 'Saved to your deck. The Build page now shows these cards.'; });
});
$('sample').addEventListener('click', () => { write('manabase-deck', SAMPLE); write('manabase-format', 'standard'); write('manabase-combo', ''); load(); });
$('problems').addEventListener('click', (e) => { if (e.target.id === 'retry') load(); });

function saveBudget() {
  write('manabase-budget', JSON.stringify({ limit: $('budget').value, currency: $('currency').value, owned: $('owned').checked }));
}
$('budget').addEventListener('input', () => { saveBudget(); if (tuner) drawCost(prices()); });
$('owned').addEventListener('change', () => { saveBudget(); if (tuner) { drawBench(); drawVersions(); } });
$('currency').addEventListener('change', () => { saveBudget(); if (tuner) loadLands(tuner.format).then(drawVersions); drawBench(); });
$('format').addEventListener('change', () => { write('manabase-format', $('format').value); load(); });
for (const id of ['play', 'games', 'comboTurns']) $(id).addEventListener('change', () => { if (tuner) { clearCuts(); play(); } });
let typing = null;
$('combo').addEventListener('input', () => {
  write('manabase-combo', $('combo').value);
  drawCombo();
  clearTimeout(typing);
  typing = setTimeout(() => { if (tuner) { clearCuts(); play(); } }, 600);
});

function listSaved() {
  const decks = store.list();
  $('savedDecks').innerHTML = `<option value="">${deckText ? 'Current deck' : 'Pick a saved deck'}</option>` + decks.map((d) => `<option>${esc(d.name)}</option>`).join('');
  const current = decks.find((d) => { const e = store.get(d.name); return e.text === deckText && deckText; });
  if (current) $('savedDecks').value = current.name;
}
$('savedDecks').addEventListener('change', () => {
  const entry = store.get($('savedDecks').value);
  if (!entry) return;
  if (FORMATS[entry.format]) write('manabase-format', entry.format);
  write('manabase-locks', JSON.stringify((entry.locks || []).map(cardKey)));
  write('manabase-keys', JSON.stringify((entry.keys || []).map(cardKey)));
  write('manabase-combo', entry.combo);
  write('manabase-deck', entry.text);
  load();
});

// A picture of the card under the pointer.
let hovered = null; // { key, box } of the name under the pointer
document.addEventListener('mouseover', (e) => {
  const key = e.target.dataset?.card;
  hovered = key ? { key, box: e.target.getBoundingClientRect() } : null;
  showPreview();
});
function showPreview() {
  const src = hovered && picture(cards.get(hovered.key)).src;
  $('preview').hidden = !src;
  if (!src) return;
  $('preview').src = src;
  const { box } = hovered;
  $('preview').style.left = `${Math.min(box.right + 16, innerWidth - 260)}px`;
  $('preview').style.top = `${Math.max(8, Math.min(box.top - 60, innerHeight - 350))}px`;
}
onPictures(() => { drawBench(); drawCombo(); showPreview(); });

// The Build page changed the deck in another tab, or the Back button brought this page back.
let reloading = null;
window.addEventListener('storage', (e) => {
  if (!['manabase-deck', 'manabase-format', 'manabase-combo', 'manabase-budget', 'manabase-keys'].includes(e.key)) return;
  clearTimeout(reloading);
  reloading = setTimeout(load, 50);
});
window.addEventListener('pageshow', (e) => { if (e.persisted) load(); });

load();
