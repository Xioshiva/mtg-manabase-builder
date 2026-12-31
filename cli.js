#!/usr/bin/env node
// Command line version: node cli.js deck.txt|moxfield-url|mtgtop8-url [--format standard] [--mode analyze|build]
//   [--games 5000] [--play both|play|draw] [--lands N] [--no-optimize] [--swap-utility] [--cards cards.json]
//   [--threads N] [--combo "Card A + Card B / Card C"] [--turns 8] [--for combo|curve]
// --combo (repeatable) also reports how fast the deck completes that combo, and searches for the
// lands that complete it soonest unless you add --for curve. See public/lib/combo.js for the format.
// --budget 50 finds the best lands that cost at most that, with Scryfall's prices for the cheapest
// printing. Add --currency usd for dollars (euros otherwise) and --owned if you have the deck's lands.
// --key "Card Name" (repeatable) marks a key card: together they are half of the score.
// --threads sets how many CPU threads run simulations (default: all of them, at most 64).
// --cards reads Scryfall card JSON from a file instead of the network (lands in it that
// aren't in the deck are offered to the optimizer).
import { readFileSync } from 'node:fs';
import { parseDecklist, cardKey, indexCards } from './public/lib/decklist.js';
import { fetchCollection, searchLands, landPrices, fetchPrices } from './public/lib/scryfall.js';
import { parseBudget, formatMoney, CURRENCIES } from './public/lib/budget.js';
import { landOptions } from './public/lib/lands.js';
import { buildModel, runAnalysis, deckColors, namesToLookUp } from './public/lib/analysis.js';
import { getFormat } from './public/lib/formats.js';
import { recognizeDeckLink, importDeckLink, linkProblem } from './public/lib/importers.js';
import { createNodeSimulator, parseThreads } from './node-pool.js';

