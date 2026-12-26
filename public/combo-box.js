// The combo builder on both pages: pick the pieces of a combo from pictures of the deck's cards.
// The combo itself is the text in #combo (see lib/combo.js), which is what gets saved and
// simulated. Every change here rewrites that text and sends its input event, and the page answers
// by calling drawComboBox again, so typing the text works too.
import { cardKey } from './lib/decklist.js';
import { parseCombos, formatCombos, defaultMode, manaText, readMana } from './lib/combo.js';
import { esc, picture } from './shared.js';

const $ = (id) => document.getElementById(id);
const front = (name) => name.split(' // ')[0];
export const MODE_TEXT = { now: 'cast on the winning turn', any: 'cast any turn', early: 'in play a turn before', hand: 'only in hand', mana: 'on the winning turn' };
const label = (mode) => MODE_TEXT[mode][0].toUpperCase() + MODE_TEXT[mode].slice(1);

let entries = []; // [{ name, card, def }], the cards to pick from
let byName = new Map(); // cardKey of every name of a card -> its entry
let picking = null; // what the open picker is for: { combo, slot, chosen: Set of names, start }

const entryOf = (name) => byName.get(cardKey(name));
const combos = () => parseCombos($('combo').value);
function save(list) {
  $('combo').value = formatCombos(list.filter((c) => c.pieces.some((p) => p.names)));
  $('combo').dispatchEvent(new Event('input', { bubbles: true }));
}

const thumb = (e) => {
  const src = e && picture(e.card).src;
  return src ? `<img src="${esc(src)}" alt="" width="146" height="204" loading="lazy">` : '<span class="blank"></span>';
};

// The ways a piece can be used, the usual one first (as '').
function modeOptions(p) {
  const defs = p.names.map((n) => entryOf(n)?.def).filter(Boolean);
  const usual = [...new Set(defs.map(defaultMode))];
  const normal = usual.length === 1 ? usual[0] : null;
  const stays = defs.some((d) => d.land || d.spell?.isPermanent);
  const options = [['', normal ? label(normal) : 'As each card is usually played']];
  if (normal !== 'now' && defs.some((d) => !d.land)) options.push(['now', label('now')]);
  if (stays) options.push(['early', label('early')]);
  options.push(['hand', label('hand')]);
  const mode = p.mode === normal || !p.mode ? '' : p.mode;
  if (!options.some(([v]) => v === mode)) options.push([mode, label(mode)]);
  return options.map(([v, text]) => `<option value="${v}"${v === mode ? ' selected' : ''}>${text}</option>`).join('');
}

