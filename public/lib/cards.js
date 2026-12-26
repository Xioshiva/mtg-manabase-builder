// Turns Scryfall card objects into the small models the simulator uses:
// lands (colors, enters-tapped rules, fetches) and spells (cost, draw/selection effects).
import { COLOR_BITS, ANY_COLOR, parseCost, colorsToMask } from './mana.js';

const TYPE_BITS = { plains: 1, island: 2, swamp: 4, mountain: 8, forest: 16 };
export const BASIC_BY_COLOR = { W: 'Plains', U: 'Island', B: 'Swamp', R: 'Mountain', G: 'Forest' };
const COLOR_WORD = { white: 'W', blue: 'U', black: 'B', red: 'R', green: 'G' };
const NUMBERS = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, x: 0 };

function num(word) {
  const w = (word || '').toLowerCase();
  if (w in NUMBERS) return NUMBERS[w];
  const n = parseInt(w, 10);
  return Number.isFinite(n) ? n : 0;
}

function typeBits(text) {
  let m = 0;
  for (const w of (text || '').toLowerCase().split(/[^a-z]+/)) m |= TYPE_BITS[w] || 0;
  return m;
}

// Words on a type line that a changeling doesn't have by being every creature type.
const NOT_CREATURE_TYPES = new Set(['artifact', 'enchantment', 'instant', 'sorcery', 'planeswalker', 'battle', 'land', 'legendary', 'snow', 'kindred',
  'equipment', 'vehicle', 'treasure', 'food', 'clue', 'aura', 'saga', 'shrine', 'curse', 'rune', 'plains', 'island', 'swamp', 'mountain', 'forest',
  'jace', 'chandra', 'liliana', 'ajani', 'garruk', 'nissa', 'gideon', 'teferi']);

// Whether a lower-case type line has the type `word`. Changelings are every creature type;
// parseSpell marks them with the word "changeling" on their type line.
export function hasType(typeLine, word) {
  return typeLine.includes(word) || (typeLine.includes('changeling') && !NOT_CREATURE_TYPES.has(word));
}

// Which spells "Spend this mana only to cast ..." or "... spells you cast cost {1} less" means:
// 'creature', 'spell' (instants and sorceries), 'colorless eldrazi' (both words must fit),
// 'red|green' (either fits), null (every spell), or 'unknown'.
function spellKind(desc) {
  let d = desc.toLowerCase().split(/ or (?:to )?activate |, and that /)[0].trim();
  if (/ of (?:the chosen|that) type/.test(d)) d = d.replace(/ of (?:the chosen|that) type/, '').replace(/^(an? )?spells?$/, 'creature');
  if (/\b(?:with|from|that|of|monocolored)\b/.test(d)) return 'unknown';
  const alts = d.split(/,? (?:and\/or|and|or) |, /).map((a) => a.split(/\s+/).filter((w) => w && !/^(?:an?|spells?)$/.test(w)).join(' ')).filter(Boolean);
  const out = [...new Set(alts.map((a) => (/^(?:instant|sorcery)$/.test(a) ? 'spell' : a)))];
  return out.length ? out.join('|') : null;
}

const historic = (sp) => /\b(?:Legendary|Artifact|Saga)\b/.test(sp.typeLine || '');
// Whether the spell `sp` is one of the spells a spellKind() names.
export function fitsKind(kind, sp) {
  if (kind === null) return true;
  if (kind === 'unknown') return false;
  const typeLine = (sp.typeLine || '').toLowerCase();
  return kind.split('|').some((alt) => alt.split(' ').every((w) => {
    if (w === 'spell') return sp.kind === 'spell';
    if (w === 'noncreature') return !sp.isCreature;
    if (w === 'colorless') return sp.colorless;
    if (w === 'historic') return historic(sp);
    if (COLOR_WORD[w]) return !sp.colorless && [...sp.cost.pips, ...sp.cost.twobrid].some((p) => p & COLOR_BITS[COLOR_WORD[w]]);
    return hasType(typeLine, w);
  }));
}

function subtypes(typeLine) {
  const parts = (typeLine || '').split('—');
  return parts.length > 1 ? typeBits(parts[1]) : 0;
}

function stripReminder(text) {
  return (text || '').replace(/\([^)]*\)/g, '');
}

const PERM_TYPES = ['equipment', 'artifact', 'creature', 'enchantment', 'planeswalker', 'vehicle', 'legendary creature', 'legendary'];

const COUNT_WORDS = { two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7 };
const ROMAN = { i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6 };

// Reads "{T}: Add ..." abilities. Free, unconditional mana goes in `mask`; mana that needs
// a land type or a basic in play goes in `cond`; mana that costs life or can only be
// spent on some spells goes in `restricted` as { mask, kind, life, extra } where kind is one
// of spellKind()'s and extra (optional) is the rest of the mana one tap makes for those spells.
// Abilities that make more than one mana ("Add {C}{C}", "Add {G}{U}", "Add three mana of
// any one color") put the mana after the first in `extra`, one mask per mana.
// Signets and the Odyssey filter lands: "{1}, {T}: Add {W}{U}" turns one mana into two.
const FILTER = /^\{1\}, \{t\}: add \{([wubrg])\}\{([wubrg])\}\.?$/;
// Shadowmoor filter lands: "{W/B}, {T}: Add {W}{W}, {W}{B}, or {B}{B}" needs one of those colors first.
const HYBRID_FILTER = /^\{([wubrg])\/([wubrg])\}, \{t\}: add \{\1\}\{\1\}, \{\1\}\{\2\}, or \{\2\}\{\2\}\.?$/;

