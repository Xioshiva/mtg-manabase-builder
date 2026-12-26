// Parses pasted decklists: Arena/MTGO exports, "4 Opt", "4x Opt", "Opt (M21) 59".
// Cards under a Sideboard/Side header go to the sideboard, as do "SB: 2 Negate" lines
// and, when there are no section headers (MTGO style), everything after the first blank
// line that follows main deck cards. Companion and Maybeboard sections are kept apart so
// rewriting the list gives them back unchanged. Arena's "About" section (the deck's name) is skipped.
export function parseDecklist(text) {
  const main = new Map();
  const commander = new Map();
  const sideboard = new Map();
  const companion = new Map();
  const maybeboard = new Map();
  const errors = [];
  let section = 'main';
  let sawHeader = false;
  let sawCards = false;
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.trim();
    if (!line) {
      if (section === 'about') section = 'main';
      if (!sawHeader && sawCards && section === 'main') section = 'sideboard';
      continue;
    }
    if (/^(#|\/\/)/.test(line)) continue;
    const header = line.toLowerCase().replace(/[:\s]+$/, '');
    if (['deck', 'main', 'main deck', 'maindeck', 'mainboard'].includes(header)) { section = 'main'; sawHeader = true; continue; }
    if (['sideboard', 'side'].includes(header)) { section = 'sideboard'; sawHeader = true; continue; }
    if (header === 'about') { section = 'about'; continue; }
    if (header === 'companion' || header === 'maybeboard') { section = header; sawHeader = true; continue; }
    if (header === 'commander' || header === 'commanders') { section = 'commander'; sawHeader = true; continue; }
    if (section === 'about') continue;
    const sb = /^sb:\s*/i.test(line);
    if (sb) line = line.replace(/^sb:\s*/i, '');
    if (!line) continue;
    const m = line.match(/^(\d+)\s*x?\s+(.+?)$/i) || line.match(/^()(.+)$/);
    const name = cleanName(m[2]);
    const count = m[1] ? parseInt(m[1], 10) : 1;
    if (!name) { errors.push(raw.trim()); continue; }
    const target = sb ? sideboard : { sideboard, commander, companion, maybeboard }[section] || main;
    target.set(name, (target.get(name) || 0) + count);
    if (target === main || target === commander) sawCards = true;
  }
  const list = (map) => [...map].map(([name, count]) => ({ name, count }));
  return {
    main: list(main), commander: list(commander), sideboard: list(sideboard),
    companion: list(companion), maybeboard: list(maybeboard), errors,
  };
}

// Strips set codes, collector numbers, foil markers and back faces from a card name.
// Repeats until nothing changes, so "Opt (M21) 59 *F*" becomes "Opt" and a cleaned
// name always parses back to itself.
export function cleanName(s) {
  let name = s.trim();
  for (let prev = null; prev !== name;) {
    prev = name;
    name = name
      .replace(/\s+\([A-Z0-9]{2,6}\)\s*[\w-]*\s*$/i, '') // (SET) 123
      .replace(/\s+\[[^\]]+\]\s*$/, '')
      .replace(/\s+<[^>]+>\s*$/, '') // <extended>, MTGGoldfish's printings
      .replace(/\s+\(F\)\s*$/, '') // (F), MTGGoldfish's foils
      .replace(/\s+\*[A-Z]+\*\s*$/i, '') // *F* foil markers
      .replace(/\s*\/\/?\s*.*$/, '') // keep the front face of "A // B" or MTGTop8's "A/B"
      .trim();
  }
  return name;
}

const SECTIONS = ['commander', 'companion', 'main', 'sideboard', 'maybeboard'];
const HEADERS = { commander: 'Commander', companion: 'Companion', main: 'Deck', sideboard: 'Sideboard', maybeboard: 'Maybeboard' };

// Deck {commander?, companion?, main, sideboard?, maybeboard?} -> Arena-style text that
// parseDecklist reads back. Sections other than the main deck appear only when they have cards.
export function formatDecklist(deck) {
  const parts = [];
  for (const s of SECTIONS) {
    const lines = (deck[s] || []).filter((c) => c.count > 0).map((c) => `${c.count} ${c.name}`);
    if (lines.length || s === 'main') parts.push([HEADERS[s], ...lines].join('\n'));
  }
  return parts.join('\n\n') + '\n';
}

// Copy of a deck with fresh section arrays and entries; missing sections become [].
function copyDeck(deck) {
  const out = { ...deck };
  for (const s of SECTIONS) out[s] = (deck[s] || []).map((c) => ({ ...c }));
  return out;
}

// New deck with one card's count in a section changed by delta. Entries that drop to 0
// are removed; a card not in the section is added when delta is positive. Names are
// cleaned like parsed ones, so "Fire // Ice" from Scryfall finds the deck's "Fire".
export function changeCount(deck, section, name, delta) {
  if (!SECTIONS.includes(section)) throw new Error(`Unknown deck section: ${section}`);
  const out = copyDeck(deck);
  const list = out[section];
  name = cleanName(name);
  const key = cardKey(name);
  const i = list.findIndex((c) => cardKey(c.name) === key);
  if (i >= 0) {
    list[i].count += delta;
    if (list[i].count <= 0) list.splice(i, 1);
  } else if (delta > 0) {
    list.push({ name, count: delta });
  }
  return out;
}

// New deck with every land in the main deck replaced by rows [{name, count}], placed
// where the first land was (or at the end when the deck had none).
export function replaceLands(deck, isLand, rows) {
  const out = copyDeck(deck);
  const main = [];
  let at = -1;
  for (const c of out.main) {
    if (!isLand(c.name)) main.push(c);
    else if (at < 0) at = main.length;
  }
  const add = rows.filter((r) => r.count > 0).map((r) => ({ name: cleanName(r.name), count: r.count }));
  main.splice(at < 0 ? main.length : at, 0, ...add);
  out.main = main;
  return out;
}

// Whether a list can only be a Limited deck: 40 cards or a few more, and no commander.
export function looksLimited(deck) {
  const n = deck.main.reduce((a, c) => a + c.count, 0);
  return n >= 40 && n <= 45 && !deck.commander.length;
}

// Limited: the main deck and the sideboard share one pool of cards. After a change from `before`
// to `after`, copies that left the main deck go to the sideboard, and copies that joined it come
// out of there. Basics are free, so they don't move: isBasic(name) says which cards those are.
export function keepPool(before, after, isBasic) {
  let out = after;
  const countIn = (deck, key) => deck.main.reduce((n, c) => n + (cardKey(c.name) === key ? c.count : 0), 0);
  const names = new Map([...before.main, ...after.main].map((c) => [cardKey(c.name), c.name]));
  for (const [key, name] of names) {
    const moved = isBasic(name) ? 0 : countIn(before, key) - countIn(after, key);
    if (moved) out = changeCount(out, 'sideboard', name, moved);
  }
  return out;
}

// Lookup key for card names, so case and accents don't matter ("Kili" finds "Kíli").
export function cardKey(name) {
  return name.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
}

// Map(cardKey -> Scryfall card) for a list of cards, by full name and by each face's name.
export function indexCards(list) {
  const map = new Map();
  for (const c of list) {
    map.set(cardKey(c.name), c);
    for (const f of c.card_faces || []) if (!map.has(cardKey(f.name))) map.set(cardKey(f.name), c);
  }
  return map;
}
