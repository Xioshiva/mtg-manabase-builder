import { parseDecklist, cardKey, formatDecklist, changeCount, replaceLands, keepPool } from './lib/decklist.js';
import { FORMATS } from './lib/formats.js';
import { normalizeCard, isBasicName } from './lib/cards.js';
import { detectFormat, describeDetected } from './lib/detect.js';
import { recognizeDeckLink, linkProblem, goldfishExport } from './lib/importers.js';
import { buildModel, runAnalysis, commandersOf, namesToLookUp } from './lib/analysis.js';
import { createDeckStore } from './lib/deckstore.js';
import { parseCombos, resolveCombos } from './lib/combo.js';
import { shareLink, isShareHash, readShareHash } from './lib/sharelink.js';
import { parseBudget, formatMoney } from './lib/budget.js';
import { landOptions, landsForColor } from './lib/lands.js';
import { drawComboBox, MODE_TEXT } from './combo-box.js';
import { renderEditor, bindEditor, isLandCard } from './editor.js';
import { SAMPLE, LIMITED_SAMPLE, getCards, cachedCards, notOnScryfall, deckColorsOf, legalLands, pricedLands, pct, esc, pips, THREADS, startPool, drawStrip, onPictures } from './shared.js';
import { commanderTables } from './commander-odds.js';
import { playDrawTable, cutCards } from './play-draw.js';

const $ = (id) => document.getElementById(id);

for (const f of Object.values(FORMATS)) {
  const o = document.createElement('option');
  o.value = f.id;
  o.textContent = f.status === 'ready' ? f.label ?? f.name : `${f.name} (preview)`;
  $('format').append(o);
}

// Why a spell isn't checked on the turn equal to its mana value.
const checkedFor = (s) => (s.altCost ? ` for its ${s.altCost === 'other' ? 'cheaper' : s.altCost} cost` : s.hasX ? ' for X = 1' : ' for its extra cost');

function setStatus(text) { $('status').textContent = text; }
// Shows a card lookup, and clears it afterwards unless something else was written meanwhile.
let lookupText = '';
function lookupStatus(text) {
  if (text || $('status').textContent === lookupText) setStatus(text);
  lookupText = text;
}

const cls = (x) => (x >= 0.9 ? 'ok' : x >= 0.8 ? 'meh' : 'bad');

function delta(a, b, fmt = pct, invert = false) {
  if (a == null || b == null) return '';
  const d = b - a;
  if (Math.abs(d) < 0.0005) return '<span class="d muted">no change</span>';
  const good = invert ? d < 0 : d > 0;
  const shown = fmt === pct ? (d * 100).toFixed(1) + ' pts' : d.toFixed(1);
  return `<span class="d ${good ? 'up' : 'down'}">${d > 0 ? '+' : ''}${shown.replace('-', '−')}</span>`;
}

const pm = (x, fmt) => `<span class="moe">±${fmt(x)}</span>`;
const pts = (x) => (x * 100).toFixed(1);

function kpis(cur, sug) {
  // [label, value, margin of error (95%), format, lower is better]
  const rows = [
    ['Spells castable on curve', (r) => r.sim.castOnCurve, (r) => r.sim.castOnCurveMoe, pct, false],
    ['Colors OK when you had the lands', (r) => r.sim.colorConsistency, (r) => r.sim.colorConsistencyMoe, pct, false],
    ['4th land on turn 4', (r) => r.sim.turns[3].hitLandDrop, (r) => r.sim.turns[3].hitLandDropMoe, pct, false],
    ['Mana spent by turn 7', (r) => r.sim.manaSpent, (r) => r.sim.manaSpentMoe, (x) => x.toFixed(1), false],
    ['Mulligan rate', (r) => r.sim.mulliganRate, (r) => r.sim.mulliganRateMoe, pct, true],
    ['Flooded (lots of extra lands)', (r) => r.sim.floodRate, (r) => r.sim.floodRateMoe, pct, true],
    ['Life paid to lands per game', (r) => r.sim.lifePaidPerGame, null, (x) => x.toFixed(1), true],
  ];
  const main = sug || cur;
  return `<div class="kpis">${rows.map(([label, get, err, fmt, inv]) => `
    <div class="kpi"><div class="l">${label}</div><div class="v">${fmt(get(main))}${err ? ' ' + pm(err(main), fmt === pct ? (x) => pts(x) : (x) => x.toFixed(1)) : ''}</div>
    ${cur && sug ? `<div class="d">${delta(get(cur), get(sug), fmt === pct ? pct : null, inv)} <span class="muted">yours ${fmt(get(cur))}</span></div>` : ''}</div>`).join('')}</div>
    <p class="muted">± is the 95% margin of error.${cur && sug ? ' Both manabases play the same shuffled games, so the difference between them is more precise than either ± suggests.' : ''}</p>`;
}

const landNames = (rows) => rows.map((x) => `${x.count} ${esc(x.name.split(' // ')[0])}`).join(', ');
function landChangesText({ changes, rebuilt }, yours) {
  if (!yours) return '';
  if (!changes.in.length && !changes.out.length) return '';
  return `<p class="muted"><b>Out:</b> ${landNames(changes.out) || 'nothing'}. <b>In:</b> ${landNames(changes.in) || 'nothing'}.${rebuilt ? ' Building from scratch beat swapping lands one by one, so more of them change.' : ''}</p>`;
}

// How many lands to play, in one line at the top.
function countLine(r) {
  const a = r.landAdvice;
  if (!a) return '';
  const spells = Math.abs(a.count - r.landCount);
  const range = a.low < a.high ? ` Anything from ${a.low} to ${a.high} plays about as well.` : '';
  const text = a.why === 'keep' ? (r.currentLands === r.landCount ? `Your ${a.count} lands are the right number.` : `Play ${a.count} lands.`) : `Play ${a.count} lands instead of ${r.landCount}.`;
  return `<p class="howmany">${text}</p><p class="muted">${a.why === 'fewer' ? `That leaves room for ${spells} more spell${spells === 1 ? '' : 's'}.` : a.why === 'more' ? `Cut ${spells} spell${spells === 1 ? '' : 's'} for ${spells === 1 ? 'it' : 'them'}.` : ''}${range} <a href="#r-count">See why</a>.</p>`;
}

