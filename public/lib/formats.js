// Format rules the builder needs. Add a format by adding an entry here.
// landFormula follows Frank Karsten's regressions (avg = average mana value of nonland cards,
// cheap = cheap card draw / ramp spells, size = cards in the deck, for the formats that let you play
// more: a Yorion deck has 80).
export const FORMATS = {
  standard: {
    id: 'standard', name: 'Standard', status: 'ready',
    deckSize: 60, maxCopies: 4, handSize: 7, freeMulligan: false, multiplayer: false,
    legalityKey: 'standard',
    landFormula: (avg, cheap, size = 60) => (size / 60) * (19.59 + 1.9 * avg) - 0.28 * cheap,
  },
  pioneer: {
    id: 'pioneer', name: 'Pioneer', status: 'ready',
    deckSize: 60, maxCopies: 4, handSize: 7, freeMulligan: false, multiplayer: false,
    legalityKey: 'pioneer',
    landFormula: (avg, cheap, size = 60) => (size / 60) * (19.59 + 1.9 * avg) - 0.28 * cheap,
  },
  modern: {
    id: 'modern', name: 'Modern', status: 'ready',
    deckSize: 60, maxCopies: 4, handSize: 7, freeMulligan: false, multiplayer: false,
    legalityKey: 'modern',
    landFormula: (avg, cheap, size = 60) => (size / 60) * (19.59 + 1.9 * avg) - 0.28 * cheap,
  },
  // Duel Commander (once called French Commander): 1v1, 20 life, its own banned list and
  // the usual mulligan. The commander starts in the command zone (librarySize leaves it out),
  // and with partners only the first one cast may come from the command zone.
  duel: {
    id: 'duel', name: 'Duel Commander', status: 'ready',
    deckSize: 100, librarySize: 99, maxCopies: 1, handSize: 7, freeMulligan: false, multiplayer: false,
    commander: true, oneCommanderCast: true, keepCountsRocks: true,
    legalityKey: 'duel',
    landFormula: (avg, cheap) => 31.42 + 3.13 * avg - 0.28 * cheap,
  },
  commander: {
    id: 'commander', name: 'Commander', status: 'ready',
    deckSize: 100, librarySize: 99, maxCopies: 1, handSize: 7, freeMulligan: true, multiplayer: true,
    commander: true, keepCountsRocks: true,
    keepRanges: { 7: [3, 5], 6: [2, 4], 5: [2, 4] },
    comboKeepRanges: { 7: [2, 5], 6: [2, 4], 5: [1, 4] }, // a combo hand is judged by what it does
    legalityKey: 'commander',
    landFormula: (avg, cheap) => 31.42 + 3.13 * avg - 0.28 * cheap,
    // What Commander decks really play, fitted on 75 lists from precons to cEDH (within 2 lands for
    // most): about 3 fewer than the formula, and 2 fewer again for each Mox, Lotus Petal and other
    // free mana source. The lists had up to 4 of those.
    usualLands: (avg, freeMana) => 33 + avg - 2.3 * Math.min(4, freeMana),
  },
  // Limited (draft and sealed): the deck is built from the cards you opened or drafted, which
  // are the main deck and the sideboard together. Any number of basics may be added, but the
  // only nonbasic lands are the pool's (fromPool), so there is nothing to look up or to buy.
  // The formula is the 60-card one scaled to 40 cards.
  limited: {
    id: 'limited', name: 'Limited', label: 'Limited (draft, sealed)', status: 'ready',
    deckSize: 40, maxCopies: Infinity, handSize: 7, freeMulligan: false, multiplayer: false,
    fromPool: true,
    splashSources: 3, // suggestions don't take a splashed color below this many sources
    legalityKey: null,
    landFormula: (avg, cheap, size = 40) => (size / 60) * (19.59 + 1.9 * avg) - 0.28 * cheap,
  },
};

// The most copies of a card a deck may play. d.poolCount is how many the Limited pool has.
export const copyLimit = (d, format) => d.poolCount ?? format.maxCopies;

// How many cards the deck has: `cards` of them, but a list that is still short counts as full.
// The Commander formats have a fixed size.
export const playedSize = (format, cards) => (format.commander ? format.deckSize : Math.max(format.deckSize, cards || 0));

export function getFormat(id) {
  const f = FORMATS[id];
  if (!f) throw new Error(`Unknown format "${id}"`);
  return f;
}
