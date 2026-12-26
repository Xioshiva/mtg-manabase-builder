// Draws the play-or-draw section, on both pages: the odds on each side and whether a land can go.
// The numbers come from lib/playdraw.js.
import { pct, esc, change } from './shared.js';

const front = (name) => name.split(' // ')[0];

export function playDrawTable({ play, draw }) {
  const last = play.curve.turns.length;
  const rows = [
    ['Spells castable on curve', (r) => r.curve.castOnCurve, true],
    ['Colors OK when you had the lands', (r) => r.curve.colorConsistency, true],
    ['3rd land on turn 3', (r) => r.curve.turns[2].hitLandDrop, true],
    ['4th land on turn 4', (r) => r.curve.turns[3].hitLandDrop, true],
    [`Mana spent by turn ${last}`, (r) => r.curve.manaSpent, false],
    ['Flooded', (r) => r.curve.floodRate, true, true],
  ];
  if (play.combo && draw.combo) {
    const t = play.combo.combo.turns.length;
    for (const k of [Math.ceil(t / 2), t]) rows.push([`Combo done by turn ${k}`, (r) => r.combo.combo.turns[k - 1].win, true]);
  }
  const show = (x, isPct) => (isPct ? pct(x) : x.toFixed(1));
  return `<div class="table-wrap"><table><tr><th></th><th class="n">On the play</th><th class="n">On the draw</th><th class="n">Draw against play</th></tr>
    ${rows.map(([label, get, isPct, low]) => `<tr><td>${label}</td><td class="n">${show(get(play), isPct)}</td><td class="n">${show(get(draw), isPct)}</td><td class="n">${change(get(draw), get(play), isPct, low)}</td></tr>`).join('')}</table></div>`;
}

const ANSWER = { yes: ['ok', 'Yes'], close: ['meh', 'Close call'], no: ['bad', 'No'] };
const REASON = {
  yes: 'Your deck uses at least about as much mana without it.',
  no: 'Even the best land to cut costs you mana you would have spent.',
  mana: 'You would spend a little less mana.',
  curve: 'You would spend as much mana, but more spells come down late.',
  combo: 'Your spells are fine without it, but the combo comes together less often.',
};

// cut: { play, draw } from findCut. lands: how many the deck plays. name(x): the name of a land
// in it. buttons: offer to take the land out (data-cut has its name).
export function cutCards(cut, { lands, name = (x) => x, buttons = false }) {
  if (!cut.play) return '<p>Every land in this list stays: they surveil, make two or more mana, do more than make mana, or are locked.</p>';
  const side = (c, where) => {
    const [cls, text] = ANSWER[c.answer];
    const land = name(c.cut);
    const before = c.before.curve, after = c.after.curve;
    const others = c.others.map((x) => esc(front(name(x))));
    const combo = c.before.combo && c.after.combo ? [c.before.combo.combo.turns.at(-1), c.after.combo.combo.turns.at(-1)] : null;
    return `<div class="cut"><h3>${where}</h3>
      <p class="answer"><b class="${cls}">${text}.</b> ${c.answer === 'no' ? `Keep all ${lands} lands.` : `Cut 1 ${esc(front(land))}${c.answer === 'close' ? ' if you want to go down one' : ''}.`}</p>
      <p>${REASON[c.why && c.answer === 'close' ? c.why : c.answer]}</p>
      <ul class="effects"><li>${change(after.castOnCurve, before.castOnCurve, true)} castable on curve</li>
        <li>${change(after.manaSpent, before.manaSpent, false, false, 2)} mana spent by turn ${before.turns.length}</li>
        <li>${change(after.floodRate, before.floodRate, true, true)} flooded</li>
        ${combo ? `<li>${change(combo[1].win, combo[0].win, true)} combo by turn ${combo[0].turn}</li>` : ''}</ul>
      <p class="muted">${c.answer === 'no' ? `Those are the numbers for ${esc(front(land))}, the least painful cut.` : ''}${others.length ? ` About as good to cut: ${others.join(', ')}.` : ''}</p>
      ${buttons && c.answer !== 'no' ? `<button class="secondary small" data-cut="${esc(land)}">Take out 1 ${esc(front(land))}</button>` : ''}</div>`;
  };
  return `<div class="cuts">${side(cut.play, 'On the play')}${side(cut.draw, 'On the draw')}</div>
    <p class="muted">A blank two-mana spell takes the land's place. No opponent is simulated, so a stumble costs nothing extra here; against fast decks, lean towards keeping the land.</p>`;
}