// Why that many: what the count gains and costs against the ones next to it, or against the deck's.
function countReason(r) {
  const a = r.landAdvice, row = (n) => r.sweep.find((s) => s.lands === n);
  const now = row(r.landCount), to = row(a.count);
  if (!now || !to) return '';
  const pts = (x) => `${Math.abs(x * 100).toFixed(1)} points`;
  const last = r.combo?.optimized && to.combo ? to.combo.turns.length : 0;
  const against = (x, y) => [ // x compared with y
    last ? `${x.combo.turns[last - 1].win >= y.combo.turns[last - 1].win ? 'complete the combo by turn ' + last + ' more often' : 'complete the combo by turn ' + last + ' less often'} (${pct(x.combo.turns[last - 1].win)} against ${pct(y.combo.turns[last - 1].win)})` : '',
    `cast spells on curve ${pts(x.castOnCurve - y.castOnCurve)} ${x.castOnCurve >= y.castOnCurve ? 'more' : 'less'} often`,
    `flood ${pts(x.floodRate - y.floodRate)} ${x.floodRate > y.floodRate ? 'more' : 'less'} often`,
  ].filter(Boolean).join(' and ');
  const lines = a.why === 'keep'
    ? [row(a.count + 1) && `<li>With one more land you ${against(row(a.count + 1), now)}.</li>`, row(a.count - 1) && `<li>With one fewer you ${against(row(a.count - 1), now)}.</li>`].filter(Boolean)
    : [`<li>With ${a.count} instead of ${r.landCount} you ${against(to, now)}.</li>`];
  return `<ul class="notes">${lines.join('')}</ul>`;
}

// The result in a sentence or two, before all the numbers.
function verdictText(r, cur, sug) {
  const main = sug || cur;
  const same = cur && sug && !sug.changes.in.length && !sug.changes.out.length;
  const keep = same ? '<b>Keep your lands.</b> The search found no swap that clearly helped. ' : '';
  const than = (get) => (cur && sug && !same ? `, compared with <b>${pct(get(cur))}</b> for yours` : '');
  if (r.combo?.optimized && main.combo) {
    const win = (x) => x.combo.turns.at(-1).win;
    return `<p class="lead">${keep}These lands complete your combo by turn ${main.combo.turns.length} in <b>${pct(win(main))}</b> of games${than(win)}.</p>`;
  }
  const onCurve = (x) => x.sim.castOnCurve;
  const keys = main.sim.spells.filter((s) => s.key);
  const was = cur && sug && !same ? new Map(cur.sim.spells.map((s) => [s.name, s.onCurve])) : null;
  const keyText = keys.length ? `<p>Your key card${keys.length > 1 ? 's' : ''}: ${keys.map((s) => `${esc(s.name.split(' // ')[0])} <b>${pct(s.onCurve)}</b>${was ? ` (${pct(was.get(s.name) ?? 0)} with yours)` : ''}`).join(', ')}.${sug ? ` ${keys.length > 1 ? 'Together they make' : 'It makes'} up half of the score the search works with.` : ''}</p>` : '';
  return `<p class="lead">${keep}These lands let you cast a spell on time <b>${pct(onCurve(main))}</b> of the time${than(onCurve)}.</p>
    <p class="muted">“On time”, or on curve, means on the turn equal to its mana value: a three-mana spell on turn 3.</p>${keyText}`;
}

// `than`: the lands to compare with, to mark what changed.
function landTable(lands, currency, than) {
  const price = (l) => (l.price === null ? 'no price' : l.price ? `${formatMoney(l.price, currency)} each` : '');
  const old = than && new Map(than.map((l) => [l.name, l.count]));
  return `<ul class="landrows">${lands.map((l) => {
    const d = old ? l.count - (old.get(l.name) || 0) : 0;
    return `<li><b class="n">${l.count}</b><span class="diff">${d ? (d > 0 ? '+' : '−') + Math.abs(d) : ''}</span>
      <span class="what">${esc(l.name)}<span class="how">${esc(l.how)}</span></span>
      <span class="end"><span>${pips(l.colors)}</span>${currency && price(l) ? `<span class="muted">${price(l)}</span>` : ''}</span></li>`;
  }).join('')}</ul>`;
}

// What the suggested lands cost, and what a bigger budget would buy.
function budgetSection(r, cur, sug) {
  const b = r.budget;
  if (!b || !sug) return '';
  const m = (x) => formatMoney(x, b.currency);
  const none = [...new Set([...b.currentUnpriced, ...sug.unpriced])];
  const value = (s) => (s.combo ? s.combo.turns[s.combo.turns.length - 1].win : s.castOnCurve);
  const u = sug.unlimited;
  const goal = u?.got.combo ? `of games with the combo done by turn ${u.got.combo.turns.length},` : 'of spells castable on curve,';
  return `<section class="panel" id="r-budget" data-nav="Budget"><h2>Budget</h2>
    <p>The suggested lands cost <b class="${sug.cost <= b.limit ? 'ok' : 'bad'}">${m(sug.cost)}</b>${b.owned ? ' on top of the lands you own' : ''}, with a budget of <b>${m(b.limit)}</b>.${cur ? ` The lands in your list are worth ${m(b.currentCost)}.` : ''}</p>
    ${u ? `<p>${u.yours ? `The lands in your list (<b>${m(u.cost)}</b>${b.owned ? ' to buy' : ''}) stay ahead: they reach` : `With no limit, the search would spend <b>${m(u.cost)}</b> and reach`} <b>${pct(value(u.got))}</b> ${goal} instead of ${pct(value(u.had))}.</p>
      ${u.yours ? '' : `<details><summary>See those lands</summary>${landTable(u.lands, b.currency)}</details>`}` : '<p>More money would not clearly help: the search found nothing better without a limit.</p>'}
    ${none.length ? `<p class="muted">Scryfall has no price for ${none.map(esc).join(', ')}, so ${none.length === 1 ? 'it is' : 'they are'} not in these totals.</p>` : ''}
    ${r.notes.filter((n) => /budget/.test(n)).map((n) => `<p class="muted">${esc(n)}</p>`).join('')}
    <p class="muted">Prices are Scryfall's daily prices for each land's cheapest printing, without shipping. Basic lands count as free, and spells aren't counted.</p></section>`;
}

// For each color short of sources, the best legal duals the deck doesn't play yet.
function shortHints(r) {
  const options = state.lands.options;
  const yours = r.current && r.current.sources;
  if (!yours || !options || !options.length) return '';
  const inDeck = new Set(state.deck.main.map((e) => cardKey(e.name)));
  const lines = r.colors.filter((c) => yours[c] < r.sourcesNeeded.need[c]).map((c) => {
    const picks = landsForColor(options, c).filter((o) => !inDeck.has(cardKey(o.name.split(' // ')[0]))).slice(0, 4);
    return picks.length ? `<li>Short on ${pips(c)} (${yours[c]} of ${r.sourcesNeeded.need[c]}): ${picks.map((o) => `${esc(o.name)} ${pips(o.colors)}`).join(', ')}</li>` : '';
  }).filter(Boolean);
  return lines.length ? `<h3>Dual lands that would help</h3><ul class="notes">${lines.join('')}</ul><p class="muted">All legal in ${esc(r.format)}. Add them by name, above your cards.</p>` : '';
}

