// Draws the odds of casting the commander by each turn, on both pages. The numbers come from
// lib/commander.js.
import { pct, esc, change } from './shared.js';

// now, old: lists of commanders from commanderOdds, old being null when there is nothing to compare.
// title: what to call the numbers in now. asChange: show the difference instead of old's own numbers.
export function commanderTables(now, old, { title, asChange = false, onlyOne = false }) {
  const tables = now.map((c, i) => {
    const was = old?.[i]?.turns;
    const half = c.turns.find((t) => t.cast >= 0.5);
    const last = c.turns.at(-1);
    return `<h3>${esc(c.name)}</h3>
      <p>${half ? `You can cast it by <b>turn ${half.turn}</b> in at least half your games.` : `You can cast it by turn ${last.turn} in <b>${pct(last.cast)}</b> of games.`}${c.hasX ? ' That is with X = 1.' : ''}${c.costReduction ? ' It can get cheaper during the game, which isn\'t counted, so you will often be faster than this.' : ''}</p>
      <div class="table-wrap"><table class="odds"><tr><th class="n">By turn</th>${was && !asChange ? '<th class="n">Yours</th>' : ''}<th class="n">${title}</th>${was && asChange ? '<th class="n">Change</th>' : ''}<th></th></tr>
      ${c.turns.map((t, k) => `<tr><td class="n">${t.turn}</td>${was && !asChange ? `<td class="n">${pct(was[k].cast)}</td>` : ''}<td class="n"><b>${pct(t.cast)}</b> <span class="moe">±${(t.moe * 100).toFixed(1)}</span></td>${was && asChange ? `<td class="n">${change(t.cast, was[k].cast, true)}</td>` : ''}
        <td class="wide"><div class="bar"><span style="width:${(t.cast * 100).toFixed(1)}%"></span></div></td></tr>`).join('')}</table></div>`;
  });
  return `${tables.join('')}
    <p class="muted">How often you have had the mana and colors for it by that turn, counting mana rocks, mana creatures and other ramp. This is the first cast, so without commander tax.${now.length > 1 && onlyOne ? ' Duel Commander lets you cast only one of them per game, so read each table as the odds if you choose that one.' : ''}</p>`;
}
