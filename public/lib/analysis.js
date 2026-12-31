// Ties everything together: card data + parsed list -> recommendation + simulations.
import { normalizeCard, basicLandDef, isBasicName, BASIC_BY_COLOR, describeEffect, describeTutor, landSummary, landColors, isKeeper } from './cards.js';
import { COLOR_ORDER, COLOR_BITS, colorsToMask } from './mana.js';
import { colorDemand, deckSlots } from './sim.js';
import { inlineSimulator } from './pool.js';
import { deckStats, recommendLandCount, sourcesNeeded, countSources, splitBasics, ensureBasics, sourceFloor } from './recommend.js';
import { optimizeLands, pickCandidates, pickOnBudget, isOfferable, pairedGain, keepOwnDuals, isGoodDual, rememberGames } from './optimize.js';
import { createBudget, fillWithin, cutToFit, priceOf, formatMoney } from './budget.js';
import { cardKey } from './decklist.js';
import { commanderOdds } from './commander.js';
import { parseCombos, resolveCombos } from './combo.js';
import { copyLimit } from './formats.js';
import { playDrawReport } from './playdraw.js';
import { landCountSweep, countsToTry, adviseLandCount } from './landcount.js';

// The deck's commanders: its Commander section or, in a commander format, a sideboard of one
// or two cards (MTGO exports, MTGTop8's included, list the commander as the sideboard).
export function commandersOf(parsed, format) {
  if (parsed.commander?.length || !format.commander) return parsed.commander || [];
  return parsed.sideboard?.length && parsed.sideboard.length <= 2 ? parsed.sideboard : [];
}

// The names to look up for an analysis: the main deck and commander, and in Limited the
// sideboard too, for the lands in it.
export function namesToLookUp(parsed, format) {
  return [...parsed.main, ...commandersOf(parsed, format), ...(format.fromPool ? parsed.sideboard : [])].map((c) => c.name);
}

// In Limited, notes how many copies of each card the pool has and adds the sideboard's nonbasic
// lands with a count of 0, so the search can play them.
function addPool(cards, parsed, cardData) {
  for (const d of cards) if (!d.land?.isBasic) d.poolCount = d.count;
  for (const { name, count } of parsed.sideboard || []) {
    const own = cards.find((d) => matchesName(d, name));
    if (own) { if (!own.land?.isBasic) own.poolCount += count; continue; }
    const sc = cardData.get(cardKey(name));
    const def = sc && !isBasicName(sc.name) ? normalizeCard(sc, 0) : null;
    if (def?.land && !def.land.isBasic) { def.poolCount = count; cards.push(def); }
  }
}

// Cryptic Spires makes two colors you circle before the game. They are read as the two the deck's
// other lands leave shortest.
function circleColors(cards, format) {
  const spires = cards.filter((d) => d.land?.circled);
  if (!spires.length) return;
  const colors = deckColors(cards);
  const { need } = sourcesNeeded(format, cards.reduce((n, d) => n + (d.land ? d.count : 0), 0), cards);
  const have = countSources(cards);
  const two = colors.sort((a, b) => (need[b] - have[b]) - (need[a] - have[a])).slice(0, 2);
  const names = COLOR_ORDER.filter((c) => two.includes(c));
  const notes = names.length ? [`Counted with ${names.map((c) => `{${c}}`).join(' and ')} circled`] : [];
  for (const d of spires) {
    d.land = { ...d.land, mask: colorsToMask(names), notes };
    d.notes = notes;
  }
}

