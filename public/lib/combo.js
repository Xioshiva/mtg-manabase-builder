// Combos: what the user types, and which cards of the deck it means.
//
// One combo per line. Pieces are joined with " + ", and " / " separates cards that can fill
// the same spot:
//   Thassa's Oracle + Demonic Consultation / Tainted Pact
// A piece can also be mana for the winning turn, "{3}{G}", or start with a word that says how
// it is used:
//   hand:  it only has to be in your hand (Emrakul with Show and Tell)
//   early: it must have been in play since an earlier turn (a creature that has to tap)
//   now:   it must be cast on the winning turn
import { parseCost } from './mana.js';
import { cardKey, cleanName } from './decklist.js';

export const PIECE_MODES = ['hand', 'early', 'now'];
const MAX_LINES = 200; // ways to pick one card per piece, over all combos

export function parseCombos(text) {
  const combos = [];
  for (const raw of (text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const pieces = line.split(/\s+\+\s+/).map((part) => part.trim()).filter(Boolean).map((part) => {
      if (/^(\{[^}]+\})+$/.test(part)) return { mana: part };
      const m = part.match(/^(hand|early|now):\s*(.*)$/i);
      const names = (m ? m[2] : part).split(/\s+\/\s+|\s*\|\s*/).map(cleanName).filter(Boolean);
      return { names, mode: m ? m[1].toLowerCase() : null };
    }).filter((p) => p.mana || p.names.length);
    if (pieces.length) combos.push({ text: line, pieces });
  }
  return combos;
}

// Writes combos in the shape parseCombos returns ([{ pieces }]) back as text.
export function formatCombos(combos) {
  return combos.map((c) => c.pieces.map((p) => p.mana ?? `${p.mode ? `${p.mode}: ` : ''}${p.names.join(' / ')}`).join(' + ')).join('\n');
}

// "3G" or "{3}{G}" -> "{3}{G}"; '' for nothing, null if it isn't mana.
export function readMana(text) {
  const t = text.trim().toUpperCase().replace(/\s+/g, '');
  if (!/^(\{(\d+|[WUBRGC](\/[WUBRGP])?|2\/[WUBRG])\}|\d+|[WUBRGC])*$/.test(t)) return null;
  return (t.match(/\{[^}]+\}|\d+|[WUBRGC]/g) ?? []).map((x) => (x[0] === '{' ? x : `{${x}}`)).join('');
}
// The short way to write it: "{3}{G}" -> "3G". Hybrid mana keeps its braces.
export const manaText = (mana) => mana.replace(/\{(\d+|[WUBRGC])\}/gi, '$1');

// How a piece is used when the user didn't say. Instants and sorceries, and permanents that
// win as they enter (Thassa's Oracle), are cast on the winning turn. Other permanents can be
// cast on any turn before it.
export function defaultMode(def) {
  if (def.land) return 'any';
  return !def.spell.isPermanent || def.spell.winsOnEnter ? 'now' : 'any';
}

// combos: from parseCombos. cards: the model's cards. Returns
//   lines: every way to complete a combo, [{ combo, needs: [{ ci, mode }], mana: cost | null }]
//   pieces: what was understood, for showing to the user
//   problems: sentences about names that aren't in the deck, and so on
export function resolveCombos(combos, cards) {
  const lines = [], pieces = [], problems = [];
  const find = (name) => {
    const k = cardKey(name);
    return cards.findIndex((d) => d.count > 0 && (cardKey(d.name) === k || cardKey(d.frontName || d.name) === k));
  };
  combos.forEach((combo, c) => {
    let ways = [{ needs: [], mana: '' }];
    let ok = true;
    const shown = [];
    for (const p of combo.pieces) {
      if (p.mana) {
        for (const w of ways) w.mana += p.mana;
        shown.push({ names: [`${p.mana} extra mana`], mode: 'mana' });
        continue;
      }
      const found = [];
      for (const name of p.names) {
        const ci = find(name);
        if (ci < 0) { problems.push(`${name} isn't in the main deck, so the combo can't use it.`); continue; }
        if (p.mode !== 'hand' && cards[ci].spell?.noCost) { problems.push(`${cards[ci].name} has no mana cost, so it can't be cast. If it only has to be in your hand, mark it that way ("hand:").`); continue; }
        const isSpell = cards[ci].spell && !cards[ci].spell.isPermanent;
        if (p.mode === 'early' && isSpell) { problems.push(`${cards[ci].name} doesn't stay in play, so it counts as cast on the winning turn.`); found.push({ ci, mode: 'now' }); continue; }
        if (p.mode === 'now' && cards[ci].land) { found.push({ ci, mode: 'any' }); continue; }
        if (!found.some((x) => x.ci === ci)) found.push({ ci, mode: p.mode ?? defaultMode(cards[ci]) });
      }
      if (!found.length) { ok = false; continue; }
      shown.push({ names: found.map((f) => cards[f.ci].name), mode: found[0].mode, modes: found.map((f) => f.mode) });
      ways = ways.flatMap((w) => found.map((f) => ({ needs: [...w.needs, f], mana: w.mana })));
      if (ways.length + lines.length > MAX_LINES) { problems.push(`"${combo.text}" can be put together in too many ways; only the first ${MAX_LINES} are used.`); ways.length = Math.max(1, MAX_LINES - lines.length); }
    }
    // Two of the same card need two copies in the deck.
    ways = ways.filter((w) => w.needs.every((n) => w.needs.filter((x) => x.ci === n.ci).length <= cards[n.ci].count));
    if (!ok || !ways.length || !ways[0].needs.length) { problems.push(`"${combo.text}" can't be completed with this deck, so it is left out.`); return; }
    pieces.push({ text: combo.text, pieces: shown });
    const index = pieces.length - 1;
    for (const w of ways) lines.push({ combo: index, needs: w.needs, mana: w.mana ? parseCost(w.mana) : null });
  });
  return { lines, pieces, problems };
}

// Whether one set of mana sources pays for several spells at once. units: one entry per
// mana, each { kind: mask of colors it can make for a spell of that kind }. costs:
// [{ cost, kind }]. Finds an exact answer (bipartite matching), unlike paying one spell
// after another. Returns the units used, or null.
export function payAll(units, costs) {
  const twobrid = costs.flatMap(({ cost, kind }) => cost.twobrid.map((pip) => ({ pip, kind })));
  for (let way = 0; way < 1 << twobrid.length; way++) {
    const wants = [];
    for (const { cost, kind } of costs) {
      for (const pip of cost.pips) wants.push({ pip, kind });
    }
    twobrid.forEach((t, k) => { if (way & (1 << k)) wants.push({ pip: 0, kind: t.kind }, { pip: 0, kind: t.kind }); else wants.push(t); });
    for (const { cost, kind } of costs) for (let k = 0; k < cost.generic; k++) wants.push({ pip: 0, kind });
    if (wants.length > units.length) continue;
    const owner = new Int16Array(units.length).fill(-1);
    const fits = (u, w) => (w.pip ? units[u][w.kind] & w.pip : units[u][w.kind]) !== 0;
    const assign = (w, seen) => {
      for (let u = 0; u < units.length; u++) {
        if (seen[u] || !fits(u, wants[w])) continue;
        seen[u] = 1;
        if (owner[u] < 0 || assign(owner[u], seen)) { owner[u] = w; return true; }
      }
      return false;
    };
    let ok = true;
    for (let w = 0; ok && w < wants.length; w++) ok = assign(w, new Uint8Array(units.length));
    if (ok) return units.map((_, u) => u).filter((u) => owner[u] >= 0);
  }
  return null;
}