function slotHtml(p, c, s) {
  return `<li class="slot">
    ${p.names.map((n, k) => `<div class="pick">${thumb(entryOf(n))}
      <span class="what">${k ? '<span class="or">or</span> ' : ''}${esc(front(n))}${entries.length && !entryOf(n) ? '<span class="bad how">not in your deck</span>' : ''}</span>
      <button type="button" class="quiet drop" data-act="drop" data-at="${c} ${s} ${k}" aria-label="Remove ${esc(n)}"><svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M3.500 3.500l9 9m0-9l-9 9" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg></button></div>`).join('')}
    <div class="slotfoot"><select data-act="mode" data-at="${c} ${s}" aria-label="How ${esc(p.names.map(front).join(' or '))} is used">${modeOptions(p)}</select>
      <button type="button" class="quiet" data-act="or" data-at="${c} ${s}">Or another card</button></div></li>`;
}

function comboHtml(combo, c, all) {
  const mana = combo.pieces.filter((p) => p.mana).map((p) => p.mana).join('');
  return `<section class="onecombo" aria-label="Combo ${c + 1}">
    ${all.length > 1 ? `<div class="combohead"><h3>Combo ${c + 1}</h3><button type="button" class="quiet" data-act="remove" data-at="${c}">Remove</button></div>` : ''}
    <ol class="slots">${combo.pieces.map((p, s) => (p.names ? slotHtml(p, c, s) : '')).join('')}</ol>
    <div class="combofoot"><button type="button" class="secondary" data-act="add" data-at="${c}">Add cards</button>
      <label>Extra mana on that turn <input data-act="mana" data-at="${c}" type="text" autocomplete="off" spellcheck="false" placeholder="None, or 3G" value="${esc(manaText(mana))}"></label></div>
  </section>`;
}

// Draws the builder. problems: sentences from resolveCombos.
export function drawComboBox(list, problems = []) {
  entries = list;
  byName = new Map();
  for (const e of entries) for (const n of [e.name, e.def.name, e.def.frontName]) if (n && !byName.has(cardKey(n))) byName.set(cardKey(n), e);
  const box = $('comboBuild');
  const all = combos();
  const active = box.contains(document.activeElement) ? document.activeElement.dataset : null;
  const at = active && [active.act, active.at];
  box.innerHTML = all.length
    ? `${all.map(comboHtml).join('')}<button type="button" class="quiet another" data-act="new">Add a different combo</button>`
    : `<p>Pick the cards you need together to see how often you have them by each turn.</p>
      <button type="button" data-act="new"${entries.length ? '' : ' disabled'}>${entries.length ? 'Pick combo cards' : 'Load a deck first'}</button>`;
  if (at) focusOn(...at);
  $('comboRead').innerHTML = problems.map((p) => `<span class="bad">${esc(p)}</span>`).join('');
  for (const el of document.querySelectorAll('[data-with-combo]')) el.hidden = !all.length;
  if (picking) drawPictures();
}

function focusOn(act, at) {
  const list = [...$('comboBuild').querySelectorAll('[data-act]')];
  (list.find((b) => b.dataset.act === act && b.dataset.at === at) ?? list.find((b) => b.dataset.act === 'add') ?? list[0])?.focus({ preventScroll: true });
}

// ---- The picker ----

const dialog = document.createElement('dialog');
dialog.className = 'picker';
dialog.setAttribute('aria-labelledby', 'pickTitle');
dialog.innerHTML = `<form method="dialog">
  <div class="pickhead"><h2 id="pickTitle"></h2><p id="pickHelp"></p>
    <input id="pickFind" type="search" autocomplete="off" placeholder="Find a card in your deck…" aria-label="Find a card in your deck"></div>
  <div id="pickCards" class="pickcards"></div>
  <p id="pickNone" class="muted" hidden>No card in your deck has that name.</p>
  <div class="pickfoot"><span id="pickCount" role="status"></span><button type="button" class="secondary" id="pickCancel">Cancel</button><button type="button" id="pickDone">Done</button></div></form>`;
document.body.append(dialog);

function openPicker(combo, slot) {
  const all = combos();
  const now = slot === null ? (all[combo]?.pieces ?? []).flatMap((p) => p.names ?? []) : all[combo].pieces[slot].names;
  const nameOf = (n) => entryOf(n)?.name;
  const start = new Set(now.map(nameOf).filter(Boolean));
  // In "or" mode, the other pieces of the combo can't stand in for this one.
  const taken = new Set(slot === null ? [] : all[combo].pieces.flatMap((p, k) => (k === slot ? [] : p.names ?? [])).map(nameOf));
  picking = { combo, slot, start, chosen: new Set(start) };
  $('pickTitle').textContent = slot === null ? 'Which cards do you need together?' : `What else works like ${front(now[0])}?`;
  $('pickHelp').textContent = slot === null ? 'Choose every piece of the combo. If two cards do the same job, choose one now and add the other with “Or another card”.'
    : 'Choose every card that can take its place. You only need one of them.';
  const list = entries.filter((e) => !e.def.land?.isBasic && !taken.has(e.name))
    .sort((a, b) => !!a.def.land - !!b.def.land || a.name.localeCompare(b.name));
  $('pickCards').innerHTML = list.map((e) => `<button type="button" class="pickcard" data-name="${esc(e.name)}" aria-pressed="${start.has(e.name)}"><span class="art">${thumb(e)}</span><span class="name">${esc(front(e.name))}</span></button>`).join('');
  $('pickFind').value = '';
  find();
  count();
  dialog.showModal();
  if (matchMedia('(pointer: fine)').matches) $('pickFind').focus();
}

// Fills in pictures that were still being looked up when the picker opened.
function drawPictures() {
  for (const b of $('pickCards').children) {
    if (b.querySelector('.blank')) b.querySelector('.art').innerHTML = thumb(entryOf(b.dataset.name));
  }
}

function count() {
  const n = picking.chosen.size;
  $('pickCount').textContent = n ? `${n} chosen` : 'None chosen';
}

function find() {
  const want = cardKey($('pickFind').value);
  let any = false;
  for (const b of $('pickCards').children) {
    b.hidden = !cardKey(b.dataset.name).includes(want);
    any ||= !b.hidden;
  }
  $('pickNone').hidden = any;
}
$('pickFind').addEventListener('input', find);
// Enter in the search box chooses the only card left instead of closing the picker.
$('pickFind').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  e.preventDefault();
  const left = [...$('pickCards').children].filter((b) => !b.hidden);
  if (left.length === 1) { left[0].click(); $('pickFind').select(); }
});
$('pickCards').addEventListener('click', (e) => {
  const b = e.target.closest('.pickcard');
  if (!b) return;
  const { chosen } = picking;
  if (!chosen.delete(b.dataset.name)) chosen.add(b.dataset.name);
  b.setAttribute('aria-pressed', String(chosen.has(b.dataset.name)));
  count();
});
$('pickCancel').addEventListener('click', () => dialog.close());
dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close(); });
dialog.addEventListener('close', () => {
  const was = picking;
  picking = null;
  if (was) focusOn(was.slot === null ? 'add' : 'or', was.slot === null ? `${was.combo}` : `${was.combo} ${was.slot}`);
});
$('pickDone').addEventListener('click', () => {
  const { combo, slot, start, chosen } = picking;
  const all = combos();
  all[combo] ??= { pieces: [] };
  const gone = (n) => { const name = entryOf(n)?.name; return start.has(name) && !chosen.has(name); };
  const added = [...chosen].filter((n) => !start.has(n));
  const { pieces } = all[combo];
  pieces.forEach((p, k) => { if (p.names && (slot === null || k === slot)) p.names = p.names.filter((n) => !gone(n)); });
  if (slot !== null) pieces[slot].names.push(...added);
  // A card without a mana cost can only be a piece that waits in hand.
  else pieces.push(...added.map((n) => ({ names: [n], mode: entryOf(n).def.spell?.noCost ? 'hand' : null })));
  all[combo].pieces = pieces.filter((p) => p.mana || p.names.length);
  dialog.close();
  if (added.length || [...start].some((n) => !chosen.has(n))) save(all);
});

// ---- The builder's buttons ----

$('comboBuild').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-act]');
  if (!b) return;
  const [c, s, k] = (b.dataset.at ?? '').split(' ').map(Number);
  const all = combos();
  if (b.dataset.act === 'new') openPicker(all.length, null);
  else if (b.dataset.act === 'add') openPicker(c, null);
  else if (b.dataset.act === 'or') openPicker(c, s);
  else if (b.dataset.act === 'remove') save(all.filter((_, i) => i !== c));
  else if (b.dataset.act === 'drop') {
    all[c].pieces[s].names.splice(k, 1);
    all[c].pieces = all[c].pieces.filter((p) => p.mana || p.names.length);
    save(all);
  }
});
$('comboBuild').addEventListener('change', (e) => {
  const { act, at } = e.target.dataset;
  const [c, s] = (at ?? '').split(' ').map(Number);
  const all = combos();
  if (act === 'mode') all[c].pieces[s].mode = e.target.value || null;
  else if (act === 'mana') {
    const mana = readMana(e.target.value);
    e.target.setCustomValidity(mana === null ? 'Write mana as a number and color letters, such as 3G.' : '');
    if (mana === null) { e.target.reportValidity(); return; }
    all[c].pieces = [...all[c].pieces.filter((p) => !p.mana), ...(mana ? [{ mana }] : [])];
  } else return;
  save(all);
});
$('comboBuild').addEventListener('input', (e) => { if (e.target.dataset.act === 'mana') e.target.setCustomValidity(''); });