// The odds of casting the commander by each turn, in the Commander formats.
function commanderSection(r, cur, sug) {
  const now = (sug || cur)?.commanders;
  if (!now) return '';
  return `<section class="panel" id="r-commander" data-nav="Commander"><h2>Casting your commander</h2>
    ${commanderTables(now, sug && cur ? cur.commanders : null, { title: sug ? 'Suggested' : 'Castable', onlyOne: r.format === FORMATS.duel.name })}</section>`;
}

// What the simulator understood of the typed combos.
function comboPieces(pieces) {
  return pieces.map((c) => c.pieces.map((p) => `<b>${p.names.map(esc).join(' or ')}</b> (${MODE_TEXT[p.mode]})`).join(' + ')).join('<br>');
}

function comboSection(r, cur, sug) {
  const info = r.combo;
  if (!info) return '';
  const problems = info.problems.length ? `<ul class="notes">${info.problems.map((p) => `<li>${esc(p)}</li>`).join('')}</ul>` : '';
  const main = sug || cur;
  if (!main?.combo) return `<section class="panel" id="r-combo" data-nav="Combo"><h2>Combo</h2>${problems}</section>`;
  const c = main.combo, old = cur && sug ? cur.combo : null;
  const last = c.turns[c.turns.length - 1];
  const half = c.turns.find((t) => t.win >= 0.5);
  const gap = last.have - last.win;
  const by = Object.entries(c.byCombo);
  const share = by.length > 1 ? `<p class="muted">Which one wins: ${by.sort((a, b) => b[1] - a[1]).map(([k, n]) => `${esc(info.pieces[k].text)} ${pct(n / by.reduce((a, x) => a + x[1], 0))}`).join(', ')}.</p>` : '';
  const best = r.sweep.filter((s) => s.combo).sort((a, b) => b.combo.score - a.combo.score)[0];
  const here = r.sweep.find((s) => s.delta === 0);
  const count = best && here?.combo && best.combo.score - here.combo.score > 2 * here.combo.scoreMoe
    ? `<p>With <b>${best.lands} lands</b> it gets there more often still (${pct(best.combo.turns[c.turns.length - 1].win)} by turn ${last.turn}). See “More or fewer lands?” below.</p>` : '';
  return `<section class="panel" id="r-combo" data-nav="Combo"><h2>Combo by turn</h2>${problems}
    <p>${comboPieces(info.pieces)}</p>
    <p>${half ? `At least half your games have completed it by <b>turn ${half.turn}</b>.` : `It is completed by turn ${last.turn} in <b>${pct(last.win)}</b> of games.`}
    ${c.avgTurn ? `When it comes together, that is on turn <b>${c.avgTurn.toFixed(1)}</b> on average.` : ''}
    ${gap > 0.02 ? `In ${pct(gap)} of games all the pieces were found by turn ${last.turn} but not the mana or colors for them.` : ''}</p>
    <p class="key"><span><i class="done"></i>Completed</span><span><i class="have"></i>Every piece found, with or without the mana</span></p>
    <div class="table-wrap"><table class="odds"><tr><th class="n">By turn</th>${old ? '<th class="n">Yours</th>' : ''}<th class="n">${sug ? 'Suggested' : 'Completed'}</th><th></th><th class="n">Pieces found</th></tr>
    ${c.turns.map((t, k) => `<tr><td class="n">${t.turn}</td>${old ? `<td class="n">${pct(old.turns[k].win)}</td>` : ''}<td class="n"><b>${pct(t.win)}</b> ${pm(t.moe, pts)}</td>
      <td class="wide"><div class="bar"><span class="have" style="width:${(t.have * 100).toFixed(1)}%"></span><span style="width:${(t.win * 100).toFixed(1)}%"></span></div></td><td class="n muted">${pct(t.have)}</td></tr>`).join('')}
    </table></div>
    <p class="muted">No opponent is simulated, so nothing gets countered or destroyed; read these as the best case.${info.optimized ? ' The suggested lands were picked for the combo, not for casting the rest of the deck on curve.' : ''}</p>${share}${count}</section>`;
}

let lastResult = null;
function clearResults() {
  const had = document.body.classList.contains('has-results');
  lastResult = null;
  $('results').innerHTML = '';
  document.body.classList.remove('has-results');
  // The results were above the deck, so the page just got shorter: go back to where the deck is.
  if (had) document.querySelector('.deck').scrollIntoView();
}
// What an analysis depends on, to tell whether the deck changed after it.
const analyzedKey = (format, main) => [format, ...main.map((e) => `${e.count} ${cardKey(e.name)}`).sort()].join('\n');

