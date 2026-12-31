// Monte Carlo goldfish simulator. Each game: shuffle, London mulligan, then for each
// turn draw, play the best land, cast draw/selection spells to dig, and cast the
// biggest spells the lands can pay for. It measures land drops, whether each spell
// could be cast on curve, and how much mana actually got used.
import { makeRng, shuffle } from './rng.js';
import { payCost, canPay, popcount, COLOR_ORDER, COLOR_BITS, ANY_COLOR } from './mana.js';
import { canFind, fitsKind, hasType } from './cards.js';
import { payAll } from './combo.js';

// A Treasure token: one mana of any color, used up when tapped.
const TREASURE = { mask: ANY_COLOR, cond: [], restricted: [], extra: [] };
const JACE = 'legendary planeswalker — jace token';
const NONE = [];

export function colorDemand(cards) {
  const demand = { W: 0, U: 0, B: 0, R: 0, G: 0 };
  for (const d of cards) {
    if (!d.spell || d.filler) continue;
    for (const p of [...d.spell.cost.pips, ...d.spell.cost.twobrid]) {
      const cs = COLOR_ORDER.filter((c) => p & COLOR_BITS[c]);
      for (const c of cs) demand[c] += d.count / cs.length;
    }
  }
  return demand;
}

export function landsWanted(cards) {
  let maxCmc = 0;
  for (const d of cards) if (d.count && d.spell && !d.filler) maxCmc = Math.max(maxCmc, d.spell.cmc);
  return Math.max(3, Math.min(6, maxCmc));
}

// Games are played in fixed chunks, each with its own seed. A simulation gives the same
// numbers whether its chunks run one after another or spread across several threads
// (see pool.js), and the chunks double as the batches for the margins of error.
export function chunkCount(games) {
  return games >= 200 ? 20 : 1;
}