// selfName: the card's name, to read "{T}, Sacrifice Lotus Petal: Add ..." as a one-use source.
export function parseManaAbilities(text, { selfName = null } = {}) {
  const out = { mask: 0, cond: [], restricted: [], notes: [], unusable: false, extra: [] };
  // Mana abilities that cost no life, and the cheapest life cost among the others: a source
  // whose every ability costs life (City of Brass, Mana Confluence, Ancient Tomb) costs it on every tap.
  let freeLines = 0, lifeLines = Infinity;
  for (const line of stripReminder(text).split('\n')) {
    // An ability word ("Metalcraft — ") doesn't change the ability.
    const l = line.toLowerCase().trim().replace(/^[a-z' ]+ — (?=\{t\})/, '')
      .replace(/ if [^.]+ has a luck counter on it, instead add [^.]+\./, '') // Gemstone Caverns: just {C}
      // Loot, the Nexus: its own power is always one of them.
      .replace(/: choose a color\. add one mana of that color for each different power among creatures you control/, ': add one mana of any one color');
    // Bloom Tender: "{T}: For each color among permanents you control, add one mana of that color."
    if (/^\{t\}: for each color among permanents you control, add one mana of that color\.?$/.test(l)) {
      out.ownColors = true;
      out.notes.push('Counted as one mana of each of its own colors; each other color among your permanents would add one more');
      freeLines++;
      continue;
    }
    if (/^max speed —/.test(line.toLowerCase().trim())) {
      out.notes.push('Its extra mana at max speed is not counted');
      continue;
    }
    // Deathrite Shaman: a land in our graveyard, which a used fetchland is.
    if (selfName && /^\{t\}: exile target land card from a graveyard\. add one mana of any color\.?$/.test(l)) {
      out.cond.push({ mask: ANY_COLOR, types: 0, yard: true });
      out.notes.push('Makes mana while one of your used fetchlands is in the graveyard, one land each time');
      freeLines++;
      continue;
    }
    // Arbor Elf, Voyaging Satyr: untapping a land is that land's mana once more.
    const untap = selfName && l.match(/^\{t\}: untap (?:another )?target (forest|land|basic land|permanent)\.?$/);
    if (untap) {
      const types = typeBits(untap[1]);
      out.cond.push({ mask: types || ANY_COLOR | COLOR_BITS.C, types: 0, untap: types || -1 });
      out.notes.push(`Counted as the mana of a ${types ? untap[1][0].toUpperCase() + untap[1].slice(1) : 'land'} it untaps`);
      freeLines++;
      continue;
    }
    const filter = l.match(FILTER);
    if (filter) {
      // Counted as one mana of either color: what it adds over the mana it takes. A Signet is
      // a free source; an Odyssey filter land needs another source's mana (see parseLand).
      out.filtered = (out.filtered || 0) | COLOR_BITS[filter[1].toUpperCase()] | COLOR_BITS[filter[2].toUpperCase()];
      out.notes.push(`Counted as one mana that is {${filter[1].toUpperCase()}} or {${filter[2].toUpperCase()}}: it turns {1} into {${filter[1].toUpperCase()}}{${filter[2].toUpperCase()}}`);
      freeLines++;
      continue;
    }
    const hybrid = l.match(HYBRID_FILTER);
    if (hybrid) {
      const [x, y] = [hybrid[1].toUpperCase(), hybrid[2].toUpperCase()];
      out.cond.push({ mask: COLOR_BITS[x] | COLOR_BITS[y], types: 0, source: COLOR_BITS[x] | COLOR_BITS[y] });
      out.notes.push(`Counted as one mana that is {${x}} or {${y}} once another source of {${x}} or {${y}} is out (it really turns that mana into any two of them)`);
      freeLines++;
      continue;
    }
    const m = l.match(/^\{t\}((?:, [^:]+)?): add (.+)$/);
    if (!m) continue;
    const cost = m[1];
    const oneShot = selfName && (cost === `, sacrifice ${selfName.toLowerCase()}` || /^, sacrifice this (artifact|creature|enchantment)$/.test(cost));
    // Springleaf Drum, Holdout Settlement: another permanent is tapped for it.
    const tapOne = (cost.match(/^, tap an untapped (creature|permanent|artifact or creature) you control$/) || [])[1];
    if (oneShot) out.oneShot = true;
    // Everflowing Chalice: "Add {C} for each charge counter" and Séance Board's "Add X mana,
    // where X is the number of soul counters" make nothing without counters.
    else if (!tapOne && /tap an untapped|sacrifice|discard|exile|\{\d|\{[wubrgc]\}/.test(cost) || /for each charge counter|^x mana[^.]*\bnumber of [a-z]+ counters/.test(m[2])) {
      out.unusable = true; // needs another resource; not counted as a mana source
      continue;
    }
    const life = (cost.match(/pay (\d+) life/) || [])[1];
    const addPart = line.slice(line.toLowerCase().indexOf(': add') + 5);
    const first = addPart.split('.')[0];
    let mask = 0;
    if (/any color|any one color|any type|any combination of colors/.test(l)) mask |= ANY_COLOR;
    const syms = [...first.matchAll(/\{([WUBRGC])\}/g)].map((x) => COLOR_BITS[x[1]]);
    // "{W} or {U}" is one mana of either color; "{G}{U}" is two mana.
    const several = /^\s*(\{[WUBRGC]\}){2,}\s*$/i.test(first);
    for (const b of several ? syms.slice(0, 1) : syms) mask |= b;
    let extra = several ? syms.slice(1) : [];
    const many = first.toLowerCase().match(/\b(two|three|four|five) mana (?:of any one color|in any combination of colors|of any color)/);
    if (many) extra = Array(COUNT_WORDS[many[1]] - 1).fill(ANY_COLOR);
    // Urza's lands: only their plain {C} is counted.
    if (/if you control an? [^.]+ and an? [^.]+, add (?:\{c\})+ instead/.test(l)) out.notes.push("Counted as one {C}; the extra mana with the other Urza's lands is not modelled");
    if (/one mana of the chosen color/.test(l)) out.chosenColor = true;
    let kind = null;
    const spend = l.match(/spend this mana only to cast ([^.]+)/);
    if (spend) {
      kind = spellKind(spend[1]);
      if (kind === 'unknown') out.notes.push(`Mana only for ${spend[1]} is ignored`);
      if (/chosen type/.test(l)) out.notes.push('Treats "creature of the chosen type" mana as usable for any creature');
    } else if (/this mana can't be spent to cast spells from your hand/.test(l)) {
      kind = 'unknown'; // Heartwood Crafter
      out.notes.push("Its mana can't cast spells from your hand, so it is ignored");
    } else if (/spend this mana only to activate abilities/.test(l)) {
      kind = 'unknown'; // Shang-Chi: its mana can't cast spells
      out.notes.push('Mana only for activating abilities is ignored');
    }
    if (many && /any one color/.test(many[0]) && kind !== 'unknown') out.notes.push(`Counts its ${many[1]} mana as any colors, though they must all be one color`);
    // Jegantha: "This mana can't be spent to pay generic mana costs" is counted as one mana.
    if (/can't be spent to pay generic mana costs/.test(l) && extra.length) {
      for (const e of extra) mask |= e;
      extra = [];
      out.notes.push("Counted as one mana of any of its colors: the rest of its mana can't pay generic costs");
    }
    // "This creature deals 1 damage to you" costs life for colored mana. Ancient Tomb's {C}{C}
    // stays two mana; its 2 damage goes in tapLife below.
    const damage = Number((l.match(/deals (\d+) damage to you/) || [])[1] || 0);
    const lifeCost = Number(life || 0) + (mask & ~COLOR_BITS.C ? damage : 0);
    const condTypes = l.match(/activate only if you control an? (\w+)(?: or an? (\w+))?/);
    const artifacts = l.match(/activate only if you control (two|three|four) or more artifacts/) || l.match(/activate only if you control (an) artifact\b/);
    // Temple of the False God: "Activate only if you control five or more lands."
    const minLands = l.match(/activate only if you control (two|three|four|five|six|seven) or more lands/);
    // Command Tower, Arcane Signet: the colors are cut down to the commander's once it is known.
    if (/any color in your commander's color identity/.test(l)) out.identity = true;
    // Fellwar Stone, Exotic Orchard: the colors the opponents' lands make are unknown here, so
    // they are counted as the commander's colors (any color outside a Commander deck).
    if (/any color that a land an opponent controls could produce/.test(l)) {
      out.identity = true;
      out.notes.push("Counted as the commander's colors; it really makes the colors your opponents' lands could make");
    }
    // Mox Amber: the colors of a legendary creature or planeswalker you control.
    const legends = /any color among legendary creatures and planeswalkers you control/.test(l);
    if (legends) {
      out.identity = true;
      out.notes.push("Counted as the commander's colors once a legendary creature or planeswalker is out");
    }
    // The Grey Havens: colors that depend on the graveyard.
    if (/any color among [^.]*\bgraveyard/.test(l)) {
      out.notes.push('Its mana that depends on your graveyard is not counted');
      continue;
    }
    // Plaza of Harmony, Gond Gate: colors that need a Gate in play.
    if (/any (?:type|color) that a gate you control could produce/.test(l)) {
      out.notes.push('Its mana that depends on your Gates is not counted');
      continue;
    }
    // Plaza of Heroes: "any color among legendary permanents you control".
    const legendary = /any color among legendary permanents you control/.test(l);
    if (legendary) out.notes.push('Counted as any color once a legendary permanent is out');
    // Reflecting Pool: what the other lands make.
    const mirror = /any (?:type|color) that a land you control could produce/.test(l);
    if (minLands && (out.mask || out.cond.length)) {
      out.notes.push(`Its extra mana from ${minLands[1]} lands on is not counted`); // Shrine of the Forsaken Gods
      continue;
    }
    // Gaea's Cradle: "Add {G} for each creature you control" is counted as one {G} once you control one.
    const perEach = l.match(/ for each (creature|artifact|enchantment) you control/);
    if (/if a card is exiled with this land, add [^.]+ instead/.test(l)) out.notes.push('Its extra mana needs an exiled card and is not counted');
    if (/activate only if you control a creature with power 4 or greater/.test(l)) {
      out.notes.push('Its mana that needs a creature with power 4 or greater is not counted'); // Fanatic of Rhonas
      continue;
    }
    if (/activate only if a card is exiled with/.test(l)) {
      out.notes.push('Its mana that needs an exiled card is not counted');
      continue;
    }
    const lineLife = Number(life || 0) + damage;
    if (lineLife) lifeLines = Math.min(lifeLines, lineLife); else freeLines++;
    if (/activate only if this land entered this turn or if you control a basic land/.test(l)) {
      out.cond.push({ mask, types: 0, basicOrFresh: true });
    } else if (/activate only if this land entered this turn/.test(l)) {
      out.cond.push({ mask, types: 0, fresh: true }); // Mirrex
    } else if (mirror) {
      out.cond.push({ mask: mask | COLOR_BITS.C, types: 0, mirror: true });
      out.notes.push('Counted as the colors your other lands make');
    } else if (tapOne) {
      out.cond.push({ mask, types: 0, tapOne: tapOne.split(' or ') });
      out.notes.push(`Makes mana once you have ${/^[aeiou]/.test(tapOne) ? 'an' : 'a'} ${tapOne} to tap that isn't a mana source itself`);
    } else if (legendary) {
      out.cond.push({ mask, types: 0, perm: ['legendary'] });
    } else if (legends || perEach) {
      out.cond.push({ mask, types: 0, perm: legends ? ['legendary creature', 'legendary planeswalker'] : [perEach[1]] });
      if (perEach) out.notes.push(`Counted as one mana once you control ${/^[aeiou]/.test(perEach[1]) ? 'an' : 'a'} ${perEach[1]}; more of them add no more`);
    } else if (artifacts) {
      out.cond.push({ mask, types: 0, artifacts: COUNT_WORDS[artifacts[1]] || 1 });
    } else if (minLands) {
      out.minLands = COUNT_WORDS[minLands[1]];
      out.mask |= mask;
      if (extra.length > out.extra.length) out.extra = extra;
    } else if (condTypes && typeBits(condTypes[0])) {
      out.cond.push({ mask, types: typeBits(condTypes[0]) });
    } else if (kind || lifeCost) {
      const more = extra.length && kind && !lifeCost && kind !== 'unknown'; // Eldrazi Temple, Mishra's Workshop
      out.restricted.push({ mask, kind, life: lifeCost, ...(more && { extra }) });
      if (extra.length && !more && kind !== 'unknown') out.notes.push('Only the first mana of an ability that costs life is counted');
    } else {
      if (/activate only/.test(l)) out.notes.push(`Unrecognised condition on "${line.trim()}", treated as always available`);
      out.mask |= mask;
      if (extra.length > out.extra.length) out.extra = extra;
    }
  }
  if (!freeLines && lifeLines !== Infinity) out.tapLife = lifeLines;
  return out;
}

// Lines of land text the simulator models: mana abilities, entering tapped, fetching,
// surveil on entering, and the choices some lands make as they enter.
function isManaLine(l) {
  return /^\{t\}(, pay \d+ life)?: add\b/.test(l)
    || FILTER.test(l) || HYBRID_FILTER.test(l)
    || FETCH.test(l) || FETCH_ON_ENTER.test(l)
    || /enters( the battlefield)? tapped/.test(l)
    || /^as [^,]+ enters, (?:choose a (?:color|basic land type|creature type)|you may behold)/.test(l)
    || /^this land is the chosen type\.?$/.test(l)
    || /^when [^,]+ enters, (?:surveil|scry) \d+\.?$/.test(l)
    || /^when [^,]+ enters, return a land you control to its owner's hand\./.test(l)
    || /^when you play another land, sacrifice [^.]+\.$/.test(l)
    || /^whenever [^,]+ becomes tapped, it deals \d+ damage to you\.?$/.test(l)
    || /^when [^,]+ enters, (?:sacrifice (?:a|an|one|two|three) (?:untapped )?lands?|add one mana of any color)\.?$/.test(l)
    || GRANTS.test(l)
    || /^(hexproof|indestructible)\.?$/.test(l);
}

// "Each land is a Swamp in addition to its other land types" (Urborg), "Lands you control are
// every basic land type in addition to their other types" (Leyline of the Guildpact).
const GRANTS = /^(?:each land is an? (\w+)|lands you control are every basic land type) in addition to (?:its|their) other (?:land )?types\.?$/;
function grantedTypes(text) {
  for (const line of text.toLowerCase().split('\n')) {
    const m = line.trim().match(GRANTS);
    if (m) return m[1] ? typeBits(m[1]) : ANY_COLOR;
  }
  return 0;
}

// "{T}, (Pay 1 life,) Sacrifice this land: Search your library for a basic land card /
// a Plains or Island card, put it onto the battlefield (tapped)".
const FETCH = /^\{t\}, (?:pay (\d+) life, )?sacrifice [^:]+: search your library for an? (basic )?([a-z ,]{1,60}?) card, put it onto the battlefield( tapped)?/;

// New Capenna's family lands (Riveteers Overlook): "When this land enters, sacrifice it. When you
// do, search your library for a basic Swamp, Mountain, or Forest card, put it onto the battlefield tapped".
const FETCH_ON_ENTER = /^when this land enters, sacrifice it\. when you do, search your library for an? ()(basic )([a-z ,]{1,60}?) card, put it onto the battlefield( tapped)/;

// Drawbacks the simulator doesn't play, which make a land look better than it is. The search and
// the list of lands worth adding leave these lands out unless the deck already plays them.
const UNPLAYED_CATCH = [
  /doesn't untap during your/, // Land Cap, Cinder Marsh, Forsaken City
  /remove an? \w+ counter from this land: add/, // Gemstone Mine, Tendo Ice Bridge, the Vivid lands
  /pay \{e\}: add/, // Aether Hub
  /if you control no \w+, sacrifice/, // Glimmervoid, Thran Quarry
  /sacrifice it unless you (?:pay|tap)/, // Rupture Spire, Command Bridge
  /sacrifice it unless you return a non-lair/, // Crosis's Catacombs
  /sacrifice two untapped lands instead/, // Lotus Vale
  /return this land to its owner's hand/, // Undiscovered Paradise
  /opponent gains control of this land/, // Rainbow Vale
  /unless any player pays/, // Rhystic Cave
  /(?:type|color) that a gate you control could produce/, // Gond Gate, Plaza of Harmony
  /add one mana of any color among|choose a color of a permanent you control/, // Plaza of Heroes, Meteor Crater
  /color chosen as you drafted|of the circled colors/, // Paliano, Cryptic Spires
  /mana abilities of this land cost/, // Thran Portal
];

export function parseLand(face, producedFallback) {
  const typeLine = face.type_line || '';
  const types = subtypes(typeLine);
  const land = {
    mask: types, // basic land types tap for their color
    cond: [], // [{ mask, types }] mana that needs a land type (verges), a basic, a permanent (perm) or another source (source)
    restricted: [], // [{ mask, kind, life }] mana that costs life or only casts some spells
    tapLife: 0, // life paid on every tap (City of Brass, Mana Confluence, Ancient Tomb)
    choices: null, // [mask...] picked when played (pathways, thriving lands, Multiversal Passage)
    choiceSetsType: false, // the chosen color is also the land's basic land type
    etb: 'untapped',
    etbTypes: 0,
    etbPerm: null, // permanent type that makes it enter untapped ("unless you control an Equipment")
    etbCount: 0, // how many lands of etbTypes it needs (Mystic Sanctuary: three other Islands), or basics for `basic`
    types,
    isBasic: /\bBasic\b/.test(typeLine),
    legendary: /\bLegendary\b/.test(typeLine),
    isArtifact: /\bArtifact\b/.test(typeLine), // counts for metalcraft (Darksteel Citadel)
    fetch: null,
    extra: [], // more mana from one tap (see parseManaAbilities)
    surveil: 0,
    surveilIfUntapped: false, // only surveils when it enters untapped (Q Continuum)
    scry: 0,
    bounce: false, // returns a land to hand as it enters (Simic Growth Chamber)
    sacrifice: 0, // lands sacrificed as it enters (Lotus Field)
    sacrificeUntapped: false, // only untapped ones (older Lotus Field wording)
    etbMana: 0, // one mana, this turn only, as it enters (Crumbling Vestige)
    grantTypes: 0, // land types it gives every land (Urborg, Yavimaya)
    leavesAfter: 0, // turns until it is gone (Urza's Saga is sacrificed after chapter III)
    leavesOnLand: false, // sacrificed when you play another land (City of Traitors)
    minLands: 0, // makes no mana until you control this many lands (Temple of the False God)
    identity: false, // makes "any color in your commander's color identity" (Command Tower)
    shockLife: 0, // life paid to have it enter untapped
    utility: false, // does something besides making mana (creature land, card draw, ...)
    catch: false, // has a drawback the simulator doesn't play (see UNPLAYED_CATCH)
    notes: [],
  };
  const text = stripReminder(face.oracle_text);
  const lower = text.toLowerCase();

  for (const line of text.split('\n')) {
    const l = line.toLowerCase().trim();
    // Only a land whose own ability is just "{T}, (pay life,) sacrifice: search for a land" is a fetch.
    const fetch = l.match(FETCH) || l.match(FETCH_ON_ENTER);
    // "a basic land card" finds any basic; "a Plains or Island card" any land with those types.
    const fetchTypes = fetch && (typeBits(fetch[3]) || (fetch[2] && /^land$/.test(fetch[3]) ? ANY_COLOR : 0));
    if (fetchTypes) {
      const behold = l.match(/you may behold an? (\w+)\. if you do, untap/);
      land.fetch = {
        types: fetchTypes,
        basicOnly: !!fetch[2],
        tapped: !!fetch[4],
        untapAt: /four or more lands, untap/.test(l) ? 4 : 0,
        life: Number(fetch[1] || 0),
        untapIfBehold: behold ? behold[1] : null,
      };
    }
  }
  let mana = parseManaAbilities(text);
  // Basics like Wastes only have their mana ability as reminder text.
  if (!mana.mask && !mana.cond.length && !mana.restricted.length && !types && !land.fetch) {
    const reminder = parseManaAbilities((face.oracle_text || '').replace(/[()]/g, ''));
    if (reminder.mask) mana = reminder;
  }
  // Urza's Saga: chapter I gives it "{T}: Add {C}", and it is sacrificed after its last chapter.
  const sagaMana = text.match(/^I — [^\n]*gains "(\{T\}: Add [^"]+)"/m);
  if (sagaMana && /\bSaga\b/.test(typeLine)) {
    mana = parseManaAbilities(sagaMana[1]);
    const chapters = (text.match(/^(I|II|III|IV|V|VI)(?:, (?:I|II|III|IV|V|VI))* —/gm) || []).map((c) => ROMAN[c.split(' ')[0].replace(',', '').toLowerCase()] || 0);
    land.leavesAfter = Math.max(...chapters, 1) - 1;
    land.notes.push(`Counted as a land that makes {C} until it is sacrificed after chapter ${['', 'I', 'II', 'III', 'IV', 'V', 'VI'][land.leavesAfter + 1]}; its other chapters are not modelled`);
  }
  // City of Brass: "Whenever this land becomes tapped, it deals 1 damage to you."
  const tapDamage = lower.match(/^whenever [^,]+ becomes tapped, it deals (\d+) damage to you\.?$/m);
  if (tapDamage) mana.tapLife = (mana.tapLife || 0) + Number(tapDamage[1]);
  // Odyssey filter lands ("{1}, {T}: Add {U}{B}") need another source's mana to make theirs.
  if (mana.filtered) mana.cond.push({ mask: mana.filtered, types: 0, source: ANY_COLOR | COLOR_BITS.C });
  land.mask |= mana.mask;
  land.cond = mana.cond;
  land.restricted = mana.restricted;
  land.extra = mana.extra;
  land.minLands = mana.minLands || 0;
  land.tapLife = mana.tapLife || 0;
  land.identity = !!mana.identity;
  land.notes.push(...mana.notes);

  // Ugin's Labyrinth: exile a colorless card with mana value 7 or more from hand for {C}{C}.
  const labyrinth = lower.match(/^imprint — when this land enters, you may exile a colorless card with mana value (\d+) or greater from your hand/m);
  if (labyrinth) {
    land.imprint = Number(labyrinth[1]);
    land.notes = land.notes.filter((n) => !/exiled card/.test(n));
    land.notes.push(`Makes {C}{C} when you have a colorless card with mana value ${labyrinth[1]} or more to exile as it enters`);
  }
  // Gemstone Caverns: on the draw it starts in play and makes any color.
  if (/if this card is in your opening hand and you're not the starting player, you may begin the game with/.test(lower)) {
    land.openingHand = true;
    land.notes.push('On the draw, it starts in play from your opening hand and makes any color, for the card you need least');
  }
  // The World Tree: "As long as you control six or more lands, lands you control have ..."
  const anyFrom = lower.match(/^as long as you control (\w+) or more lands, lands you control have "\{t\}: add one mana of any color\.?"/m);
  if (anyFrom) land.anyColorFrom = COUNT_WORDS[anyFrom[1]] || 0;
  land.search = parseSacSearch(text); // Myriad Landscape

  const chooseOther = lower.match(/choose a color other than (\w+)/);
  if (chooseOther) {
    const banned = COLOR_WORD[chooseOther[1]];
    land.choices = Object.keys(BASIC_BY_COLOR).filter((c) => c !== banned).map((c) => COLOR_BITS[c]);
  }
  if (!chooseOther && mana.chosenColor && /as [^.]*enters, choose a color\./.test(lower)) {
    land.choices = Object.keys(BASIC_BY_COLOR).map((c) => COLOR_BITS[c]);
  }
  if (/choose a basic land type/.test(lower) && /is the chosen type/.test(lower)) {
    land.choices = Object.keys(BASIC_BY_COLOR).map((c) => COLOR_BITS[c]);
    land.choiceSetsType = true;
  }

  const hasMana = land.mask || land.cond.length || land.restricted.length || land.choices || land.fetch;
  // Cabal Coffers ("{2}, {T}: Add {B} for each Swamp you control") needs mana to make mana.
  const costly = /^[^"\n]*: add\b/m.test(lower);
  if (!hasMana && producedFallback && !costly) land.mask = colorsToMask(producedFallback);
  if (!hasMana && !land.mask && costly && !/as a copy of/.test(lower)) land.notes.push('Its mana ability needs another resource, so the simulator does not use it as a mana source');

  if (/enters( the battlefield)? tapped/.test(lower)) {
    let m;
    if ((m = lower.match(/you may pay (\d+) life/))) { land.etb = 'shock'; land.shockLife = Number(m[1]); }
    else if ((m = lower.match(/you may behold an? ([a-z]+)\. if you don't, (?:this land|it) enters tapped/))) { land.etb = 'behold'; land.etbPerm = m[1]; }
    else if (/unless you control two or fewer other lands/.test(lower)) land.etb = 'fast';
    // Den of the Bugbear: "If you control two or more other lands, this land enters tapped."
    else if (/if you control two or more other lands, [^.]*enters tapped/.test(lower)) land.etb = 'fastTwo';
    else if (/unless you control two or more other lands/.test(lower)) land.etb = 'slow';
    else if (/unless you control a basic land/.test(lower)) land.etb = 'basic';
    // Battle lands (Prairie Stream): "unless you control two or more basic lands".
    else if ((m = lower.match(/unless you control (two|three) or more basic lands/))) { land.etb = 'basic'; land.etbCount = COUNT_WORDS[m[1]]; }
    else if (/unless you have two or more opponents/.test(lower)) land.etb = 'multiplayer';
    // Turbulent Shore: three opponents reach eight lands between them around turn 3, one opponent never does in time.
    else if (/unless your opponents control eight or more lands/.test(lower)) {
      land.etb = 'opponentLands';
      land.notes.push('Counted as untapped from turn 4 with three opponents, and as always tapped against one');
    } else if (/unless it's your first, second, or third turn/.test(lower)) land.etb = 'earlyTurns';
    else if (/unless a player has (\d+) or less life/.test(lower)) {
      land.etb = 'lowLife';
      land.notes.push('"Unless a player has 13 or less life" is treated as tapped on turns 1-4, untapped after');
    } else if ((m = lower.match(/you may reveal an? (\w+)(?: or (?:an? )?(\w+))? card from your hand/)) && typeBits(m[0])) {
      land.etb = 'reveal'; land.etbTypes = typeBits(m[0]);
    } else if ((m = lower.match(/unless you control an? (\w+)(?: or an? (\w+))?/)) && typeBits(m[0])) {
      land.etb = 'check'; land.etbTypes = typeBits(m[0]);
    } else if ((m = lower.match(/unless you control (two|three|four|five) or more other (plains|islands|swamps|mountains|forests)\b/))) {
      // Mystic Sanctuary: "unless you control three or more other Islands"
      land.etb = 'typeCount'; land.etbTypes = typeBits(m[2] === 'plains' ? m[2] : m[2].slice(0, -1)); land.etbCount = COUNT_WORDS[m[1]];
    } else if ((m = lower.match(/unless you control an? (legendary creature|[a-z]+)\b/)) && PERM_TYPES.includes(m[1])) {
      land.etb = 'controlPerm'; land.etbPerm = m[1];
    } else if (/unless/.test(lower)) {
      land.etb = 'unknown';
      land.notes.push('Unrecognised enters-tapped condition, treated as always tapped');
    } else land.etb = 'tapped';
  }
  const surveil = lower.match(/when [^.]*enters[^.]*, surveil (\d+)/);
  if (surveil) land.surveil = Number(surveil[1]);
  const scry = lower.match(/when [^.]*enters[^.]*, scry (\d+)/);
  if (scry) land.scry = Number(scry[1]);
  // Star Trek lands (Q Continuum): "When this land enters untapped, choose one — … • Surveil 1."
  // The simulator always takes the surveil mode, which only happens when it enters untapped.
  const modal = /when [^.\n]*enters untapped, choose one/.test(lower) && lower.match(/^• surveil (\d+)/m);
  if (modal && !land.surveil) { land.surveil = Number(modal[1]); land.surveilIfUntapped = true; }
  if (/when [^.]*enters[^.]*, return a land you control to its owner's hand/.test(lower)) land.bounce = true;
  // Karoo, Coral Atoll: the same trade, worded "sacrifice it unless you return an untapped Plains".
  if (/when [^.]*enters[^.]*, sacrifice it unless you return an untapped [a-z]+ you control to its owner's hand/.test(lower)) { land.bounce = true; land.etb = 'tapped'; }
  const sac = lower.match(/when [^.]*enters[^.]*, sacrifice (a|an|one|two|three) (untapped )?lands?/);
  if (sac) { land.sacrifice = num(sac[1]); land.sacrificeUntapped = !!sac[2]; }
  if (/when [^.]*enters[^.]*, add one mana of any color/.test(lower)) land.etbMana = ANY_COLOR;
  if (/when you play another land, sacrifice/.test(lower)) land.leavesOnLand = true;
  // Vesuva: a copy of another land, which is not modelled. (Echoing Deeps still makes {C}.)
  if (/enter(?: tapped)? as a copy of (?:any|a) land/.test(lower) && !hasMana && !land.mask) land.notes.push("Copying another land is not modelled, so it makes no mana here");
  land.grantTypes = grantedTypes(text);
  // Urborg is a Swamp itself, so it taps for {B} though its text has no mana ability.
  // Its own types only change on the battlefield (the grant), so a fetch can't find it as a Swamp.
  if (land.grantTypes) land.mask |= land.grantTypes;
  // An ability that costs mana and a tap of this land (Abandoned Air Temple: "{3}{W}, {T}: Put a
  // +1/+1 counter on each creature you control"): somewhere to put spare mana (opts.manaSinks).
  const sink = text.match(/^((?:\{(?!T\})[^}]+\})+), \{T\}: (?!Add\b)(.*)$/m);
  if (sink && !/sacrifice|search|\badd\b/i.test(sink[2]) && !/\{X\}/.test(sink[1])) land.sink = parseCost(sink[1]);
  land.catch = UNPLAYED_CATCH.some((re) => re.test(lower.replaceAll(String(face.name || '').toLowerCase() || '\0', 'this land')))
    || land.restricted.some((r) => r.kind === 'unknown')
    || !!land.fetch && land.etb === 'tapped'; // Bad River: enters tapped and only fetches next turn
  land.utility = lower.split('\n').some((l) => l.trim() && !isManaLine(l.trim()));
  // Forbidden Orchard gives an opponent a creature on every tap.
  if (/tap this land for mana, target opponent creates/.test(lower.replaceAll(String(face.name || '').toLowerCase() || '\0', 'this land'))) land.helpsOpponent = true;
  // Cryptic Spires: analysis.js picks its two colors, from what the deck needs.
  if (/circle two of the colors/.test(lower)) {
    Object.assign(land, { circled: true, mask: 0, utility: false, catch: false });
    land.notes.length = 0;
  }
  return land;
}

// "a Dwarf or Equipment card" -> ['type:dwarf', 'type:equipment']. Card types map to
// 'land', 'creature', 'noncreature' and 'permanent'; any other word must be on the type line.
const SKIP_WORDS = new Set(['a', 'an', 'or', 'and', 'up', 'to', 'one', 'two', 'any', 'number', 'of', 'basic', 'card', 'cards']);
function takeFilter(kinds) {
  const filter = [];
  const add = (f) => { if (!filter.includes(f)) filter.push(f); };
  if (/nonland permanent/.test(kinds)) { for (const f of ['creature', 'type:artifact', 'type:enchantment', 'type:planeswalker', 'type:battle']) add(f); kinds = kinds.replace(/nonland permanent/, ''); }
  for (const w of kinds.split(/[\s,/]+/)) {
    if (!w || SKIP_WORDS.has(w)) continue;
    if (/^lands?$/.test(w)) add('land');
    else if (/^creatures?$/.test(w)) add('creature');
    else if (/^permanents?$/.test(w)) add('permanent');
    else if (w === 'noncreature') add('noncreature');
    else if (w === 'colorless') add('colorless');
    else add(`type:${w}`);
  }
  return filter.length ? filter : null;
}

const SELECTION = /\bdraws?\b|\bscry\b|\bsurveil\b|look at the top|into your hand/;

// Drops sentences whose draw depends on something a goldfish game doesn't have:
// the opponent's board, a sacrifice, or which colors paid for the spell.
function dropConditional(line, notes) {
  const sentences = line.split(/(?<=\.)\s+/);
  return sentences.filter((sen, k) => {
    if (!SELECTION.test(sen)) return true;
    let why = null;
    if (/\bif (an|each) opponent|\bif a player\b/.test(sen)) why = 'only if an opponent meets a condition';
    else if (/\bopponent may have you draw\b/.test(sen)) why = 'only if an opponent lets you';
    else if (/\bhave target opponent draw\b/.test(sen)) why = 'for an opponent';
    else if (/^when that creature dies\b/.test(sen)) why = 'only when a creature dies';
    else if (/\bdraw a card if you control a permanent with a counter on it/.test(sen)) why = 'only if you control a permanent with a counter on it';
    else if (/\bdraw a card for each (?:attacking|color among other)/.test(sen) || /\bfor each card discarded this way/.test(sen) && /discard your hand/.test(sentences[k - 1] || '')) why = 'a number of cards that depends on the game';
    else if (/^if you do\b/.test(sen) && k > 0 && /you may sacrifice/.test(sentences[k - 1])) why = 'only if you sacrifice something';
    else if (/\bif (\{[^}]+\})+ was spent/.test(sen)) why = `only if ${sen.match(/(\{[^}]+\})+(?= was spent)/)[0].toUpperCase()} was spent to cast it`;
    if (!why) return true;
    notes.push(`Draws ${why}, so the simulator doesn't count it`);
    return false;
  }).join(' ');
}

// "Choose one" is one mode: of several that draw or select, keep only the one that draws the most
// (Make It So: both of its modes draw two cards, not four between them).
function oneMode(lines) {
  const drawn = (l) => num((l.toLowerCase().match(/(?:\bdraw|target player draws) (a|an|one|two|three|four|five|\d+) cards?/) || [])[1]);
  const drop = new Set();
  for (let i = 0; i < lines.length; i++) {
    if (!/\bchoose one(?: —|\.|$)/i.test(lines[i].trim())) continue;
    const modes = [];
    for (let j = i + 1; j < lines.length && /^\s*[•●]/.test(lines[j]); j++) if (SELECTION.test(lines[j].toLowerCase())) modes.push(j);
    const best = modes.reduce((a, j) => (a < 0 || drawn(lines[j]) > drawn(lines[a]) ? j : a), -1);
    for (const j of modes) if (j !== best) drop.add(j);
  }
  return drop.size ? lines.filter((_, i) => !drop.has(i)) : lines;
}

// Uro, Archon of Cruelty: "Whenever Uro enters or attacks, ..."
const ENTERS_OR_ATTACKS = /^whenever (?!an? |another|one or more)[^,]* enters or attacks,/;

// Reads card draw and library selection from rules text. Only spells' own text and
// "when this enters" triggers on permanents count; activated and "whenever" abilities don't.
// Modes ("• ...") count when the line that introduces them does.
export function parseDrawEffect(oracleText, typeLine, notes = []) {
  if (!oracleText) return null;
  const isSpell = /\b(Instant|Sorcery)\b/.test(typeLine || '');
  const eff = {
    draw: 0, scry: 0, surveil: 0, look: 0, lookPerLand: false, take: 0, takeFilter: null,
    discard: 0, discardFirst: false, discardOrCreature: false, delayedDiscard: 0, selectFirst: false,
    rummage: 0, // "discard up to N cards, then draw that many"
    putBack: 0, // Brainstorm: "then put two cards from your hand on top of your library"
    arrange: 0, mayShuffle: false, // Ponder: look at the top N, put them back in any order
    delayedDraw: 0, // Mishra's Bauble, Portent: drawn at the beginning of the next turn's upkeep
    reveal: false, // Abundant Harvest: the next land or the next nonland, your choice
    toPlay: false, takeMaxMv: null, // Collected Company: the cards found go onto the battlefield
    impulse: 0, // "mill/exile the top N cards; you may play them this turn" (impulseNext: until the end of next turn)
  };
  let modesCount = false;
  // "As an additional cost to cast this spell, discard a card" (Thrill of Possibility).
  const pitch = oracleText.toLowerCase().match(/as an additional cost to cast this spell, (?:sacrifice an? [a-z ]+ or )?discard (a|an|one|two|three) cards?\b/);
  for (const raw of oneMode(stripReminder(oracleText).split('\n'))) {
    let l = raw.toLowerCase().trim();
    if (!l) continue;
    if (/^\{t\}, sacrifice [^:]*:.*\bdraw a card at the beginning of the next turn's upkeep/.test(l)) { eff.delayedDraw++; continue; }
    if (/^[•●]/.test(l)) {
      if (!modesCount) continue;
    } else {
      const bare = l.replace(/"[^"]*"/g, '""'); // a token's quoted ability isn't this card's cost
      const colon = bare.indexOf(':');
      modesCount = !(colon > 0 && /\{|\bpay\b|sacrifice|exile|discard/.test(bare.slice(0, colon)) && !/^(choose|kicker|flashback|escape|cycling|channel)\b/.test(l))
        && (!/^(whenever|at the beginning|at end)/.test(l) || ENTERS_OR_ATTACKS.test(l))
        && (isSpell || /^when [^,]*\benters?\b/.test(l) || ENTERS_OR_ATTACKS.test(l) || /^when you cast this spell,/.test(l));
      if (!modesCount) continue;
    }
    l = dropConditional(l, notes);

    // "draw" is you; third-person "draws" is another player unless it's "target player draws".
    const draw = l.match(/(?:^|[^a-z])(?:you )?draw (a|an|one|two|three|four|five|x|\d+) cards?\b/)
      || l.match(/\btarget player draws (a|an|one|two|three|four|five|x|\d+) cards?\b/);
    const scry = l.match(/\bscry (\d+)/);
    const surveil = l.match(/\bsurveil (\d+)/);
    const later1 = draw && /^[^.]*at the beginning of (?:the next turn's|your next) upkeep/.test(l.slice(draw.index + draw[0].length));
    if (later1) eff.delayedDraw += num(draw[1]);
    else if (draw) eff.draw += num(draw[1]);
    const back = l.match(/\bput (a|an|one|two|three) cards? from your hand on (?:the )?top of your library/);
    if (draw && back) eff.putBack += num(back[1]);
    if (/reveal cards from the top of your library until you reveal a card of the chosen kind/.test(l)) eff.reveal = true;
    const arrange = l.match(/look at the top (\w+) cards of (?:your|target player's) library, then put them back in any order/);
    if (arrange) { eff.arrange = num(arrange[1]); eff.mayShuffle = /\bmay (?:shuffle|have that player shuffle)/.test(l); }
    if (draw && draw[1] === 'x') notes.push("Draws X cards, where X depends on the game, so the simulator doesn't count it");
    if (scry) eff.scry += Number(scry[1]);
    if (surveil) eff.surveil += Number(surveil[1]);
    const sel = Math.min(scry ? scry.index : Infinity, surveil ? surveil.index : Infinity);
    if (draw && sel < draw.index) eff.selectFirst = true;
    if (!draw && (scry || surveil)) eff.selectFirst = true;

    const look = arrange ? null : l.match(/look at the top (\w+) cards of your library/)
      || (/from among them into your hand/.test(l) ? l.match(/reveal the top (\w+) cards of your library/) : null);
    if (look) {
      eff.look = num(look[1]);
      eff.lookMana = look[1] === 'x' && /where x is the amount of mana spent to cast this spell/.test(l); // Memory Deluge
      eff.lookPerLand = look[1] === 'x' && /where x is the number of lands you control/.test(l);
      const rest = l.slice(look.index);
      const ofThem = rest.match(/put (?:up to )?(one|two|three|a|an) of (?:them|those cards) into your hand/);
      const take = ofThem ? null : rest.match(/(?:put|reveal) (up to (?:one|two)|one|two|a|an|any number of) ([a-z ,]*?)cards?(?: from among them)?(?: and put (?:it|them))? into your hand/)
        || rest.match(/(?:put|reveal) (up to (?:one|two)|one|two|a|an) ([a-z ,]*?)cards? from among (?:them|those cards)/);
      eff.take = ofThem ? num(ofThem[1]) : take ? Math.max(1, num(take[1].replace('up to ', ''))) : 1;
      eff.takeFilter = takeFilter(take ? take[2] : '');
      // Collected Company: "put up to two creature cards with mana value 3 or less from among them onto the battlefield".
      const play = !/into your hand/.test(rest) && rest.match(/put (?:up to )?(one|two|three|a|an) ([a-z ,]*?)cards?(?: with mana value (\d+) or less)? from among them onto the battlefield/);
      if (play) { eff.take = num(play[1]); eff.takeFilter = takeFilter(play[2]); eff.takeMaxMv = play[3] ? Number(play[3]) : null; eff.toPlay = true; }
      else if (!/into your hand/.test(rest)) { eff.look = 0; eff.lookPerLand = false; eff.take = 0; eff.takeFilter = null; } // Thassa's Oracle takes nothing
    }
    // "Mill N. You may put a permanent card from among them into your hand" digs like "look at N, take 1".
    const mill = l.match(/\bmill (\w+) cards?\. you may put an? ([a-z ]*?)card from among (?:them|the milled cards) into your hand/);
    if (mill && !look) {
      eff.look = num(mill[1]);
      eff.take = 1;
      eff.takeFilter = takeFilter(mill[2]);
    }
    // "Discard a card. If you do, draw two cards" (Test of Identity) is the same trade.
    const discardFirst = l.match(/\bdiscard (a|an|one|two|three|\d+) cards?(?:, then|\. if you do,) draw/);
    if (discardFirst) { eff.discard += num(discardFirst[1]); eff.discardFirst = true; }
    const discard = l.match(/\bthen discards? (a|an|one|two|three|\d+) cards?/);
    if (discard) eff.discard += num(discard[1]);
    if (discard && /then discard \w+ cards? unless you discard an? creature card/.test(l)) eff.discardOrCreature = true;
    const rummage = l.match(/\bdiscard up to (one|two|three|\d+) cards?, then draw that many cards/);
    if (rummage) eff.rummage += num(rummage[1]);
    const impulse = l.match(/\b(?:mill|exile) the top (card|\w+ cards) of your library\. (?:until end of turn, you may play (?:that card|it|those cards|them)|until the end of your next turn, you may play (?:that card|it|those cards|them)|you may play (?:that card|it|those cards|them) this turn)/)
      || l.match(/\bmill (a|one|two|three) cards?\. you may play (?:that card|it|those cards|them) this turn/);
    if (impulse) eff.impulse += impulse[1] === 'card' ? 1 : num(impulse[1].replace(' cards', ''));
    if (impulse && impulse[0].includes('until the end of your next turn')) eff.impulseNext = true;
    const later = l.match(/at the beginning of your next upkeep, discard (a|an|one|two|three|\d+) cards? at random/);
    if (later) eff.delayedDiscard = (eff.delayedDiscard || 0) + num(later[1]);
  }
  if (!eff.lookMana) delete eff.lookMana;
  if (!eff.draw && !eff.scry && !eff.surveil && !eff.look && !eff.lookPerLand && !eff.lookMana && !eff.rummage && !eff.impulse && !eff.arrange && !eff.delayedDraw && !eff.reveal) return null;
  if (pitch) { eff.discard += num(pitch[1]); eff.discardFirst = true; eff.discardIsCost = true; }
  return eff;
}


// What a library search can find: alternatives ("instant or sorcery"), each a list of words
// that must all fit ("green creature").
const COLOR_NAMES_LC = { white: 1, blue: 2, black: 4, red: 8, green: 16 };
function searchFilter(desc) {
  const alts = desc.split(/,? (?:and\/or|or|and) |, /).map((a) => a.trim().split(/\s+/).filter((w) => w && w !== 'card')).filter((a) => a.length);
  return alts.length ? alts : null;
}

// Whether a card is one a search with `f` ({ filter, minMv, maxMv, ... }) can find.
export function canFind(f, d) {
  const sp = d.spell;
  const typeLine = ((sp ? sp.typeLine : d.land?.typeLine) || (d.land ? 'land' : '')).toLowerCase();
  const mv = sp ? sp.cmc : 0;
  if (f.maxMv != null && mv > f.maxMv) return false;
  if (f.minMv != null && mv < f.minMv) return false;
  if (f.maxPower != null && !(parseInt(sp?.power, 10) <= f.maxPower)) return false;
  if (f.maxToughness != null && !(parseInt(sp?.toughness, 10) <= f.maxToughness)) return false;
  if (!f.filter) return true;
  const colors = sp ? [...sp.cost.pips, ...sp.cost.twobrid].reduce((a, p) => a | p, 0) : 0;
  return f.filter.some((alt) => alt.every((w) => {
    if (COLOR_NAMES_LC[w]) return !!(colors & COLOR_NAMES_LC[w]);
    if (w === 'nonlegendary') return !typeLine.includes('legendary');
    if (w === 'permanent') return !/\b(instant|sorcery)\b/.test(typeLine);
    if (w === 'colorless') return !(colors & ANY_COLOR);
    if (/^non-?[a-z]+$/.test(w)) return !typeLine.includes(w.replace(/^non-?/, ''));
    return hasType(typeLine, w);
  }));
}

// Tutors: "search your library for a <kind> card" on a spell, or as a creature enters.
//   to: 'hand', 'top' (of the library) or 'play'. byX: the X in its cost must reach the
//   card's mana value (Chord of Calling). Lands-only searches are ramp (parseLandEffects).
function parseTutor(text, isSpell) {
  for (const raw of text.split('\n')) {
    const l = raw.trim().replace(/^[a-z' ]+ — (?=when )/, '');
    if (!isSpell && !/^when (?!.*\b(?:dies|leaves)\b)[^,]*\benters?\b/.test(l)) continue;
    if (/^[+•●]/.test(l) || /\bif an opponent\b/.test(l)) continue;
    const m = l.match(/search(?:es)? (?:your|their) library(?: and\/or graveyard)? for (?:up to )?(a|an|one|two|three) ([a-z ,/-]*?)cards?\b(.*)$/);
    if (!m) continue;
    const desc = m[2].replace(/-human/, 'human').trim();
    if (/\b(land|plains|island|swamp|mountain|forest)\b/.test(desc)) continue;
    const rest = m[3];
    if (/where x is|mana value equal to|third from the top|opponent chooses|\bpile/.test(rest)) continue;
    const to = /onto the battlefield/.test(rest) ? 'play'
      : /into your hand/.test(rest) || /into your hand/.test(text) ? 'hand'
      : /\bon top\b/.test(rest) ? 'top' : null;
    if (!to) continue;
    const f = { count: num(m[1]) || 1, to, filter: searchFilter(desc), minMv: null, maxMv: null, byX: false, maxPower: null, maxToughness: null, discardRandom: 0, discard: 0, sacrifice: null, pact: false };
    let v;
    if (/with mana value x or less/.test(rest)) f.byX = true;
    else if ((v = rest.match(/^ with mana value (\d+)( or less| or greater)?/))) {
      if (v[2] !== ' or greater') f.maxMv = Number(v[1]);
      if (v[2] !== ' or less') f.minMv = Number(v[1]);
    }
    if ((v = rest.match(/^ with power (\d+) or less/))) f.maxPower = Number(v[1]);
    if ((v = rest.match(/^ with toughness (\d+) or less/))) f.maxToughness = Number(v[1]);
    if (/discard a card at random/.test(rest)) f.discardRandom = 1; // Gamble
    if (/you may discard a card\. if you do, search/.test(l)) f.discard = 1;
    const sac = text.match(/as an additional cost to cast this spell, sacrifice an? ([a-z ]+?)\./);
    if (sac) f.sacrifice = sac[1].split(' ').pop();
    if (/at the beginning of your next upkeep, pay/.test(text)) f.pact = true;
    return f;
  }
  return null;
}

// Abilities used from the hand: cycling, landcycling and other typecycling, transmute, and
// Simian Spirit Guide's mana. { cost, draw } | { cost, find } | { cost, land } | { mana }.
function parseHandAbilities(oracle, cmc) {
  const out = [];
  for (const l of (oracle || '').replace(/\([^)]*\)/g, '').split('\n').map((x) => x.trim())) {
    let m;
    const free = { generic: 0, pips: [], twobrid: [], x: 0 };
    if ((m = l.match(/^Exile this card from your hand: Add ((?:\{[WUBRGC]\})+)/))) out.push({ mana: [...m[1].matchAll(/\{(\w)\}/g)].map((x) => COLOR_BITS[x[1]]) });
    for (const part of l.split(/, (?=[A-Z])/)) {
      if ((m = part.match(/^([A-Z][a-z]*(?: land)?)?cycling(?: ((?:\{[^}]+\})+)|—Pay (\d+) life)/i))) {
        const kind = (m[1] || '').toLowerCase().trim();
        const cost = m[2] ? parseCost(m[2]) : free;
        if (cost.x) continue;
        if (!kind) out.push({ cost, draw: 1 });
        else if (/^(basic )?land$/.test(kind)) out.push({ cost, land: { types: ANY_COLOR, basicOnly: true, anyLand: false } });
        else if (typeBits(kind)) out.push({ cost, land: { types: typeBits(kind), basicOnly: false, anyLand: false } });
        else out.push({ cost, find: { count: 1, to: 'hand', filter: [[kind]], minMv: null, maxMv: null } });
      }
      if ((m = part.match(/^Transmute ((?:\{[^}]+\})+)/))) out.push({ cost: parseCost(m[1]), find: { count: 1, to: 'hand', filter: null, minMv: cmc, maxMv: cmc } });
    }
  }
  return out;
}

// Treasure tokens the card makes without conditions: on entering (or resolving),
// at the beginning of each upkeep, or from Saga chapters (chapter N fires N-1 turns later).
const LANDER = { cost: parseCost('{2}'), tap: true, ramp: { types: ANY_COLOR, basicOnly: true, anyLand: false, count: 1, toHand: 0, tapped: true } };
const CLUE = { cost: parseCost('{2}'), tap: false, draw: 1 };
// Landers and Clues, counted the way Treasures are: [{ typeLine, use, now, upkeep, later }].
function parseTokens(text, isSpell) {
  const plain = text.replace(/\binvestigate( twice)?\b(?! (?:x|that many|three|for))/g, (_, two) => `create ${two ? 'two' : 'a'} clue token${two ? 's' : ''}`)
    .replace(/you lose \d+ life and create/g, 'create')
    .replace(/^(when [^,]*\benters) and (at the beginning of your upkeep), (create .*)$/gm, '$1, $3\n$2, $3');
  const out = [];
  for (const [word, use] of [['lander', LANDER], ['clue', CLUE]]) {
    const t = parseTreasure(plain.replace(/\btreasure token/g, '-').replaceAll(`${word} token`, 'treasure token'), isSpell);
    if (t) out.push({ typeLine: `artifact — ${word}`, use, ...t });
  }
  return out.length ? out : null;
}

function parseTreasure(text, isSpell) {
  const t = { now: 0, upkeep: 0, later: [] };
  for (const raw of text.split('\n')) {
    const l = raw.trim();
    let m;
    if ((m = l.match(/^when [^,]*\benters?\b[^,]*, create (a|an|one|two|three) treasure tokens?(?! if)/))) t.now += num(m[1]);
    else if ((m = l.match(/^at the beginning of your upkeep, create (a|an|one|two) treasure tokens?(?! if)/))) t.upkeep += num(m[1]);
    else if ((m = l.match(/^((?:i|ii|iii|iv|v|vi)(?:, (?:i|ii|iii|iv|v|vi))*) — create (a|an|one|two) treasure tokens?/))) {
      for (const ch of m[1].split(', ')) {
        for (let k = 0; k < num(m[2]); k++) { if (ROMAN[ch] === 1) t.now++; else t.later.push(ROMAN[ch] - 1); }
      }
    } else if (isSpell && (m = l.match(/(?:^|\. |,? and )create (a|an|one|two|three) treasure tokens?\.?$/))) t.now += num(m[1]);
  }
  return t.now || t.upkeep || t.later.length ? t : null;
}

// Lands a spell (or its "when this enters" / "when you cast this spell" trigger) puts into
// play: from your hand (Arboreal Grazer, Spelunking) or from your library (Rampant Growth,
// Cultivate, Primeval Titan, Sowing Mycospawn). Activated abilities don't count.
function parseLandSearch(l) {
  // Krosan Verge: "a Forest card and a Plains card".
  const two = l.match(/search your library for an? (\w+) card and an? (\w+) card, put them onto the battlefield( tapped)?/);
  if (two && typeBits(two[1]) && typeBits(two[2])) return { types: typeBits(two[0]), basicOnly: false, anyLand: false, count: 2, toHand: 0, tapped: !!two[3] };
  // Final Frontier: "a basic land card or Planet card". Captain Kirk: "your library and/or graveyard for a basic land card or a card named ...".
  const m = l.match(/search your library (?:and\/or graveyard )?for (up to (one|two|three|four) |an? )(basic )?([a-z ,]*?)(land )?cards?(?: that share a land type)?(?: or a creature card with mana value \d or less| or planet card| or a card named [^,]+)?(?:,| and)([^.]*)/);
  if (!m || (!m[5] && !typeBits(m[4]))) return null;
  // Each word before "card" must be a land type: not "artifact, creature, and/or land cards".
  if (m[4].split(/[ ,]+/).some((w) => w && w !== 'or' && !TYPE_BITS[w] && !/^(?:snow|gate|cave|desert|town|nonbasic)$/.test(w))) return null;
  const count = m[2] ? num(m[2]) : 1;
  const rest = m[6];
  const types = typeBits(m[4]) || ANY_COLOR;
  const base = { types, basicOnly: !!m[3], anyLand: !m[3] && !typeBits(m[4]), ...(/ or planet card/.test(m[0]) && { orType: 'planet' }) };
  if (/put (?:it|them|that card|those cards) onto the battlefield/.test(rest)) return { ...base, count, toHand: 0, tapped: /onto the battlefield tapped/.test(rest) };
  if (/put one (?:of them )?onto the battlefield( tapped)? and the other into your hand/.test(rest)) return { ...base, count: 1, toHand: count - 1, tapped: /onto the battlefield tapped/.test(rest) };
  if (/put (?:it|them|that card|those cards) into your hand/.test(rest)) return { ...base, count: 0, toHand: count, tapped: false };
  return null;
}

// "{2}, {T}, Sacrifice this land: Search your library for up to two basic land cards" (Myriad
// Landscape, Wayfarer's Bauble, Expedition Map): { cost, tap, ramp }, used with spare mana.
function parseSacSearch(text) {
  const m = text.match(/^((?:\{[^T}][^}]*\})+), (\{T\}, )?Sacrifice this (?:land|artifact|creature|enchantment): (Search your library .*)$/im);
  const ramp = m && parseLandSearch(m[3].toLowerCase());
  const cost = ramp && parseCost(m[1].toUpperCase());
  return ramp && !cost.x ? { cost, tap: !!m[2], ramp } : null;
}

function parseLandEffects(text, isSpell) {
  let landFromHand = null, ramp = null;
  for (const raw of text.split('\n')) {
    const l = raw.trim();
    const bare = l.replace(/"[^"]*"/g, '""');
    const colon = bare.indexOf(':');
    if (colon > 0 && /\{|\bpay\b|sacrifice|exile|discard/.test(bare.slice(0, colon))) continue;
    if (!(isSpell || /^when(ever)? [^,]*\benters?\b|^when you cast this spell/.test(l))) continue;
    if (/if an opponent controls more lands than you/.test(l)) continue; // never true when goldfishing
    if (/^when[^,]*, if [^,]+ was spent to cast/.test(l)) continue; // Vibrance: depends on the mana paid
    const hand = l.match(/you may put a land card from your hand onto the battlefield( tapped)?/);
    if (hand) landFromHand = { tapped: !!hand[1] };
    // Cavalier of Thorns: a land from the top few cards. Treated as a search, which it nearly always finds.
    const top = l.match(/reveal the top (\w+) cards of your library\. put a land card from among them onto the battlefield( tapped)?/);
    if (top && num(top[1]) >= 5) ramp = { types: ANY_COLOR, basicOnly: false, anyLand: true, count: 1, toHand: 0, tapped: !!top[2] };
    // U.S.S. Voyager: the next lands of the library, treated as a search too.
    const dig = !/^whenever an?(?:other)? /.test(l) && l.match(/reveal cards from the top of your library until you reveal (a|two|three) land cards?\. put (?:that card|those land cards) onto the battlefield( tapped)?/);
    if (dig) ramp = { types: ANY_COLOR, basicOnly: false, anyLand: true, count: num(dig[1]), toHand: 0, tapped: !!dig[2] };
    ramp = parseLandSearch(l) || ramp;
  }
  // Sakura-Tribe Elder: a free sacrifice, so it is used as soon as it enters.
  const free = !isSpell && text.match(/^sacrifice this creature: (search your library .*)$/m);
  if (free) ramp = parseLandSearch(free[1]) || ramp;
  // Harrow, Roiling Regrowth, Springbloom Druid: a land is sacrificed for it, so it nets one land fewer.
  if (ramp && /(?:^|\. |additional cost to cast this spell, )sacrifice a land\b|you may sacrifice a land\. if you do, search your library/m.test(text)) {
    if (ramp.count > 0) ramp.count--; else if (ramp.toHand > 0) ramp.toHand--;
    if (!ramp.count && !ramp.toHand) ramp = null;
  }
  return { landFromHand, ramp };
}

// "When this enters, create a tapped colorless land token named Everywhere that is every
// basic land type" -> a land model for the token.
// "... create a tapped Planet land token named New Planet with "{T}: Add one mana of any color."" works the same way.
function parseLandToken(text) {
  const any = text.match(/^when [^,]*\benters?, create an? (tapped )?[a-z ]*?land token[^."]* with "\{t\}: add one mana of any color\."/m);
  if (any) return parseLand({ type_line: 'Land', oracle_text: `${any[1] ? 'This land enters tapped.\n' : ''}{T}: Add one mana of any color.` });
  const m = text.match(/^when(?:ever)? [^,]*\benters?\b[^,]*, create an? (tapped )?[a-z ]*?land token[^.]* every basic land type/m);
  if (!m) return null;
  return parseLand({ type_line: 'Land — Plains Island Swamp Mountain Forest', oracle_text: m[1] ? 'This land enters tapped.' : '' });
}

// "When this creature enters, create a Heartwood token" (an artifact with "{T}: Add {R} or {G}").
function parseManaToken(text) {
  return /^when [^,]*\benters\b[^,]*, create a heartwood token/m.test(text) ? COLOR_BITS.R | COLOR_BITS.G : 0;
}

// "Empower Jace 2" makes a Jace planeswalker token, which other cards look for (Fatehold Annex).
// Only on entering or resolving, and not when X or a condition may make it nothing.
function empowersJace(text, isSpell) {
  return text.split('\n').some((l) => (isSpell ? !/^•/.test(l) || SELECTION.test(l) : /^when [^,]*\benters?\b/.test(l))
    && !/^[^"]*\}[^"]*:/.test(l) && /(?:^|[.,] )empower jace \d/.test(l));
}

// Mana a permanent adds once as it enters, with no condition.
function parseEtbMana(text) {
  const m = text.match(/^when [^,]*\benters?, add (one mana of any color|(?:\{[wubrgc]\})+)\.?$/m);
  if (!m) return null;
  if (m[1] === 'one mana of any color') return [ANY_COLOR];
  return [...m[1].matchAll(/\{([wubrgc])\}/g)].map((x) => COLOR_BITS[x[1].toUpperCase()]);
}

// Dark Ritual: an instant or sorcery whose first line adds mana. Culling the Weak's needs a
// creature to sacrifice, so it is left out.
function parseRitual(text, typeLine) {
  if (!/\b(Instant|Sorcery)\b/.test(typeLine) || /as an additional cost to cast this spell, sacrifice/.test(text)) return null;
  if (/^add two mana in any combination of colors/m.test(text)) return [ANY_COLOR, ANY_COLOR]; // Manamorphose
  const m = text.match(/^add ((?:\{[wubrgc]\})+)/m);
  return m ? [...m[1].matchAll(/\{([wubrgc])\}/g)].map((x) => COLOR_BITS[x[1].toUpperCase()]) : null;
}

const manaOf = (c) => c.generic + c.pips.length + 2 * c.twobrid.length;
const manaText = (c) => `${c.generic || !c.pips.length ? `{${c.generic}}` : ''}${c.pips.map((p) => `{${Object.keys(COLOR_BITS).filter((k) => p & COLOR_BITS[k]).join('/')}}`).join('')}`;

// A cheaper cost, all mana, that the card is played for first: { kind, cost, delay }.
//   warp: it leaves at the end of the turn and can be cast again later for its full cost
//   impending, prototype: it stays, as an enchantment or a smaller creature
//   evoke: only what it does on entering
//   suspend: it resolves `delay` turns later
//   other: "You may pay {1}{B} rather than pay this spell's mana cost"
function parseAltCost(oracle, spell) {
  const text = stripReminder(oracle || '');
  const find = (kind, re) => { const m = text.match(re); return m && { kind, cost: parseCost(m[m.length - 1]), ...(kind === 'suspend' && { delay: Number(m[1]) }) }; };
  const COST = '((?:\\{[^}]+\\})+)';
  const alt = find('warp', new RegExp(`^Warp ${COST}`, 'm')) || find('impending', new RegExp(`^Impending \\d+—${COST}`, 'm'))
    || find('evoke', new RegExp(`^Evoke ${COST}`, 'm')) || find('prototype', new RegExp(`^Prototype ${COST}`, 'm'))
    || find('suspend', new RegExp(`^Suspend (\\d+)—${COST}`, 'm')) || find('other', new RegExp(`^You may pay ${COST} rather than pay this spell's mana cost\\.`, 'm'));
  // Living End and Profane Tutor are there to be cast by other cards, so only cards that make
  // mana (Lotus Bloom) are suspended when they have no mana cost.
  if (alt && spell.noCost && !/^\{T\}.*: Add /m.test(text)) return null;
  return alt && !alt.cost.x && (spell.noCost || manaOf(alt.cost) < manaOf(spell.cost)) ? alt : null;
}

// Medallions, Goblin Electromancer: "Black spells you cast cost {1} less to cast."
//   [{ kind, amount }], kind as in spellKind().
function parseReducers(text) {
  const out = [];
  for (const line of text.split('\n')) {
    const m = line.match(/^((?:[a-z]+,? )*?spells?(?: and [a-z]+ spells)?) you cast( of the chosen type)? cost \{(\d+)\} less to cast(?:\.|$)/);
    const each = line.match(/^each spell you cast that's ([a-z ]+) costs \{(\d+)\} less to cast(?:\.|$)/);
    const kind = m ? spellKind(m[1] + (m[2] || '')) : each ? spellKind(each[1]) : 'unknown';
    if (kind !== 'unknown') out.push({ kind, amount: Number(m ? m[3] : each[2]) });
  }
  return out;
}

// Cards drawn on each of your turns: Phyrexian Arena, Unholy Annex, Howling Mine.
function parseTurnDraw(text) {
  let n = 0;
  for (const line of text.split('\n')) {
    const m = line.match(/^at the beginning of (?:your|each player's) (?:upkeep|draw step|end step), (?:if this artifact is untapped, )?(?:(?:you|each player|that player) )?(?:lose \d+ life and )?draws? (a|an|one|two|three|seven)(?: additional)? cards?(?! if| for| unless)/);
    if (m) n += num(m[1]);
  }
  return n;
}

function parseSpell(face, card) {
  const typeLine = face.type_line || card.type_line || '';
  const text = stripReminder(face.oracle_text || '').toLowerCase();
  const notes = [];
  const spell = {
    cost: parseCost(face.mana_cost ?? card.mana_cost ?? ''),
    cmc: face.cmc ?? card.cmc ?? 0,
    isCreature: /\bCreature\b/.test(typeLine),
    kind: /\bCreature\b/.test(typeLine) ? 'creature' : /\b(Instant|Sorcery)\b/.test(typeLine) ? 'spell' : 'other',
    isPermanent: !/\b(Instant|Sorcery)\b/.test(typeLine),
    legendary: /\bLegendary\b/.test(typeLine) && !/\b(Instant|Sorcery)\b/.test(typeLine),
    // Phyrexian pips ({B/P}) are paid with life, so they are left out of the mana spent.
    phyrexian: ((face.mana_cost ?? card.mana_cost ?? '').split('//')[0].match(/\{[^}]*\/P\}/gi) || []).length,
    // No colored mana symbol in its cost (or devoid): what "a colorless card" digs find.
    colorless: !!(face.mana_cost ?? card.mana_cost) && !/\{[^}]*[WUBRG][^}]*\}/.test(face.mana_cost ?? card.mana_cost) || /^devoid\b/m.test(text),
    // Remand draws, but it needs a spell to counter.
    effect: /^counter target/m.test(text) ? null : parseDrawEffect(face.oracle_text, typeLine, notes),
    typeLine: /^changeling\b/im.test(face.oracle_text || '') ? `${typeLine} Changeling` : typeLine,
    costReduction: /this spell costs \{[x\d]+\} less to cast|costs \{[x\d]+\} less to cast for each|^(affinity for|convoke|delve|improvise)\b/m.test(text),
    extraCost: null, // { generic, pips, unlessType: [words], fromHand, sacrifice }
    altCost: null, // a cheaper cost (see parseAltCost)
    // Force of Will, Fierce Guardianship: usually cast without mana, so being able to pay for
    // them says little about the lands. Pitch creatures (Solitude) do get cast for their mana.
    free: !/\bCreature\b/.test(typeLine) && !/thirteen or more/.test(text)
      && /rather than pay this spell's mana cost|you may cast this spell without paying its mana cost/.test(text.replace(/^you may pay (?:\{[^}]+\})+ rather than.*$/m, '')),
    reduces: parseReducers(text), // makes other spells cheaper
    turnDraw: parseTurnDraw(text), // extra cards each turn
    opponentsDraw: num((text.match(/^at the beginning of each opponent's (?:upkeep|draw step|end step), you draw (a|two) cards?\.?$/m) || [])[1]), // each opponent's turn
    search: parseSacSearch(stripReminder(face.oracle_text || '')), // Wayfarer's Bauble
    tokens: parseTokens(text, /\b(Instant|Sorcery)\b/.test(typeLine)), // Landers, Clues
    treasure: parseTreasure(text, /\b(Instant|Sorcery)\b/.test(typeLine)),
    // An ability it only gains later doesn't count (Nog, Ambitious Cadet).
    extraLandDrops: num((text.replace(/^\{[^:]*:.*$/gm, '').match(/you may play (an|one|two|three) additional lands? on each of your turns/) || text.match(/^each player may play (an) additional land on each of their turns/m) || [])[1]),
    // Explore, Summer Bloom: this turn only.
    extraLandNow: num((text.match(/^(?:.*\. )?you may play (?:up to )?(an|one|two|three) additional lands? this turn/m) || [])[1]),
    // Frantic Search, Peregrine Drake: "untap up to three lands".
    untapsLands: num((text.match(/^(?:when this creature enters, |[^:"\n]*[.,] |)(?:you )?untap up to (two|three|four|five|six|seven) lands/m) || [])[1]),
    anyColorLands: /^lands you control have "\{t\}: add one mana of any color\.?"/m.test(text), // Chromatic Lantern
    creaturesTap: /^creatures you control have "\{t\}: add one mana of any color\.?"/m.test(text), // Cryptolith Rite
    sacCost: null, // permanent types, one of which is sacrificed to cast it (Village Rites)
    leyline: /if [^.]+ is in your opening hand, you may begin the game with it on the battlefield/.test(text),
    grantTypes: grantedTypes(text),
    manaToken: parseManaToken(text), // the colors of a mana artifact token it makes (Heartwood)
    empowers: empowersJace(text, /\b(Instant|Sorcery)\b/.test(typeLine)),
    landToken: parseLandToken(text), // Overlord of the Hauntwoods' Everywhere
    etbMana: parseEtbMana(text) || parseRitual(text, typeLine), // [mask...] added when it enters (Outcaster Trailblazer) or resolves (Dark Ritual)
    // Mox Diamond: "you may discard a land card instead" of it going to the graveyard.
    discardLand: /if [^.]+ would enter, you may discard a land card instead/.test(text),
    // Spelunking: lands come into play untapped.
    untapLands: /lands you control enter untapped/.test(text),
    landFromHand: null, // { tapped } put a land from hand onto the battlefield (Arboreal Grazer)
    ramp: null, // { count, toHand, types, basicOnly, anyLand, tapped } lands from the library
    // Domain: "costs {1} less to cast for each basic land type among lands you control".
    domain: Number((text.match(/costs \{(\d+)\} less to cast for each basic land type among lands you control/) || [])[1] || 0),
    // Cards with no mana cost (Living End, suspend-only cards) can't be cast from hand.
    noCost: !(face.mana_cost ?? card.mana_cost),
    mana: null,
    notes,
  };
  if (spell.effect?.lookMana) { spell.effect.look = spell.cmc; delete spell.effect.lookMana; }
  spell.altCost = parseAltCost(face.oracle_text, spell);
  if (spell.noCost && !spell.altCost) notes.push("Has no mana cost, so the simulator never casts it");
  if (spell.free) notes.push('Usually cast without paying its mana cost, so it is left out of the on-curve average');
  const sac = text.match(/^as an additional cost to cast this spell, sacrifice an? ([a-z ]+)\.?$/m);
  if (sac && !/\bland$|discard|\bpay\b/.test(sac[1])) spell.sacCost = sac[1].split(' or ').map((w) => w.split(' ').pop()).map((w) => (w === 'permanent' ? '' : w));
  if (/whenever a permanent you control enters tapped, untap it/.test(text)) notes.push('Its untap of permanents that enter tapped is not modelled');
  const { landFromHand, ramp } = parseLandEffects(text, /\b(Instant|Sorcery)\b/.test(typeLine));
  spell.landFromHand = landFromHand;
  spell.ramp = ramp;
  // "Behold a Dragon or pay {2}", "sacrifice an artifact or creature or pay {4}": the
  // extra mana is due unless you have that card in hand (behold) or in play.
  const unless = text.match(/as an additional cost to cast this spell, (behold|sacrifice) an? ([a-z]+(?: or [a-z]+)?) or pay \{(\d+)\}/);
  if (unless) {
    spell.extraCost = { generic: Number(unless[3]), pips: [], unlessType: unless[2].split(' or '), fromHand: unless[1] === 'behold', sacrifice: unless[1] === 'sacrifice' };
  }
  // Spree: at least one "+ {cost} —" mode must be paid. Use the draw mode when there is
  // one (that's what the simulator casts it for), otherwise the cheapest mode.
  if (/^spree$/m.test(text)) {
    const modes = [...text.matchAll(/^\+ ((?:\{[^}]+\})+) — (.*)$/gm)].map((m) => ({ cost: parseCost(m[1].toUpperCase()), digs: SELECTION.test(m[2]) }));
    const size = (c) => c.generic + c.pips.length * 1.01 + c.twobrid.length * 2;
    const mode = (spell.effect && modes.find((m) => m.digs)) || modes.sort((a, b) => size(a.cost) - size(b.cost))[0];
    if (mode) spell.extraCost = { generic: mode.cost.generic, pips: mode.cost.pips, unlessType: null, fromHand: false, sacrifice: false };
  }
  if (spell.extraLandDrops && /you may play lands from your graveyard/.test(text)) notes.push('The extra land drop is modelled; playing lands from the graveyard is not');
  // Everflowing Chalice: kicked once, a {2} rock.
  const chalice = /add \{c\} for each charge counter/.test(text) && text.match(/^multikicker \{(\d+)\}/m);
  if (chalice) spell.extraCost = { generic: Number(chalice[1]), pips: [], unlessType: null, fromHand: false, sacrifice: false };
  // The turn we check "on curve": its mana value, plus any extra mana it asks for and at least 1 for each X.
  spell.curveTurn = spell.cmc + spell.cost.x + (spell.extraCost ? spell.extraCost.generic + spell.extraCost.pips.length : 0);
  // A domain spell is checked on turn 3, when three lands can have all five basic land types,
  // or on the turn its cheapest cost allows if that is later. Checking Leyline Binding on turn
  // 6 would say nothing about the land types a deck plays it for.
  if (spell.domain) spell.curveTurn = Math.min(spell.curveTurn, Math.max(3, spell.cmc - Math.min(spell.cost.generic, 5 * spell.domain)));
  if (spell.altCost) {
    const { kind, cost } = spell.altCost;
    spell.curveTurn = manaOf(cost);
    notes.push(`Checked on turn ${spell.curveTurn} for ${kind === 'other' ? 'its cheaper cost' : `its ${kind} cost`} ${manaText(cost)}${spell.noCost ? '' : '; the simulator casts it for that when it can\'t pay the full cost'}`);
  } else if (spell.cost.x) notes.push('Cast for X of at least 1');
  if (spell.etbMana && !spell.isPermanent) notes.push('Its mana is added when it resolves and lasts until the end of the turn');
  if (spell.isPermanent) {
    const mana = parseManaAbilities(face.oracle_text || '', { selfName: face.name || card.name });
    if (mana.ownColors) {
      // Bloom Tender, Faeburrow Elder: one mana of each of its own colors.
      const own = colorsToMask(card.color_identity || []);
      const bits = Object.values(COLOR_BITS).filter((b) => own & b);
      if (bits.length) { mana.mask |= bits[0]; mana.extra = bits.slice(1); }
    }
    mana.mask |= mana.filtered || 0; // Signets
    if (chalice) mana.mask |= COLOR_BITS.C;
    if (mana.chosenColor) mana.mask |= ANY_COLOR; // Coldsteel Heart: "one mana of the chosen color"
    if (mana.mask || mana.cond.length || mana.restricted.length) {
      // Rocks that enter tapped (Coldsteel Heart) wait a turn, like creatures.
      spell.mana = { ...mana, sick: spell.isCreature && !/\bhaste\b/.test(text) || /^[^.]*\benters tapped\.$/m.test(text) };
      // Mana Vault, Grim Monolith: they make their mana once.
      if (/doesn't untap during your untap step/.test(text)) {
        spell.mana.noUntap = true;
        mana.notes.push("Doesn't untap, so its mana is counted once");
      }
      if (mana.oneShot) mana.notes.push('Sacrificed for its mana, so it is used once, like a Treasure');
    }
    // Fertile Ground, Wild Growth, Utopia Sprawl: the enchanted land makes one more mana, which
    // is counted like a mana creature (usable from the turn after it is cast).
    const aura = !spell.mana && text.match(/^whenever enchanted [a-z]+ is tapped for mana, its (?:controller|player) adds an additional ([^.]+)\./m);
    if (aura) {
      const more = parseManaAbilities(`{T}: Add ${aura[1].toUpperCase()}.`); // Wild Growth: {G}
      if (more.chosenColor) more.mask |= ANY_COLOR;
      if (more.mask) {
        spell.mana = { ...more, sick: true };
        more.notes.push('Counted as a mana source from the turn after it is cast: its land makes one more mana');
      }
    }
  }
  // Crypt Ghast, Bubbling Muck, Badgermole Cub, Kinnan, Nyxbloom Ancient, Barbflare Gremlin:
  // extra mana when permanents are tapped for mana.
  if (/whenever (?:you tap|a player taps) an? [a-z ]+ for mana, (?:if [^,]+, )?(?:that player )?adds? (?:an additional|one mana)|if you tap a permanent for mana, it produces (?:twice|three times) as much/.test(text)) notes.push('The extra mana it adds when you tap a permanent for mana is not counted');
  // Medallions: "Black spells you cast cost {1} less to cast."
  if (!spell.reduces.length && /^(?:[a-z]+ )*spells you cast cost \{\d+\} less to cast/m.test(text)) notes.push('Making your other spells cheaper is not modelled');
  if (spell.discardLand) notes.push('Cast only with a land card in hand to discard for it');
  // Mana sinks, used when the simulation runs with opts.manaSinks:
  // Offspring {N}: pay N more as it's cast for a 1/1 copy.
  const offspring = text.match(/^offspring \{(\d+)\}/m);
  if (offspring) spell.offspring = Number(offspring[1]);
  // Flashback: cast once more from the graveyard.
  const flashback = (face.oracle_text || '').match(/^Flashback ((?:\{[^}]+\})+)/m);
  if (flashback) spell.flashback = parseCost(flashback[1]);
  // A 0/0 that enters with X +1/+1 counters: cast with X >= 1, and spare mana goes into X.
  if (spell.cost.x && /enters with x \+1\/\+1 counters/.test(text)) spell.xSink = true;
  // "search your library for up to two artifact, creature, and/or enchantment cards with
  // mana value 1 or less ... put them into your hand" (Brightglass Gearhulk).
  const tutor = text.match(/search your library for up to (a|an|one|two|three|\d+) ([a-z ,/]+?) cards? with mana value (\d+) or less[^.]*put (?:them|it) into your hand/);
  if (tutor) spell.tutor = { count: num(tutor[1]) || Number(tutor[1]) || 1, maxMv: Number(tutor[3]), types: tutor[2].split(/,? (?:and\/or|or|and) |, /).map((w) => w.trim()).filter(Boolean) };
  spell.find = parseTutor(text, /\b(Instant|Sorcery)\b/.test(typeLine));
  if (spell.find?.byX && !spell.cost.x) spell.find = null;
  if (!spell.find && !spell.ramp && !spell.search && /(?<!may )search your library for/.test(text) && !/cycling/.test(text)) notes.push("The simulator can't use its library search");
  if (spell.find?.pact) notes.push('Used only to win on the spot, since its cost comes due next upkeep');
  if (/^imprint — when this artifact enters, you may exile a nonartifact, nonland card from your hand/m.test(text)) spell.imprint = true; // Chrome Mox
  // A combo piece that wins as it enters (Thassa's Oracle) is held for the winning turn.
  spell.winsOnEnter = /^when [^\n]*\benters?\b[^\n]*(?:you win the game|loses? (?:\d+|x|that much) life|deals? (?:\d+|x) damage)/m.test(text);
  spell.power = face.power ?? card.power;
  spell.toughness = face.toughness ?? card.toughness;
  // Mutagen tokens: "{1}, {T}, Sacrifice this token: Put a +1/+1 counter on target creature.
  // Activate only as a sorcery."
  const mutagen = text.match(/create (a|an|one|two|three|\d+) mutagen tokens?/);
  if (mutagen) spell.mutagen = num(mutagen[1]) || Number(mutagen[1]) || 1;
  return spell;
}

export function describeEffect(eff) {
  if (!eff) return '';
  const parts = [];
  if (eff.scry && eff.selectFirst) parts.push(`scry ${eff.scry}`);
  if (eff.surveil && eff.selectFirst) parts.push(`surveil ${eff.surveil}`);
  if (eff.look || eff.lookPerLand) parts.push(`look at ${eff.lookPerLand ? 'one card per land' : eff.look}, ${eff.toPlay ? 'play' : 'take'} ${eff.take}${eff.takeFilter ? ' ' + eff.takeFilter.map((f) => f.replace('type:', '')).join('/') : ''}`);
  if (eff.rummage) parts.push(`discard up to ${eff.rummage}, draw that many`);
  if (eff.impulse) parts.push(`play the top ${eff.impulse === 1 ? 'card' : eff.impulse + ' cards'} ${eff.impulseNext ? 'until the end of next turn' : 'this turn'}`);
  if (eff.arrange) parts.push(`reorder the top ${eff.arrange}${eff.mayShuffle ? ' or shuffle' : ''}`);
  if (eff.reveal) parts.push('take the next land or nonland');
  if (eff.draw) parts.push(`draw ${eff.draw}`);
  if (eff.putBack) parts.push(`put ${eff.putBack} back on top`);
  if (eff.delayedDraw) parts.push(`draw ${eff.delayedDraw} next turn`);
  if (eff.discard && eff.discardFirst) parts.unshift(`discard ${eff.discard}`);
  else if (eff.discard) parts.push(`discard ${eff.discard}${eff.discardOrCreature ? ' (or one creature)' : ''}`);
  if (eff.delayedDiscard) parts.push(`discard ${eff.delayedDiscard} at random next turn`);
  if (eff.scry && !eff.selectFirst) parts.push(`scry ${eff.scry}`);
  if (eff.surveil && !eff.selectFirst) parts.push(`surveil ${eff.surveil}`);
  return parts.join(', then ');
}

// "searches for a green creature with mana value 3 or less" in a few words.
export function describeTutor(f) {
  if (!f) return '';
  const what = f.filter ? f.filter.map((a) => a.join(' ')).join(' or ') : 'any card';
  const mv = f.byX ? ' with mana value up to X' : f.minMv != null && f.minMv === f.maxMv ? ` with mana value ${f.minMv}` : f.maxMv != null ? ` with mana value ${f.maxMv} or less` : f.minMv != null ? ` with mana value ${f.minMv} or more` : '';
  const size = f.maxPower != null ? ` with power ${f.maxPower} or less` : f.maxToughness != null ? ` with toughness ${f.maxToughness} or less` : '';
  const where = { hand: 'into hand', top: 'on top of the library', play: 'onto the battlefield' }[f.to];
  return `find ${f.count > 1 ? `${f.count} × ` : ''}${what}${mv}${size}, put ${where}${f.discardRandom ? ', discard at random' : ''}`;
}

// Scryfall card JSON -> card model.
export function normalizeCard(sc, count = 1) {
  const faces = sc.card_faces && sc.card_faces.length > 1 ? sc.card_faces : null;
  const doubleFaced = faces && (sc.layout === 'modal_dfc' || sc.layout === 'transform' || !sc.mana_cost && faces[0].mana_cost !== undefined);
  const front = faces ? { ...faces[0], cmc: faces[0].cmc ?? (sc.layout === 'split' ? manaOf(parseCost(faces[0].mana_cost)) : sc.cmc) } : sc;
  const back = doubleFaced ? faces[1] : null;
  const frontIsLand = /\bLand\b/.test(front.type_line || sc.type_line || '');
  const def = {
    name: sc.name,
    frontName: faces ? faces[0].name : sc.name,
    count,
    land: null,
    spell: null,
    mdfcLand: null,
    colorIdentity: sc.color_identity || [],
    legalities: sc.legalities || {},
    producesManaNonLand: false,
    notes: [],
  };
  if (frontIsLand) {
    def.land = parseLand(front, sc.produced_mana);
    if (back && sc.layout === 'modal_dfc' && /\bLand\b/.test(back.type_line || '')) {
      const other = parseLand(back);
      def.land.choices = [def.land.mask, other.mask];
      def.land.mask = 0;
    }
    def.notes.push(...def.land.notes);
  } else {
    def.spell = parseSpell(front, sc);
    if (back && sc.layout === 'modal_dfc' && /\bLand\b/.test(back.type_line || '')) {
      def.mdfcLand = parseLand(back);
    }
    def.notes.push(...def.spell.notes);
    if (def.spell.mana) {
      def.producesManaNonLand = true;
      def.notes.push(...def.spell.mana.notes);
    } else if (!def.spell.creaturesTap && /^(?!\[?[+−–-]?\d+\]?: )[^"\n]*: add\b/im.test(stripReminder(front.oracle_text || ''))) {
      // Altars ("Sacrifice a creature: Add {C}{C}") and abilities that cost mana; not loyalty abilities.
      def.notes.push('Its mana ability needs another resource, so the simulator does not use it as a mana source');
    }
    // Abundant Growth, Chromatic Lantern, Esika: "Enchanted land has '{T}: Add one mana of any color.'"
    if (!def.spell.creaturesTap && !def.spell.anyColorLands && /\b(?:has|have) [^"'\n]*["']\{t\}[^"']*: add\b/i.test(stripReminder(front.oracle_text || ''))) {
      def.notes.push('The mana ability it gives other permanents is not modelled');
    }
    if (def.spell.domain) def.notes.push(`Domain makes it cheaper for each basic land type you control. The simulator applies that, and checks it on turn ${def.spell.curveTurn}`);
    else if (def.spell.costReduction) def.notes.push('Cost reduction is not modelled, so it is left out of the on-curve average');
  }
  def.fromHand = parseHandAbilities(front.oracle_text, front.cmc ?? sc.cmc ?? 0);
  if (def.land) def.land.typeLine = front.type_line || '';
  def.notes = [...new Set(def.notes)];
  return def;
}

export function basicLandDef(color, count = 0) {
  const name = BASIC_BY_COLOR[color];
  return {
    name, frontName: name, count,
    land: {
      mask: COLOR_BITS[color], cond: [], restricted: [], choices: null, choiceSetsType: false, etb: 'untapped', etbTypes: 0, etbPerm: null,
      types: COLOR_BITS[color], isBasic: true, fetch: null, extra: [],
      surveil: 0, scry: 0, bounce: false, sacrifice: 0, shockLife: 0, utility: false, isArtifact: false, notes: [],
    },
    spell: null, mdfcLand: null, colorIdentity: [color], legalities: {}, producesManaNonLand: false, notes: [], basicColor: color,
  };
}

export function isBasicName(name) {
  return Object.values(BASIC_BY_COLOR).includes(name);
}

// Whether one tap can make two or more mana (Ancient Tomb, City of Traitors, Eldrazi Temple).
export function makesExtraMana(land) {
  return land.extra?.length > 0 || land.restricted.some((r) => r.extra?.length > 0);
}

// Lands the searches never take out unless asked to: the ones that do more than make mana,
// surveil lands, because what surveil is worth later in the game isn't in any of the numbers, and
// lands that make two or more mana, because the score asks whether a spell can be cast on its own
// turn and gives next to nothing for casting it a turn early.
export function isKeeper(land) {
  return land.utility || land.surveil > 0 || makesExtraMana(land);
}

// Every color a land can make for at least some spells (choices and fetches included).
// Mana that only casts some kinds of spells is left out unless asked for.
export function landColors(L, { restricted = false } = {}) {
  let m = L.mask;
  for (const c of L.cond) m |= c.mask;
  for (const r of L.restricted) if (restricted || r.kind === null) m |= r.mask;
  for (const ch of L.choices || []) m |= ch;
  for (const e of L.extra || []) m |= e; // Simic Growth Chamber's {U}
  if (L.fetch) m |= L.fetch.types;
  return m;
}

export function landSummary(land) {
  if (!land) return '';
  const etb = {
    untapped: 'untapped', shock: 'untapped (pay 2 life)', tapped: 'tapped', fast: 'untapped as one of your first three lands', fastTwo: 'untapped as one of your first two lands',
    slow: 'untapped from your third land', basic: land.etbCount > 1 ? `untapped with ${['', 'one', 'two', 'three'][land.etbCount]} basics` : 'untapped with a basic', check: 'untapped with the right land type',
    reveal: 'untapped if you reveal the right land type', multiplayer: 'tapped in 1v1', opponentLands: 'untapped from turn 4 in multiplayer, tapped in 1v1', unknown: 'tapped (unknown condition)',
    earlyTurns: 'untapped on turns 1-3', lowLife: 'tapped until turn 5',
    typeCount: `untapped with ${['', 'one', 'two', 'three', 'four', 'five'][land.etbCount]} other ${Object.keys(TYPE_BITS).filter((t) => land.etbTypes & TYPE_BITS[t]).map((t) => t[0].toUpperCase() + t.slice(1) + (t === 'plains' ? '' : 's')).join(' or ')}`, controlPerm: `untapped with ${land.etbPerm ? `${/^[aeiou]/.test(land.etbPerm) ? 'an' : 'a'} ${land.etbPerm}` : 'the right permanent'}`,
    behold: `untapped if you have ${land.etbPerm && /^[aeiou]/.test(land.etbPerm) ? 'an' : 'a'} ${land.etbPerm ? land.etbPerm[0].toUpperCase() + land.etbPerm.slice(1) : ''} in hand or in play`,
  }[land.etb];
  const extras = [];
  if (land.etb === 'shock' && land.shockLife !== 2) extras.push(`pay ${land.shockLife} life`);
  if (land.tapLife) extras.push(`each tap costs ${land.tapLife} life`);
  else if (land.restricted.some((r) => r.life)) extras.push('colored mana costs life');
  if (land.restricted.some((r) => r.kind === 'creature')) extras.push('colors only for creatures');
  if (land.restricted.some((r) => r.kind === 'spell')) extras.push('colors only for instants/sorceries');
  for (const r of land.restricted) if (r.kind && !['creature', 'spell', 'unknown'].includes(r.kind)) extras.push(`${r.extra ? `${r.extra.length + 1} mana` : 'colors'} only for ${r.kind.replaceAll('|', '/').replace(/\b(?=eldrazi|dragon|angel)\w/g, (c) => c.toUpperCase())} spells`);
  const perm = land.cond.find((c) => c.perm);
  if (perm) extras.push(`makes mana once you control ${/^[aeiou]/.test(perm.perm[0]) ? 'an' : 'a'} ${perm.perm[0]}`);
  const fed = land.cond.find((c) => c.source);
  if (fed) extras.push(fed.source & COLOR_BITS.C ? 'needs mana from another source' : 'colors need another source of them');
  if (land.cond.some((c) => c.mirror)) extras.push('makes what your other lands make');
  if (land.cond.some((c) => c.fresh)) extras.push('colors only the turn it enters');
  if (land.cond.some((c) => c.artifacts)) extras.push('colors need an artifact');
  if (land.cond.some((c) => c.tapOne)) extras.push('colors need a creature to tap');
  if (land.openingHand) extras.push('starts in play when you are on the draw');
  if (land.imprint) extras.push('makes {C}{C} with a big colorless card to exile');
  if (land.search) extras.push('finds lands with spare mana');
  if (land.cond.some((c) => !c.perm && !c.source && !c.mirror && !c.fresh && !c.artifacts && !c.tapOne)) extras.push('second color needs the right land in play');
  if (land.fetch) {
    const f = land.fetch;
    const untap = !f.tapped ? '' : f.untapAt ? ' (untaps with 4+ lands)' : f.untapIfBehold ? ` (untaps if you behold ${/^[aeiou]/.test(f.untapIfBehold) ? 'an' : 'a'} ${f.untapIfBehold[0].toUpperCase() + f.untapIfBehold.slice(1)})` : ', tapped';
    const what = f.types === ANY_COLOR ? 'a basic' : `${f.basicOnly ? 'a basic ' : 'a '}${Object.keys(TYPE_BITS).filter((t) => f.types & TYPE_BITS[t]).map((t) => t[0].toUpperCase() + t.slice(1)).join(' or ')}`;
    return `fetches ${what}${untap}${f.life ? `, pay ${f.life} life` : ''}`;
  }
  if (land.surveil) extras.unshift(`surveil ${land.surveil}`);
  if (land.scry) extras.unshift(`scry ${land.scry}`);
  const mana = 1 + (land.extra || []).length;
  if (land.minLands) extras.push(`makes ${mana > 1 ? mana + ' mana' : 'mana'} once you control ${land.minLands} lands`);
  else if (mana > 1) extras.push(`makes ${mana} mana`);
  if (land.leavesOnLand) extras.push('sacrificed when you play another land');
  if (land.bounce) extras.push('returns a land to your hand');
  if (land.sacrifice) extras.push(`sacrifice ${land.sacrifice} ${land.sacrificeUntapped ? 'untapped ' : ''}land${land.sacrifice > 1 ? 's' : ''}`);
  return [etb.replace('(pay 2 life)', land.shockLife === 2 ? '(pay 2 life)' : '(pay life)'), ...extras].join(', ');
}