function render(r) {
  lastResult = r;
  const cur = r.current, sug = r.suggested;
  const html = [];
  const problems = [];
  if (r.unknown.length) problems.push(`Not found on Scryfall (ignored): ${r.unknown.map(esc).join(', ')}`);
  if (r.illegal.length) problems.push(`Not legal in ${r.format}: ${r.illegal.map(esc).join(', ')}`);
  problems.push(...r.warnings.map(esc));
  if (problems.length) html.push(`<section class="panel notice"><h2>Check your list</h2><ul class="notes">${problems.map((p) => `<li>${p}</li>`).join('')}</ul></section>`);

  const count = (lands) => lands.reduce((a, l) => a + l.count, 0);
  html.push(`<section class="panel verdict" id="r-lands" data-nav="Lands"><h2>${sug ? 'Suggested manabase' : 'Your manabase'}</h2>
    ${r.partial ? `<p class="working" role="status">These are the numbers for your own list. ${$('optimize').checked ? 'Still looking for better lands and the right number of them…' : 'Still working out the right number of lands…'}</p>` : countLine(r)}${verdictText(r, cur, sug)}${kpis(cur, sug)}
    <div class="grid">
      ${sug ? `<div><h3>Suggested, ${count(sug.lands)} lands</h3>${landTable(sug.lands, r.budget?.currency, cur?.lands)}
        ${landChangesText(sug, cur)}
        ${sug.locked && sug.locked.length ? `<p class="muted">Kept as you locked them: ${sug.locked.map(esc).join(', ')}.</p>` : ''}
        ${sug.kept && sug.kept.length ? `<p class="muted">Kept as they are because they surveil, make two or more mana or do more than make mana, which the odds don't show: ${sug.kept.map(esc).join(', ')}.</p>` : ''}
        <button id="applySuggested">Use these lands in my list</button>
        <p class="hint after">Or <a href="tune.html">try your own swaps</a> on the Tune page, starting from your list.</p>
        <details class="astext"><summary>Show as text to copy</summary><div class="landlist" id="landlist">${sug.lands.map((l) => `${l.count} ${esc(l.name.split(' // ')[0])}`).join('\n')}</div></details>
      </div>` : ''}
      ${cur ? `<div><h3>Yours, ${count(cur.lands)} lands</h3>${landTable(cur.lands, r.budget?.currency)}</div>` : ''}
    </div></section>`);

  const rec = r.recommendedLands;
  html.push(`<section class="panel" id="r-sources" data-nav="Color sources"><h2>Land count and color sources</h2>
    <p>Your spells average <b>${r.stats.avgCmc.toFixed(2)}</b> mana value with <b>${r.stats.cheapDrawOrRamp}</b> cheap draw or ramp spells${r.stats.mdfc ? ` and <b>${r.stats.mdfc}</b> spell/land double-faced cards` : ''}.
    Frank Karsten's formula, a common starting point, suggests <b>${rec.count} lands</b> (${rec.exact.toFixed(1)}${rec.mdfcCredit ? `, minus ${rec.mdfcCredit} for the double-faced cards` : ''}).${rec.usual === null ? '' : ` Commander decks like this one usually play about <b>${rec.usual}</b>.`}
    ${r.currentLands ? `You play <b>${r.currentLands}</b>.` : ''} The simulation used <b>${r.landCount}</b>.${r.landAdvice ? ` The formula only looks at mana value and cheap draw; <a href="#r-count">the count at the top</a> also weighs how your own deck plays.` : ''}</p>
    <div class="table-wrap"><table><tr><th>Color</th><th class="n">Sources needed (90%)</th>${cur ? '<th class="n">Yours</th>' : ''}${sug ? '<th class="n">Suggested</th>' : ''}<th>Hardest card</th></tr>
    ${r.colors.map((c) => {
      const need = r.sourcesNeeded.need[c];
      const mark = (n) => `<span class="${n >= need ? 'ok' : n >= need - 2 ? 'meh' : 'bad'}">${n}</span>`;
      return `<tr><td>${pips(c)}</td><td class="n">${need}</td>${cur ? `<td class="n">${mark(cur.sources[c])}</td>` : ''}${sug ? `<td class="n">${mark(sug.sources[c])}</td>` : ''}<td class="muted">${esc(r.sourcesNeeded.why[c] || '').replace(/\{([WUBRGC])\}/g, (_, m) => pips(m))}</td></tr>`;
    }).join('')}</table></div>
    <p class="muted">Sources needed is a quick probability estimate; the simulated numbers are the real test.${FORMATS.limited.name === r.format ? ' A splash of a card or two plays with fewer: about three sources is the usual minimum, and the search never takes one below that.' : ''}</p>
    ${shortHints(r)}
  </section>`);

  html.push(budgetSection(r, cur, sug));
  html.push(commanderSection(r, cur, sug));
  html.push(comboSection(r, cur, sug));

  const spellsCur = cur ? new Map(cur.sim.spells.map((s) => [s.name, s])) : new Map();
  const main = sug || cur;
  html.push(`<section class="panel" id="r-spells" data-nav="Spells"><h2>Can you cast each spell on curve?</h2>
    <p class="muted">When you hold the card on the turn equal to its mana value, how often can your lands pay for it? “Lands but not colors” counts games where you had enough lands but the wrong colors or a tapped land.</p>
    <div class="table-wrap"><table><tr><th>Spell</th><th class="n">Mana value</th><th class="n">Copies</th>${cur && sug ? '<th class="n">Yours</th>' : ''}<th class="n">${sug ? 'Suggested' : 'Castable'}</th><th class="n">Lands but not colors</th><th></th></tr>
    ${main.sim.spells.sort((a, b) => a.cmc - b.cmc || a.name.localeCompare(b.name)).map((s) => {
      const c = spellsCur.get(s.name);
      const colorFail = s.enoughLands * (1 - s.onCurveGivenEnough);
      const tags = [s.isDraw && 'draw', (s.domain ? 'cheaper with more basic land types' : s.costReduction && 'cost reduction not modelled, left out of the average'), s.free && 'usually cast for free, left out of the average', s.curveTurn !== s.cmc && `checked on turn ${s.curveTurn}${s.domain ? '' : checkedFor(s)}`].filter(Boolean);
      return `<tr><td>${esc(s.name)}${tags.length ? ` <span class="muted">(${tags.join('; ')})</span>` : ''}</td><td class="n">${s.cmc}</td><td class="n">${s.copies}</td>
        ${cur && sug ? `<td class="n ${cls(c ? c.onCurve : 0)}">${c ? pct(c.onCurve) : '–'}</td>` : ''}
        <td class="n ${cls(s.onCurve)}">${pct(s.onCurve)} ${pm(s.onCurveMoe, pts)}</td><td class="n">${pct(colorFail)}</td>
        <td><div class="bar"><span style="width:${(s.onCurve * 100).toFixed(0)}%"></span></div></td></tr>`;
    }).join('')}</table></div></section>`);

  html.push(`<section class="panel" id="r-drops" data-nav="Land drops"><h2>Land drops by turn</h2><div class="table-wrap"><table>
    <tr><th>Turn</th>${main.sim.turns.map((t) => `<th class="n">${t.turn}</th>`).join('')}</tr>
    ${cur && sug ? `<tr><td>Hit land drop (yours)</td>${cur.sim.turns.map((t) => `<td class="n">${pct(t.hitLandDrop)}</td>`).join('')}</tr>` : ''}
    <tr><td>Hit land drop${cur && sug ? ' (suggested)' : ''}</td>${main.sim.turns.map((t) => `<td class="n">${pct(t.hitLandDrop)}</td>`).join('')}</tr>
    <tr><td class="muted">Margin of error (±)</td>${main.sim.turns.map((t) => `<td class="n muted">${pts(t.hitLandDropMoe)}</td>`).join('')}</tr>
    <tr><td>Total mana spent</td>${main.sim.turns.map((t) => `<td class="n">${t.manaSpent.toFixed(1)}</td>`).join('')}</tr>
    </table></div>
    <p class="muted">${main.sim.games.toLocaleString()} games. Draw and selection spells cast per game: ${main.sim.drawSpellsPerGame.toFixed(2)}, extra cards drawn: ${main.sim.extraCardsPerGame.toFixed(2)}. Average opening hand kept: ${main.sim.avgKept.toFixed(2)} cards.</p></section>`);

  const advice = r.landAdvice;
  if (r.sweep.length) html.push(`<section class="panel" id="r-count" data-nav="Land count"><h2>How many lands?</h2>
    ${advice ? `<p class="lead">${advice.why === 'keep' ? `<b>${advice.count}</b> is the right number for this deck.` : `<b>${advice.count}</b> would suit this deck better than ${r.landCount}.`}${advice.low < advice.high ? ` From ${advice.low} to ${advice.high} the difference is too small to matter.` : ''}</p>${countReason(r)}
    ${advice.why === 'keep' ? '' : `<p><button id="tryCount" class="secondary" data-count="${advice.count}">Find the best ${advice.count} lands</button></p>`}
    <p class="muted">${r.combo?.optimized ? 'Picked for how often and how early the combo comes together.' : `More lands always make more spells castable on curve, so that number alone can't pick a count. This weighs it against flooding and the mana you spend by turn 5, and ${rec.usual === null ? `stays near Karsten's formula (${rec.count})` : `aims between Karsten's formula (${rec.count}) and what Commander decks like this one usually play (${rec.usual})`} unless your deck gives a reason not to.`}</p>` : ''}
    <p class="muted">Below, lands trade places with spells of about average cost.</p>
    <div class="table-wrap"><table><tr><th class="n">Lands</th><th class="n">Castable on curve</th><th class="n">4th land on turn 4</th><th class="n">Flooded</th><th class="n">Mana spent by T7</th>${r.combo?.turns ? `<th class="n">Combo by T${Math.ceil(r.combo.turns / 2)}</th><th class="n">Combo by T${r.combo.turns}</th>` : ''}</tr>
    ${r.sweep.map((s) => `<tr${s.delta === 0 ? ' class="now"' : ''}><td class="n">${s.lands}</td><td class="n">${pct(s.castOnCurve)}</td><td class="n">${pct(s.fourthLandOnTurn4)}</td><td class="n">${pct(s.floodRate)}</td><td class="n">${s.manaSpent.toFixed(1)}</td>${s.combo ? `<td class="n">${pct(s.combo.turns[Math.ceil(r.combo.turns / 2) - 1].win)}</td><td class="n">${pct(s.combo.turns[r.combo.turns - 1].win)}</td>` : ''}</tr>`).join('')}
    </table></div></section>`);

  if (r.playDraw) html.push(`<section class="panel" id="r-playdraw" data-nav="Play or draw"><h2>Play or draw</h2>
    ${playDrawTable(r.playDraw.sides)}
    <h3>Can you cut a land?</h3>
    ${cutCards(r.playDraw.cut, { lands: count((sug || cur).lands) })}</section>`);

  if (!r.partial) html.push(`<section class="panel" id="r-draw" data-nav="Card draw"><h2>Draw spells and tutors</h2>
    ${r.drawSpells.length ? `<div class="table-wrap"><table><tr><th>Card</th><th class="n">Copies</th><th class="n">Mana value</th><th>Read as</th></tr>
    ${r.drawSpells.map((d) => `<tr><td>${esc(d.name)}</td><td class="n">${d.count}</td><td class="n">${d.cmc}</td><td>${esc(d.effect)}</td></tr>`).join('')}</table></div>` : '<p class="muted">None found in this list.</p>'}
    ${r.notes.length ? `<h3>Notes</h3><ul class="notes">${[...new Set(r.notes)].map((n) => `<li>${esc(n)}</li>`).join('')}</ul>` : ''}
  </section>`);

  $('results').innerHTML = html.join('');
  const nav = [...$('results').querySelectorAll('[data-nav]')].map((el) => `<a href="#${el.id}">${el.dataset.nav}</a>`).join('');
  $('results').insertAdjacentHTML('afterbegin', `<nav class="jump" aria-label="Results">${nav}<a href="#deckEditor">Edit my deck</a></nav>`);
  document.body.classList.add('has-results');
}