export function chunkSeed(seed, k) {
  let h = (seed ^ Math.imul(k + 1, 0x9e3779b9)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

// The library as a list of card indexes, one per card (commanders stay out: they start in
// the command zone).
export function deckSlots(cards) {
  const slots = [];
  cards.forEach((d, i) => { for (let k = Math.min(d.commander || 0, d.count); k < d.count; k++) slots.push(i); });
  return slots;
}

// The same library with new card counts, changing as few slots as possible. Shuffles move
// slots around, so two decks that share slots are dealt the same games except for the cards
// that differ. That is what makes comparing two manabases precise.
export function reslot(slots, cards, counts) {
  const left = counts.map((n, i) => n - Math.min(cards[i].commander || 0, n));
  const out = slots.map((i) => (left[i] > 0 ? (left[i]--, i) : -1));
  const extra = [];
  left.forEach((n, i) => { for (let k = 0; k < n; k++) extra.push(i); });
  for (let k = 0; k < out.length && extra.length; k++) if (out[k] < 0) out[k] = extra.shift();
  return [...out.filter((i) => i >= 0), ...extra];
}

export function simulate(model, opts = {}) {
  return finishSimulation(model, opts, [simulateChunks(model, opts, 0, chunkCount(opts.games ?? 4000))]);
}

// How much a land that keeps a spell castable next turn is worth, per mana value. A spell
// castable this turn is worth 100 per mana value, a new color 20.
const AHEAD = 20;

// What both halves of a simulation (playing chunks, summarizing them) need to agree on.
function setup(model, opts) {
  const turns = opts.turns ?? 7;
  const games = opts.games ?? 4000;
  const defs = model.cards;
  const tracked = [];
  const curveTurn = (d) => d.spell.curveTurn ?? d.spell.cmc;
  defs.forEach((d, i) => { if (d.count > 0 && d.spell && !d.filler && curveTurn(d) >= 1 && curveTurn(d) <= turns) tracked.push(i); });
  let maxCmc = 0;
  for (const d of defs) if (d.count && d.spell && !d.filler) maxCmc = Math.max(maxCmc, d.spell.cmc);
  const wantLands = opts.wantLands ?? Math.max(3, Math.min(6, maxCmc));
  return { turns, games, defs, tracked, curveTurn, wantLands, floodAt: wantLands + 4 };
}

const SCALAR_STATS = ['mulligans', 'cardsKept', 'drawSpellsCast', 'extraCards', 'flood', 'floodCheck', 'mdfcAsLand', 'life', 'spentSq'];
const TURN_STATS = ['hitDrop', 'lands', 'spent', 'comboWin', 'comboHave'];
const CARD_STATS = ['inHand', 'onCurve', 'enough', 'onCurveGivenEnough'];
// firstCast[card * (turns + 1) + turn]: games where a commander could first be cast that turn.
const COUNTS = [...TURN_STATS, ...CARD_STATS, 'firstCast'];

function emptyStats(turns, nCards) {
  const st = { comboLines: {} };
  for (const k of SCALAR_STATS) st[k] = 0;
  for (const k of TURN_STATS) st[k] = new Float64Array(turns + 1);
  for (const k of CARD_STATS) st[k] = new Float64Array(nCards);
  st.firstCast = new Float64Array(nCards * (turns + 1));
  return st;
}

// Plays chunks [from, to) of a simulation and returns the raw counts summed over them,
// plus each chunk's headline averages (the batches behind the margins of error).
export function simulateChunks(model, opts, from, to) {
  const { turns, games, defs, tracked, curveTurn, wantLands, floodAt } = setup(model, opts);
  const nChunks = chunkCount(games);
  const seed = opts.seed ?? 12345;
  const mode = opts.play ?? 'both';
  let rng;
  const fmt = model.format;
  const handSize = fmt.handSize ?? 7;
  const keepRanges = (opts.combo && fmt.comboKeepRanges) || fmt.keepRanges || { 7: [2, 5], 6: [2, 4], 5: [1, 4] };

  // Commanders start in the command zone: never drawn, always there to cast.
  // model.slots (optional) gives the library's order before shuffling; see reslot().
  const deckList = model.slots ?? deckSlots(defs);
  const commandList = [];
  defs.forEach((d, i) => { for (let k = 0; k < Math.min(d.commander || 0, d.count); k++) commandList.push(i); });
  // opts.commanders: only measure when each commander can first be cast (see commander.js). The bot
  // plays as usual, and a game ends once that is known, so the other results mean nothing.
  const watched = opts.commanders ? castableCommanders(defs) : [];
  const couldCast = new Uint8Array(defs.length);
  const markCastable = (ci) => { if (!couldCast[ci]) { couldCast[ci] = 1; st.firstCast[ci * (turns + 1) + turn]++; } };
  const landish = defs.map((d) => !!(d.land || d.mdfcLand));
  // What a hand counts as lands when deciding to keep it: Commander decks also count cheap
  // rocks and dorks that keep making mana (Sol Ring, Arcane Signet, Llanowar Elves), not
  // one-use ones (Lotus Petal, Mana Vault) or Mox Diamond, which costs a land.
  const rock = (d) => { const m = d.spell?.mana; return !!m && d.spell.cmc <= 2 && !!(m.mask || m.restricted.some((r) => r.kind === null) || m.cond.some((c) => c.mirror || c.untap)) && !m.oneShot && !m.noUntap && !d.spell.discardLand; };
  const keepish = defs.map((d, i) => landish[i] || (!!fmt.keepCountsRocks && rock(d)));

  // opts.keepRule 'strict' (opt-in): a stricter keep rule for fast decks. 7 and 6 cards keep
  // 2-4 lands (cheap dorks and rocks count as half a land toward the minimum), and the hand
  // must be able to cast a spell by turn 2 with its own lands; 5 cards keep 1-4 lands.
  const keepRule = opts.keepRule ?? null;
  const fc = opts.floodCheck ?? null;
  // opts.manaSinks (opt-in): spend spare mana the way some cards allow. X spells that put X
  // +1/+1 counters take all the mana left, Offspring is paid
  // when the mana is there, flashback spells are cast again from the graveyard, Mutagen tokens
  // are used for {1}, and "search for cards with mana value N or less" finds those cards.
  const sinks = !!opts.manaSinks;
  const dorkish = defs.map((d, i) => !landish[i] && rock(d));
  // Colors a land in hand could make, given the other lands in hand.
  const landColors = (L, others) => {
    let m = L.mask & ANY_COLOR;
    for (const r of L.restricted || []) if (r.kind === null) m |= r.mask & ANY_COLOR;
    if (L.choices) for (const c of L.choices) m |= c;
    for (const c of L.cond || []) if (!c.types || others.some((o) => (o.types & c.types) || o.choiceSetsType)) m |= c.mask;
    return m;
  };
  function castsByTurn2(h) {
    const lands = h.filter((ci) => landish[ci]).map((ci) => defs[ci].land || defs[ci].mdfcLand).filter(Boolean);
    const masks = lands.map((L, i) => landColors(L, lands.filter((_, j) => j !== i)));
    const avail = Math.min(2, masks.length);
    for (const ci of h) {
      const sp = defs[ci].spell;
      if (!sp || landish[ci]) continue;
      const c = sp.cost;
      const pips = [...c.pips, ...c.twobrid];
      if (c.generic + (c.x || 0) + pips.length > avail || pips.length > masks.length) continue;
      if (pips.length === 0) return true;
      if (pips.length === 1 && masks.some((m) => m & pips[0])) return true;
      if (pips.length === 2 && masks.some((a, i) => (a & pips[0]) && masks.some((b, j) => j !== i && (b & pips[1])))) return true;
    }
    return false;
  }
  function strictKeep(h, size) {
    if (size <= 4) return true;
    const real = h.filter((ci) => landish[ci]).length;
    const dorks = h.filter((ci) => dorkish[ci]).length;
    if (size === 5) return real >= 1 && real <= 4;
    if (real < 1 || real > 4 || real + 0.5 * dorks < 2) return false;
    return castsByTurn2(h);
  }
  const trackedSet = new Uint8Array(defs.length);
  for (const i of tracked) trackedSet[i] = 1;
  const seenTurn = new Int32Array(defs.length);
  // opts.combo = { lines } (see combo.js): play to complete one of these sets of cards as
  // early as possible, instead of spending mana on curve.
  const combo = opts.combo ?? null;
  const isPiece = new Uint8Array(defs.length);
  if (combo) for (const l of combo.lines) for (const n of l.needs) isPiece[n.ci] = 1;
  // Pieces that some way of winning needs in hand: never cast early.
  const holdIt = new Uint8Array(defs.length);
  if (combo) for (const l of combo.lines) for (const n of l.needs) if (n.mode === 'now' || n.mode === 'hand') holdIt[n.ci] = 1;
  const helps = defs.map((d, i) => !!(isPiece[i] || (d.spell && (d.spell.effect || d.spell.find || d.spell.mana || d.spell.ramp || d.spell.etbMana || d.spell.landFromHand || d.spell.treasure || d.spell.landToken || d.spell.manaToken || d.spell.imprint || d.spell.search))));
  const demand = colorDemand(combo ? defs.map((d, i) => ({ ...d, count: helps[i] ? d.count * (isPiece[i] ? 4 : 1) : 0 })) : defs);

  const st = emptyStats(turns, defs.length);

  // Mana that only casts some spells (Cavern of Souls, Eldrazi Temple): each restriction in the
  // deck gets a bit, and payKind[ci] says which ones card ci's spell fits. ABILITY fits none.
  const kindBits = new Map();
  for (const d of defs) for (const L of [d.land, d.mdfcLand, d.spell?.mana]) for (const r of L?.restricted || []) {
    if (r.kind !== null && r.kind !== 'unknown' && !kindBits.has(r.kind)) kindBits.set(r.kind, 1 << kindBits.size);
  }
  const payKind = defs.map((d) => (d.spell ? [...kindBits].reduce((a, [k, bit]) => a | (fitsKind(k, d.spell) ? bit : 0), 0) : 0));
  const ABILITY = 0, ANY_KIND = -1;
  const fits = (r, kind) => r.kind === null || !!(kind & (kindBits.get(r.kind) || 0));

  // bf: lands on the battlefield. perms: nonland permanents we cast or made (for mana and
  // for "unless you control an Equipment"-style checks). Mana sources share one shape:
  // { L, mask, types, isBasic, isLand, tapped, usedExtra, etbTapped, enteredTurn, readyTurn, ci }.
  // A source that makes several mana from one tap (Sol Ring, bounce lands) offers its first
  // mana as itself and the rest as `extra`; `tapped` says the first is spent, bit j of
  // `usedExtra` that extra mana j is. Mana made by one tap can pay for several spells that turn.
  let lib, hand, command, bf, perms, turn, pendingDiscard, pendingDraw, expiring, expiringNext, grave;
  let gone = -1; // while looking at next turn, the position in hand of the land played now
  let ahead = false; // looking at next turn: lands that entered tapped count as untapped
  let topSet = false; // a tutor put a card on top of the library: don't shuffle it away
  // Effects of what's in play: land types every land has (Urborg, Leyline of the
  // Guildpact) and whether lands enter untapped (Spelunking).
  let grant = 0, untapAll = false, anyLands = false; // anyLands: Chromatic Lantern, The World Tree
  let reducers = []; // [{ kind, amount }] from what's in play (Medallions)
  let yard = 0; // used fetchlands in the graveyard, for Deathrite Shaman
  let extraDrops = 0; // more land drops this turn (Explore)
  let suspended = []; // [{ ci, turn }] cards that resolve on a later turn
  let warped = []; // cards to cast again from exile
  function refreshStatics() {
    grant = 0;
    untapAll = false;
    anyLands = false;
    reducers = [];
    let creaturesTap = false;
    for (const x of bf) { grant |= x.L.grantTypes || 0; if (x.L.anyColorFrom && bf.length >= x.L.anyColorFrom) anyLands = true; }
    for (const p of perms) {
      grant |= p.grantTypes || 0;
      if (p.untapLands) untapAll = true;
      if (p.anyColorLands) anyLands = true;
      if (p.creaturesTap) creaturesTap = true;
      if (p.reduces) reducers.push(...p.reduces);
    }
    // Cryptolith Rite: every creature is a mana creature.
    if (creaturesTap) for (const p of perms) if (!p.isSource && p.typeLine.includes('creature')) Object.assign(p, makeRock(ANY_COLOR), { enteredTurn: p.enteredTurn, readyTurn: p.enteredTurn + 1 });
  }
  const artifactCount = () => {
    let n = 0;
    for (const p of perms) if (p.typeLine.includes('artifact')) n++;
    for (const x of bf) if (x.L.isArtifact) n++;
    return n;
  };

  const isLandIdx = (ci) => landish[ci];
  const landsInHand = () => { let n = 0; for (const ci of hand) if (landish[ci]) n++; return n; };
  const needLand = (extra = 0) => (combo ? comboLands() < comboLandGoal() - extra : bf.length + landsInHand() + extra < Math.min(wantLands, turn + 2));
  const controls = (word) => perms.some((p) => hasType(p.typeLine, word)) || hand.some((ci) => hasType((defs[ci].spell?.typeLine || '').toLowerCase(), word));

  // Permanents that could be tapped for Springleaf Drum: not mana sources that are ready themselves.
  const helpers = (words) => perms.filter((p) => !p.isTreasure && (!p.isSource || turn < p.readyTurn) && words.some((w) => w === 'permanent' || p.typeLine.includes(w))).length;
  const tapsOne = (x) => !!x.L?.cond?.some((c) => c.tapOne);

  // Mana a source can make for a spell of `kind` (a payKind; ANY_KIND = all of them).
  function srcMask(x, kind, freeOnly) {
    if (x.L.minLands > bf.length) return 0; // Temple of the False God
    let m = x.mask;
    if (x.isLand) m |= grant | (anyLands ? ANY_COLOR : 0); // a land that is also a Swamp taps for {B}
    for (const cd of x.L.cond) {
      if (cd.basicOrFresh) {
        if (x.enteredTurn === turn || bf.some((y) => y.isBasic)) m |= cd.mask;
      } else if (cd.fresh) {
        if (x.enteredTurn === turn) m |= cd.mask; // Mirrex
      } else if (cd.mirror) { // Reflecting Pool
        for (const y of bf) if (y !== x && !y.L.cond.some((c) => c.mirror)) m |= srcMask(y, ANY_KIND) & cd.mask;
      } else if (cd.untap) { // Arbor Elf
        for (const y of bf) if (cd.untap < 0 || (y.types | grant) & cd.untap) m |= srcMask(y, ANY_KIND);
      } else if (cd.yard) {
        if (yard > 0) m |= cd.mask;
      } else if (cd.tapOne) {
        // One helper each: with two Drums, the second needs a second creature.
        let before = 0;
        for (const y of bf) { if (y === x) break; if (tapsOne(y)) before++; }
        if (!x.isLand) for (const y of perms) { if (y === x) break; if (tapsOne(y)) before++; }
        if (helpers(cd.tapOne) > before) m |= cd.mask;
      } else if (cd.artifacts) {
        if (artifactCount() >= cd.artifacts) m |= cd.mask;
      } else if (cd.perm) {
        if (perms.some((p) => cd.perm.some((w) => p.typeLine.includes(w)))) m |= cd.mask; // Gaea's Cradle, Mox Amber
      } else if (cd.source) {
        // Filter lands (Fetid Heath) turn one mana of their colors into two, so another source
        // of those colors must be out.
        const feeds = (y) => {
          if (y === x || !y.isSource || y.etbTapped || (!y.isLand && turn < y.readyTurn)) return false;
          let c = y.mask | (y.isLand ? grant : 0);
          for (const r of y.L.restricted) if (r.kind === null) c |= r.mask;
          for (const o of y.L.cond) if (!o.source && !o.mirror) c |= o.mask;
          return !!(c & cd.source);
        };
        if (bf.some(feeds) || perms.some(feeds)) m |= cd.mask;
      } else {
        for (const y of bf) if ((y.types | grant) & cd.types) { m |= cd.mask; break; }
      }
    }
    for (const r of x.L.restricted) {
      if (freeOnly && r.life) continue;
      if (fits(r, kind)) m |= r.mask;
    }
    return m;
  }

  const ready = (x) => x.isLand ? true : turn >= x.readyTurn;
  // Every color `x` can make for any spell, its extra mana included (Gruul Turf's {G}).
  const allColors = (x) => { let m = srcMask(x, ANY_KIND); for (const e of extraMana(x)) m |= e; return m; };

  // Mana after the first that one tap of `x` makes (Sol Ring, Simic Growth Chamber).
  // Eldrazi Temple makes more for some kinds of spells, unless it was tapped for another.
  function extraMana(x, kind = ABILITY, ignoreTapped = true) {
    if (x.L.minLands > bf.length) return NONE;
    let extra = x.L.extra || NONE;
    if (kindBits.size && (ignoreTapped || !x.tapped || x.usedExtra)) for (const r of x.L.restricted) if (r.extra && r.extra.length > extra.length && r.kind !== null && fits(r, kind)) extra = r.extra;
    return extra;
  }

  // Untapped sources for a spell of `kind`, one entry per mana (slots: 0 for a source's
  // first mana, j + 1 for its extra mana j). includeTapped ignores mana already spent this
  // turn (used for the "could you cast it" check, which only cares about what's in play).
  function sourcesFor(kind, includeTapped) {
    const masks = [], refs = [], penalty = [], slots = [];
    const add = (x) => {
      if (!ready(x) || (x.etbTapped && !ahead)) return;
      const m = srcMask(x, kind, false);
      if (m && (includeTapped || !x.tapped)) {
        masks.push(m); refs.push(x); slots.push(0);
        // Avoid paying life, and keep Treasures for when nothing else will do.
        penalty.push(x.isTreasure ? 2 : x.L.tapLife || x.L.restricted.some((r) => r.life) ? 1 : 0);
      }
      const extra = extraMana(x, kind, includeTapped);
      for (let j = 0; j < extra.length; j++) {
        if (!includeTapped && (x.usedExtra & (1 << j))) continue;
        masks.push(extra[j]); refs.push(x); slots.push(j + 1); penalty.push(0);
      }
    };
    for (const x of bf) add(x);
    for (const x of perms) if (x.isSource) add(x);
    return { masks, refs, penalty, slots };
  }

  // sourcesFor().masks alone, for the checks that only ask what could be paid.
  function masksFor(kind, includeTapped) {
    const masks = [];
    const from = (list, isLand) => {
      for (let n = 0; n < list.length; n++) {
        const x = list[n];
        if ((!isLand && !x.isSource) || !ready(x) || (x.etbTapped && !ahead)) continue;
        if (includeTapped || !x.tapped) { const m = srcMask(x, kind, false); if (m) masks.push(m); }
        const extra = extraMana(x, kind, includeTapped);
        for (let j = 0; j < extra.length; j++) if (includeTapped || !(x.usedExtra & (1 << j))) masks.push(extra[j]);
      }
    };
    from(bf, true);
    from(perms, false);
    return masks;
  }

  const isType = (typeLine, words) => words.some((w) => hasType(typeLine, w));
  // Whether the "behold a X" / "sacrifice an X" alternative to the extra mana is available.
  function canSkipExtra(ex, d, skipPos) {
    if (!ex.unlessType) return false;
    const words = [].concat(ex.unlessType);
    if (perms.some((p) => isType(p.typeLine, words))) return true;
    return !!ex.fromHand && hand.some((ci, i) => i !== skipPos && defs[ci] !== d && isType((defs[ci].spell?.typeLine || '').toLowerCase(), words));
  }

  function effectiveCost(d, skipPos) {
    const sp = d.spell;
    const ex = sp.extraCost;
    let cost = sp.cost;
    if (ex && !canSkipExtra(ex, d, skipPos)) {
      cost = { ...cost, generic: cost.generic + ex.generic, pips: ex.pips?.length ? [...cost.pips, ...ex.pips] : cost.pips };
    }
    // Domain: cheaper for each basic land type among our lands.
    if (sp.domain && cost.generic) {
      let types = 0;
      for (const x of bf) types |= x.types | grant;
      const cut = Math.min(cost.generic, sp.domain * popcount(types & ANY_COLOR));
      if (cut) cost = { ...cost, generic: cost.generic - cut };
    }
    if (!combo && cost.x) cost = { ...cost, generic: cost.generic + cost.x }; // X is at least 1
    return reduced(cost, sp);
  }

  // Medallions and friends in play: less generic mana.
  function reduced(cost, sp) {
    let cut = 0;
    if (cost.generic) for (const r of reducers) if (fitsKind(r.kind, sp)) cut += r.amount;
    return cut ? { ...cost, generic: Math.max(0, cost.generic - cut) } : cost;
  }

  const manaNeeded = (c) => c.generic + c.pips.length + c.twobrid.length;

  function makeTreasures(n) {
    for (let k = 0; k < n; k++) {
      perms.push({ typeLine: 'artifact — treasure', L: TREASURE, mask: ANY_COLOR, types: 0, isBasic: false, isLand: false, isSource: true, isTreasure: true, tapped: false, usedExtra: 0, etbTapped: false, enteredTurn: turn, readyTurn: turn });
    }
  }

  function entersTapped(L) {
    if (untapAll) return false;
    switch (L.etb) {
      case 'untapped': case 'shock': return false;
      case 'fast': return bf.length > 2;
      case 'fastTwo': return bf.length > 1;
      case 'slow': return bf.length < 2;
      case 'basic': return bf.filter((x) => x.isBasic).length < (L.etbCount || 1); // battle lands need two
      case 'check': return !bf.some((x) => (x.types | grant) & L.etbTypes);
      case 'typeCount': return bf.filter((x) => (x.types | grant) & L.etbTypes).length < L.etbCount;
      case 'reveal': return !hand.some((ci, i) => i !== gone && defs[ci].land && (defs[ci].land.types & L.etbTypes));
      case 'multiplayer': return !fmt.multiplayer;
      case 'opponentLands': return !fmt.multiplayer || turn < 4;
      case 'earlyTurns': return turn > 3;
      case 'lowLife': return turn < 5;
      case 'controlPerm': return !perms.some((p) => L.etbPerm.split(' ').every((w) => p.typeLine.includes(w)));
      case 'behold': return !controls(L.etbPerm);
      default: return true;
    }
  }

  function drawCards(n) {
    if (n > 0) topSet = false;
    for (let k = 0; k < n && lib.length; k++) hand.push(lib.pop());
  }

  function bottom(ci) { lib.unshift(ci); }

  // Keep a card on top when it's what we need: lands while short, spells otherwise.
  function select(n) {
    const seen = [];
    for (let k = 0; k < n && lib.length; k++) seen.push(lib.pop());
    const keep = [];
    if (combo) {
      for (const ci of seen) if (worth(ci) >= KEEP) keep.push(ci); else bottom(ci);
      keep.sort((a, b) => worth(a) - worth(b));
      lib.push(...keep);
      return;
    }
    let extra = 0;
    for (const ci of seen) {
      if (isLandIdx(ci)) {
        if (needLand(extra)) { keep.push(ci); extra++; } else bottom(ci);
      } else if (!needLand(extra) || keep.length) keep.push(ci);
      else bottom(ci);
    }
    for (let k = keep.length - 1; k >= 0; k--) lib.push(keep[k]);
  }

  function dig(n, take, filter, toPlay, maxMv) {
    const seen = [];
    for (let k = 0; k < n && lib.length; k++) seen.push(lib.pop());
    const ok = (ci) => {
      if (maxMv != null && !(defs[ci].spell?.cmc <= maxMv)) return false;
      if (toPlay && (landish[ci] || !defs[ci].spell?.isPermanent)) return false;
      if (!filter) return true;
      const d = defs[ci];
      if (landish[ci] && filter.includes('land')) return true;
      if ((landish[ci] || d.spell?.isPermanent) && filter.includes('permanent')) return true;
      if (d.spell && d.spell.isCreature && filter.includes('creature')) return true;
      if (d.spell && !d.spell.isCreature && filter.includes('noncreature')) return true;
      if ((landish[ci] || d.spell?.colorless) && filter.includes('colorless')) return true;
      const typeLine = (d.spell?.typeLine || '').toLowerCase();
      return filter.some((f) => f.startsWith('type:') && hasType(typeLine, f.slice(5)));
    };
    for (let t = 0; t < take; t++) {
      const wantLand = needLand();
      let pick = -1;
      for (let k = 0; k < seen.length; k++) {
        if (!ok(seen[k])) continue;
        if (combo) { if (pick < 0 || worth(seen[k]) > worth(seen[pick])) pick = k; continue; }
        if (pick < 0 || (isLandIdx(seen[k]) === wantLand && isLandIdx(seen[pick]) !== wantLand)) pick = k;
      }
      if (pick < 0) break;
      const ci = seen.splice(pick, 1)[0];
      if (toPlay) { enterPermanent(defs[ci].spell, defs[ci]); refreshStatics(); } else hand.push(ci);
      if (combo) makePlan();
    }
    for (const ci of seen) bottom(ci);
  }

  // Ponder: look at the top n and put the best on top, or shuffle when none of them helps.
  function arrange(n, mayShuffle) {
    const seen = [];
    for (let k = 0; k < n && lib.length; k++) seen.push(lib.pop());
    seen.sort((a, b) => worth(a) - worth(b));
    const best = seen.length ? worth(seen[seen.length - 1]) : 0;
    lib.push(...seen);
    if (mayShuffle && best < KEEP && !topSet) shuffle(lib, rng);
  }

  // Abundant Harvest: the next land, or the next nonland.
  function revealUntil() {
    const land = needLand();
    const seen = [];
    while (lib.length) {
      const ci = lib.pop();
      if (!!defs[ci].land === land) { hand.push(ci); break; }
      seen.push(ci);
    }
    for (const ci of seen) bottom(ci);
  }

  // Position in hand of the card we'd miss least.
  function leastWorth() {
    let pick = -1, low = Infinity;
    for (let i = 0; i < hand.length; i++) { const v = worth(hand[i], true); if (v < low) { low = v; pick = i; } }
    return pick;
  }

  // Brainstorm: the cards we want least go back on top, the best of them first.
  function putBack(n) {
    const back = [];
    for (let k = 0; k < n && hand.length; k++) back.push(hand.splice(leastWorth(), 1)[0]);
    lib.push(...back);
  }

  function discard(n) {
    for (let k = 0; k < n && hand.length; k++) {
      if (combo) { hand.splice(leastWorth(), 1); continue; }
      let pick = -1;
      const tooMany = !needLand();
      for (let i = 0; i < hand.length; i++) {
        const ci = hand[i];
        if (tooMany && defs[ci].land) { pick = i; break; }
        if (!defs[ci].land && (pick < 0 || defs[ci].spell.cmc > defs[hand[pick]].spell.cmc)) pick = i;
      }
      if (pick < 0) pick = 0;
      hand.splice(pick, 1);
    }
  }

  // Discard up to n cards we don't want (spare lands when we have enough, spells we can't
  // cast soon when we're short), then draw that many.
  function rummage(n) {
    let k = 0;
    for (; k < n; k++) {
      let pick = -1;
      if (combo) { pick = leastWorth(); if (pick >= 0 && worth(hand[pick], true) >= KEEP) pick = -1; }
      else if (!needLand()) pick = hand.findIndex((ci) => defs[ci].land);
      else {
        const reach = bf.length + landsInHand() + 1;
        for (let i = 0; i < hand.length; i++) {
          const sp = defs[hand[i]].spell;
          if (sp && !landish[hand[i]] && sp.cmc > reach && (pick < 0 || sp.cmc > defs[hand[pick]].spell.cmc)) pick = i;
        }
      }
      if (pick < 0) break;
      hand.splice(pick, 1);
    }
    drawCards(k);
  }

  function discardRandom(n) {
    for (let k = 0; k < n && hand.length; k++) hand.splice(Math.floor(rng() * hand.length), 1);
  }

  function resolve(e) {
    st.drawSpellsCast++;
    if (e.selectFirst) { if (e.scry) select(e.scry); if (e.surveil) select(e.surveil); }
    const look = e.lookPerLand ? bf.length : e.look;
    if (e.discardFirst) discard(e.discard);
    if (look) dig(look, e.take, e.takeFilter, e.toPlay, e.takeMaxMv);
    if (e.arrange) arrange(e.arrange, e.mayShuffle);
    if (e.reveal) revealUntil();
    if (e.delayedDraw) pendingDraw += e.delayedDraw;
    if (e.rummage) rummage(e.rummage);
    // Cards we may play only this turn (or until the end of next turn) go to hand and are
    // removed again when that runs out.
    for (let k = 0; k < (e.impulse || 0) && lib.length; k++) { const ci = lib.pop(); hand.push(ci); (e.impulseNext ? expiringNext : expiring).push(ci); }
    drawCards(e.draw);
    if (combo) makePlan();
    if (e.putBack) putBack(e.putBack);
    let discarded = e.discard;
    // "Discard two cards unless you discard a creature card": pitch the priciest creature.
    const creature = e.discardOrCreature ? hand.reduce((b, ci, i) => (defs[ci].spell?.isCreature && !landish[ci] && (b < 0 || defs[ci].spell.cmc > defs[hand[b]].spell.cmc) ? i : b), -1) : -1;
    if (creature >= 0) { hand.splice(creature, 1); discarded = 1; } else if (e.discard && !e.discardFirst) discard(e.discard);
    st.extraCards += e.draw + e.delayedDraw + (e.reveal ? 1 : 0) + (look ? e.take : 0) - e.putBack - discarded - (e.delayedDiscard || 0);
    if (e.delayedDiscard) pendingDiscard += e.delayedDiscard;
    if (!e.selectFirst) { if (e.scry) select(e.scry); if (e.surveil) select(e.surveil); }
  }

  // Library positions of the lands a fetch (or a ramp spell) can find, one per different
  // card (latest copy).
  function fetchTargets(f) {
    const out = [], seen = new Set();
    for (let k = lib.length - 1; k >= 0; k--) {
      const ci = lib[k];
      const L = defs[ci].land;
      const anyBasic = f.basicOnly && f.types === ANY_COLOR; // "a basic land card" finds Wastes too
      if (!L || seen.has(ci) || (f.basicOnly && !L.isBasic && !(f.orType && hasType((L.typeLine || '').toLowerCase(), f.orType))) || (!f.anyLand && !anyBasic && !(L.types & f.types))) continue;
      seen.add(ci);
      out.push(k);
    }
    return out;
  }

  // The cheaper cost a card in hand can be played for (warp, evoke, ...), or null.
  const altCostOf = (d) => (d.spell.altCost && !combo ? reduced(d.spell.altCost.cost, d.spell) : null);

  // Biggest mana value in hand castable with `extra` (a would-be new land) in play.
  function maxCastable(extra, skipPos, nextTurn = false) {
    if (extra) bf.push(extra);
    let best = 0;
    if (combo && !nextTurn && canWin()) { if (extra) bf.pop(); return 50; }
    const cache = {};
    // The commander counts too: a land that lets it come down beats a tapped one.
    const pool = command.length ? hand.concat(command) : hand;
    for (let i = 0; i < pool.length; i++) {
      if (i === skipPos) continue;
      const d = defs[pool[i]];
      if (!d.spell || (combo && !helps[pool[i]])) continue;
      const alt = i < hand.length ? altCostOf(d) : null;
      if ((d.spell.noCost || d.spell.cmc <= best) && !(alt && d.spell.curveTurn > best)) continue;
      const kind = payKind[pool[i]];
      const masks = cache[kind] || (cache[kind] = masksFor(kind, nextTurn));
      if (!d.spell.noCost && d.spell.cmc > best) {
        const cost = effectiveCost(d, skipPos);
        if (canPay(masks, cost)) { best = d.spell.cmc; continue; }
      }
      if (alt && d.spell.curveTurn > best && canPay(masks, alt)) best = d.spell.curveTurn;
    }
    if (extra) bf.pop();
    return best;
  }

  // Biggest mana value in hand that next turn's mana could pay for in the right colors.
  function nextTurnCap() {
    let mana = 2; // this turn's land and the next one
    for (const x of bf) mana += 1 + extraMana(x, ANY_KIND).length;
    for (const x of perms) if (x.isSource) mana += 1 + extraMana(x, ANY_KIND).length;
    let cap = 0;
    for (const ci of command.length ? hand.concat(command) : hand) {
      const sp = defs[ci].spell;
      if (!sp || (combo && !helps[ci])) continue;
      if (!sp.noCost && sp.cmc > cap && (sp.domain || manaNeeded(sp.cost) <= mana)) cap = sp.cmc;
      else if (sp.altCost && !combo && sp.curveTurn > cap && sp.curveTurn <= mana) cap = sp.curveTurn;
    }
    // A spell that costs less than its mana value (Leyline Binding) counts as the mana we have.
    return Math.min(cap, mana);
  }

  // Biggest mana value in hand castable next turn if `probe` is played now and the best land
  // left follows it: one from hand, or one that a fetch in hand can find. `foundK` is the
  // library position `probe` would be fetched from (-1: it comes from hand). Stops looking
  // once it reaches `cap`, the most that any land could do.
  function castableNextTurn(probe, skipPos, foundK, cap) {
    bf.push(probe);
    turn++;
    ahead = true;
    gone = skipPos;
    const tried = new Set();
    let best = maxCastable(null, skipPos, true);
    const follow = (ci) => {
      const L = defs[ci].land;
      if (best >= cap || !L || L.fetch || tried.has(ci)) return;
      tried.add(ci);
      if (entersTapped(L)) return;
      for (const c of L.choices || [0]) best = Math.max(best, maxCastable(makeLandSource(L, L.mask | c, false, L.isBasic), skipPos, true));
    };
    const fetches = [];
    for (let i = 0; i < hand.length && best < cap; i++) {
      if (i === skipPos) continue;
      const L = defs[hand[i]].land;
      if (L?.fetch && !L.fetch.tapped && !fetches.includes(L.fetch)) fetches.push(L.fetch);
      follow(hand[i]);
    }
    const found = foundK >= 0 ? lib.splice(foundK, 1)[0] : -1; // it can't be found twice
    for (const f of fetches) if (best < cap) for (const k of fetchTargets(f)) follow(lib[k]);
    if (found >= 0) lib.splice(foundK, 0, found);
    ahead = false;
    gone = -1;
    turn--;
    bf.pop();
    return Math.min(best, cap);
  }

  const landColorsOf = (L) => { let m = 0; for (const c of L.cond) if (!c.mirror) m |= c.mask; for (const r of L.restricted) if (r.kind === null) m |= r.mask; return m; };

  function makeLandSource(L, mask, tapped, isBasic, ci) {
    return { L, mask, types: L.choiceSetsType ? mask : L.types, isBasic, isLand: true, tapped, usedExtra: 0, etbTapped: tapped, enteredTurn: turn, readyTurn: 0, isSource: true, ci };
  }

  function placeLand(L, mask, tapped, ci) {
    const src = makeLandSource(L, mask, tapped, L.isBasic, ci);
    bf.push(src);
    landEnters(src);
    refreshStatics();
    return src;
  }

  // What a land does as it enters: look at the top of the library, give up other lands,
  // add mana for this turn.
  // Mana that lasts until the end of the turn (spent last, like a Treasure).
  function addFleetingMana(mask) {
    perms.push({ typeLine: '', L: { mask, cond: [], restricted: [], extra: NONE }, mask, types: 0, isBasic: false, isLand: false, isSource: true, isTreasure: true, fleeting: true, tapped: false, usedExtra: 0, etbTapped: false, enteredTurn: turn, readyTurn: turn });
  }

  // A land about to leave is tapped for its mana first, in response to the trigger. The
  // mana can go to any spell, so only colors that cost no life and have no spell
  // restriction count.
  function leaveBattlefield(i) {
    const y = bf[i];
    if (!y.etbTapped) {
      const free = y.tapped ? 0 : srcMask({ ...y, L: { ...y.L, restricted: y.L.restricted.filter((r) => r.kind === null && !r.life) } }, ABILITY);
      if (free) addFleetingMana(free);
      const extra = extraMana(y);
      for (let j = 0; j < extra.length; j++) if (!(y.usedExtra & (1 << j))) addFleetingMana(extra[j]);
    }
    bf.splice(i, 1);
    return y;
  }

  function landEnters(src) {
    const L = src.L;
    if (L.surveil && !(L.surveilIfUntapped && src.etbTapped)) select(L.surveil);
    if (L.scry) select(L.scry);
    if (L.etbMana) addFleetingMana(L.etbMana);
    if (L.exiles) { const i = bigColorless(L.imprint); if (i >= 0) hand.splice(i, 1); }
    // Lotus Field: sacrifice lands, already-used ones first, then the ones making the fewest
    // colors. With too few other lands it goes too (older wording: only untapped lands count).
    for (let n = 0; n < (L.sacrifice || 0); n++) {
      let pick = -1, worst = Infinity;
      for (let i = 0; i < bf.length; i++) {
        const y = bf[i];
        const used = y.tapped || y.usedExtra || y.etbTapped;
        if (y === src || (used && L.sacrificeUntapped)) continue;
        const v = (used ? 0 : 10) + popcount(allColors(y));
        if (v < worst) { worst = v; pick = i; }
      }
      if (pick < 0) {
        if (!L.sacrificeUntapped && bf.includes(src)) leaveBattlefield(bf.indexOf(src));
        break;
      }
      leaveBattlefield(pick);
    }
    // Bounce lands: return the land that loses least (one already used this turn, then the
    // plainest), or the bounce land itself when it is alone.
    if (L.bounce) {
      let pick = bf.indexOf(src), worst = Infinity;
      for (let i = 0; i < bf.length; i++) {
        const y = bf[i];
        if (y === src) continue;
        const v = (y.tapped || y.usedExtra ? 0 : 10) + popcount(allColors(y)) + (y.L.bounce ? 5 : 0);
        if (v < worst) { worst = v; pick = i; }
      }
      const y = leaveBattlefield(pick);
      if (y.ci !== undefined) hand.push(y.ci);
    }
  }

  // Ugin's Labyrinth: position in hand of the colorless card to exile, or -1.
  function bigColorless(minMv) {
    let pick = -1;
    for (let i = 0; i < hand.length; i++) {
      const sp = defs[hand[i]].spell;
      if (sp?.colorless && sp.cmc >= minMv && !(combo && isPiece[hand[i]]) && (pick < 0 || sp.cmc > defs[hand[pick]].spell.cmc)) pick = i;
    }
    return pick;
  }
  const imprinted = new Map(); // a land -> the same land with a card exiled
  const withImprint = (L) => {
    if (!L.imprint || bigColorless(L.imprint) < 0) return L;
    if (!imprinted.has(L)) imprinted.set(L, { ...L, extra: [COLOR_BITS.C], exiles: true });
    return imprinted.get(L);
  };

  // Plays the best land from hand. fromEffect: put onto the battlefield by a spell
  // ({ tapped }), which doesn't use the land drop and can't use a spell//land card's back.
  function chooseAndPlayLand(fromEffect = null) {
    const forced = fromEffect && fromEffect.tapped && !untapAll;
    let totalMask = 0;
    const have = { W: 0, U: 0, B: 0, R: 0, G: 0 };
    let untapped = 0;
    for (const x of bf) {
      const m = allColors(x);
      totalMask |= m;
      for (const c of COLOR_ORDER) if (m & COLOR_BITS[c]) have[c]++;
      if (!x.tapped && !x.usedExtra && !x.etbTapped) untapped++;
    }
    const demandTotal = COLOR_ORDER.reduce((a, c) => a + demand[c], 0) || 1;
    let best = null;
    const plays = [], seen = new Set();
    for (let pos = 0; pos < hand.length; pos++) {
      if (seen.has(hand[pos])) continue; // another copy of the same land
      seen.add(hand[pos]);
      const d = defs[hand[pos]];
      const options = [];
      if (d.land) options.push({ L: withImprint(d.land), mdfc: false });
      if (d.mdfcLand && !fromEffect && !(combo && worth(hand[pos], true) >= 90)) options.push({ L: d.mdfcLand, mdfc: true });
      for (const { L, mdfc } of options) {
        if (topSet && L.fetch) continue; // it would shuffle the tutored card away
        if (L.legendary && bf.some((y) => y.L === L)) continue; // a second copy would just die
        // Lotus Field with too few other lands would sacrifice itself for nothing.
        if (L.sacrifice && !L.sacrificeUntapped && bf.length < L.sacrifice && !untapAll) continue;
        // A fetch is judged by each different land it can find. A fetch that can put its land in
        // untapped (not Evolving Wilds or Fabled Passage) skips a land also in hand: playing that
        // copy keeps the fetch.
        const finds = L.fetch ? fetchTargets(L.fetch).filter((k) => L.fetch.tapped || !hand.includes(lib[k])) : [-1];
        for (const k of finds) {
          const target = k >= 0 ? defs[lib[k]].land : null;
          const enters = target || L;
          let tapped, masks;
          if (target && L.fetch.tapped) {
            tapped = !untapAll && !((L.fetch.untapAt && bf.length + 1 >= L.fetch.untapAt) || (L.fetch.untapIfBehold && controls(L.fetch.untapIfBehold)));
            masks = [target.mask];
          } else {
            tapped = entersTapped(enters);
            masks = (enters.choices || [0]).map((c) => enters.mask | c);
          }
          // Shock-style lands: try both entering tapped for free and paying life.
          const shock = enters.etb === 'shock' && !(target && L.fetch.tapped) && !untapAll && !forced;
          const tapOptions = forced ? [true] : shock ? [true, false] : [tapped];
          // Urborg and friends count as in play while we look at what it would do.
          const before = grant;
          grant |= enters.grantTypes || 0;
          for (const m of masks) for (tapped of tapOptions) {
            const probe = makeLandSource(enters, m, tapped, enters.isBasic);
            // Crumbling Vestige's mana as it enters counts this turn, even though it enters tapped.
            if (enters.etbMana) addFleetingMana(enters.etbMana);
            const castNow = maxCastable(tapped ? null : probe, pos);
            if (enters.etbMana) perms.pop();
            const full = allColors(probe);
            let gain = 0, need = 0;
            for (const c of COLOR_ORDER) {
              if (!(full & COLOR_BITS[c])) continue;
              if (!(totalMask & COLOR_BITS[c]) && demand[c] > 0) gain++;
              need += demand[c] / demandTotal / (1 + have[c]);
            }
            let score = castNow * 100 + gain * 20 + (tapped ? 5 : 0) - (mdfc ? 60 : 0);
            if ((enters.etb === 'fast' || enters.etb === 'fastTwo' || enters.etb === 'earlyTurns' || enters.etb === 'reveal') && !tapped) score += 3; // while they still can
            if ((enters.etb === 'slow' || enters.etb === 'opponentLands' && fmt.multiplayer) && tapped) score -= 3;
            if (enters.isBasic) score += 1; // keeps duals that care about basics happy later
            if (shock && !tapped) score -= 8;
            // When a tapped land costs nothing this turn, play one that looks at the top of the
            // library, then one that always enters tapped, and keep a shockland or a fetch that
            // can make untapped mana for a later turn.
            score += 3 * ((enters.surveilIfUntapped && tapped ? 0 : enters.surveil || 0) + (enters.scry || 0));
            if (tapped && enters.etb === 'tapped' && !enters.bounce) score += 2;
            if (L.fetch && tapped && !L.fetch.tapped) score -= 3;
            if (target) score += 2 * need; // which land to fetch: the colors we have least of
            if (enters.bounce) score -= bf.length ? 5 : 200;
            if (enters.sacrifice) {
              const others = enters.sacrificeUntapped ? untapped : bf.length;
              score -= 30 * Math.min(enters.sacrifice, others) + (!enters.sacrificeUntapped && others < enters.sacrifice ? 200 : 0);
            }
            if (combo && isPiece[hand[pos]] && plan.held.has(hand[pos])) score += 150; // a land that is part of the combo
            plays.push({ score, castNow, probe, granted: grant, pos, L, mdfc, mask: m, tapped, k, shock });
          }
          grant = before;
        }
      }
    }
    if (!plays.length) return false;
    // Among the lands that cast as much this turn, prefer one that leaves a spell castable
    // next turn: with Territorial Kavu ({R}{G}) in hand, fetch red or green first, not Watery
    // Grave.
    const now = Math.max(...plays.map((p) => p.score));
    const cap = plays.length > 1 ? nextTurnCap() : 0;
    for (const p of plays) {
      if (cap && p.score > now - AHEAD * cap) {
        const before = grant;
        grant = p.granted;
        p.score += AHEAD * castableNextTurn(p.probe, p.pos, p.k, cap);
        grant = before;
      }
      if (!best || p.score > best.score) best = p;
    }
    const played = hand[best.pos];
    hand.splice(best.pos, 1);
    if (best.mdfc) st.mdfcAsLand++;
    let ci = played, L = best.L;
    if (best.k >= 0) {
      ci = lib[best.k];
      lib.splice(best.k, 1);
      shuffle(lib, rng);
      yard++;
      st.life += best.L.fetch.life;
      L = defs[ci].land;
    }
    if (best.shock && !best.tapped) st.life += L.shockLife;
    const src = placeLand(L, best.mask, best.tapped, ci);
    // City of Traitors: playing another land sacrifices it (tapped for mana first).
    if (!fromEffect) for (let i = bf.length - 1; i >= 0; i--) if (bf[i] !== src && bf[i].L.leavesOnLand) leaveBattlefield(i);
    return true;
  }

  // How much a land from the library would help: new colors, colors we have least of.
  // Bounce and sacrifice lands come last.
  function landValue(L) {
    let total = 0;
    const have = { W: 0, U: 0, B: 0, R: 0, G: 0 };
    for (const x of bf) {
      const m = allColors(x);
      total |= m;
      for (const c of COLOR_ORDER) if (m & COLOR_BITS[c]) have[c]++;
    }
    const m = L.mask | grant | landColorsOf(L) | (L.extra || NONE).reduce((a, e) => a | e, 0);
    let v = 0;
    for (const c of COLOR_ORDER) {
      if (!(m & COLOR_BITS[c]) || !demand[c]) continue;
      v += (total & COLOR_BITS[c] ? 0 : 20) + 10 * demand[c] / (1 + have[c]) / (COLOR_ORDER.reduce((a, k) => a + demand[k], 0) || 1);
    }
    if (L.extra && L.extra.length) v += 5 * L.extra.length;
    if (L.isBasic) v += 1;
    if (L.bounce || L.sacrifice || L.fetch) v -= 30;
    return v;
  }

  // Ramp spells: lands from the library onto the battlefield, then into hand.
  function rampLands(r) {
    let moved = false;
    for (let n = 0; n < r.count + r.toHand; n++) {
      const ks = fetchTargets(r);
      if (!ks.length) break;
      let best = ks[0], bestV = -Infinity;
      for (const k of ks) { const v = landValue(defs[lib[k]].land); if (v > bestV) { bestV = v; best = k; } }
      const ci = lib[best];
      lib.splice(best, 1);
      moved = true;
      const L = defs[ci].land;
      if (n < r.count) placeLand(L, L.mask | (L.choices ? L.choices[0] : 0), !untapAll && (r.tapped || L.etb === 'shock' || entersTapped(L)), ci);
      else hand.push(ci);
    }
    if (moved) shuffle(lib, rng);
  }

  // Life paid when `x` made mana for pip `pip` using a life-costing ability.
  function lifeFor(x, pip, kind) {
    if (srcMask(x, kind, true) & pip) return 0;
    let cheapest = Infinity;
    for (const r of x.L.restricted) if (r.life && (r.mask & pip) && fits(r, kind)) cheapest = Math.min(cheapest, r.life);
    return cheapest === Infinity ? 0 : cheapest;
  }

  // Taps the sources `pay` picked from `srcs` for mana spent on `kind`.
  function tapFor(pay, srcs, kind) {
    pay.forEach((k, n) => {
      const x = srcs.refs[k];
      const slot = srcs.slots[k];
      // City of Brass, Ancient Tomb: life on every tap, whatever the mana pays for.
      if (x.L.tapLife && !x.tapped && !x.usedExtra) st.life += x.L.tapLife;
      if (slot) { x.usedExtra |= 1 << (slot - 1); return; }
      x.tapped = true;
      if (yard && x.L.cond.some((c) => c.yard)) yard--;
      if (!x.L.tapLife && n < pay.pipFor.length) st.life += lifeFor(x, pay.pipFor[n], kind);
    });
  }

  // Casts the best spell we can pay for from hand or the command zone. Positions past the
  // end of the hand are command-zone cards.
  function castOne(onlyDraw) {
    const cache = {};
    const pool = command.length ? hand.concat(command) : hand;
    let pick = -1, pickScore = -Infinity, pay = null, pickSrc = null, fromGrave = false, byAlt = false;
    for (let i = 0; i < pool.length; i++) {
      const d = defs[pool[i]];
      if (!d.spell) continue;
      const alt = i < hand.length && usefulAlt(d.spell) ? altCostOf(d) : null;
      if (d.spell.noCost && !alt) continue;
      if (onlyDraw && !d.spell.effect) continue;
      if (d.spell.effect?.discardIsCost && hand.length - 1 < d.spell.effect.discard) continue;
      if (d.spell.legendary && perms.some((p) => p.def === d)) continue; // the legend rule
      if (d.spell.discardLand && !hand.some((ci) => defs[ci].land)) continue; // Mox Diamond
      if (d.spell.imprint && imprintable() < 0) continue; // Chrome Mox
      if (d.spell.sacCost && fodder(d.spell.sacCost) < 0) continue; // Village Rites
      const kind = payKind[pool[i]];
      const srcs = cache[kind] || (cache[kind] = sourcesFor(kind, false));
      let score = onlyDraw ? -d.spell.cmc : d.spell.cmc * 10 + (d.spell.effect ? 0 : 1) + (d.spell.mana ? 5 : 0);
      // Spells that soak up spare mana wait until everything else that fits is cast: Offspring
      // first (it costs a set amount), then X spells, which take all the mana that is left.
      const soak = sinks && !onlyDraw && !!(d.spell.offspring || d.spell.xSink);
      if (soak) score = d.spell.xSink ? -200 : -100;
      // Played for its cheaper cost only when nothing that costs as much can be cast.
      if (alt) {
        const altScore = onlyDraw ? -d.spell.curveTurn : d.spell.curveTurn * 10 - 1;
        const p = altScore > pickScore && manaNeeded(alt) <= srcs.masks.length ? payCost(srcs.masks, alt, srcs.penalty) : null;
        if (p) { pick = i; pickScore = altScore; pay = p; pickSrc = srcs; byAlt = true; }
        if (d.spell.noCost) continue;
        if (onlyDraw && p) continue;
      }
      if (score <= pickScore) continue;
      let cost = effectiveCost(d, i < hand.length ? i : -1);
      if (manaNeeded(cost) > srcs.masks.length) continue;
      let p = null;
      if (soak && d.spell.xSink) cost = { ...cost, generic: cost.generic + srcs.masks.length - manaNeeded(cost) };
      else if (soak && manaNeeded(cost) + d.spell.offspring <= srcs.masks.length) p = payCost(srcs.masks, { ...cost, generic: cost.generic + d.spell.offspring }, srcs.penalty);
      if (!p) p = payCost(srcs.masks, cost, srcs.penalty);
      if (p) { pick = i; pickScore = score; pay = p; pickSrc = srcs; byAlt = false; }
    }
    // Flashback from the graveyard, after the spells in hand that cost the same.
    if (sinks && !onlyDraw) {
      for (let j = 0; j < grave.length; j++) {
        const d = defs[grave[j]];
        const cost = d.spell.flashback;
        const score = manaNeeded(cost) * 10 - 2;
        if (score <= pickScore) continue;
        const kind = payKind[grave[j]];
        const srcs = cache[kind] || (cache[kind] = sourcesFor(kind, false));
        if (manaNeeded(cost) > srcs.masks.length) continue;
        const p = payCost(srcs.masks, cost, srcs.penalty);
        if (p) { pick = j; pickScore = score; pay = p; pickSrc = srcs; fromGrave = true; byAlt = false; }
      }
    }
    if (pick < 0) return null;
    return castAt(pick, pay, pickSrc, fromGrave, null, byAlt);
  }

  // Evoking a creature that does nothing in a goldfish game (Shriekmaw) only loses the creature.
  const usefulAlt = (sp) => !!sp.altCost && (sp.altCost.kind !== 'evoke' || !!(sp.effect || sp.ramp || sp.find || sp.treasure));

  // The permanent we'd miss least with one of these types, to sacrifice: tokens, then
  // permanents that make no mana. -1 when there is none.
  function fodder(words) {
    const fit = perms.map((p, i) => [p, i]).filter(([p]) => !p.fleeting && !(p.isTreasure && p.tapped) && !(combo && p.def && isPiece[defs.indexOf(p.def)]) && isType(p.typeLine, words));
    const best = fit.find(([p]) => !p.def && !p.isTreasure) || fit.find(([p]) => p.isTreasure) || fit.find(([p]) => !p.isSource) || fit[0];
    return best ? best[1] : -1;
  }

  // Pays for and resolves the card at `pick` (in hand, then the command zone, or in the
  // graveyard). target: the card a tutor is cast for. byAlt: for its cheaper cost.
  function castAt(pick, pay, pickSrc, fromGrave = false, target = null, byAlt = false) {
    const fromHand = !fromGrave && pick < hand.length;
    const ci = fromGrave ? grave[pick] : fromHand ? hand[pick] : command[pick - hand.length];
    const d = defs[ci];
    const sp = d.spell;
    const sacrifice = sp.extraCost?.sacrifice && canSkipExtra(sp.extraCost, d, fromHand ? pick : -1);
    tapFor(pay, pickSrc, payKind[ci]);
    if (fromGrave) grave.splice(pick, 1); // exiled after its flashback
    else if (fromHand) hand.splice(pick, 1);
    else if (fmt.oneCommanderCast && d.commander) command = command.filter((c) => !defs[c].commander); // Duel Commander: one commander from the command zone per game
    else command.splice(pick - hand.length, 1);
    if (watched.includes(ci)) markCastable(ci); // with mana made earlier this turn, such as from a rock
    if (sp.discardLand) {
      // Mox Diamond: discard the land in hand we'd miss least.
      let worst = -1, low = Infinity;
      for (let i = 0; i < hand.length; i++) {
        const L = defs[hand[i]].land;
        if (!L) continue;
        const v = landValue(L);
        if (v < low) { low = v; worst = i; }
      }
      hand.splice(worst, 1);
      yard++;
    }
    if (sp.sacCost && !(combo && sp.find)) { const i = fodder(sp.sacCost); if (i >= 0) perms.splice(i, 1); }
    if (sacrifice) {
      // Sacrificed instead of paying the extra mana: give up a spare Treasure or a non-mana permanent first.
      const words = [].concat(sp.extraCost.unlessType);
      const fits = perms.map((p, i) => [p, i]).filter(([p]) => isType(p.typeLine, words) && !(p.isTreasure && p.tapped));
      const fit = fits.find(([p]) => p.isTreasure) || fits.find(([p]) => !p.isSource) || fits[0];
      if (fit) perms.splice(fit[1], 1);
    }
    perms = perms.filter((x) => !(x.isTreasure && x.tapped)); // spent Treasures are gone
    const alt = byAlt ? sp.altCost.kind : null;
    if (alt === 'suspend') { suspended.push({ ci, turn: turn + sp.altCost.delay }); return pay.length; }
    resolveCard(ci, { fromGrave, target, alt });
    // Mana spent: the mana value, or what was paid when that was more (extra costs, Offspring,
    // X) or the spell got cheaper (domain, flashback, Medallions, warp). null means nothing was
    // cast; free spells return 0.
    if (fromGrave || byAlt || reducers.length) return pay.length;
    return Math.max(sp.domain ? 0 : sp.cmc - (sp.phyrexian || 0), pay.length);
  }

  // What the card does once it is paid for.
  function resolveCard(ci, { fromGrave = false, target = null, alt = null } = {}) {
    const d = defs[ci], sp = d.spell;
    if (sp.isPermanent && alt !== 'evoke') {
      const perm = enterPermanent(sp, d);
      if (alt === 'warp') { perm.leaves = true; warped.push(ci); } // gone at end of turn, cast again later
      if (alt === 'impending') perm.typeLine = perm.typeLine.replace('creature', '');
      refreshStatics();
    }
    if (sp.etbMana) for (const m of sp.etbMana) addFleetingMana(m);
    if (sp.landToken) placeLand(sp.landToken, sp.landToken.mask, !untapAll && sp.landToken.etb === 'tapped');
    if (sp.manaToken) perms.push({ ...makeRock(sp.manaToken), typeLine: 'artifact — heartwood' });
    if (sp.empowers && !perms.some((p) => p.typeLine === JACE)) perms.push({ typeLine: JACE, isSource: false });
    if (sp.treasure) makeTreasures(sp.treasure.now);
    for (const t of sp.tokens || NONE) makeTokens(t, t.now);
    if (sp.extraLandNow) extraDrops += sp.extraLandNow;
    if (sp.untapsLands) untapLands(sp.untapsLands);
    if (sp.effect) resolve(sp.effect);
    if (sp.ramp) rampLands(sp.ramp);
    if (sp.find && !(sinks && sp.tutor)) search(sp.find, target);
    if (sp.landFromHand && landsInHand()) chooseAndPlayLand(sp.landFromHand);
    if (sinks) {
      for (let k = 0; k < (sp.mutagen || 0); k++) perms.push({ typeLine: 'artifact — mutagen', isSource: false, isMutagen: true });
      if (sp.tutor) tutor(sp.tutor);
      if (sp.flashback && !fromGrave && !sp.isPermanent) grave.push(ci);
    }
    refreshStatics();
  }

  // Frantic Search: untap the lands that make the most mana.
  function untapLands(n) {
    const spent = bf.filter((x) => x.tapped || x.usedExtra).sort((a, b) => extraMana(b).length - extraMana(a).length);
    for (const x of spent.slice(0, n)) { x.tapped = false; x.usedExtra = 0; x.etbTapped = false; }
  }

  // Zero-cost mana (Moxen, Lotus Petal) comes down before anything else. withCards: also the
  // ones that cost a card from hand (Mox Diamond, Chrome Mox), once this turn's land is played.
  function castFreeMana(withCards) {
    for (let i = 0; i < hand.length; i++) {
      const d = defs[hand[i]], sp = d.spell;
      if (!sp || sp.noCost || !sp.isPermanent || !(sp.mana || sp.imprint) || manaNeeded(effectiveCost(d, i)) > 0) continue;
      if (sp.legendary && perms.some((p) => p.def === d)) continue;
      if ((sp.discardLand || sp.imprint) && !withCards) continue;
      if (sp.discardLand && !hand.some((ci) => defs[ci].land)) continue;
      if (sp.imprint && imprintable() < 0) continue;
      castAt(i, Object.assign([], { pipFor: [] }), { refs: [], slots: [] });
      i = -1; // positions moved
    }
  }

  // Spare mana at the end of the turn goes into searching for lands (Myriad Landscape,
  // Wayfarer's Bauble, Lander tokens) and then into Clues. Treasures are kept for spells.
  function useSpareMana() {
    let used = 0;
    const payWith = (cost, self) => {
      const all = sourcesFor(ABILITY, false);
      const keep = all.refs.map((_, k) => k).filter((k) => all.refs[k] !== self && !(all.refs[k].isTreasure && !all.refs[k].fleeting));
      if (manaNeeded(cost) > keep.length) return false;
      const srcs = { masks: keep.map((k) => all.masks[k]), refs: keep.map((k) => all.refs[k]), penalty: keep.map((k) => all.penalty[k]), slots: keep.map((k) => all.slots[k]) };
      const p = payCost(srcs.masks, cost, srcs.penalty);
      if (!p) return false;
      tapFor(p, srcs, ABILITY);
      used += p.length;
      return true;
    };
    const finds = (ramp) => fetchTargets(ramp).length > 0 && (ramp.count > 0 || needLand());
    for (const x of bf.slice()) {
      const s = x.L.search;
      if (!s || x.tapped || x.etbTapped || x.usedExtra || !finds(s.ramp)) continue;
      // One land for one land is only worth it for a color we don't have.
      if (s.ramp.count < 2 && !fetchTargets(s.ramp).some((k) => landValue(defs[lib[k]].land) >= 20)) continue;
      if (!payWith(s.cost, x)) continue;
      bf.splice(bf.indexOf(x), 1);
      yard++;
      rampLands(s.ramp);
    }
    for (const x of perms.slice()) {
      const s = x.search;
      if (!s || (s.ramp && !finds(s.ramp)) || (s.tap && turn < (x.readyTurn ?? 0)) || !payWith(s.cost, x)) continue;
      perms.splice(perms.indexOf(x), 1);
      if (s.ramp) rampLands(s.ramp); else drawCards(s.draw);
    }
    if (used) refreshStatics();
    return used;
  }

  // "Search your library for up to N <types> cards with mana value M or less": the ones that
  // can use the most mana first (X spells, then Offspring), then mana creatures, different
  // cards before a second copy.
  function tutor(t) {
    const taken = [];
    for (let n = 0; n < t.count; n++) {
      let best = -1, bestV = -Infinity;
      for (let k = 0; k < lib.length; k++) {
        const ci = lib[k], s = defs[ci].spell;
        if (!s || landish[ci] || s.cmc > t.maxMv || !isType((s.typeLine || '').toLowerCase(), t.types)) continue;
        const v = (s.xSink ? 4 : s.offspring ? 3 : s.mana ? 2 : 0) - (taken.includes(ci) ? 5 : 0);
        if (v > bestV) { bestV = v; best = k; }
      }
      if (best < 0) break;
      taken.push(lib[best]);
      hand.push(lib[best]);
      lib.splice(best, 1);
    }
    if (taken.length) shuffle(lib, rng);
  }

  // Mana left at the end of the turn: lands with an ability that costs mana and their own tap
  // (Abandoned Air Temple's {3}{W} pump), then Mutagen tokens ("{1}, {T}, Sacrifice: put a
  // +1/+1 counter on target creature"). Returns the mana spent.
  const ONE = { generic: 1, pips: [], twobrid: [] };
  function useSinks() {
    let used = 0;
    for (const x of bf) {
      if (!x.L.sink || x.tapped || x.etbTapped || x.usedExtra) continue;
      const all = sourcesFor(ABILITY, false);
      const keep = all.refs.map((r, k) => k).filter((k) => all.refs[k] !== x);
      const srcs = { masks: keep.map((k) => all.masks[k]), refs: keep.map((k) => all.refs[k]), penalty: keep.map((k) => all.penalty[k]), slots: keep.map((k) => all.slots[k]) };
      if (manaNeeded(x.L.sink) > srcs.masks.length) continue;
      const p = payCost(srcs.masks, x.L.sink, srcs.penalty);
      if (!p) continue;
      tapFor(p, srcs, ABILITY);
      x.tapped = true;
      used += p.length;
    }
    for (let i = perms.length - 1; i >= 0; i--) {
      if (!perms[i].isMutagen) continue;
      const srcs = sourcesFor(ABILITY, false);
      const p = srcs.masks.length ? payCost(srcs.masks, ONE, srcs.penalty) : null;
      if (!p) break;
      tapFor(p, srcs, ABILITY);
      perms.splice(i, 1);
      used++;
    }
    if (used) { perms = perms.filter((x) => !(x.isTreasure && x.tapped)); refreshStatics(); }
    return used;
  }

  const makeTokens = (t, n) => { for (let k = 0; k < n; k++) perms.push({ typeLine: t.typeLine, isSource: false, search: t.use }); };

  function enterPermanent(sp, def) {
    const perm = { reduces: sp.reduces?.length ? sp.reduces : null, anyColorLands: sp.anyColorLands, creaturesTap: sp.creaturesTap, turnDraw: sp.turnDraw || 0, search: sp.search || null, tokens: sp.tokens?.filter((t) => t.upkeep || t.later.length), def, enteredTurn: turn, typeLine: (sp.typeLine || '').toLowerCase(), isSource: false, extraLand: sp.extraLandDrops || 0, grantTypes: sp.grantTypes || 0, untapLands: sp.untapLands };
    if (sp.mana) {
      Object.assign(perm, {
        L: sp.mana, mask: sp.mana.mask, types: 0, isBasic: false, isLand: false, isSource: true,
        tapped: false, usedExtra: 0, etbTapped: false, enteredTurn: turn, readyTurn: sp.mana.sick ? turn + 1 : turn,
        isTreasure: !!sp.mana.oneShot, // Lotus Petal is sacrificed like a Treasure
      });
    }
    if (sp.treasure) {
      perm.treasureUpkeep = sp.treasure.upkeep;
      perm.treasureTurns = sp.treasure.later.map((k) => turn + k);
    }
    if (sp.imprint) {
      // Chrome Mox: exile the nonartifact, nonland card we'd miss least for its colors.
      const i = imprintable();
      if (i >= 0) {
        const mask = colorsOf(defs[hand.splice(i, 1)[0]].spell);
        Object.assign(perm, makeRock(mask));
      }
    }
    perms.push(perm);
    return perm;
  }

  const makeRock = (mask) => ({ L: { mask, cond: NONE, restricted: NONE, extra: NONE }, mask, types: 0, isBasic: false, isLand: false, isSource: true, tapped: false, usedExtra: 0, etbTapped: false, enteredTurn: turn, readyTurn: turn });
  const colorsOf = (sp) => [...sp.cost.pips, ...sp.cost.twobrid].reduce((a, p) => a | p, 0) & ANY_COLOR;
  function imprintable() {
    let pick = -1, low = 40; // never a card that matters for the combo
    for (let i = 0; i < hand.length; i++) {
      const sp = defs[hand[i]].spell;
      if (!sp || sp.imprint || /artifact/i.test(sp.typeLine) || !colorsOf(sp)) continue;
      const v = worth(hand[i], true);
      if (v < low) { low = v; pick = i; }
    }
    return pick;
  }

  // Takes card `ci` out of the library.
  function takeFromLibrary(ci) {
    lib.splice(lib.lastIndexOf(ci), 1);
    shuffle(lib, rng);
  }

  // A tutor resolves. target: the card to find, or null to choose: outside combo mode a land
  // when we're short of them, otherwise the priciest spell we can cast next turn.
  function search(f, target) {
    if (target === null && (f.byX || f.pact || f.discard)) return;
    for (let n = 0; n < f.count; n++) {
      let ci = n === 0 ? target : null;
      if (ci === null) {
        let low = 0;
        for (const k of new Set(lib)) if (canFind(f, defs[k]) && !(f.to === 'play' && !defs[k].spell)) { const v = worth(k); if (v > low) { low = v; ci = k; } }
      }
      if (ci === null) return;
      takeFromLibrary(ci);
      if (f.to === 'top') { lib.push(ci); topSet = true; }
      else if (f.to === 'play') { enterPermanent(defs[ci].spell, defs[ci]); refreshStatics(); }
      else hand.push(ci);
      if (combo) makePlan();
    }
    if (f.discard) discard(f.discard);
    if (f.discardRandom) discardRandom(f.discardRandom);
  }

  // Landcycling with no land in hand.
  function landcycle() {
    for (let i = 0; i < hand.length; i++) {
      for (const a of defs[hand[i]].fromHand || NONE) {
        if (!a.land || (combo && isPiece[hand[i]])) continue;
        const ks = fetchTargets(a.land);
        const srcs = sourcesFor(ABILITY, false);
        const p = ks.length && a.cost.generic + a.cost.pips.length <= srcs.masks.length ? payCost(srcs.masks, a.cost, srcs.penalty) : null;
        if (!p) continue;
        tapFor(p, srcs, ABILITY);
        hand.splice(i, 1);
        let best = ks[0];
        for (const k of ks) if (landValue(defs[lib[k]].land) > landValue(defs[lib[best]].land)) best = k;
        const ci = lib[best];
        takeFromLibrary(ci);
        hand.push(ci);
        return p.length;
      }
    }
    return null;
  }

  // ---- Playing for a combo ----

  // How much we want a card: 100 is a missing combo piece, below KEEP it can go.
  const KEEP = 25;
  function worth(ci, inHand = false) {
    const d = defs[ci], sp = d.spell;
    if (!combo) {
      if (landish[ci]) return needLand(inHand ? -1 : 0) ? 100 : 5;
      const mv = sp.altCost ? sp.curveTurn : sp.cmc;
      return mv <= bf.length + 1 ? 50 + mv : 24;
    }
    if (plan.wanted.has(ci)) return 100;
    if (inHand && plan.held.has(ci) && hand.filter((x) => x === ci).length <= plan.held.get(ci)) return 95;
    if (landish[ci]) return needLand(inHand ? -1 : 0) ? 75 : 5;
    if (plan.missing && sp.find && plan.wantedList.some((w) => canFind(sp.find, defs[w]))) return 80;
    if (plan.missing && (d.fromHand || NONE).some((a) => a.find && plan.wantedList.some((w) => canFind(a.find, defs[w])))) return 60;
    if (sp.mana || sp.ramp || sp.etbMana || sp.imprint || sp.treasure || sp.manaToken || sp.landToken) return manaShort() ? 45 : 8;
    if (sp.effect) return plan.missing ? 30 + Math.min(12, 2 * (sp.effect.look + sp.effect.draw)) - sp.cmc : 20;
    return 1;
  }

  // What each way of winning still needs. plan.best: the closest one; wanted: the missing
  // cards of every way that is as close; held: the cards of the best one we have in hand.
  let plan = null;
  function lineStatus(line) {
    const missing = [], costs = [], held = new Map();
    let wait = false, mana = line.mana ? manaNeeded(line.mana) : 0;
    const used = new Map(), usedPerm = new Set();
    for (const { ci, mode } of line.needs) {
      const def = defs[ci];
      const inPlay = mode === 'now' || mode === 'hand' ? null
        : (def.land ? bf.find((x) => x.ci === ci && !usedPerm.has(x)) : perms.find((p) => p.def === def && !usedPerm.has(p)));
      if (inPlay) {
        usedPerm.add(inPlay);
        if (mode === 'early' && inPlay.enteredTurn >= turn) wait = true;
        continue;
      }
      if (mode !== 'hand' && def.spell) mana += def.spell.cmc;
      const n = used.get(ci) || 0;
      let have = 0;
      for (const x of hand) if (x === ci) have++;
      if (mode !== 'hand') for (const x of command) if (x === ci) have++;
      used.set(ci, n + 1);
      if (have <= n) { missing.push(ci); if (def.land) wait = true; continue; }
      held.set(ci, n + 1);
      if (mode === 'early' || def.land && mode !== 'hand') wait = true;
      else if (mode !== 'hand') costs.push(ci);
    }
    return { line, missing, costs, held, wait, mana };
  }

  function makePlan() {
    let best = null;
    const all = combo.lines.map(lineStatus);
    for (const s of all) {
      s.rank = s.missing.length * 100 + s.mana + (s.wait ? 3 : 0);
      if (!best || s.rank < best.rank) best = s;
    }
    const wanted = new Set();
    for (const s of all) if (s.missing.length === best.missing.length) for (const ci of s.missing) wanted.add(ci);
    plan = { all, best, missing: best.missing.length, wanted, wantedList: [...wanted], held: best.held, mana: best.mana };
  }

  const lastingSources = () => { let n = 0; for (const p of perms) if (p.isSource && !p.isTreasure && !p.L.noUntap) n += 1 + (p.L.extra?.length || 0); return n; };
  const comboLands = () => bf.length + landsInHand() + lastingSources();
  const comboLandGoal = () => Math.min(turn + 2, 6, Math.max(plan.mana, plan.missing ? 3 : 2));
  const manaShort = () => plan.mana > bf.length + lastingSources() + (landsInHand() ? 1 : 0);

  // One entry per mana we could still make this turn, with what it can pay for by spell kind.
  const KINDS = [...new Set([...payKind, ABILITY])];
  const unitOf = (m) => Object.fromEntries(KINDS.map((k) => [k, m]));
  function manaUnits() {
    const units = [], at = new Map();
    for (const kind of KINDS) {
      const srcs = sourcesFor(kind, false);
      srcs.refs.forEach((x, k) => {
        const slots = at.get(x) || at.set(x, []).get(x);
        const u = slots[srcs.slots[k]] || (slots[srcs.slots[k]] = units[units.push(unitOf(0)) - 1]);
        u[kind] = srcs.masks[k];
      });
    }
    return units.sort((a, b) => popcount(a[ABILITY]) - popcount(b[ABILITY]));
  }

  // Can these costs be paid this turn, casting rituals first when that takes them there?
  // reserved: cards in hand the costs already use.
  function payable(costs, reserved) {
    let units = manaUnits();
    if (payAll(units, costs)) return true;
    const left = new Map(reserved);
    const rituals = [];
    for (const ci of hand) {
      if (left.get(ci) > 0) { left.set(ci, left.get(ci) - 1); continue; }
      const sp = defs[ci].spell;
      const spirit = (defs[ci].fromHand || NONE).find((a) => a.mana);
      if (spirit) rituals.push({ cost: null, mana: spirit.mana });
      else if (sp && sp.etbMana && !sp.isPermanent && !sp.noCost && sp.etbMana.length > manaNeeded(sp.cost)) rituals.push({ cost: sp.cost, kind: payKind[ci], mana: sp.etbMana });
    }
    rituals.sort((a, b) => (a.cost ? manaNeeded(a.cost) : 0) - (b.cost ? manaNeeded(b.cost) : 0));
    for (const rit of rituals) {
      if (rit.cost) {
        const paid = payAll(units, [{ cost: rit.cost, kind: rit.kind }]);
        if (!paid) continue;
        units = units.filter((_, k) => !paid.includes(k));
      }
      for (const m of rit.mana) units.push(unitOf(m));
      if (payAll(units, costs)) return true;
    }
    return false;
  }

  const spareCreature = (type) => perms.findIndex((p) => p.def && p.typeLine.includes(type) && !isPiece[defs.indexOf(p.def)]);

  // The way we can win with right now, or null: everything is in hand or in play and the mana
  // is there, or a tutor in hand finds the one missing card and there is mana for both.
  function canWin() {
    for (const s of plan.all) {
      if (s.wait || s.missing.length > 1) continue;
      const costs = s.costs.map((ci) => ({ cost: effectiveCost(defs[ci], -1), kind: payKind[ci] }));
      if (s.line.mana) costs.push({ cost: s.line.mana, kind: ABILITY });
      if (!s.missing.length) { if (payable(costs, s.held)) return s; continue; }
      const w = s.missing[0], need = s.line.needs.find((n) => n.ci === w);
      if (!defs[w].spell || !lib.includes(w)) continue;
      const tried = new Set();
      for (const ci of hand) {
        if (tried.has(ci)) continue;
        tried.add(ci);
        if (s.held.has(ci) && hand.filter((x) => x === ci).length <= s.held.get(ci)) continue;
        const sp = defs[ci].spell;
        const ways = [];
        if (sp?.find && !sp.noCost && !sp.find.discardRandom) ways.push({ f: sp.find, cost: effectiveCost(defs[ci], hand.indexOf(ci)), kind: payKind[ci] });
        for (const a of defs[ci].fromHand || NONE) if (a.find) ways.push({ f: a.find, cost: a.cost, kind: ABILITY });
        for (const { f, cost, kind } of ways) {
          if (f.to === 'top' || !canFind(f, defs[w]) || (f.to === 'play' && need.mode === 'hand') || (f.sacrifice && spareCreature(f.sacrifice) < 0)) continue;
          const all = [...costs, { cost: f.byX ? { ...cost, generic: cost.generic + defs[w].spell.cmc } : cost, kind }];
          if (f.to !== 'play' && need.mode !== 'hand') all.push({ cost: effectiveCost(defs[w], -1), kind: payKind[w] });
          const reserved = new Map(s.held);
          reserved.set(ci, (reserved.get(ci) || 0) + 1);
          if (payable(all, reserved)) return s;
        }
      }
    }
    return null;
  }

  // Does the most useful thing we can pay for: mana while short of it, tutors for a missing
  // piece, pieces that can wait in play, then cards that dig. One-use mana (Lotus Petal,
  // Treasures) is only spent on tutors and pieces. False when there is nothing useful to do.
  function comboAct() {
    let best = null;
    const cache = {};
    const sources = (kind, all) => {
      const key = `${kind}${all}`;
      if (cache[key]) return cache[key];
      const s = sourcesFor(kind, false);
      if (all) return (cache[key] = s);
      const keep = s.refs.map((x, k) => k).filter((k) => !(s.refs[k].isTreasure && !s.refs[k].fleeting) && !s.refs[k].L.noUntap);
      const pickOf = (a) => keep.map((k) => a[k]);
      return (cache[key] = { masks: pickOf(s.masks), refs: pickOf(s.refs), penalty: pickOf(s.penalty), slots: pickOf(s.slots) });
    };
    const consider = (score, cost, kind, act, allMana = false) => {
      if (best && score <= best.score) return;
      const srcs = sources(kind, allMana);
      if (manaNeeded(cost) > srcs.masks.length) return;
      const pay = payCost(srcs.masks, cost, srcs.penalty);
      if (pay) best = { score, pay, srcs, act };
    };
    const short = manaShort(), missing = plan.missing;
    const pool = command.length ? hand.concat(command) : hand;
    const tutors = hand.filter((ci) => defs[ci].spell?.find && bestTarget(defs[ci].spell.find) !== null).length;
    const seen = new Set();
    pool.forEach((ci, i) => {
      if (seen.has(ci)) return;
      seen.add(ci);
      const d = defs[ci], sp = d.spell;
      const inHand = i < hand.length;
      const useFromHand = (then) => (pay, srcs) => {
        tapFor(pay, srcs, ABILITY);
        perms = perms.filter((x) => !(x.isTreasure && x.tapped));
        hand.splice(i, 1);
        then();
      };
      const needed = plan.held.has(ci) && hand.filter((x) => x === ci).length <= plan.held.get(ci);
      if (inHand && !needed) {
        for (const a of d.fromHand || NONE) {
          if (a.find && !topSet) {
            const t = bestTarget(a.find);
            if (t !== null) consider(68, a.cost, ABILITY, useFromHand(() => search(a.find, t)), true);
          }
          if (a.draw && missing && worth(ci, true) < 40) consider(30, a.cost, ABILITY, useFromHand(() => drawCards(a.draw)));
        }
      }
      if (!sp || sp.noCost) return;
      if (sp.legendary && perms.some((p) => p.def === d)) return;
      if (sp.discardLand && landsInHand() < 2) return;
      if (sp.sacCost && !sp.find && fodder(sp.sacCost) < 0) return;
      if (sp.effect?.discardIsCost && hand.length - 1 < sp.effect.discard) return;
      const cost = effectiveCost(d, inHand ? i : -1);
      const cast = (target = null) => (pay, srcs) => castAt(i, pay, srcs, false, target);
      if (isPiece[ci]) {
        const need = plan.best.line.needs.find((n) => n.ci === ci);
        if (need && need.mode !== 'now' && need.mode !== 'hand' && sp.isPermanent && plan.held.has(ci)) consider(missing ? 58 : 66, cost, payKind[ci], cast(), true);
        if (needed || (holdIt[ci] && hand.filter((x) => x === ci).length < 2)) return;
      }
      const f = sp.find;
      if (f && missing && !f.pact && !topSet && !(f.sacrifice && spareCreature(f.sacrifice) < 0)) {
        const t = bestTarget(f);
        // Two pieces short with mana to spare: the next draws may bring one of them, so wait and
        // let the tutor find the other. (Short of mana, casting it now saves mana later.)
        const wait = f.to !== 'top' && missing > 1 && tutors < missing && manaNeeded(cost) + plan.mana <= sources(payKind[ci], true).masks.length;
        if (t !== null && !wait) {
          const full = f.byX ? { ...cost, generic: cost.generic + defs[t].spell.cmc } : cost;
          consider(f.to === 'top' ? 62 : 70, full, payKind[ci], (pay, srcs) => {
            if (f.sacrifice) perms.splice(spareCreature(f.sacrifice), 1);
            cast(t)(pay, srcs);
          }, true);
        }
      }
      const lasting = sp.isPermanent && (sp.mana || sp.treasure || sp.landToken || sp.manaToken || (sp.imprint && imprintable() >= 0));
      if (lasting && manaNeeded(cost) === 0) consider(95, cost, payKind[ci], cast());
      else if (lasting || sp.ramp || sp.landFromHand) consider(short ? 75 : 6, cost, payKind[ci], cast());
      if (sp.effect && !(topSet && sp.effect.mayShuffle)) consider(missing ? 40 - sp.cmc + Math.min(9, sp.effect.look + sp.effect.draw) : 20 - sp.cmc, cost, payKind[ci], cast());
      if (sp.isPermanent && !lasting && !f) consider(2 - sp.cmc / 100, cost, payKind[ci], cast());
    });
    if (needLand() && !landsInHand() && (!best || best.score < 72) && !topSet && landcycle() !== null) return true;
    if (!best) return false;
    best.act(best.pay, best.srcs);
    return true;
  }

  // The missing piece a tutor should fetch: the one with the fewest copies left, then the cheapest.
  function bestTarget(f) {
    let pick = null, low = Infinity;
    for (const w of plan.wantedList) {
      if (!canFind(f, defs[w]) || !lib.includes(w)) continue;
      if (f.to === 'play') {
        // It must be able to wait in play.
        const need = plan.all.flatMap((s) => (s.missing.includes(w) ? s.line.needs : [])).find((n) => n.ci === w);
        if (!defs[w].spell || need.mode === 'now' || need.mode === 'hand') continue;
      }
      let copies = 0;
      for (const x of lib) if (x === w) copies++;
      const v = copies * 100 + (defs[w].spell?.cmc ?? 0);
      if (v < low) { low = v; pick = w; }
    }
    return pick;
  }

  // Plays a turn's main phase for the combo. Returns true when the combo is complete.
  function comboTurn(playLands) {
    for (;;) {
      makePlan();
      if (!plan.missing && !comboFound) { comboFound = true; for (let t = turn; t <= turns; t++) st.comboHave[t]++; }
      const won = canWin();
      if (won) {
        if (!comboFound) { comboFound = true; for (let t = turn; t <= turns; t++) st.comboHave[t]++; }
        for (let t = turn; t <= turns; t++) st.comboWin[t]++;
        st.comboLines[won.line.combo] = (st.comboLines[won.line.combo] || 0) + 1;
        return true;
      }
      if (playLands()) continue;
      if (!comboAct()) return false;
    }
  }
  let comboFound = false;

  // A combo deck also wants something to do with its hand: a piece, a tutor or a card that digs.
  const actionCard = defs.map((d, i) => !!(isPiece[i] || d.spell?.find || d.spell?.effect));

  function mulligan() {
    let mulls = 0;
    if (combo) { bf = []; perms = []; turn = 1; topSet = false; comboFound = false; }
    for (;;) {
      lib = deckList.slice();
      shuffle(lib, rng);
      hand = lib.splice(lib.length - handSize, handSize);
      const charged = fmt.freeMulligan && mulls > 0 ? mulls - 1 : mulls;
      const size = handSize - charged;
      // Cheap rocks and dorks count toward the lands a hand needs, but not toward too many
      // lands, and a hand still needs a land to cast them.
      const lands = hand.filter((ci) => keepish[ci]).length;
      const realLands = hand.filter((ci) => landish[ci]).length;
      const range = keepRanges[size];
      if (combo && size >= 6 && combo.mulligan !== 'lands' && !hand.some((ci) => actionCard[ci])) { mulls++; continue; }
      if (keepRule === 'strict' ? strictKeep(hand, size) : (!range || (lands >= range[0] && realLands <= range[1] && realLands >= 1))) {
        for (let k = 0; k < charged; k++) {
          if (combo) { makePlan(); bottom(hand.splice(leastWorth(), 1)[0]); continue; }
          const landCount = hand.filter((ci) => landish[ci]).length;
          let pick = -1;
          if (landCount > Math.ceil((hand.length - 1) / 2)) {
            pick = hand.findIndex((ci) => landish[ci]);
          } else {
            for (let i = 0; i < hand.length; i++) {
              if (landish[hand[i]] && !defs[hand[i]].spell) continue;
              const c = defs[hand[i]].spell ? defs[hand[i]].spell.cmc : 0;
              if (pick < 0 || c > (defs[hand[pick]].spell?.cmc ?? 0)) pick = i;
            }
          }
          if (pick < 0) pick = 0;
          bottom(hand[pick]);
          hand.splice(pick, 1);
        }
        st.mulligans += mulls;
        st.cardsKept += hand.length;
        return;
      }
      mulls++;
    }
  }

  // Batch means: the headline averages mix spells from the same games, which are
  // correlated, so their margin of error comes from the spread across the chunks.
  const batches = [];
  const snap = { inHand: new Float64Array(defs.length), onCurve: new Float64Array(defs.length), enough: new Float64Array(defs.length), given: new Float64Array(defs.length), spent: 0, life: 0, win: new Float64Array(turns + 1) };
  let batchGames = 0;
  const closeBatch = () => {
    const d = (a, b) => tracked.map((i) => a[i] - b[i]);
    const b = weighted(defs, tracked, d(st.inHand, snap.inHand), d(st.onCurve, snap.onCurve), d(st.enough, snap.enough), d(st.onCurveGivenEnough, snap.given));
    // The score() of this batch alone, for telling a real difference between two decks from noise.
    b.mana = (st.spent[turns] - snap.spent) / batchGames;
    b.score = b.goal + 0.004 * b.mana - 0.003 * (st.life - snap.life) / batchGames;
    if (combo) {
      let w = 0;
      for (let t = 1; t <= turns; t++) { w += st.comboWin[t] - snap.win[t]; snap.win[t] = st.comboWin[t]; }
      b.combo = w / batchGames / turns;
      b.score = b.combo;
    }
    batches.push(b);
    snap.spent = st.spent[turns]; snap.life = st.life; batchGames = 0;
    snap.inHand.set(st.inHand); snap.onCurve.set(st.onCurve); snap.enough.set(st.enough); snap.given.set(st.onCurveGivenEnough);
  };

  function endTurn() {
    for (const ci of expiring) { const i = hand.lastIndexOf(ci); if (i >= 0) hand.splice(i, 1); }
    expiring.length = 0;
    expiring.push(...expiringNext);
    expiringNext.length = 0;
    if (perms.some((x) => x.fleeting || x.leaves)) { perms = perms.filter((x) => !x.fleeting && !x.leaves); refreshStatics(); } // mana empties at end of turn
    if (warped.length) { command.push(...warped); warped = []; }
  }

  function playGame(g) {
    batchGames++;
    // In multiplayer you go first in one game of four, whatever `mode` says, and still draw on turn 1.
    const onPlay = fmt.multiplayer ? g % 4 === 0 : mode === 'both' ? g % 2 === 0 : mode === 'play';
    command = commandList.slice();
    mulligan();
    bf = [];
    perms = [];
    grave = [];
    pendingDiscard = 0;
    pendingDraw = 0;
    topSet = false;
    expiring = [];
    expiringNext = [];
    yard = 0;
    suspended = [];
    warped = [];
    seenTurn.fill(0);
    couldCast.fill(0);
    turn = 1;
    // Gemstone Caverns: on the draw it starts in play and makes any color, for a card from hand.
    const cavern = onPlay ? -1 : hand.findIndex((ci) => defs[ci].land?.openingHand);
    if (cavern >= 0 && hand.length > 1) {
      const ci = hand.splice(cavern, 1)[0], L = defs[ci].land;
      if (combo) makePlan();
      hand.splice(leastWorth(), 1);
      bf.push(makeLandSource(L, ANY_COLOR, false, false, ci));
    }
    // Leylines in the opening hand start the game on the battlefield.
    for (let i = hand.length - 1; i >= 0; i--) {
      const sp = defs[hand[i]].spell;
      if (sp && sp.leyline && !(sp.legendary && perms.some((p) => p.def === defs[hand[i]]))) { enterPermanent(sp, defs[hand[i]]); hand.splice(i, 1); }
    }
    refreshStatics();
    let spentTotal = 0;
    for (turn = 1; turn <= turns; turn++) {
      for (const x of bf) { x.tapped = false; x.usedExtra = 0; x.etbTapped = false; }
      for (const x of perms) {
        // Mana Vault stays tapped: once used, it makes no more mana.
        if (x.L?.noUntap) { if (x.tapped || x.usedExtra) x.isSource = false; continue; }
        x.tapped = false; x.usedExtra = 0;
      }
      // Urza's Saga's last chapter: it is tapped for mana in response, then sacrificed.
      if (bf.some((x) => x.L.leavesAfter && turn >= x.enteredTurn + x.L.leavesAfter)) {
        for (let i = bf.length - 1; i >= 0; i--) if (bf[i].L.leavesAfter && turn >= bf[i].enteredTurn + bf[i].L.leavesAfter) leaveBattlefield(i);
        refreshStatics();
      }
      // Treasures from upkeep triggers and Saga chapters.
      for (const x of perms.slice()) {
        if (x.treasureUpkeep) makeTreasures(x.treasureUpkeep);
        if (x.treasureTurns) makeTreasures(x.treasureTurns.filter((t) => t === turn).length);
        for (const t of x.tokens || NONE) makeTokens(t, t.upkeep + t.later.filter((k) => x.enteredTurn + k === turn).length);
      }
      if (pendingDiscard) { discardRandom(pendingDiscard); pendingDiscard = 0; }
      if (pendingDraw) { drawCards(pendingDraw); pendingDraw = 0; }
      if (!onPlay || turn > 1 || fmt.multiplayer) drawCards(1);
      for (const x of perms) if (x.turnDraw) drawCards(x.turnDraw); // Phyrexian Arena
      for (const x of perms) if (x.def?.spell?.opponentsDraw) drawCards(x.def.spell.opponentsDraw * (fmt.multiplayer ? 3 : 1)); // The Theorist, Jace Beleren: drawn since our last turn
      if (suspended.length) {
        const now = suspended.filter((x) => x.turn <= turn);
        suspended = suspended.filter((x) => x.turn > turn);
        for (const x of now) resolveCard(x.ci);
      }
      extraDrops = 0;
      let landsPlayed = 0;
      const playLands = () => {
        let drops = 1 + extraDrops;
        for (const x of perms) drops += x.extraLand || 0;
        const before = landsPlayed;
        while (landsPlayed < drops && landsInHand() && chooseAndPlayLand()) landsPlayed++;
        return landsPlayed > before;
      };
      if (combo) {
        if (comboTurn(playLands)) return;
        endTurn();
        continue;
      }
      let spent = 0;
      castFreeMana(false);
      // No land in hand: try cheap draw spells first to find one.
      while (!landsInHand()) {
        const used = castOne(true) ?? landcycle();
        if (used === null) break;
        spent += used;
      }
      playLands();
      castFreeMana(true);

      st.lands[turn] += bf.length;
      if (bf.length >= turn) st.hitDrop[turn]++;
      // For each spell in hand whose mana value equals this turn: could we cast it now
      // with what's in play (ignoring mana already spent on cantrips this turn)?
      const allBy = {};
      // Commanders: castable with all the mana in play, whether or not the bot already cast one
      // or would rather cast something else.
      for (const ci of watched) {
        if (couldCast[ci]) continue;
        const kind = payKind[ci];
        const all = allBy[kind] || (allBy[kind] = masksFor(kind, true));
        if (canPay(all, effectiveCost(defs[ci], -1))) markCastable(ci);
      }
      const castable = command.length ? hand.concat(command) : hand;
      for (let i = 0; i < castable.length; i++) {
        const ci = castable[i];
        const d = defs[ci];
        if (!d.spell || !trackedSet[ci] || curveTurn(d) !== turn || seenTurn[ci] === turn) continue;
        seenTurn[ci] = turn;
        const kind = payKind[ci];
        const all = allBy[kind] || (allBy[kind] = masksFor(kind, true));
        const enough = bf.length >= turn;
        const alt = i < hand.length ? altCostOf(d) : null;
        const ok = (!!alt && canPay(all, alt)) || (!d.spell.noCost && canPay(all, effectiveCost(d, i < hand.length ? i : -1)));
        st.inHand[ci]++;
        if (enough) st.enough[ci]++;
        if (ok) { st.onCurve[ci]++; if (enough) st.onCurveGivenEnough[ci]++; }
      }

      for (;;) {
        const used = castOne(false);
        if (used === null) break;
        spent += used;
        playLands();
      }
      if (sinks) spent += useSinks();
      spent += useSpareMana();
      endTurn();
      spentTotal += spent;
      st.spent[turn] += spentTotal;
      if (watched.length && watched.every((ci) => couldCast[ci])) return;
      // opts.floodCheck = { turn, lands }: a second flood measure, lands in play + in hand
      // at the end of that turn (mana creatures and rocks don't count).
      if (fc && turn === fc.turn && bf.length + landsInHand() >= fc.lands) st.floodCheck++;
    }
    if (bf.length + landsInHand() >= floodAt) st.flood++;
    st.spentSq += spentTotal * spentTotal;
  }

  for (let k = from; k < to; k++) {
    const base = chunkSeed(seed, k);
    const end = Math.floor((k + 1) * games / nChunks);
    // Every game has its own seed, so a game that shuffles once more (a fetch, a mulligan)
    // doesn't change the games after it.
    for (let g = Math.floor(k * games / nChunks); g < end; g++) { rng = makeRng(chunkSeed(base, g)); playGame(g); }
    if (nChunks > 1) closeBatch();
  }
  return { st, batches };
}

// Adds up the parts returned by simulateChunks (in chunk order) and summarizes them.
export function finishSimulation(model, opts, parts) {
  const { turns, games, defs, tracked, curveTurn, wantLands, floodAt } = setup(model, opts);
  const st = emptyStats(turns, defs.length);
  const batches = [];
  for (const p of parts) {
    for (const k of SCALAR_STATS) st[k] += p.st[k];
    for (const [k, n] of Object.entries(p.st.comboLines)) st.comboLines[k] = (st.comboLines[k] || 0) + n;
    for (const k of COUNTS) for (let i = 0; i < st[k].length; i++) st[k][i] += p.st[k][i];
    batches.push(...p.batches);
  }
  const result = summarize({ ...st, games, turns, batches }, defs, tracked, { wantLands, floodAt }, curveTurn);
  if (opts.combo) result.combo = comboSummary(st, games, turns, batches);
  if (opts.commanders) result.commanders = commanderSummary(st, defs, games, turns);
  return result;
}

// The commanders that can be cast at all, as card indexes.
export function castableCommanders(defs) {
  return defs.map((d, i) => i).filter((i) => defs[i].commander && defs[i].count > 0 && defs[i].spell && !defs[i].spell.noCost);
}

// For each commander, by turn: the chance it could have been cast by then.
function commanderSummary(st, defs, games, turns) {
  return castableCommanders(defs).map((ci) => {
    let n = 0;
    const rows = [];
    for (let t = 1; t <= turns; t++) {
      n += st.firstCast[ci * (turns + 1) + t];
      rows.push({ turn: t, cast: n / games, moe: moe(n / games, games) });
    }
    const sp = defs[ci].spell;
    return { name: defs[ci].name, cmc: sp.cmc, hasX: !!sp.cost.x, costReduction: !!sp.costReduction && !sp.domain, turns: rows };
  });
}

// By turn: win, the chance the combo has been completed by then, and have, the chance all its
// pieces had been found by then (or a tutor for the last one), with or without the mana.
// score is the average of win over the turns, so winning earlier and more often both raise it.
// The turn-by-turn rest of the result isn't meaningful for a combo run.
function comboSummary(st, games, turns, batches) {
  const rows = [];
  for (let t = 1; t <= turns; t++) {
    const win = st.comboWin[t] / games;
    rows.push({ turn: t, win, moe: moe(win, games), have: st.comboHave[t] / games });
  }
  const score = rows.reduce((a, r) => a + r.win, 0) / turns;
  const won = rows[turns - 1].win;
  // Average turn among the games that got there.
  const avgTurn = won ? (turns + 1 - (score * turns) / won) : null;
  return { turns: rows, score, scoreMoe: batchMoe(batches, 'combo', 0), avgTurn, byCombo: st.comboLines };
}

// Spells whose cost reduction we can't model would skew the on-curve average, and so would
// spells that are usually cast for free (Force of Will).
const headlineWeight = (d) => (d.spell.costReduction && !d.spell.domain || d.spell.free ? 0 : d.count);

// The player's key cards (d.key) together make up half of the goal when manabases are compared,
// and the average spell the other half. A smaller share (a quarter, a third) left the starred card
// of a test deck less castable than before. Without key cards (keyCurve null) it is the average.
export const KEY_SHARE = 0.5;
export const withKeys = (castOnCurve, keyCurve) => (keyCurve === null ? castOnCurve : (1 - KEY_SHARE) * castOnCurve + KEY_SHARE * keyCurve);

// Copy-weighted average of per-spell rates from raw counts (arrays aligned with `tracked`).
function weighted(defs, tracked, inHand, onCurve, enough, given) {
  let w = 0, s = 0, s2 = 0, kw = 0, ks = 0;
  tracked.forEach((i, k) => {
    const c = headlineWeight(defs[i]);
    if (defs[i].key) { kw += defs[i].count; ks += defs[i].count * (inHand[k] ? onCurve[k] / inHand[k] : 0); }
    w += c;
    s += c * (inHand[k] ? onCurve[k] / inHand[k] : 0);
    s2 += c * (enough[k] ? given[k] / enough[k] : 0);
  });
  const castOnCurve = w ? s / w : 0;
  return { castOnCurve, goal: withKeys(castOnCurve, kw ? ks / kw : null), colorConsistency: w ? s2 / w : 0 };
}

function batchMoe(batches, key, fallback) {
  if (batches.length < 5) return fallback;
  const xs = batches.map((b) => b[key]);
  const m = xs.reduce((a, c) => a + c, 0) / xs.length;
  const sd = Math.sqrt(xs.reduce((a, c) => a + (c - m) ** 2, 0) / (xs.length - 1));
  return 1.96 * sd / Math.sqrt(xs.length);
}

// 95% margin of error for a proportion p measured over n trials.
export function moe(p, n) {
  return n > 0 ? 1.96 * Math.sqrt(Math.max(p * (1 - p), 0) / n) : 1;
}

function summarize(st, defs, tracked, extra, curveTurn) {
  const g = st.games;
  const turnRows = [];
  for (let t = 1; t <= st.turns; t++) {
    const p = st.hitDrop[t] / g;
    turnRows.push({ turn: t, hitLandDrop: p, hitLandDropMoe: moe(p, g), avgLands: st.lands[t] / g, manaSpent: st.spent[t] / g });
  }
  const spells = tracked.map((i) => {
    const onCurve = st.inHand[i] ? st.onCurve[i] / st.inHand[i] : 0;
    const given = st.enough[i] ? st.onCurveGivenEnough[i] / st.enough[i] : 0;
    return {
      name: defs[i].name,
      cmc: defs[i].spell.cmc,
      curveTurn: curveTurn(defs[i]),
      copies: defs[i].count,
      commander: !!defs[i].commander,
      key: !!defs[i].key,
      isDraw: !!defs[i].spell.effect,
      costReduction: !!defs[i].spell.costReduction,
      domain: !!defs[i].spell.domain,
      free: !!defs[i].spell.free,
      altCost: defs[i].spell.altCost?.kind ?? null,
      hasX: !!defs[i].spell.cost.x,
      inHand: st.inHand[i] / g,
      // probabilities below are conditional on holding the spell on the turn equal to its mana value
      onCurve,
      onCurveMoe: moe(onCurve, st.inHand[i]),
      samples: st.inHand[i],
      enoughLands: st.inHand[i] ? st.enough[i] / st.inHand[i] : 0,
      onCurveGivenEnough: given,
      onCurveGivenEnoughMoe: moe(given, st.enough[i]),
    };
  });
  // Weighted averages. The independent-spells margin is only a fallback for tiny runs.
  let w = 0, s = 0, s2 = 0, v = 0, v2 = 0, kw = 0, ks = 0;
  for (const sp of spells) {
    if (sp.key) { kw += sp.copies; ks += sp.copies * sp.onCurve; }
    const c = sp.costReduction && !sp.domain || sp.free ? 0 : sp.copies;
    w += c; s += c * sp.onCurve; s2 += c * sp.onCurveGivenEnough;
    v += (c * sp.onCurveMoe) ** 2; v2 += (c * sp.onCurveGivenEnoughMoe) ** 2;
  }
  const manaSpent = turnRows.length ? turnRows[turnRows.length - 1].manaSpent : 0;
  const spentVar = Math.max(0, st.spentSq / g - manaSpent * manaSpent);
  const flood = st.flood / g;
  const mull = st.mulligans / g;
  return {
    games: g,
    batchScores: st.batches.map((b) => b.score),
    batchMana: st.batches.map((b) => b.mana),
    turns: turnRows,
    spells,
    mulliganRate: mull,
    mulliganRateMoe: moe(Math.min(mull, 1), g),
    avgKept: st.cardsKept / g,
    drawSpellsPerGame: st.drawSpellsCast / g,
    extraCardsPerGame: st.extraCards / g,
    floodRate: flood,
    floodCheckRate: st.floodCheck / g,
    floodRateMoe: moe(flood, g),
    mdfcAsLandPerGame: st.mdfcAsLand / g,
    lifePaidPerGame: st.life / g,
    castOnCurve: w ? s / w : 0,
    goal: withKeys(w ? s / w : 0, kw ? ks / kw : null),
    castOnCurveMoe: batchMoe(st.batches, 'castOnCurve', w ? Math.sqrt(v) / w : 0),
    colorConsistency: w ? s2 / w : 0,
    colorConsistencyMoe: batchMoe(st.batches, 'colorConsistency', w ? Math.sqrt(v2) / w : 0),
    manaSpent,
    manaSpentMoe: 1.96 * Math.sqrt(spentVar / g),
    ...extra,
  };
}

// Single number used to compare manabases: how often spells are castable on curve (key cards
// count for more, see withKeys),
// plus a small reward for mana actually used (punishes tapped lands and stumbles),
// minus a small cost for life paid to shocks and painlands.
// For a combo run it is how early and how often the combo comes together.
export function score(result) {
  if (result.combo) return result.combo.score;
  return result.goal + 0.004 * result.manaSpent - 0.003 * result.lifePaidPerGame;
}
