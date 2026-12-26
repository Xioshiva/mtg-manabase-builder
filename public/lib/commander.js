// How often each commander can be cast by each turn. These games run longer than the usual seven
// turns, since plenty of commanders cost six or more, so they are played on their own.
import { castableCommanders } from './sim.js';

export const COMMANDER_TURNS = 10;

// One entry per variant (see pool.js): [{ name, cmc, hasX, costReduction, turns: [{ turn, cast, moe }] }]
// with one row per commander, where cast is the chance it could have been cast by that turn, and
// costReduction says it can get cheaper in a way the simulator doesn't play. Resolves to null for
// a deck without a commander.
export async function commanderOdds(model, variants, { games = 10000, play = 'both', wantLands } = {}, sim) {
  if (!model.format.commander || !castableCommanders(model.cards).length) return null;
  const results = await sim.simulateMany(model, variants, { games, play, wantLands, turns: COMMANDER_TURNS, commanders: true });
  return results.map((r) => r.commanders);
}