let pool = null;
let runId = 0; // a newer run makes an older one's results stale
async function run() {
  flushTyping();
  if (detecting) { // the format of a deck that just came in is still being worked out
    $('run').disabled = true;
    await refresh();
    $('run').disabled = false;
  }
  const text = $('deck').value;
  const id = ++runId;
  let shown = false; // whether the deck's own numbers are on the page already
  saveWorkingDeck();
  const parsed = parseDecklist(text);
  if (!parsed.main.length) { setStatus('Paste a decklist first, or load the sample deck.'); askForPaste(); $('deck').scrollIntoView({ block: 'center' }); return; }
  const format = FORMATS[$('format').value];
  let limit = null;
  try {
    if ($('optimize').checked && !format.fromPool) limit = parseBudget($('budget').value);
  } catch (err) {
    setStatus(err.message);
    $('moreOptions').open = true;
    $('budget').focus();
    return;
  }
  const currency = $('currency').value;
  $('run').disabled = true;
  try {
    const commanders = commandersOf(parsed, format);
    const { map } = await getCards(namesToLookUp(parsed, format), lookupStatus);
    let candidateCards = [], prices = null;
    if (limit !== null) {
      setStatus('Looking up land prices…');
      const own = [...map.values()].filter((c) => isLandCard(c) && !/\bBasic\b/.test(c.type_line || '')).map((c) => c.name);
      const priced = await pricedLands(format, deckColorsOf([...parsed.main, ...commanders], map), own, currency);
      candidateCards = priced.lands;
      prices = priced.prices;
    } else if ($('optimize').checked && !format.fromPool) {
      const colors = deckColorsOf([...parsed.main, ...commanders], map);
      if (colors.length > 1) {
        setStatus('Looking up dual lands legal in ' + format.name + '…');
        candidateCards = await legalLands(format, colors);
      }
    }
    if (pool) pool.close();
    pool = startPool();
    const threads = `${THREADS} thread${THREADS === 1 ? '' : 's'}`;
    setStatus(`Simulating on ${threads}…`);
    const built = buildModel(parsed, map, format);
    const found = { unknown: built.unknown, illegal: built.illegal, warnings: built.warnings, analyzed: analyzedKey(format.id, parsed.main) };
    const result = await runAnalysis({
      model: built.model, mode: $('mode').value, candidateCards,
      games: Number($('games').value), play: $('play').value,
      landCount: Number($('landCount').value) || undefined, optimize: $('optimize').checked, keepUtility: $('keepUtility').checked,
      lockedLands: parsed.main.filter((e) => state.locks.has(cardKey(e.name))).map((e) => e.name),
      combo: $('combo').value.trim() ? { text: $('combo').value, turns: Number($('comboTurns').value), optimize: $('comboGoal').value === 'combo' } : null,
      budget: limit === null ? null : { limit, prices, currency, owned: $('owned').checked },
      sim: pool,
      keyCards: [...state.keys],
      // Your own numbers take seconds and the search takes longer, so they don't wait for it.
      onCurrent: (partial) => {
        if (id !== runId) return;
        shown = true;
        render({ ...partial, ...found });
        $('results').scrollIntoView();
      },
      onProgress: (p) => { if (id === runId) setStatus(`${p.stage}${p.iter ? ` (step ${p.iter})` : ''} on ${threads}…`); },
    });
    if (id !== runId) return;
    // Someone who has read on into their own numbers stays where they are.
    const reading = shown && $('results').getBoundingClientRect().top < -200;
    const at = window.scrollY;
    render({ ...result, ...found });
    setStatus('Done.');
    if (reading) window.scrollTo(0, at);
    else $('results').scrollIntoView(); // no glide: they went in above the deck, which already moved the page
  } catch (err) {
    if (id !== runId) return;
    setStatus('Error: ' + err.message);
    $('results').querySelector('.working')?.remove();
    console.error(err);
  } finally {
    if (id === runId) {
      $('run').disabled = false;
      if (pool) { pool.close(); pool = null; }
    }
  }
}