// parsed: output of parseDecklist; cardData: Map(cardKey(name) -> Scryfall card)
export function buildModel(parsed, cardData, format) {
  const cards = [];
  const unknown = [];
  const illegal = [];
  const warnings = [];
  const commanders = commandersOf(parsed, format);
  if (commanders.length && !parsed.commander?.length) warnings.push(`Using the sideboard (${commanders.map((c) => c.name).join(', ')}) as the commander.`);
  const isCommander = new Set(commanders.map((c) => cardKey(c.name)));
  const entries = [...parsed.main, ...commanders];
  for (const { name, count } of entries) {
    const sc = cardData.get(cardKey(name));
    if (!sc) {
      const basic = Object.entries(BASIC_BY_COLOR).find(([, n]) => n.toLowerCase() === name.toLowerCase());
      if (basic) { cards.push(basicLandDef(basic[0], count)); continue; }
      unknown.push(name);
      continue;
    }
    const def = normalizeCard(sc, count);
    if (isCommander.has(cardKey(name))) def.commander = count;
    if (format.legalityKey && sc.legalities && !['legal', 'restricted'].includes(sc.legalities[format.legalityKey]) && !isBasicName(def.name)) {
      illegal.push(def.name);
    }
    if (count > format.maxCopies && !(def.land && def.land.isBasic) && !/any number of cards named/i.test(sc.oracle_text || '')) {
      warnings.push(`${def.name}: ${count} copies (format allows ${format.maxCopies})`);
    }
    cards.push(def);
  }
  const total = cards.reduce((a, d) => a + d.count, 0);
  if (total !== format.deckSize) warnings.push(`Deck has ${total} cards; ${format.name} decks are usually ${format.deckSize}.`);
  if (format.commander) {
    // Every card must fit the commander's color identity.
    const identity = new Set(cards.filter((d) => d.commander).flatMap((d) => d.colorIdentity));
    if (!cards.some((d) => d.commander)) warnings.push('No commander found. Put it under a "Commander" line so it starts in the command zone.');
    else {
      const outside = cards.filter((d) => !d.commander && d.colorIdentity.some((c) => !identity.has(c))).map((d) => d.name);
      if (outside.length) warnings.push(`Outside the commander's color identity: ${outside.join(', ')}.`);
      // Command Tower and Arcane Signet only make the commander's colors.
      const keep = colorsToMask([...identity]) | COLOR_BITS.C;
      const cut = (m) => ({ ...m, mask: m.mask & keep, cond: m.cond.map((c) => ({ ...c, mask: c.mask & keep })) });
      for (const d of cards) {
        if (d.land?.identity) d.land = cut(d.land);
        if (d.spell?.mana?.identity) d.spell = { ...d.spell, mana: cut(d.spell.mana) };
      }
    }
  }
  if (format.fromPool) addPool(cards, parsed, cardData);
  circleColors(cards, format);
  return { model: { cards, format }, unknown, illegal, warnings };
}

export function deckColors(cards) {
  const demand = colorDemand(cards);
  return COLOR_ORDER.filter((c) => demand[c] > 0);
}

function landRows(cards, prices = null) {
  return cards
    .filter((d) => d.land && d.count > 0)
    .map((d) => {
      const m = landColors(d.land, { restricted: true });
      const colors = [...COLOR_ORDER, 'C'].filter((c) => m & COLOR_BITS[c]).join('');
      return { name: d.name, count: d.count, colors, how: landSummary(d.land), notes: d.notes, ...(prices ? { price: priceOf(d, prices) } : {}) };
    })
    .sort((a, b) => b.count - a.count);
}

// What changed between two sets of land counts: { out: [{ name, count }], in: [...] }.
function landChanges(cards, before) {
  const rows = (sign) => cards.map((d, i) => ({ name: d.name, count: sign * (d.count - before[i]) })).filter((x) => x.count > 0);
  return { out: rows(-1), in: rows(1) };
}

// A decklist name means a card when it is the card's full name or, for a double-faced
// card ("Front // Back"), its front face.
const frontOf = (d) => d.frontName || d.name.split(' // ')[0];
export function matchesName(d, name) {
  const k = cardKey(name);
  return cardKey(d.name) === k || cardKey(frontOf(d)) === k;
}

// Indexes of the lands in `cards` that `names` (a list or Set of decklist names) locks.
export function lockedLandIndexes(cards, names) {
  const keys = new Set([...names].map(cardKey));
  const out = [];
  cards.forEach((d, i) => { if (d.land && (keys.has(cardKey(d.name)) || keys.has(cardKey(frontOf(d))))) out.push(i); });
  return out;
}