const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const file = args.find((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--') && !['--no-optimize', '--swap-utility', '--owned'].includes(args[i - 1])));
if (!file) { console.error('Usage: node cli.js deck.txt [--format standard] [--mode analyze|build] [--games 5000]'); process.exit(1); }

let deckText, imported = null;
if (recognizeDeckLink(file)) {
  process.stderr.write(`Importing from ${recognizeDeckLink(file).site}…\n`);
  imported = await importDeckLink(file);
  deckText = imported.text;
} else if (/mtggoldfish\.com\//i.test(file)) {
  console.error(linkProblem(file));
  process.exit(1);
} else deckText = readFileSync(file, 'utf8');
const format = getFormat(opt('--format', (imported && imported.format) || 'standard'));
const parsed = parseDecklist(deckText);
const names = namesToLookUp(parsed, format);
let cards, candidateCards = [];
const cardFile = opt('--cards');
if (cardFile) {
  const raw = JSON.parse(readFileSync(cardFile, 'utf8'));
  cards = indexCards(raw);
  const inDeck = new Set(names.map((n) => cards.get(cardKey(n))).filter(Boolean));
  candidateCards = raw.filter((c) => !inDeck.has(c) && /\bLand\b/.test(c.type_line || c.card_faces?.[0]?.type_line || '') && !/Basic/.test(c.type_line || ''));
} else {
  process.stderr.write('Fetching cards from Scryfall…\n');
  cards = (await fetchCollection(names)).cards;
}
const built = buildModel(parsed, cards, format);
const optimize = !args.includes('--no-optimize');
const currency = opt('--currency', 'eur').toLowerCase();
if (!CURRENCIES[currency]) { console.error('--currency is eur or usd'); process.exit(1); }
let limit = null;
try { limit = parseBudget(opt('--budget')); } catch (err) { console.error(err.message); process.exit(1); }
if (args.includes('--budget') && limit === null) { console.error('--budget needs an amount, such as --budget 25'); process.exit(1); }
if (limit !== null && format.fromPool) { console.error('--budget has no use in Limited: the lands come from your pool'); process.exit(1); }
if (limit !== null && cardFile) { console.error('--budget needs prices from Scryfall, so it cannot be used with --cards'); process.exit(1); }
if (limit !== null && !optimize) { console.error('--budget needs the search, so it cannot be used with --no-optimize'); process.exit(1); }
let prices = {};
if (optimize && !cardFile && !format.fromPool) {
  const colors = deckColors(built.model.cards);
  if (colors.length > 1) {
    process.stderr.write('Looking up legal dual lands…\n');
    const legal = await searchLands(colors, format.legalityKey, { currency: limit === null ? null : currency });
    if (limit !== null) prices = landPrices(legal, currency);
    candidateCards = landOptions(legal, colors, format).map((o) => o.card);
  }
}
if (limit !== null) {
  const missing = built.model.cards.filter((d) => d.land && !d.land.isBasic && !(cardKey(d.name) in prices)).map((d) => d.name);
  if (missing.length) Object.assign(prices, await fetchPrices(missing, currency));
}
const comboText = args.flatMap((a, i) => (a === '--combo' && args[i + 1] ? [args[i + 1]] : [])).join('\n');
const threads = parseThreads(opt('--threads'));
const sim = createNodeSimulator(threads);
process.stderr.write(`Simulating on ${threads} thread${threads === 1 ? '' : 's'}\n`);
let r;
try {
  r = await runAnalysis({
    model: built.model, mode: opt('--mode', 'analyze'), candidateCards, optimize, keepUtility: !args.includes('--swap-utility'),
    games: Number(opt('--games', 10000)), play: opt('--play', 'both'), landCount: Number(opt('--lands', 0)) || undefined, sim,
    combo: comboText ? { text: comboText, turns: Number(opt('--turns', 8)), optimize: opt('--for', 'combo') !== 'curve' } : null,
    keyCards: args.flatMap((a, i) => (a === '--key' && args[i + 1] ? [args[i + 1]] : [])),
    budget: limit === null ? null : { limit, prices, currency, owned: args.includes('--owned') },
    onProgress: (p) => process.stderr.write(`\r${p.stage}${p.iter ? ` (step ${p.iter})` : ''}…          `),
  });
} finally {
  sim.close();
}
process.stderr.write('\n');

const pct = (x) => (x * 100).toFixed(1).padStart(5) + '%';
for (const w of [...built.warnings, ...built.unknown.map((n) => `Not found: ${n}`), ...built.illegal.map((n) => `Not legal in ${format.name}: ${n}`)]) console.log('! ' + w);
console.log(`\n${format.name} · colors ${r.colors.join('')} · avg mana value ${r.stats.avgCmc.toFixed(2)} · ${r.stats.cheapDrawOrRamp} cheap draw/ramp`);
console.log(`Karsten's formula: ${r.recommendedLands.count} lands (${r.recommendedLands.exact.toFixed(1)}).${r.recommendedLands.usual === null ? '' : ` Commander decks like this one usually play about ${r.recommendedLands.usual}.`} You play ${r.currentLands}. Simulated with ${r.landCount}.`);
console.log('Sources needed (90%): ' + r.colors.map((c) => `${c} ${r.sourcesNeeded.need[c]}`).join(', '));
for (const p of r.combo?.problems ?? []) console.log('! ' + p);
const show = (title, x) => {
  if (!x) return;
  console.log(`\n${title}: ` + r.colors.map((c) => `${c} ${x.sources[c]}`).join(', ') + ' sources');
  for (const l of x.lands) console.log(`  ${String(l.count).padStart(2)} ${l.name.padEnd(42)} ${l.colors.padEnd(5)} ${l.how}${r.budget && l.price !== 0 ? ` · ${l.price === null ? 'no price' : formatMoney(l.price, currency) + ' each'}` : ''}`);
  const s = x.sim;
  const pm = (x) => `±${(x * 100).toFixed(1)}`;
  console.log(`  castable on curve ${pct(s.castOnCurve)} ${pm(s.castOnCurveMoe)} · colors OK given lands ${pct(s.colorConsistency)} ${pm(s.colorConsistencyMoe)} · 4th land T4 ${pct(s.turns[3].hitLandDrop)} ${pm(s.turns[3].hitLandDropMoe)}`);
  console.log(`  mana by T7 ${s.manaSpent.toFixed(1)} ±${s.manaSpentMoe.toFixed(1)} · mulligan ${pct(s.mulliganRate)} · flood ${pct(s.floodRate)} · life paid per game ${s.lifePaidPerGame.toFixed(1)}`);
  for (const c of x.commanders ?? []) console.log(`  ${c.name} castable by turn: ` + c.turns.map((t) => `T${t.turn} ${(t.cast * 100).toFixed(1)}%`).join(' · '));
  if (x.combo) {
    console.log('  combo by turn: ' + x.combo.turns.map((t) => `T${t.turn} ${(t.win * 100).toFixed(1)}%`).join(' · '));
    console.log('  pieces found:  ' + x.combo.turns.map((t) => `T${t.turn} ${(t.have * 100).toFixed(1)}%`).join(' · '));
  }
};
show('Your manabase', r.current);
show('Suggested manabase', r.suggested);
if (r.budget) {
  const m = (x) => formatMoney(x, currency);
  const none = [...new Set([...r.budget.currentUnpriced, ...r.suggested.unpriced])];
  if (r.current) console.log(`\nYour lands cost ${m(r.budget.currentCost)}.`);
  console.log(`The suggested lands cost ${m(r.suggested.cost)}${r.budget.owned ? ' on top of the lands you own' : ''} (budget ${m(limit)}).`);
  if (none.length) console.log(`  No price found, not counted: ${none.join(', ')}`);
  const u = r.suggested.unlimited;
  const value = (s) => pct(s.combo ? s.combo.turns.at(-1).win : s.castOnCurve).trim();
  console.log(u ? `${u.yours ? 'Your own lands stay ahead' : 'With no limit'}: ${m(u.cost)} for ${value(u.got)} instead of ${value(u.had)}${u.got.combo ? ' (combo done by the last turn)' : ' castable on curve'}: ${u.lands.map((l) => `${l.count} ${l.name}`).join(', ')}` : 'More money would not clearly help.');
}
if (r.suggested?.kept.length) console.log(`  kept as they are (they surveil, make two or more mana or do more than make mana; --swap-utility lets the search replace them): ${r.suggested.kept.join(', ')}`);
const main = r.suggested || r.current;
console.log(`\n${main.sim.games} games per manabase; ± is the 95% margin of error.`);
console.log('\nOn-curve castability (when held on its turn):');
for (const s of main.sim.spells.sort((a, b) => a.cmc - b.cmc)) console.log(`  ${pct(s.onCurve)} ±${(s.onCurveMoe * 100).toFixed(1).padStart(4)}  MV${s.cmc} ${s.copies}x ${s.name}${s.isDraw ? ' (draw)' : ''}${s.domain ? ' (domain)' : s.costReduction ? ' (cost reduction not modelled)' : s.free ? ' (usually free, not in the average)' : ''}${s.curveTurn !== s.cmc ? ` (checked turn ${s.curveTurn})` : ''}`);
if (r.landAdvice) {
  const a = r.landAdvice;
  console.log(`\nLands to play: ${a.count}${a.why === 'keep' ? '' : ` instead of ${r.landCount}`}${a.low < a.high ? ` (${a.low} to ${a.high} are about as good)` : ''}`);
}
console.log('\nLand count sweep:');
for (const s of r.sweep) console.log(`  ${s.lands} lands: on curve ${pct(s.castOnCurve)} · 4th land T4 ${pct(s.fourthLandOnTurn4)} · flood ${pct(s.floodRate)} · mana by T7 ${s.manaSpent.toFixed(1)}${s.combo ? ` · combo by T${s.combo.turns.length} ${pct(s.combo.turns.at(-1).win)}, by T${Math.ceil(s.combo.turns.length / 2)} ${pct(s.combo.turns[Math.ceil(s.combo.turns.length / 2) - 1].win)}` : ''}`);
if (r.playDraw) console.log('\nPlay or draw:');
for (const [side, where] of r.playDraw ? [['play', 'on the play'], ['draw', 'on the draw']] : []) {
  const s = r.playDraw.sides[side].curve, c = r.playDraw.cut[side];
  const pts = (get, k = 100) => { const d = (get(c.after.curve) - get(c.before.curve)) * k; return (d >= 0 ? '+' : '') + d.toFixed(k === 1 ? 2 : 1); };
  console.log(`  ${where}: on curve ${pct(s.castOnCurve)} · 4th land T4 ${pct(s.turns[3].hitLandDrop)} · mana by T7 ${s.manaSpent.toFixed(1)} · flood ${pct(s.floodRate)}`);
  console.log(c ? `    cut a land? ${{ yes: 'yes', close: 'close call', no: 'no' }[c.answer]}, best cut ${c.cut}: on curve ${pts((x) => x.castOnCurve)} pts, mana by T7 ${pts((x) => x.manaSpent, 1)}${c.others.length ? `; about as good: ${c.others.join(', ')}` : ''}` : '    every land stays (they surveil, make two or more mana, do more than make mana, or are locked)');
}
if (r.drawSpells.length) console.log('\nDraw spells: ' + r.drawSpells.map((d) => `${d.name} (${d.effect})`).join('; '));