// The online version (Cloudflare) can import Moxfield links; Moxfield refuses the local server.
const ONLINE = location.protocol === 'https:';
$('importHelp').hidden = ONLINE;

// What the import is doing, right under its button. (The status line by Analyze can be off screen.)
function importStatus(text, bad = false) {
  $('importStatus').textContent = text;
  $('importStatus').classList.toggle('bad', bad);
}

// Opens the box with its old list selected, so pasting replaces it.
function askForPaste() {
  showView('text');
  $('deck').focus({ preventScroll: true });
  $('deck').select();
}

// MTGGoldfish can't be imported from, so this links to the deck's list for the person to copy.
function pasteFromGoldfish(url) {
  importStatus('MTGGoldfish doesn\'t let apps read its decks, but you can copy it over: open ');
  const a = document.createElement('a');
  Object.assign(a, { href: url, target: '_blank', rel: 'noopener', textContent: 'this deck\'s Arena export' });
  $('importStatus').append(a, ', copy the list and paste it in the box below.');
  askForPaste();
}

async function importLink() {
  const link = $('deckLink').value.trim();
  const goldfish = goldfishExport(link);
  if (goldfish) { pasteFromGoldfish(goldfish); return; }
  const known = recognizeDeckLink(link);
  if (!known) { importStatus(linkProblem(link), true); $('deckLink').focus(); return; }
  $('importLink').disabled = true;
  importStatus(`Importing from ${known.site}…`);
  try {
    const res = await fetch(`/api/deck?url=${encodeURIComponent(link)}`).catch(() => { throw new Error(ONLINE ? 'the site isn\'t answering; check your internet connection' : 'the app isn\'t answering; is its black window still open?'); });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `server returned ${res.status}`);
    const stated = FORMATS[body.format];
    if (stated) setFormat(stated.id);
    state.locks.clear();
    state.keys.clear();
    startNewDeck(body.name || '');
    detecting = !stated;
    setDeckText(body.text);
    showView('cards');
    importStatus(`Imported ${body.name || 'deck'} from ${known.site}.${stated ? ` It's a ${stated.name} deck.` : ''}`);
  } catch (err) {
    // Pasting always works, so open the box for it.
    const how = known.site === 'Moxfield' ? 'In Moxfield, use Export, then Copy for MTGA,' : 'On MTGTop8, open the deck and use its MTGO export,';
    importStatus(`Couldn't import from ${known.site}: ${err.message}. ${how} and paste the list in the box below.`, true);
    askForPaste();
  } finally {
    $('importLink').disabled = false;
  }
}

$('importLink').addEventListener('click', importLink);
$('deckLink').addEventListener('keydown', (e) => { if (e.key === 'Enter') importLink(); });
$('run').addEventListener('click', run);
$('sample').addEventListener('click', () => {
  state.locks.clear();
  state.keys.clear();
  startNewDeck('');
  setDeckText(isPool() ? LIMITED_SAMPLE : SAMPLE);
  showView('cards');
});

$('tryIt').addEventListener('click', () => $('sample').click());

// ---- Deck editor: the text box and the card view show the same deck. ----

const state = {
  deck: parseDecklist(''),
  cards: new Map(), // cardKey -> Scryfall card
  locks: new Set(), // cardKey of lands the search must not change
  keys: new Set(), // cardKey of the spells that matter most to the player
  lands: { key: '', options: [] }, // legal duals for the deck's colors
};
const store = createDeckStore();
let refreshId = 0;
let detecting = false; // whether to work out the format once the new deck's cards are looked up
let openedName = null; // the saved deck now in the editor, if any
let typing = null; // pending update from the text box

// A deck that didn't come from the saved list: forget the old results and saved name.
function startNewDeck(name) {
  detecting = false;
  setStatus('');
  importStatus('');
  clearResults();
  openedName = null;
  setCombo('');
  $('deckName').value = name;
  $('savedDecks').value = '';
  $('deleteDeck').disabled = true;
}

// Applies what was typed in the text box right away instead of after the pause.
function flushTyping() {
  if (typing === null) return;
  clearTimeout(typing);
  typing = null;
  setDeckText($('deck').value);
}

function saveWorkingDeck() {
  $('shareBox').hidden = true; // its link is for the deck as it was
  try {
    localStorage.setItem('manabase-deck', $('deck').value);
    localStorage.setItem('manabase-locks', JSON.stringify([...state.locks]));
    localStorage.setItem('manabase-keys', JSON.stringify([...state.keys]));
    localStorage.setItem('manabase-format', $('format').value);
    localStorage.setItem('manabase-combo', $('combo').value);
    localStorage.setItem('manabase-budget', JSON.stringify({ limit: $('budget').value, currency: $('currency').value, owned: $('owned').checked }));
  } catch {}
}

// Limited decks come from a pool, so the prices go and the sideboard counts (see formats.js).
const isPool = () => !!FORMATS[$('format').value].fromPool;
function setFormat(id) {
  $('format').value = id;
  document.body.classList.toggle('pool', isPool());
  document.body.classList.toggle('multiplayer', FORMATS[id].multiplayer);
}
// Puts back what a change of the main deck took from the pool, or added to it.
const inPool = (before, after) => (isPool() ? keepPool(before, after, isBasicName) : after);

// The budget is part of the search, so it is off without it.
function budgetState() {
  for (const id of ['budget', 'currency', 'owned']) $(id).disabled = !$('optimize').checked;
}
$('optimize').addEventListener('change', budgetState);

// What an empty land count means depends on what to do.
function landCountHint() { $('landCount').placeholder = $('mode').value === 'build' ? 'Auto' : 'Same as now'; }
$('mode').addEventListener('change', landCountHint);
landCountHint(); // the browser may restore the choice on a reload

// ---- The combo box ----
function setCombo(text) {
  $('combo').value = text;
  $('comboBox').open = !!text;
  readCombo();
}

// Draws the combo builder, using the cards already looked up.
function readCombo() {
  const played = [...commandersOf(state.deck, FORMATS[$('format').value]), ...state.deck.main];
  const list = played.map((e) => ({ name: e.name, count: e.count, card: state.cards.get(cardKey(e.name)) })).filter((e) => e.card)
    .map((e) => ({ ...e, def: normalizeCard(e.card, e.count) }));
  const combos = parseCombos($('combo').value);
  drawComboBox(list, combos.length && list.length ? resolveCombos(combos, list.map((e) => e.def)).problems : []);
}

$('combo').addEventListener('input', () => { readCombo(); saveWorkingDeck(); });

function drawEditor() {
  readCombo();
  // The rest of the deck's buttons only mean something once there is a deck.
  const loaded = state.deck.main.length > 0;
  $('intro').hidden = loaded;
  for (const id of ['shareDeck', 'downloadDeck', 'sample']) $(id).hidden = !loaded;
  $('namingBox').hidden = !loaded;
  drawStrip(state.deck.main.map((e) => ({ ...e, card: state.cards.get(cardKey(e.name)) })).filter((e) => isBasicName(e.name) || isLandCard(e.card)));
  renderEditor($('editor'), {
    deck: state.deck, cards: state.cards, locks: state.locks, keys: state.keys, notFound: notOnScryfall, pool: isPool(),
  });
}

