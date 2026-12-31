// The visual deck editor: card images grouped by type, +/− buttons, land locks, and the
// dual lands the format allows for the deck's colors. It only draws; app.js owns the
// deck and passes callbacks for every change.
import { cardKey } from './lib/decklist.js';
import { picture } from './shared.js';
import { normalizeCard } from './lib/cards.js';

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

const padlock = (shut) => `<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M4 7h8a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1z" fill="currentColor"/><path d="${shut ? 'M5 7V5a3 3 0 0 1 6 0v2' : 'M5 7V4.500a3 3 0 0 1 5.800-1'}" fill="none" stroke="currentColor" stroke-width="1.600"/></svg>`;

const star = (on) => `<svg viewBox="0 0 16 16" width="17" height="17" aria-hidden="true"><path d="M8 1.700l1.950 4 4.350.600-3.150 3.080.750 4.350L8 11.670l-3.900 2.060.750-4.350L1.700 6.300l4.350-.600z" fill="${on ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="1.300" stroke-linejoin="round"/></svg>`;

const GROUPS = ['Creatures', 'Planeswalkers', 'Battles', 'Instants', 'Sorceries', 'Artifacts', 'Enchantments', 'Other', 'Lands'];

function frontType(sc) {
  return (sc && (sc.card_faces?.[0]?.type_line || sc.type_line)) || '';
}

function groupOf(sc) {
  const t = frontType(sc);
  if (/\bCreature\b/.test(t)) return 'Creatures';
  if (/\bPlaneswalker\b/.test(t)) return 'Planeswalkers';
  if (/\bBattle\b/.test(t)) return 'Battles';
  if (/\bInstant\b/.test(t)) return 'Instants';
  if (/\bSorcery\b/.test(t)) return 'Sorceries';
  if (/\bLand\b/.test(t)) return 'Lands';
  if (/\bArtifact\b/.test(t)) return 'Artifacts';
  if (/\bEnchantment\b/.test(t)) return 'Enchantments';
  return 'Other';
}

// Whether the card counts as a land for the analysis (the front face is a land).
export function isLandCard(sc) {
  if (!sc) return false;
  try { return !!normalizeCard(sc, 1).land; } catch { return false; }
}

function tile(entry, section, sc, locked, starred, missing, pool) {
  const img = picture(sc).src;
  const land = section === 'main' && isLandCard(sc);
  const key = esc(entry.name);
  const spell = (section === 'main' || section === 'commander') && !!sc && !land && !isLandCard(sc);
  return `<div class="tile${locked ? ' locked' : starred && spell ? ' keycard' : ''}" data-name="${key}" data-section="${section}">
    <div class="art">${img ? `<img src="${esc(img)}" alt="${key}" loading="lazy" width="146" height="204">` : `<div class="noimg">${key}${missing ? '<br><span class="muted">not found on Scryfall</span>' : ''}</div>`}
      ${land ? `<button class="lock" data-act="lock" aria-label="Lock ${key}" aria-pressed="${locked}" title="${locked ? 'Locked: the search keeps this land as it is. Click to unlock.' : 'Lock this land so the search never swaps it.'}">${padlock(locked)}</button>` : ''}
      ${spell ? `<button class="lock star" data-act="star" aria-label="Key card: ${key}" aria-pressed="${starred}" title="${starred ? 'Key card: the search cares most about casting it on time. Click to undo.' : 'Mark as a key card, so the search cares most about casting it on time.'}">${star(starred)}</button>` : ''}
    </div>
    <div class="qty"><button class="secondary" data-act="dec" aria-label="${pool && section === 'main' ? `Move one ${key} to the rest of your pool` : `Remove one ${key}`}">−</button><span class="n" title="${key}">${entry.count}</span><button class="secondary" data-act="inc" aria-label="Add one ${key}">+</button></div>
    ${pool && section === 'sideboard' ? `<button class="secondary small play" data-act="play" aria-label="Play one ${key}">Play</button>` : ''}
  </div>`;
}

