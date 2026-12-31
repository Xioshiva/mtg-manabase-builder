# Manabase Builder

Paste a Magic: The Gathering decklist, or a Moxfield or MTGTop8 deck link, and the builder does ten things:

1. **Says how many lands to play**. It starts from Frank Karsten's formula, which uses average mana value, cheap card draw and spell/land double-faced cards, and checks it by playing your own deck with more and fewer lands (see [How many lands](#how-many-lands)).
2. **Estimates the colored sources you need** in each color so every spell is castable on curve 90% of the time.
3. **Simulates thousands of goldfish games** to test the manabase. The simulation handles London mulligans, land drops and lands that enter tapped. It casts card draw and selection spells (Opt, Consider, Stock Up, creatures that draw when they enter, loot effects) to dig for lands, and uses mana creatures and mana rocks once they are on the battlefield.
4. **Searches for a better manabase**. It swaps basics and dual lands legal in your format, one or two at a time, and keeps each swap that does better in simulation. It climbs from your own lands and from a from-scratch build, and keeps the better result. Surveil lands, lands that make two or more mana (Ancient Tomb, City of Traitors) and lands that do more than make mana (creature lands, lands that draw or make tokens, graveyard hate) stay as they are, because the numbers can't show what they're worth. In the Commander formats, an untapped dual you already play is only swapped out when that gains at least one point. Untick "Keep my special lands" (or pass `--swap-utility`) to let the search replace them too. Lands you lock in the deck editor are never swapped.
5. **Compares land counts** next to each other, looking at land drops, flood and mana spent.
6. **Gives your combo's odds by turn**. Name the pieces, and it plays your cantrips, tutors and rituals to assemble them, says how often the combo is done by each turn, and can pick the lands that get there soonest.
7. **Builds on a budget**. Set the most your lands may cost, in euros or dollars, and it finds the best manabase that fits.
8. **Lets you tune by hand**. On the Tune page you add and remove lands and see the odds, the combo and the price change at once.
9. **Compares the play and the draw**, and says for each whether you can cut a land, and which one (not for Commander and Duel Commander).
10. **Shows when your commander comes down**. In Commander and Duel Commander, you get the odds of casting it by each turn up to turn 10.

Standard, Pioneer, Modern, Duel Commander, Commander and Limited (draft and sealed) are supported (see `public/lib/formats.js`).

## Run it

You need Node 18 or newer. There are no dependencies to install.

```
node server.js          # then open http://localhost:5173
```

On Windows you can also double-click `Start Manabase Builder.cmd`. It starts the app and opens the Tune page. Keep its window open while you use the page. `node server.js --open` does the same on any system.

Your browser fetches card data from Scryfall and caches it locally. Cards are shown as they were first printed on paper in English; the rules text and prices the app uses are today's.

The strip at the top of both pages is your manabase drawn with its own art: each land is as wide as its share of your lands, and it changes as you do. The pages follow your system's light or dark setting. Their fonts (Grenze and Alegreya Sans, both under the SIL Open Font License) are in `public/fonts`, so nothing but card data, card images and the mana symbols (all from Scryfall) comes from the network.

### Put it online

The online version is at https://mtg-manabase-builder.manabase.workers.dev.

The app also runs on Cloudflare's free plan. Cloudflare only sends the pages and fetches deck links (`worker.js`); the simulations run in the visitor's browser, on their own computer or phone. Saved decks stay in the browser they were saved in, so the online and local versions don't share them.