onPictures(drawEditor);

// Fetches card data for anything new, then the legal duals for the deck's colors, which the
// results suggest from when a color is short of sources.
// Locks stay set when a land leaves the deck, so taking the last copy out and putting
// it back keeps the lock; only locked lands still in the main deck are used.
async function refresh() {
  const id = ++refreshId;
  const d = state.deck;
  const names = ['commander', 'companion', 'main', 'sideboard', 'maybeboard'].flatMap((s) => d[s] || []).map((e) => e.name);
  // Draw at once from what this browser already has; new cards appear after the lookup.
  state.cards = cachedCards(names);
  drawEditor();
  let cards = state.cards;
  try {
    cards = (await getCards(names, lookupStatus)).map;
  } catch (err) {
    if (id === refreshId) setStatus(`Couldn't reach Scryfall for card data (${err.message}).`);
  }
  if (id !== refreshId) return;
  state.cards = cards;
  if (detecting) pickFormat();
  drawEditor();

  const format = FORMATS[$('format').value];
  const colors = deckColorsOf([...d.main, ...d.commander], state.cards);
  const key = `${format.id}-${colors.join('')}`;
  if (key === state.lands.key) return;
  if (colors.length < 2 || format.fromPool) { state.lands = { key, options: [] }; return; }
  const entry = { key, options: null };
  state.lands = entry;
  try {
    entry.options = landOptions(await legalLands(format, colors), colors, format);
  } catch {
    // An empty key makes the next refresh try again.
    entry.options = [];
    entry.key = '';
  }
}

// Sets the format of a deck that was just imported or pasted, and says so under the Import button.
function pickFormat() {
  detecting = false;
  const found = detectFormat(state.deck, state.cards, $('format').value);
  if (!found) return;
  setFormat(found.format);
  saveWorkingDeck();
  importStatus(`${$('importStatus').textContent} ${describeDetected(found)}`.trim());
}

function setDeckText(text) {
  $('deck').value = text;
  state.deck = parseDecklist(text);
  saveWorkingDeck();
  return refresh();
}

function setDeck(deck) {
  state.deck = deck;
  $('deck').value = formatDecklist(deck);
  saveWorkingDeck();
  return refresh();
}

function showView(which) {
  const cards = which === 'cards';
  if (cards) flushTyping();
  $('cardsView').hidden = !cards;
  $('textView').hidden = cards;
  $('viewCards').setAttribute('aria-selected', String(cards));
  $('viewText').setAttribute('aria-selected', String(!cards));
}

bindEditor($('editor'), {
  change(section, name, delta) {
    flushTyping();
    const next = changeCount(state.deck, section, name, delta);
    setDeck(section === 'main' ? inPool(state.deck, next) : next);
  },
  play(name) {
    flushTyping();
    setDeck(inPool(state.deck, changeCount(state.deck, 'main', name, 1)));
  },
  lock(name) {
    flushTyping();
    const k = cardKey(name);
    if (state.locks.has(k)) state.locks.delete(k); else state.locks.add(k);
    saveWorkingDeck();
    drawEditor();
  },
  star(name) {
    flushTyping();
    const k = cardKey(name);
    if (state.keys.has(k)) state.keys.delete(k); else state.keys.add(k);
    saveWorkingDeck();
    drawEditor();
  },
});

$('viewCards').addEventListener('click', () => showView('cards'));
$('viewText').addEventListener('click', () => showView('text'));

// Pasting over the whole list is a new deck: it shouldn't keep the old one's name, combo or locks.
$('deck').addEventListener('paste', (e) => {
  const box = e.target;
  if (box.selectionStart > 0 || box.selectionEnd < box.value.length) return;
  state.locks.clear();
  state.keys.clear();
  startNewDeck('');
  detecting = true;
});
$('deck').addEventListener('input', () => {
  importStatus('');
  clearTimeout(typing);
  typing = setTimeout(() => { typing = null; setDeckText($('deck').value); }, 500);
});
$('format').addEventListener('change', () => { detecting = false; setFormat($('format').value); state.lands = { key: '', options: [] }; saveWorkingDeck(); refresh(); });

$('results').addEventListener('click', (e) => {
  if (e.target.id === 'tryCount') {
    $('landCount').value = e.target.dataset.count;
    $('moreOptions').open = true; // the count stays set, so it shouldn't be out of sight
    run();
    return;
  }
  if (e.target.id !== 'applySuggested' || !lastResult?.suggested) return;
  flushTyping();
  if (analyzedKey($('format').value, state.deck.main) !== lastResult.analyzed
    && !confirm('Your deck or format changed after this analysis. Use its lands anyway?')) return;
  const rows = lastResult.suggested.lands.map((l) => ({ name: l.name.split(' // ')[0], count: l.count }));
  const isLand = (name) => isBasicName(name) || isLandCard(state.cards.get(cardKey(name)));
  const deck = inPool(state.deck, replaceLands(state.deck, isLand, rows));
  lastResult.analyzed = analyzedKey($('format').value, deck.main);
  setDeck(deck);
  showView('cards');
  setStatus('Your list now has the suggested lands. Analyze again to check it.');
  $('editor').querySelector('[data-group="Lands"]')?.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
});

// Adding a card by name, with Scryfall's autocomplete for suggestions.
let suggestTimer = null;
$('addCard').addEventListener('input', () => {
  clearTimeout(suggestTimer);
  const q = $('addCard').value.trim();
  if (q.length < 2) return;
  suggestTimer = setTimeout(async () => {
    try {
      const res = await fetch(`https://api.scryfall.com/cards/autocomplete?q=${encodeURIComponent(q)}`);
      const body = await res.json();
      $('addCardList').innerHTML = (body.data || []).slice(0, 12).map((n) => `<option value="${esc(n)}">`).join('');
    } catch {}
  }, 250);
});
function addCard() {
  const name = $('addCard').value.trim();
  if (!name) return;
  flushTyping();
  $('addCard').value = '';
  setDeck(inPool(state.deck, changeCount(state.deck, 'main', name, 1)));
}
$('addCardBtn').addEventListener('click', addCard);
$('addCard').addEventListener('keydown', (e) => { if (e.key === 'Enter') addCard(); });