function section(title, entries, sectionName, { cards, locks, keys, notFound, pool }) {
  if (!entries.length) return '';
  const n = entries.reduce((a, e) => a + e.count, 0);
  return `<h3 data-group="${esc(title)}">${esc(title)} <span class="muted">(${n})</span></h3><div class="tiles">${entries
    .map((e) => {
      const k = cardKey(e.name);
      return tile(e, sectionName, cards.get(k), sectionName === 'main' && locks.has(k), keys.has(k), notFound.has(k), pool);
    })
    .join('')}</div>`;
}

// deck: {commander, companion, main, sideboard, maybeboard}; cards: Map(cardKey -> Scryfall card);
// locks: Set of cardKey (only lands in the main deck show as locked); keys: Set of cardKey of the
// player's key cards (spells of the main deck and commanders); notFound: Set of cardKey
// Scryfall doesn't know; pool: a Limited deck, whose sideboard is the rest of its pool.
export function renderEditor(el, { deck, cards, locks, keys = new Set(), notFound = new Set(), pool = false }) {
  const how = { cards, locks, keys, notFound, pool };
  const groups = new Map(GROUPS.map((g) => [g, []]));
  for (const e of deck.main) groups.get(groupOf(cards.get(cardKey(e.name)))).push(e);
  const total = deck.main.reduce((a, e) => a + e.count, 0);
  const lands = groups.get('Lands').reduce((a, e) => a + e.count, 0);
  const locked = deck.main.filter((e) => locks.has(cardKey(e.name)) && isLandCard(cards.get(cardKey(e.name)))).length;
  const side = (deck.sideboard || []).reduce((a, e) => a + e.count, 0);
  const html = [`<p class="summary"><b>${total}</b> cards &ensp;<b>${lands}</b> lands &ensp;<b>${total - lands}</b> spells${side ? `&ensp;<b>${side}</b> ${pool ? 'in the rest of your pool' : 'in the sideboard'}` : ''}${locked ? `&ensp;<b>${locked}</b> locked` : ''}</p>`];
  if (lands) html.push('<p class="hint tip">Lock a land with the padlock on its card, and the search never swaps it. Mark your most important spells with the star, and it cares most about casting those on time.</p>');
  html.push(section('Commander', deck.commander || [], 'commander', { ...how, pool: false }));
  html.push(section('Companion', deck.companion || [], 'companion', { ...how, pool: false }));
  for (const g of GROUPS) html.push(section(g, groups.get(g), 'main', how));
  html.push(section(pool ? 'Rest of your pool' : 'Sideboard', deck.sideboard || [], 'sideboard', how));
  html.push(section('Maybeboard', deck.maybeboard || [], 'maybeboard', { ...how, pool: false }));

  // The redraw replaces the button that was just pressed; put keyboard focus back on its twin.
  const at = el.contains(document.activeElement) && document.activeElement.dataset.act;
  const from = at && document.activeElement.closest('.tile')?.dataset;
  const was = from && { name: from.name, section: from.section };
  el.innerHTML = html.join('');
  if (was) [...el.querySelectorAll('.tile')].find((t) => t.dataset.name === was.name && t.dataset.section === was.section)?.querySelector(`[data-act="${at}"]`)?.focus({ preventScroll: true });
}

// One listener for every button in the editor.
export function bindEditor(el, handlers) {
  el.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const t = btn.closest('.tile');
    const name = t?.dataset.name;
    const sectionName = t?.dataset.section || 'main';
    const act = btn.dataset.act;
    if (act === 'inc') handlers.change(sectionName, name, 1);
    else if (act === 'dec') handlers.change(sectionName, name, -1);
    else if (act === 'play') handlers.play(name);
    else if (act === 'lock') handlers.lock(name);
    else if (act === 'star') handlers.star(name);
  });
}
