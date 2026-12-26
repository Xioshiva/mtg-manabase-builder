// Works out which format a decklist is for, from its size, its commander and the cards' legality.
import { FORMATS } from './formats.js';
import { cardKey, looksLimited } from './decklist.js';
import { isBasicName } from './cards.js';

const COMMANDER = ['commander', 'duel'];
const CONSTRUCTED = ['standard', 'pioneer', 'modern']; // each one's cards are legal in the next, banned ones aside

// Basics a deck can play any number of. (isBasicName is only the five.)
const anyNumber = (name) => isBasicName(name) || /^(Snow-Covered .+|Wastes)$/i.test(name);
const total = (list) => list.reduce((a, c) => a + c.count, 0);

function commanderOf(deck) {
  if (deck.commander.length) return deck.commander;
  // MTGO lists the commander as a sideboard of one or two cards.
  const oneEach = deck.main.every((c) => c.count === 1 || anyNumber(c.name));
  if (!oneEach || total(deck.main) < 98) return null;
  return deck.sideboard.length <= 2 ? deck.sideboard : [];
}

// deck is a parsed decklist, cards a Map of cardKey -> Scryfall card and current the format chosen
// now, which breaks ties. Returns null when there is too little to go on, or { format, illegal, also }:
// the format's id, the names that aren't legal in it, and other formats that fit equally well.
// When only a card or two banned in a smaller format rule that one out, nearly says so:
// { format, banned }, since the deck may be from before the ban.
export function detectFormat(deck, cards, current) {
  const size = total(deck.main);
  if (looksLimited(deck)) return { format: 'limited', illegal: [], also: [] };
  const leaders = commanderOf(deck);
  // A Limited pool that isn't cut down to a deck yet has no playsets.
  if (!leaders && FORMATS[current]?.fromPool && !deck.main.some((c) => c.count >= 4 && !anyNumber(c.name))) return null;
  if (!leaders && size < 40) return null;

  const names = [...deck.main, ...(leaders || deck.sideboard)].map((c) => c.name).filter((n) => !isBasicName(n));
  const known = names.filter((n) => cards.get(cardKey(n))?.legalities);
  const enough = known.length > 0 && known.length >= names.length / 2;
  if (!enough && !leaders) return null;

  const isLeader = new Set((leaders || []).map((c) => cardKey(c.name)));
  const illegalIn = (id) => known.filter((n) => {
    const legality = cards.get(cardKey(n)).legalities[FORMATS[id].legalityKey];
    // In Duel Commander, "restricted" means banned as a commander.
    return legality !== 'legal' && !(legality === 'restricted' && !isLeader.has(cardKey(n)));
  });
  let ids = leaders ? COMMANDER : CONSTRUCTED;
  if (leaders && ids.includes(current)) ids = [current, ...ids.filter((id) => id !== current)];
  const options = ids.map((id) => ({ format: id, illegal: enough ? illegalIn(id) : [] }));
  const best = options.reduce((a, b) => (b.illegal.length < a.illegal.length ? b : a));
  const also = leaders ? options.filter((o) => o !== best && o.illegal.length === best.illegal.length).map((o) => o.format) : [];
  const nearly = leaders || best.illegal.length ? null : options.slice(0, options.indexOf(best))
    .map((o) => ({ format: o.format, banned: o.illegal }))
    .find((o) => o.banned.length <= 2 && o.banned.every((n) => cards.get(cardKey(n)).legalities[o.format] === 'banned'));
  return { ...best, also, ...(nearly && { nearly }) };
}

// One or two sentences on what detectFormat picked and why.
export function describeDetected({ format, illegal, also, nearly }) {
  const name = FORMATS[format].name;
  if (format === 'limited') return 'Format set to Limited, because the deck has about 40 cards.';
  if (illegal.length) {
    const cards = illegal.length === 1 ? `${illegal[0]} isn't` : `${illegal.length} cards aren't`;
    return `Format set to ${name}, the closest fit, but ${cards} legal in it. You can change it in the Format menu.`;
  }
  if (nearly) return `Format set to ${name}. It would be ${FORMATS[nearly.format].name}, but ${nearly.banned.join(' and ')} ${nearly.banned.length === 1 ? 'is' : 'are'} banned there.`;
  if (also.length) return `Format set to ${name}. The deck fits ${also.map((id) => FORMATS[id].name).join(' and ')} too, so change it in the Format menu if you play that.`;
  if (FORMATS[format].commander) return `Format set to ${name}.`;
  return `Format set to ${name}, the smallest format where every card is legal. You can change it in the Format menu.`;
}