// Saved decks live in this browser's storage.
function listSaved(selected = '') {
  const decks = store.list();
  $('savedBox').hidden = !decks.length;
  $('savedDecks').innerHTML = `<option value="">${decks.length ? 'Open a saved deck…' : 'No saved decks yet'}</option>`
    + decks.map((d) => `<option value="${esc(d.name)}"${d.name === selected ? ' selected' : ''}>${esc(d.name)}${FORMATS[d.format] ? ` (${esc(FORMATS[d.format].name)})` : ''}</option>`).join('');
  $('deleteDeck').disabled = !selected;
}
$('savedDecks').addEventListener('change', () => {
  const entry = store.get($('savedDecks').value);
  $('deleteDeck').disabled = !entry;
  if (!entry) return;
  detecting = false;
  if (FORMATS[entry.format]) setFormat(entry.format);
  state.locks = new Set((entry.locks || []).map(cardKey));
  state.keys = new Set((entry.keys || []).map(cardKey));
  clearResults();
  openedName = entry.name;
  $('deckName').value = entry.name;
  setCombo(entry.combo);
  setDeckText(entry.text);
  showView('cards');
  setStatus(`Opened "${entry.name}".`);
});
$('saveDeck').addEventListener('click', () => {
  flushTyping();
  // Saving under the name of a different saved deck replaces it, so ask first.
  const other = store.get($('deckName').value);
  if (other && other.name.toLowerCase() !== (openedName || '').toLowerCase() && (other.text !== $('deck').value || other.combo !== $('combo').value.trim())
    && !confirm(`You already have a saved deck called "${other.name}". Replace it with this one?`)) return;
  try {
    const saved = store.save({
      name: $('deckName').value, text: $('deck').value, format: $('format').value,
      locks: state.deck.main.filter((e) => state.locks.has(cardKey(e.name))).map((e) => e.name),
      keys: [...state.deck.commander, ...state.deck.main].filter((e) => state.keys.has(cardKey(e.name))).map((e) => e.name),
      combo: $('combo').value.trim(),
    });
    openedName = saved.name;
    listSaved(saved.name);
    setStatus(`Saved "${saved.name}".`);
  } catch (err) {
    setStatus(err.message);
    $('deckName').focus();
  }
});
$('deleteDeck').addEventListener('click', () => {
  const name = $('savedDecks').value;
  if (!name || !confirm(`Delete the saved deck “${name}”?`)) return;
  store.remove(name);
  if (openedName && openedName.toLowerCase() === name.toLowerCase()) openedName = null;
  listSaved();
  setStatus(`Deleted “${name}”.`);
});
$('downloadDeck').addEventListener('click', () => {
  const name = $('deckName').value.trim() || 'deck';
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([$('deck').value], { type: 'text/plain' }));
  a.download = `${name.replace(/[\\/:*?"<>|]+/g, '-')}.txt`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});

// ---- Sharing a deck as a link (see lib/sharelink.js) ----

// A link to the app on your own computer would open nothing for anyone else.
const SHARE_PAGE = ONLINE ? location.origin + location.pathname : 'https://mtg-manabase-builder.manabase.workers.dev/';

$('shareDeck').addEventListener('click', async () => {
  flushTyping();
  if (!state.deck.main.length) { setStatus('Load a deck first, then share it.'); return; }
  let link;
  try {
    link = await shareLink(SHARE_PAGE, { name: $('deckName').value, format: $('format').value, text: $('deck').value, combo: $('combo').value });
  } catch (err) {
    setStatus(`Couldn't make a link: ${err.message}`);
    return;
  }
  $('shareBox').hidden = false;
  $('shareLink').value = link;
  $('shareLink').select();
  let copied = false;
  try { await navigator.clipboard.writeText(link); copied = true; } catch {} // refused, or not on https
  $('shareStatus').textContent = `${copied ? 'Copied.' : 'Copy this link.'} It opens the deck as it is now, for anyone.`;
});

// Before a shared deck takes the editor over, a list that isn't among the saved decks joins them.
// Returns the name it got, or '' if there was nothing to keep.
function keepOldDeck(next) {
  const text = $('deck').value;
  const plain = (t) => formatDecklist(parseDecklist(t));
  if (!state.deck.main.length || [next, SAMPLE, LIMITED_SAMPLE].some((t) => plain(t) === plain(text))) return '';
  if (store.list().some((d) => plain(store.get(d.name).text) === plain(text))) return '';
  let name = 'My last deck';
  for (let n = 2; store.get(name); n++) name = `My last deck ${n}`;
  store.save({ name, text, format: $('format').value, locks: [...state.locks], keys: [...state.keys], combo: $('combo').value.trim() });
  return name;
}

async function openShared() {
  if (!isShareHash(location.hash)) return;
  const { hash } = location;
  // Out of the address at once: a reload should keep the visitor's changes, not undo them.
  history.replaceState(null, '', location.pathname + location.search);
  try {
    const shared = await readShareHash(hash);
    flushTyping();
    let kept = '';
    try { kept = keepOldDeck(shared.text); } catch {
      if (!confirm('Open the shared deck? It replaces the deck you have here, which this browser has no room to save.')) return;
    }
    if (kept) listSaved();
    if (shared.format) setFormat(shared.format);
    state.locks.clear();
    state.keys.clear();
    startNewDeck(shared.name);
    detecting = !shared.format;
    setCombo(shared.combo);
    setDeckText(shared.text);
    showView('cards');
    importStatus(`Opened ${shared.name ? `“${shared.name}”` : 'a deck'} from a link. Click Analyze to test its lands.${kept ? ` The deck you had here is in Saved decks as “${kept}”.` : ''}`);
  } catch (err) {
    importStatus(err.message, true);
  }
}

// Start where the last visit left off.
function restore() {
  try {
    const f = localStorage.getItem('manabase-format');
    if (f && FORMATS[f]) setFormat(f);
    state.locks = new Set(JSON.parse(localStorage.getItem('manabase-locks') || '[]'));
    state.keys = new Set(JSON.parse(localStorage.getItem('manabase-keys') || '[]'));
    $('deck').value = localStorage.getItem('manabase-deck') || '';
    setCombo(localStorage.getItem('manabase-combo') || '');
    const money = JSON.parse(localStorage.getItem('manabase-budget') || '{}');
    $('budget').value = money.limit || '';
    if (money.limit) $('moreOptions').open = true; // a limit shouldn't work out of sight
    $('currency').value = money.currency === 'usd' ? 'usd' : 'eur';
    $('owned').checked = !!money.owned;
  } catch {}
  budgetState();
  state.deck = parseDecklist($('deck').value);
  if (state.deck.main.length) refresh(); else drawEditor();
}
listSaved();
restore();
showView(state.deck.main.length ? 'cards' : 'text');
openShared();
window.addEventListener('hashchange', openShared); // a link pasted into the address bar of this tab

// The Tune page changes the same deck: pick that up in another tab, and after the Back button.
const SHARED_KEYS = ['manabase-deck', 'manabase-format', 'manabase-combo', 'manabase-budget'];
let restoring = null;
window.addEventListener('storage', (e) => {
  if (!SHARED_KEYS.includes(e.key)) return;
  clearTimeout(restoring);
  restoring = setTimeout(restore, 50);
});
window.addEventListener('pageshow', (e) => { if (e.persisted) restore(); });