1. In the [Cloudflare dashboard](https://dash.cloudflare.com/?to=/:account/workers-and-pages), choose Create application, then GitHub, and pick this repository.
2. Keep the project name `mtg-manabase-builder` (it has to match `wrangler.jsonc`), leave the build command empty, and choose Save and Deploy.

After that, every change merged into `main` is published by itself. Requests for the pages are free and unlimited. Deck link imports count toward the free plan's 100,000 requests a day. To try the online version on your own computer, run `npx wrangler dev`.

Visits are counted with [Cloudflare Web Analytics](https://developers.cloudflare.com/web-analytics/), which is free and uses no cookies. The token in `public/visits.js` says which site the visits belong to, and nothing is counted while it is empty. Only the address in that file counts, so the local version doesn't. For your own copy, add your site under Web Analytics in the Cloudflare dashboard, then put its token and address there.

### Open it at http://manabuilder

To open the app by name instead of localhost:5173, set the name up once:

```
node scripts/hostname.js add
```

This adds the line `127.0.0.1 manabuilder` to your computer's hosts file, which needs administrator rights. On Windows, right-click Terminal (or Command Prompt) in the Start menu, choose "Run as administrator", go to the app's folder and run the command there. On macOS or Linux, run `sudo "$(command -v node)" scripts/hostname.js add`.

After that, `node server.js` also answers on the standard web port (80), so http://manabuilder opens the app on this computer (restart the server if it was running). Type it with `http://` the first time, because a single word in the address bar searches the web. If another program uses port 80, or the port needs root as it does on Linux, the server says so and the app is at http://manabuilder:5173. Saved decks are kept per address, so decks saved at localhost:5173 don't show up at http://manabuilder. `node scripts/hostname.js remove` takes the name out again.

To load a deck, paste the list (Arena or MTGO export) in the Text tab, or paste a link to a public Moxfield deck or an MTGTop8 deck and click Import. Moxfield links work in the online version. Moxfield refuses the local one (error 403), so there its decks have to be pasted: use Export, then Copy for MTGA. The local page says so under the Import button and opens the box for it. Neither site lets web pages fetch decks directly, so the local server (or, online, a small Cloudflare function) fetches the deck for the page. That's why you open the app through `node server.js` instead of opening the HTML file. If a site refuses the request, export the list from it and paste it instead.

MTGGoldfish blocks apps from reading its decks, so its links can't be imported directly. Paste one anyway and the page links to that deck's Arena export and opens the box, so you can copy the list and paste it. Its exports with card versions (`4 Opt <extended> [ELD] (F)`) are read too.

The builder sets the format of an imported or pasted deck by itself and says which one it picked under the Import button. If the link's site states a format the builder has, it uses that. Otherwise 40 to 45 cards is Limited. A deck with a commander (or 98 or more cards with no repeats besides basics) is Commander or Duel Commander, keeping the one already chosen when both fit. Any other deck gets the smallest of Standard, Pioneer and Modern where every card is legal, or the closest one when none fits. Change it in the Format menu if the guess is wrong. The command line version still uses Standard unless the link states a format or you give `--format`.

### Editing and saving a deck

Once a deck is loaded, the Cards tab shows every card with its picture, grouped by type:

- **+ and −** change the number of copies. The text list stays in step, so you can switch between Cards and Text at any time.
- **Add a card by name**, lands included, with the box above the cards. Names autocomplete from Scryfall.
- **The padlock on a land** locks it. The search never swaps a locked land, in either mode. Click it again to unlock. When you set a land count, the unlocked lands grow or shrink to meet it; if every land is locked, the results say the count couldn't change.
- **The star on a spell** or commander makes it a key card. Your key cards together make up half of the score when lands are compared, on both pages, so it gives up a little elsewhere to cast them on time. The headline number stays the plain average over your spells. Key cards don't count when the search is for a combo.
- **Use these lands in my list**, under the suggested manabase, swaps your lands for the suggested ones. It asks first if you changed the deck after the analysis.
- **Sideboard, Companion and Maybeboard** sections from your list are shown under the main deck and kept when the list is rewritten. Only the main deck (and commander) is simulated.
- **Save** keeps the deck, its format, its locked lands and its key cards in this browser under the name you give it. Open it again from the Saved decks menu. **Download .txt** saves the list as a file.
- **Share deck** makes a link that opens the deck, with its name, format and combo, for anyone. The whole deck is inside the link, so nothing is stored online and the link never expires; later changes to the deck need a new link. Opening one first puts the deck you had in the editor among your saved decks, if it wasn't saved. Links made in the local version open the online one.

### Tuning by hand

The **Tune** page (http://localhost:5173/tune.html) works on the deck that is open on the Build page, or on a saved deck you pick there.

- **− and +** change a land. The colored sources and the price change at once, a quick 2,000-game result follows, and then the full number of games.
- **Add a land by name** offers every land legal in the format for the deck's colors, one-color and utility lands included, with its price.
- **Better, Worse or Too close to call** compares what you have now with your own list, or with any version you pick. Both play the same shuffled games. A difference under twice its error counts as too close to call.
- **Combo** and **Land budget** are the same settings as on the Build page (there, the budget is under **More options**) and move along with every change.
- **Play or draw** shows the odds on the play next to the odds on the draw. **Can I cut a land?** then says for each whether the deck can go down a land and which one to take out (see [Cutting a land](#cutting-a-land)).
- **Find swaps** tries every single swap of one land for another and lists the ones that clearly help, within your budget, with the spell each one helps and hurts the most. When you are over the budget it lists the swaps that save real money for the least loss. It doesn't take out surveil lands, lands you locked on the Build page, lands that make two or more mana, or lands that do more than make mana. In the Commander formats it only lists a swap of an untapped dual when it gains at least one point. Analyze on the Build page searches deeper: it also tries pairs of swaps.
- **Keep this version** remembers the lands so you can compare or reopen them. Versions stay in this browser until you change the deck on the Build page or open another one.
- **Use in my deck** writes the lands to the deck on the Build page.
- To try more or fewer lands, open **Spells** and change those too. While the deck is short of cards, the empty slots are played as a blank two-mana spell, so the deck keeps its size.

Command line version:

```
node cli.js mydeck.txt                      # check and improve my lands
node cli.js mydeck.txt --mode build         # ignore my lands, build from scratch
node cli.js mydeck.txt --games 50000 --play draw --lands 23
node cli.js mydeck.txt --threads 2          # use 2 CPU threads (default: all)
node cli.js https://moxfield.com/decks/<id>   # import from Moxfield
node cli.js "https://www.mtgtop8.com/event?e=<event>&d=<deck>&f=ST"   # import from MTGTop8
node cli.js test/fixtures/izzet.txt --cards test/fixtures/cards.json   # offline sample
```

A key card on the command line (repeat `--key` for more): `node cli.js mydeck.txt --key "Ral, Crackling Wit"`

On a budget:

```
node cli.js mydeck.txt --budget 25                    # the best lands for at most 25 euros
node cli.js mydeck.txt --budget 25 --currency usd     # in dollars
node cli.js mydeck.txt --budget 25 --owned            # I have the deck's lands, count only new ones
```

Combo odds on the command line (repeat `--combo` for a deck with several):

```
node cli.js mydeck.txt --combo "Thassa's Oracle + Demonic Consultation / Tainted Pact" --turns 8
node cli.js mydeck.txt --combo "..." --for curve   # report the odds, but pick lands for the curve
```

Tests: `npm test`. GitHub runs them too, on every pull request and after every merge (`.github/workflows/test.yml`).

## How many lands

The results open with one number of lands. To get it, the builder plays your deck with a few more and a few fewer lands, up to six either way, trading lands for spells of about average cost. It then weighs, for each count:

- how often your spells are castable on curve, which always rises with more lands, so it can't settle the question alone;
- the mana you spend by turn 5;
- how often you flood;
- the distance to Karsten's formula (scaled up for decks of more than 60 cards, such as Yorion's 80), which keeps the answer sensible where the simulation has little to say. In Commander it is the distance to a number between the formula and what people play.

Your own count wins when it is about as good as the best one, and the results name the range that plays about as well. The answer also agrees with "Can you cut a land?": it never drops below your count when you can't spare a land on the play or on the draw, and never adds lands to a deck that wouldn't miss one. With a combo as the goal, the count is the one that completes the combo soonest. Build lands from scratch uses the number it picks.

The weights were set on the real decks in `test/fixtures/real`. Decks built around lands (Lumra, Amulet Titan) still play further from the advice than others.

## Combo odds

Open **Combo** on either page and choose **Pick combo cards**. The picker shows the cards in your deck; choose every piece you need together. Then, for each piece:

- **Or another card** adds cards that can do the same job, so you need only one of them.
- The menu under it says how the piece is used: cast on the winning turn, cast any turn, in play a turn before, or only in hand.

**Extra mana on that turn** is mana you need beyond the pieces' own costs, and **Add a different combo** adds a second way to win. The Turns menu sets how far to look.

You can also type a combo under **Type it as text instead** (the command line takes the same text): one combo per line, ` + ` between pieces, ` / ` between cards that can fill the same spot.

```
Thassa's Oracle + Demonic Consultation / Tainted Pact
early: Deceiver Exarch / Pestermite + Splinter Twin
Show and Tell + hand: Emrakul, the Aeons Torn
Devoted Druid + Vizier of Remedies + {3}
```

Instants, sorceries and cards that win as they enter (Thassa's Oracle) are cast on the winning turn. Other permanents may be cast on any turn before it. To change that, put a word in front of a piece: `early:` for one that must have been in play since an earlier turn, `now:` for one that must be cast on the winning turn, `hand:` for one that only has to be in hand. Mana symbols are extra mana needed on the winning turn.

For each turn you get two numbers: how often the combo is **completed** by then (every piece there, and the mana and colors to cast what is left on the same turn), and how often every **piece was found**. A wide gap between them is a mana problem; two low numbers mean the deck needs more pieces, tutors or cantrips.

How the bot plays for a combo:

- It mulligans seven- and six-card hands that have no piece, tutor or card that digs, on top of the usual land rule.
- Each turn it plays a land and wins if it can, casting rituals (Dark Ritual, Simian Spirit Guide) or a tutor for the last piece on the way. Otherwise it casts mana sources while it is short of mana, tutors for a missing piece, pieces that can wait in play, and cards that dig.
- Tutors are read from their rules text: what they can find (type, color, mana value, power or toughness), and whether the card goes to your hand, on top of the library (Vampiric Tutor) or into play (Chord of Calling, which pays for X). Transmute, typecycling and cycling work from the hand. Summoner's Pact is only used on the winning turn.
- With two pieces missing and mana to spare, it holds a tutor until it knows which piece it draws. A tutor gets the piece with the fewest copies left.
- Scry, surveil, Ponder and Brainstorm keep missing pieces, tutors and lands it needs, and send the rest away.

When the search picks lands for the combo it maximizes the average of the "completed" odds over the turns you look at, so both faster and more reliable count. The rest of the deck is ignored, which is why the page still shows how it casts on curve.

There is no opponent: nothing is countered, discarded or destroyed. Read the odds as the best case. Combos that go through the graveyard (Reanimate, Underworld Breach), delve, storm counts and tutors that need an activated ability (Survival of the Fittest, Wishclaw Talisman) aren't modelled.

## Manabase on a budget

Type an amount in **Land budget** (under **More options** on the Build page) and pick € or $. Every manabase the search suggests then costs that much or less. It works with all the other settings: both modes, locked lands, and the lands that complete a combo soonest. The results show the price of each land, what your own lands are worth, and how much better the lands could be with no limit.

- **Prices** are Scryfall's daily prices (Cardmarket for euros, TCGplayer for dollars) for each land's cheapest printing, without shipping. Basic lands, snow basics included, count as free. Only lands count, not spells.
- **I own the lands in my list** makes the copies already in your deck free, so the budget only covers new ones.
- **Locked lands** stay even if they cost more than the budget; the results say so. Surveil lands and lands that do more than make mana are kept only while the budget can hold them.
- **A land without a price** is never suggested.
- **How it searches**: from your lands it takes out the most expensive copies until the rest fits, fills the gaps with cheaper duals and basics, and then swaps as usual. It also tries pairs of swaps where one frees the money for the other, and it looks through the cheap lands as well as the best-looking ones. It also climbs once more with no limit, to tell you what more money would buy. All that takes longer than a search without a budget: up to three times as long for a Commander deck (about 4 minutes on 4 threads, less on a faster computer).

With or without a budget, the search never adds a land with a drawback the simulator doesn't play, because it would look better than it is: lands that run out of counters (Gemstone Mine, the Vivid lands), that ask for mana or a land as they enter (Rupture Spire, Crosis's Catacombs), that don't untap every turn (Land Cap), that copy your other lands' colors (Reflecting Pool), and the like. It never adds Forbidden Orchard, which gives an opponent a creature on every tap. Command Tower and Exotic Orchard are only suggested in the Commander formats. If your deck already plays one of these, it can stay, but the search adds no more copies.

## Tested on real decks

`test/fixtures/real/` holds 57 decks with the rules text of every card in them (see its README for the sources). 45 placed at events listed on MTGTop8 in October 2026: 13 Standard, 9 Pioneer, 9 Modern, 9 Duel Commander and 5 cEDH (competitive multiplayer Commander). Another 4 are casual Commander decks: three preconstructed decks and a popular Archidekt list. The last 8 are sealed decks from Magic Online qualifiers of 2021 and 2022, with the rest of each pool as the sideboard. The tests check that every deck loads, is legal in its format, simulates, and has no land the builder can't read. A Commander or Duel Commander deck must also have its commander, exactly 100 cards, and every card inside the commander's color identity. Two scripts help when the builder misreads something:

```
node scripts/real-decks.js                     # analyze all 57 decks (add --optimize to search for better lands)
node scripts/real-decks.js --format modern     # just the Modern decks (standard, pioneer, modern, duel, commander or limited)
node scripts/real-decks.js --deck dimir        # just the decks whose file name contains "dimir"
node scripts/explain-cards.js                  # each card's rules text next to what the builder understood
```

## What the numbers mean

- **Castable on curve**: how often your mana can pay for a spell you hold on its curve turn. The curve turn is the spell's mana value, plus any extra cost it asks for (such as "behold a Merfolk or pay {2}") and at least 1 for each X. A card with a cheaper cost paid in mana (warp, impending, evoke, prototype, suspend) is checked on the turn of that cost. The headline number averages this over every spell, weighted by copies. Spells that get cheaper as the game goes on (Eddymurk Crab, for example) are shown but left out of the headline, because their curve turn depends on the game. So are spells that are usually cast for free (Force of Will, Fierce Guardianship, Daze). Domain spells (Leyline Binding, Scion of Draco) do count: they are checked on turn 3, when three lands can have all five basic land types.
- **Colors OK when you had the lands**: the same measure, but only for games where you had enough lands. A low number points to a color or tapped-land problem rather than a land count problem.
- **Mana spent by turn 7**: the total mana the bot actually used. Missed land drops, tapped lands and flood all lower it.
- **Flooded**: games where you drew at least four more lands than the deck needs by turn 7.
- **Life paid**: life spent on shocklands played untapped, fetching, lands that cost life for colored mana (painlands, Starting Town), and lands that cost life on every tap (City of Brass, Mana Confluence, Ancient Tomb).
- **Casting your commander** (Commander and Duel Commander): how often you have had the mana and colors to cast it by each turn, up to turn 10. It counts from the first turn the mana was there, even if the bot had something else to cast. The bot plays its usual game and doesn't rush ramp to get there, and commander tax isn't counted, since this is the first cast. Partners get a table each.

### Cutting a land

The **Play or draw** section, on both pages (not for Commander and Duel Commander), takes out one copy of each land in turn, puts a blank two-mana spell in its place and plays the same games again, once on the play and once on the draw.

- **Which land**: the one whose loss hurts casting your spells the least, by the same score the land search uses. Lands within the margin of error of it are listed as about as good to cut. Surveil lands, locked lands, lands that make two or more mana and lands that do more than make mana are never picked.
- **No**: the deck spends clearly less mana by turn 7 (more than 0.5% less, and more than twice the error).
- **Close call**: the drop in mana is clear but smaller (0.1% to 0.5%), or spells castable on curve fall by more than 1.5 points, or the combo comes together clearly less often.
- **Yes**: none of those. One land less always costs a little on-curve casting, so a small drop there doesn't count against the cut.

On the Build page it looks at the suggested manabase, or at yours when the search is off.

## How accurate it is

The builder uses two methods together:

- **Exact probability math** (the hypergeometric distribution, as in Karsten's articles) gives the instant baseline for land count and colored sources. It's exact but can't model mulligans, tapped lands or draw spells.
- **Monte Carlo simulation** plays the deck out game by game, so it handles everything the bot knows how to do. Its error shrinks with more games: every number is shown with a 95% margin of error (±). At 10,000 games the headline numbers are good to within about ±0.4 points and single spells to about ±1 to 1.5 points. Use 50,000 when two manabases are close. Because spells in the same game share the same lands, the headline margins are measured from the spread across 20 batches of games instead of assuming each spell is independent.

The two manabases you compare play the same shuffled games: every game has its own seed, and changing a land changes only that card's place in the library. So the difference between them is several times more precise than either ± alone. The search screens swaps on one set of games, confirms them on another, and only accepts a swap that wins by more than twice the error of that paired difference.

The tests check the simulator against exact probabilities where those exist: two-piece combos, tutors, and combos that need two colors of mana all match the hypergeometric numbers.

Simulations run on every CPU thread your computer has (up to 16 in the browser, 64 on the command line). Each batch of games has its own fixed shuffle seed, and the search stops after a set number of steps rather than after a set time, so the numbers and the suggested lands are exactly the same whether they run on one thread or sixteen; only the speed changes.

## How the simulator plays

Each turn the bot follows these steps:

1. Draw a card.
2. If there's no land in hand, cast cheap draw spells first to look for one.
3. Play the land that lets it cast the most this turn. When a tapped land costs nothing (it would cast the same biggest spell either way, as on turn 1), it plays one: a surveil or scry land first, then one that always enters tapped, ahead of shocklands and fetches that can make untapped mana on a later turn. It pays life for a shockland only when that matters. Between lands that cast as much this turn, it looks one turn ahead and prefers the one that leaves the most expensive spell castable next turn with another land from its hand or a fetch: with Territorial Kavu in hand, it fetches red or green first.
4. Cast the most expensive spells it can afford, then spend leftover mana on draw spells. Mana creatures and mana rocks are cast early when they help; rocks can tap for mana right away and creatures from the next turn. Treasure tokens (from cards that make them on entering, each upkeep, or from Saga chapters) are spent only when nothing else can pay. Permanents that grant an extra land drop let the bot play another land. Zero-cost mana (Moxen, Lotus Petal) comes down first. A card with warp, impending or evoke is cast for that cost when nothing that costs as much can be cast.
5. Put spare mana at the end of the turn into finding lands (Myriad Landscape, Wayfarer's Bauble, Lander tokens) and then into Clues.

Scry, surveil and "look at the top N" effects decide between a land and a spell on top. The bot keeps a land while it is short: fewer lands in play and in hand than the next two land drops need, up to the mana value of the deck's most expensive spell (3 to 6). Otherwise it keeps spells and sends lands away.

The simulator understands these lands: basics (snow basics and Wastes too), fast lands, slow lands, check lands, shocklands, pay-life double-faced lands, surveil lands, scry lands (Temples), verges, pathways, thriving lands, painlands, lands that pick a basic land type (Multiversal Passage), lands that are untapped on your first three turns (Starting Town), lands whose mana can only cast some spells (Cavern of Souls for creatures, Eldrazi Temple for colorless Eldrazi, Mishra's Workshop for artifacts), reveal lands (Choked Estuary), lands that enter untapped if you behold a card type (Theorist's Sanctum), and plain tapped lands. A land with an "enters tapped unless" condition it doesn't recognize is treated as always tapped and listed in the notes.

For Pioneer and Modern it also understands:

- **Fetchlands** (Polluted Delta, Prismatic Vista, Evolving Wilds, Fabled Passage). The bot fetches the land it needs most, pays the life, and only counts a fetch as a source of a color when the deck has a land of that color it can find. On a turn that doesn't need the mana, a fetch like Polluted Delta finds a land that enters tapped (a surveil land first), or waits in hand while another land can go down tapped. Such a fetch never finds a land the bot holds a copy of: it plays that copy and keeps the fetch. Evolving Wilds and Fabled Passage put their land in tapped anyway, so they go down first and can find one.
- **Lands that make more than one mana**: bounce lands like Simic Growth Chamber (they return a land to your hand), Lotus Field (it sacrifices two lands, so the bot waits until it has two others), and Urza's Saga (it makes mana until its last chapter, is tapped once more and then leaves). A land that is about to be returned or sacrificed is tapped for mana first.
- **Lands and permanents that change other lands**: Urborg, Tomb of Yawgmoth and Leyline of the Guildpact give your lands more colors, and Spelunking makes lands enter untapped.
- **Leylines**: every Leyline in your opening hand starts the game on the battlefield.
- **Ramp**: spells and creatures that put lands onto the battlefield (Rampant Growth, Cultivate, Primeval Titan) or let you put a land from your hand (Arboreal Grazer), plus mana rocks that make two mana (Sol Ring), Mox Opal (it only works with three artifacts, artifact lands included), land tokens (Overlord of the Hauntwoods) and mana a permanent adds as it enters (Outcaster Trailblazer, Crumbling Vestige).
- **Domain**: spells that cost less for each basic land type you control (Leyline Binding, Scion of Draco).
- **The legend rule**: the bot never casts a second copy of a legendary permanent it already has.

For Duel Commander (the 1v1 format once called French Commander):

- **The command zone**: the commander is never drawn and can be cast on any turn. With partners, both start there, but only the first one cast can come from the command zone (Duel Commander rule 404.1). Its row in the results says how often it comes down on curve. Put it under a `Commander` line; an MTGO export's one- or two-card sideboard (what MTGTop8 gives) is read as the commander.
- **Color identity**: every card must fit the commander's color identity, or a warning names the ones that don't.
- **1v1 rules**: the first mulligan isn't free, and lands that enter untapped only with two or more opponents enter tapped.
- **Land count**: Frank Karsten's Commander formula, 31.42 + 3.13 × average mana value − 0.28 × cheap draw and ramp. The average and the count cover every nonland card, the commander included, and the result is the number of lands among the 99. On the 9 real decks it is within 3 lands of the deck's own count for 5 of them. Cantrip-heavy and land-matters decks play up to 7 more (Jace 41 against 34, Toph 42 against 36), and the Terra reanimator deck 6 fewer (35 against 41) because it puts its big creatures into play without casting them.
- **Commander lands**: Command Tower, Path of Ancestry and Arcane Signet make only the commander's colors. Mystic Sanctuary enters untapped with three other Islands, Temple of the False God makes {C}{C} once you control five lands, and City of Traitors is sacrificed (after being tapped for mana) when you play another land.
- MTGTop8 links with `f=EDH` (its code for Duel Commander) and Moxfield decks set to Duel Commander pick the format by themselves.

For multiplayer Commander:

- **The command zone and color identity** work as in Duel Commander, except that both partners can be cast from the command zone.
- **Multiplayer rules**: the first mulligan is free, and lands that enter untapped with two or more opponents do so.
- **Everyone draws on turn 1**, the first player included, so there is no play or draw setting and `--play` changes nothing.
- **Keeping hands**: a seven-card hand is kept with three to five lands, and a smaller one with two to four. In both Commander formats a mana rock or mana creature that costs 2 or less counts toward the lowest number, unless it makes its mana only once (Mana Vault, Lotus Petal), costs a land card (Mox Diamond) or needs something else on the board (Mox Amber). Only lands count toward the highest number, and a hand with no land is never kept.
- **Land count**: the same Karsten formula as Duel Commander, but it asks for more lands than people play. On 75 lists (EDHREC's average decks from casual to cEDH, three precons and tournament decks), casual decks play about 36 where it says 39, and cEDH decks, with their fast mana, about 27 where it says 34. The advice is a middle ground: it aims between the formula and what decks like yours usually play, 33 + average mana value − 2.3 for each free mana source (Moxen, Lotus Petal, up to four) − half of the double-faced lands. On those lists it says about 37 for casual decks and 29 for cEDH. The Lumra deck plays 50 lands because its commander is built around them.
- **Legality** uses the Commander banned list as of the February 9, 2026 announcement.
- MTGTop8 links with `f=cEDH` (its code for multiplayer Commander) and Moxfield decks set to Commander pick the format by themselves.

For Limited (draft and sealed):

- **Your pool**: the deck and its sideboard together are the cards you opened or drafted. Suggestions use any number of basics, but the only other lands they use are the ones in that pool. There are no prices and no budget.
- **On the Build page** the sideboard is shown as the rest of your pool. Play moves a card from there into the deck, − puts one back, and "Use these lands in my list" does the same with the lands. A pasted list of 40 to 45 cards picks Limited by itself, and so do MTGTop8 links with `f=LI`.
- **Land count**: Karsten's 60-card formula scaled to 40 cards, (19.59 + 1.90 × average mana value) × 40/60 − 0.28 × cheap draw and ramp. On the 8 real sealed decks it is within one land of what the player ran.
- **Splashes**: the average over all spells always finds the last source of a splash worth less than one more basic of a main color, which would leave the splashed cards stuck in hand. So in Limited no suggested swap or cut takes a color below three sources, or takes one from a color that has fewer.
- **Cryptic Spires** is counted as making the two colors your other lands are shortest of.

These mana pieces, common in Commander, are understood in every format:

- **Fast mana**: Mana Vault and Grim Monolith don't untap, so their mana is counted once. Lotus Petal and other cards that tap and sacrifice themselves for mana are used once, like a Treasure. Rituals (Dark Ritual, Rite of Flame) add their mana until the end of the turn. Mox Diamond is cast only with a land card in hand to discard.
- **Mana that depends on the board**: Gaea's Cradle and Circle of Dreams Druid count as one mana once you control a creature. Mox Amber makes mana once a legendary creature or planeswalker is out. Bloom Tender and Faeburrow Elder make one mana of each of their own colors. Fellwar Stone and Exotic Orchard are counted as making the commander's colors. Jegantha counts as one mana, because the rest of its mana can't pay generic costs.
- **Lands**: City of Brass, Mana Confluence and Ancient Tomb cost life on every tap, and Tarnished Citadel only for colored mana. Battle lands (Prairie Stream) enter untapped with two basics. Signets count as one mana of either of their colors. Filter lands do the same once another land or rock can pay to filter: any mana for the Odyssey ones (Darkwater Catacombs), and mana of one of their colors for the Shadowmoor ones (Fetid Heath).
- **Lands that depend on your other cards**: Reflecting Pool makes what your other lands make. Ugin's Labyrinth makes {C}{C} when you have a colorless card with mana value 7 or more to exile. Gemstone Caverns starts in play when you are on the draw, for the card you need least. New Capenna's family lands (Riveteers Overlook) fetch a basic.
- **Lands that depend on the table**: the Turbulent lands (Turbulent Shore) enter untapped from turn 4 in Commander, when three opponents have eight lands between them, and always tapped in Duel Commander.
- **Mana that needs another card**: Springleaf Drum, Holdout Settlement and Gene Pollinator need a permanent to tap that isn't a mana source itself. Arbor Elf makes what its Forest makes. Deathrite Shaman uses up a fetchland from your graveyard each time. Chrome Mox exiles a card you can't cast soon. Everflowing Chalice is kicked once, for {2}. Chromatic Lantern gives your lands every color, and Cryptolith Rite your creatures.
- **Cheaper spells**: Medallions, Goblin Electromancer, Foundry Inspector and the like take their {1} off the spells they name. "Of the chosen type" means any creature.
- **More from a turn**: Explore's extra land drop, the lands Frantic Search and Peregrine Drake untap, and the card Phyrexian Arena or Howling Mine draws each turn.
- **Sacrifice costs**: Village Rites and Deadly Dispute wait until there is something to sacrifice, a token first.
- **Land auras** like Fertile Ground and Utopia Sprawl count as a mana source from the turn after they are cast.

## Known limits

- Apart from the pieces above, mana creatures and rocks that need more than a tap to make mana (sacrificing another permanent, discarding, paying mana) aren't used as mana. The notes flag them.
- Card data from Scryfall must be reachable from your browser. Decks from MTGTop8 use the same names as Scryfall, including double-faced cards written as "Front/Back".
- Draw effects are read from rules text. Check the "Draw and selection spells" table to see what was detected. Draws that depend on the opponent, on sacrificing something, or on which colors paid for the spell aren't counted; the notes list them.
- The search only values mana. It can't tell how good a creature land or a utility land is, which is why it keeps them by default.
- Outside combo mode, tutors find a land when you are short of them and otherwise the most expensive spell you can cast next turn. Tutors that cost X are cast without finding anything.
- In Limited, lands that filter one mana into another (Crystal Grotto, Unknown Shores) only count as {C}, snow basics are treated as free like other basics, and which spells to play from the pool is up to you: only the lands are searched.
- Modal spells with a draw mode always use that mode.
- Mana that depends on the board isn't counted: devotion (Nykthos), the Tron bonus (each Urza's land makes one {C}), cascade, and life paid for Phyrexian mana.
- Sagas' card draw and library searches, loyalty abilities (a Jace made by "empower Jace" counts as a planeswalker, but doesn't surveil or draw), prepared creatures' second spells and flashback-like recasts ("beam me up") aren't played.
- Commanders that let the deck break the color identity rule ("Rulebreaker") are treated like any other commander.
- Amulet of Vigor's untap isn't modelled: lands that enter tapped stay tapped.
- Mana from abilities that cost life is counted once, even when the ability makes more than one mana.
- Spells with no mana cost (Ancestral Vision, Living End) are never cast, except mana rocks with suspend (Lotus Bloom).
- Other alternative costs (dash, bestow, madness, escape, foretell, delve, convoke) aren't used, and neither is the second half of a split card, Room or adventure.
- Paying for a spell by exiling a card or sacrificing something (Force of Will, Solitude) isn't played out.
- Effects that sacrifice any number of lands (Scapeshift) or return lands from the graveyard (Lumra) aren't modelled.
- Commander tax isn't counted: in a goldfish game the commander is never removed, so it is cast once at its normal cost. Cards banned only as a commander aren't checked.
- cEDH decks often keep hands the bot sends back: it wants three lands or cheap rocks, and those decks keep with fewer, so their mulligan rate is high. Mana from combo and engine pieces isn't modelled: Lion's Eye Diamond, the spirit guides and altars (the notes flag these), and Smothering Tithe and Carpet of Flowers.
- Mana doublers (Crypt Ghast, Nissa, Who Shakes the World, Kinnan, Nyxbloom Ancient), mana abilities a card gives to one other permanent (Abundant Growth), and mana that only pays for abilities (Shang-Chi) aren't counted. The notes list these too.

## Layout

```
public/lib/decklist.js   parse, edit and write decklists
public/lib/deckstore.js  saved decks (browser storage)
public/lib/sharelink.js  links that carry a deck
public/lib/lands.js      the legal lands worth offering for a deck's colors
public/lib/scryfall.js   Scryfall API (collection lookup, legal land search)
public/lib/moxfield.js   Moxfield deck import (fetched through server.js or worker.js)
public/lib/mtgtop8.js    MTGTop8 deck import (fetched through server.js or worker.js)
public/lib/importers.js  picks the importer for a deck link
public/lib/cards.js      Scryfall card -> land / spell model
public/lib/mana.js       mana costs and payment
public/lib/sim.js        the game simulator
public/lib/pool.js       spreads simulations across threads
public/lib/recommend.js  land count formula, sources needed, basic split
public/lib/optimize.js   manabase search
public/lib/landcount.js  how many lands to play
public/lib/budget.js     what a manabase costs and whether it fits a budget
public/lib/analysis.js   puts it all together
public/lib/formats.js    format rules (add new formats here)
public/lib/tune.js       versions of a deck, their cost, and the best single swaps
public/lib/playdraw.js   on the play against on the draw, and which land to cut
public/lib/commander.js  how often the commander can be cast by each turn
public/app.js            the Build page
public/tune.js           the Tune page (tune.html)
public/play-draw.js      draws the play or draw section on both pages
public/shared.js         card data, prices and simulation threads for both pages
public/editor.js         the card view of the deck (+/−, locks)
public/commander-odds.js the odds of casting the commander by turn, on both pages
public/combo-box.js      picking a combo from the deck's cards, on both pages
public/visits.js         counts visits to the online version (Cloudflare Web Analytics)
public/sim-worker.js     one simulation thread for the web page
cli.js, server.js        command line tool and static server
worker.js                deck link import for the online version
wrangler.jsonc           Cloudflare settings for the online version
node-pool.js             simulation threads for the command line
static-file.js           maps page addresses to files for server.js
hostname.js              the manabuilder name in the hosts file (scripts/hostname.js adds it)
scripts/                 real-deck report, card reading checker, manabuilder name setup
```