// Marks the spells among `names` (decklist names) as key cards: see withKeys in sim.js.
export function markKeyCards(cards, names) {
  const keys = new Set([...names].map(cardKey));
  for (const d of cards) if (d.spell && !d.land && (keys.has(cardKey(d.name)) || keys.has(cardKey(frontOf(d))))) d.key = true;
}

// mode: 'analyze' keeps the deck's lands as the starting point;
// 'build' throws the lands away and starts from basics at the recommended count.
// candidateCards: extra Scryfall land cards the optimizer may use.
// keepUtility: in 'analyze' mode, lands that do more than make mana (creature lands,
// card draw, graveyard hate, ...), surveil lands and lands that make two or more mana stay as they
// are, since the score can't value that. See isKeeper.
// lockedLands: names of lands the user locked; they keep their decklist counts in both
// modes and the search never swaps them.
// keyCards: names of the spells that matter most to the player. Together they make up
// half of the score when lands are compared.
// combo: { text, turns, optimize }: also simulate how fast the deck completes a combo (see
// combo.js for the text), over that many turns. With optimize (the default) the search looks for
// the lands that complete it earliest and most often, instead of the best curve.
// budget: { limit, prices, currency, owned }: the most the lands may cost, with prices from
// scryfall.js ({ cardKey(name): price }). Every suggested manabase fits in it. With owned, the
// copies already in the deck are free and only new ones count.
// onCurrent: called with the deck's own numbers as soon as they are known, long before the search
// is done. It gets the same object as the result, with `partial` set and nothing suggested yet.
// sim: where the simulations run (see pool.js); by default on this thread.
export async function runAnalysis({ model, mode = 'analyze', candidateCards = [], games = 4000, play = 'both', optimize = true, keepUtility = true, lockedLands = [], keyCards = [], landCount: landOverride, combo = null, budget: budgetOpts = null, onProgress = () => {}, onCurrent = () => {}, sim = inlineSimulator }) {
  const curveOpts = { play };
  const comboRead = combo?.text?.trim() ? resolveCombos(parseCombos(combo.text), model.cards) : null;
  const comboOpts = comboRead?.lines.length ? { play, turns: combo.turns ?? 8, combo: { lines: comboRead.lines } } : null;
  const forCombo = !!comboOpts && combo.optimize !== false;
  const simOpts = forCombo ? comboOpts : curveOpts;
  const simulateOne = async (cs) => (await sim.simulateMany({ cards: cs, format: model.format }, [null], { ...curveOpts, games: optimize ? Math.max(games, 4000) : games }))[0];
  const format = model.format;
  let cards = model.cards.map((d) => ({ ...d }));
  markKeyCards(cards, keyCards);
  const colors = deckColors(cards);
  const stats = deckStats(cards);
  const rec = recommendLandCount(format, stats);
  const demand = colorDemand(cards);

  const drawSpells = cards.filter((d) => d.spell && (d.spell.effect || d.spell.find || d.fromHand?.some((a) => a.find))).map((d) => ({
    name: d.name, count: d.count, cmc: d.spell.cmc,
    effect: [describeEffect(d.spell.effect), describeTutor(d.spell.find), ...(d.fromHand || []).map((a) => a.find && `from hand: ${describeTutor(a.find)}`)].filter(Boolean).join('; '),
  }));
  const notes = [];
  for (const d of cards) if (d.count) for (const n of d.notes) notes.push(`${d.name}: ${n}`);

  const known = new Set(cards.map((d) => d.name));
  for (const sc of format.fromPool ? [] : candidateCards) {
    if (known.has(sc.name)) continue;
    const def = normalizeCard(sc, 0);
    if (def.land && isOfferable(def.land, format)) { cards.push(def); known.add(def.name); }
  }
  ensureBasics(cards, colors);

  // A land the search wouldn't offer stays at the number of copies the deck plays.
  for (const d of cards) if (d.land) d.maxCount = d.land.isBasic ? Infinity : isOfferable(d.land, format) ? copyLimit(d, format) : Math.min(d.count, copyLimit(d, format));

  const currentLands = cards.reduce((a, d) => a + (d.land ? d.count : 0), 0);
  let landCount = landOverride || (mode === 'build' || currentLands === 0 ? rec.count : currentLands);
  let need = sourcesNeeded(format, landCount, cards);

  let current = null;
  const userCards = cards.map((d) => ({ ...d })); // same card order as the suggestion, so both play the same games
  if (currentLands > 0) {
    onProgress({ stage: 'Simulating your manabase' });
    current = { lands: landRows(userCards, budgetOpts?.prices), sources: countSources(userCards), sim: await simulateOne(userCards) };
    if (comboOpts) {
      onProgress({ stage: 'Playing for the combo' });
      current.combo = (await sim.simulateMany({ cards: userCards, format }, [null], { ...comboOpts, games: Math.max(games, 4000) }))[0].combo;
    }
  }

  const about = () => ({
    format: format.name, colors, stats, recommendedLands: rec, landCount, currentLands, sourcesNeeded: need, drawSpells, notes, current,
    keyCards: cards.filter((d) => d.key && d.count).map((d) => d.name),
    combo: comboRead ? { pieces: comboRead.pieces, problems: comboRead.problems, turns: comboOpts?.turns, optimized: forCombo && optimize } : null,
  });
  if (current) onCurrent({ ...about(), partial: true, landCount: currentLands, suggested: null, sweep: [], landAdvice: null, playDraw: null, budget: null });

  // Locked lands keep their counts; only the deck's own lands can be locked.
  const locks = lockedLandIndexes(cards.slice(0, model.cards.length), lockedLands);
  for (const i of locks) cards[i].locked = true;
  // Basics are only added to colors that have an unlocked basic.
  const freeBasic = (c) => cards.find((d) => d.basicColor === c && !d.locked);
  const freeDemand = { ...demand };
  for (const c of COLOR_ORDER) if (!freeBasic(c)) freeDemand[c] = 0;

  // With a budget, `budget` prices any list of land counts (same card order as `cards`).
  const countsOf = (list) => list.map((d) => d.count);
  const ownCounts = countsOf(cards);
  const owned = budgetOpts?.owned ? ownCounts : null;
  const money = (cents) => formatMoney(cents / 100, budgetOpts.currency);
  let budget = null;
  const setBudget = () => {
    const lockedCost = (b) => b.spend(cards.map((d) => (d.locked ? d.count : 0)));
    budget = createBudget(cards, { ...budgetOpts, owned });
    // Those lands are only kept if the budget can hold them.
    const dropped = [];
    while (lockedCost(budget) > budget.max && kept.length) {
      const last = (d) => budget.last(cards.indexOf(d), d.count);
      const d = cards.filter((x) => kept.includes(x.name)).sort((x, y) => last(y) - last(x))[0];
      d.locked = false;
      kept.splice(kept.indexOf(d.name), 1);
      dropped.push(d.name);
      budget = createBudget(cards, { ...budgetOpts, owned });
    }
    if (dropped.length) notes.push(`Not kept, to stay within the budget: ${dropped.join(', ')}.`);
    const least = lockedCost(budget);
    if (least > budget.max) notes.push(`Your locked lands alone cost ${money(least)}, more than the budget. The rest of the lands add nothing to that.`);
    budget.raiseTo(least);
  };
  const landOrder = (list) => pickOnBudget(list, colors, list.length, budget, landCount, format.maxCopies);
  // Swaps the most expensive copies for cheaper duals and basics until the lands fit the budget.
  const fitToBudget = (list) => {
    const out = cutToFit(list, budget);
    const filled = fillWithin(list, landOrder(list), out.length, budget);
    const basics = splitBasics(list, out.length - filled, need.need, freeDemand);
    for (const c of Object.keys(basics)) list.find((d) => d.basicColor === c && !d.locked).count += basics[c];
  };

  // Throws the unlocked lands away: the best-looking duals (up to a full set each), then basics.
  // Locked nonbasics count toward the dual cap, and all locked lands toward the land count.
  const fromScratch = (list) => {
    const sum = (f) => list.reduce((n, d) => n + (d.land && d.locked && f(d) ? d.count : 0), 0);
    const held = sum(() => true);
    let nonbasic = sum((d) => !d.land.isBasic);
    let picked = 0;
    for (const d of list) if (d.land && !d.locked) d.count = 0;
    if (colors.length > 1) {
      const cap = Math.floor(landCount * (colors.length === 2 ? 0.5 : 0.7));
      if (budget) picked = fillWithin(list, landOrder(list), Math.max(0, Math.min(cap - nonbasic, landCount - held)), budget);
      else for (const i of pickCandidates(list, colors, 12 + list.filter((d) => d.locked).length)) {
        if (list[i].locked) continue;
        const n = Math.min(list[i].maxCount, cap - nonbasic, landCount - held - picked);
        if (cap - nonbasic <= 0 || landCount - held - picked <= 0) break;
        list[i].count = n;
        nonbasic += n;
        picked += n;
      }
    }
    const basics = splitBasics(list, Math.max(0, landCount - held - picked), need.need, freeDemand);
    for (const c of Object.keys(basics)) list.find((d) => d.basicColor === c && !d.locked).count += basics[c];
  };

  // Starting point for the search.
  const kept = []; // utility lands the user didn't lock themselves
  if (budgetOpts && (mode === 'build' || currentLands === 0)) setBudget();
  const formula = rec.exact - rec.mdfcCredit;
  if ((mode === 'build' || currentLands === 0) && !landOverride) {
    // The formula's count is a first guess: see whether this deck wants another one.
    const guess = cards.map((d) => ({ ...d }));
    fromScratch(guess);
    if (guess.reduce((a, d) => a + (d.land ? d.count : 0), 0) === landCount) {
      onProgress({ stage: 'Picking a land count' });
      const rows = await landCountSweep({ cards: guess, format }, countsToTry(landCount, formula), { games: Math.min(games, 3000), sim, simOpts: curveOpts, comboOpts });
      landCount = adviseLandCount(rows, { formula, forCombo })?.count ?? landCount;
      need = sourcesNeeded(format, landCount, cards);
    }
  }
  if (mode === 'build' || currentLands === 0) {
    fromScratch(cards);
  } else if (landOverride && landOverride !== currentLands) {
    // Adjust land count with unlocked basics before searching.
    const delta = landOverride - currentLands;
    const basics = splitBasics(cards.map((d) => (d.land && d.land.isBasic && !d.locked ? { ...d, count: 0 } : d)), Math.max(0, delta), need.need, freeDemand);
    for (const c of Object.keys(basics)) freeBasic(c).count += basics[c];
    for (let k = 0; k < -delta; k++) {
      const b = cards.filter((d) => d.basicColor && d.count > 0 && !d.locked).sort((x, y) => y.count - x.count)[0];
      if (b) b.count--;
    }
  }

  // Locked basics can leave no basic to take the remaining slots (or to cut): use the
  // other unlocked lands, the deck's own first, and say so if even that falls short.
  const landTotal = () => cards.reduce((a, d) => a + (d.land ? d.count : 0), 0);
  let off = landCount - landTotal();
  if (off !== 0) {
    const own = new Map(model.cards.filter((d) => d.land).map((d) => [d.name, d.count]));
    const rank = new Map(pickCandidates(cards, colors, cards.length).map((i, k) => [i, k]));
    const usable = cards.map((d, i) => i).filter((i) => {
      const d = cards[i];
      return d.land && !d.locked && (own.get(d.name) > 0 || rank.has(i) || (d.basicColor && colors.includes(d.basicColor)));
    });
    usable.sort((a, b) => (own.get(cards[b].name) || 0) - (own.get(cards[a].name) || 0) || (rank.get(a) ?? 1e9) - (rank.get(b) ?? 1e9));
    const cap = (d) => d.maxCount;
    while (off > 0) {
      const i = usable.find((j) => cards[j].count < cap(cards[j]));
      if (i === undefined) break;
      cards[i].count++; off--;
    }
    while (off < 0) {
      const i = usable.filter((j) => cards[j].count > 0).sort((a, b) => cards[b].count - cards[a].count)[0];
      if (i === undefined) break;
      cards[i].count--; off++;
    }
    if (off !== 0) {
      notes.push(off < 0
        ? `Your locked lands add up to ${landTotal()} lands, more than the ${landCount} asked for. Unlock one to play fewer.`
        : `Only ${landTotal()} lands fit around your locked lands, not ${landCount}. Unlock one to play more.`);
      landCount = landTotal();
      need = sourcesNeeded(format, landCount, cards);
    }
  }

  if (keepUtility && mode !== 'build') {
    for (const d of cards) if (d.land && isKeeper(d.land) && d.count > 0 && !d.locked) { d.locked = true; kept.push(d.name); }
  }
  if (budgetOpts) {
    if (!budget) setBudget();
    fitToBudget(cards);
    if (landTotal() !== landCount) {
      notes.push(`Only ${landTotal()} lands fit the budget around your locked lands, not ${landCount}.`);
      landCount = landTotal();
      need = sourcesNeeded(format, landCount, cards);
    }
  }
  const locked = locks.map((i) => cards[i].name);

  let suggested = null;
  if (optimize) {
    onProgress({ stage: 'Searching for a better manabase' });
    const base = { cards: userCards, format, slots: deckSlots(userCards) };
    const memory = rememberGames(sim);
    const search = (list) => optimizeLands({ cards: list, format, slots: base.slots }, {
      deckColors: colors, maxCopies: format.maxCopies, sim: memory, simOpts, budget, floor: sourceFloor(format, need.need),
      onProgress: (p) => onProgress({ stage: 'Searching for a better manabase', ...p }),
    });
    // The search climbs from where it starts and can stop short of the best lands, so with
    // your lands as one start, a from-scratch build is the other. The better result wins.
    const starts = [cards];
    if (mode !== 'build' && currentLands > 0) {
      const scratch = cards.map((d) => ({ ...d }));
      fromScratch(scratch);
      const total = (list) => list.reduce((n, d) => n + (d.land ? d.count : 0), 0);
      if (total(scratch) === landCount) starts.push(scratch);
    }
    const found = [];
    for (const list of starts) {
      const counts = (await search(list)).cards.map((d) => d.count);
      found.push(mode === 'build' || !currentLands ? counts : await keepOwnDuals(base, ownCounts, counts, {
        deckColors: colors, games: Math.max(games, 4000), sim, simOpts, floor: sourceFloor(format, need.need), budget,
      }));
    }
    onProgress({ stage: 'Checking the suggested manabase' });
    const check = (opts) => sim.simulateMany(base, found, { ...opts, games: Math.max(games, 4000) });
    let checked = await check(simOpts);
    let pick = 0;
    if (checked.length > 1) {
      const { gain, se } = pairedGain(checked[0], checked[1]);
      if (gain > Math.max(0.002, 2 * se)) pick = 1;
    }
    if (format.maxCopies === 1 && mode !== 'build' && currentLands > 0) {
      // With your own duals back in, other lands are the best ones around them: climb on from
      // there with those duals held in place.
      onProgress({ stage: 'Fitting the other lands around your own duals' });
      const list = cards.map((d, i) => ({ ...d, count: found[pick][i], locked: d.locked || (found[pick][i] > 0 && ownCounts[i] > 0 && isGoodDual(d.land, colors, format)) }));
      const counts = countsOf((await search(list)).cards);
      if (counts.join() !== found[pick].join()) {
        found[pick] = counts;
        checked = await check(simOpts);
      }
    }
    cards = cards.map((d, i) => ({ ...d, count: found[pick][i] }));
    suggested = { lands: landRows(cards, budgetOpts?.prices), sources: countSources(cards), sim: forCombo ? (await check(curveOpts))[pick] : checked[pick], changes: landChanges(cards, userCards.map((d) => d.count)), rebuilt: pick === 1, kept, locked };
    if (budget) {
      // What the budget costs you: climb on from the suggestion with nothing to pay for.
      onProgress({ stage: 'Checking what more money would buy' });
      suggested.cost = budget.spend(found[pick]) / 100;
      suggested.unpriced = cards.filter((d) => d.land && d.count && priceOf(d, budgetOpts.prices) === null).map((d) => d.name);
      const free = createBudget(cards, { ...budgetOpts, limit: 1e6, owned });
      const { cards: best } = await optimizeLands({ cards, format }, { deckColors: colors, maxCopies: format.maxCopies, sim, simOpts, budget: free, maxCandidates: 15 }); // the best 15 are enough for an estimate
      const counts = countsOf(best);
      const [had, ...rest] = await sim.simulateMany(base, [found[pick], counts, ownCounts], { ...simOpts, games: Math.max(games, 4000) });
      // Your own lands can be the better expensive manabase, when they are as many.
      const total = (c) => c.reduce((n, k, i) => n + (cards[i].land ? k : 0), 0);
      const own = total(ownCounts) === landCount && pairedGain(rest[0], rest[1]).gain > 0;
      const [got, top] = own ? [rest[1], ownCounts] : [rest[0], counts];
      const { gain, se } = pairedGain(had, got);
      if (gain > Math.max(0.002, 2 * se)) {
        suggested.unlimited = { cost: free.spend(top) / 100, lands: landRows(cards.map((d, i) => ({ ...d, count: top[i] })), budgetOpts.prices), yours: own, had, got };
      }
    }
    if (comboOpts) suggested.combo = (forCombo ? checked : await check(comboOpts))[pick].combo;
  }

  // How soon the commander comes down, with your lands and with the suggested ones.
  if (format.commander && (current || suggested)) {
    onProgress({ stage: 'Casting your commander' });
    const shown = [current && [current, ownCounts], suggested && [suggested, countsOf(cards)]].filter(Boolean);
    const odds = await commanderOdds({ cards: userCards, format }, shown.map(([, counts]) => counts), { games: Math.max(games, 4000), play }, sim);
    shown.forEach(([side], k) => { side.commanders = odds?.[k] ?? null; });
  }

  // What the deck's own lands are worth, owned or not. Lands without a price add nothing.
  const costOf = (counts) => cards.reduce((sum, d, i) => sum + (d.land ? Math.round((priceOf(d, budgetOpts.prices) ?? 0) * 100) * counts[i] : 0), 0) / 100;
  onProgress({ stage: 'Comparing land counts' });
  const sweep = await landCountSweep({ cards, format }, countsToTry(landCount, formula), { games: Math.min(games, 3000), sim, simOpts: curveOpts, comboOpts, stays: (i) => !!cards[i].locked });

  // On the play against on the draw, whatever `play` says, and whether a land can go in each.
  // The commander formats leave this out.
  const playDraw = format.commander ? null : await playDrawReport({ cards, format }, {
    games: Math.max(games, 4000), comboOpts, stays: (i) => !!cards[i].locked,
    onProgress: (stage) => onProgress({ stage }),
  }, sim);

  // Built from scratch, the lands already have the count that was picked for them.
  const advice = adviseLandCount(sweep, { formula, forCombo, cut: playDraw?.cut });
  const landAdvice = advice && (mode === 'build' || currentLands === 0) && !landOverride
    ? { ...advice, count: landCount, low: Math.min(advice.low, landCount), high: Math.max(advice.high, landCount), why: 'keep' } : advice;

  return {
    ...about(),
    suggested,
    sweep,
    landAdvice,
    playDraw,
    budget: budgetOpts ? { limit: budgetOpts.limit, currency: budgetOpts.currency ?? 'eur', owned: !!owned, currentCost: current ? costOf(ownCounts) : 0, currentUnpriced: cards.filter((d, i) => d.land && ownCounts[i] && priceOf(d, budgetOpts.prices) === null).map((d) => d.name) } : null,
  };
}
