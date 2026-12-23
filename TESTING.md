# Zella Vanguard — testing log

Bot: [zella-vanguard](https://battle.training/bots/zella-vanguard), uploaded
2026-12-19 (v1 12:25 UTC, v2 12:33 UTC). The controller is original work:
the starter was never opened, and neither was any house-bot or opponent
implementation. Everything came from `controller-api.md`, the published
rules and meta, and measurements against the local engine.

Two harnesses were used, on purpose with different seeds:

- `harness.mjs` (ours): CFG variants against house bots or against other
  variants of our own controller, both sides of every seed, tuning seeds
  from offset 500 upward. This is where decisions were made.
- `local-test.mjs` (official): kept as the honest final check, so its
  seeds were not tuned on directly beyond a handful of sanity runs.

Percentages below count a draw as half. Sample sizes are small enough
(28–48 games per cell in screening) that a few points mean little; the
log only keeps changes that were large, repeated on fresh seeds, or both.

## What the measurements actually changed

1. **Settled guns beat chases.** The first full version chased visible
   targets and scored 62.5% against hunter and about 90% against
   brawler/holder. In mirror self-play, simply not chasing was worth
   roughly +13 points (62.5% and 66.7% on two independent seed sets),
   because Season 3 disperses moving shots and a settled crossfire
   shoots first and straight. The final controller keeps a disciplined
   version: advance only to gain a shot it does not have, reposition to
   a pre-scored spot when the line is blocked, and still pursue missile
   carriers and artillery that would otherwise shell it for free.
2. **Cover spots want separation.** Spreading the covering tanks at
   least 7 tiles apart around the centre (crossfire angles, no shared
   splash, no traffic) beat clustered spots in every seed set tried.
3. **The draft is rock-paper-scissors, and the map decides.** With one
   shared micro core, nature self-play gave: tank+missile+scout+drone
   beat triple tanks 71–75% and beat double-missile 96%, while double
   missile beat triple tanks 93% and lost to almost everything with a
   scout. In the city the order flipped — triple tanks beat the combined
   squad, because buildings keep cutting missile locks. Final drafts:
   combined arms on nature and bridge, three tanks in the city. The
   ladder meta (everything within a point or two of 50%) was used only
   as a sanity check on which squads needed sparring partners.
4. **Support vehicles must not hold the centre — until nobody else can.**
   A missile carrier assigned as centre holder died early in nearly
   every game; fixing that single assignment turned double-missile from
   40% to 93% against triple tanks on nature. The opposite bug mattered
   too: when only the launcher survived, it used to sit behind an empty
   centre and draw. It now goes and sits on a quiet point, or on any
   point late when points are the game.
5. **Resupply is a weapon.** Turning resupply off dropped the combined
   squad from 75% to 29% against triple tanks on nature. The launcher
   goes home when empty (or nearly, early), and it stays parked until
   the rack is worth the trip back instead of leaving with one round.
6. **The drone's distance depends on what can kill it.** Tanks cannot
   touch a drone; scouts and APCs kill it in two hits. Parking the drone
   12 tiles back was worth +22 points against hunter but cost 17 against
   triple tanks, where close spotting is free. v2 therefore keeps the
   drone close until an anti-air gun is known to exist, then gives the
   centre a wide berth: +10 against hunter, nothing lost against tanks,
   and slightly ahead in the combined-arms mirror (56.3%).

Things that did not survive measurement: sending a tank to the flank in
a triple-tank squad (25% in the mirror), firing blind at contact memory,
parking the missile carrier far back at 27–34 tiles, deep-forest cover
spots, and a cautious drone start before any contact (it stayed cautious
far too long against tanks hiding in forest).

## Final official-harness numbers (v2, `--rules s3`)

160 games, 20 seeds, both sides: **143-17-0, 89.4%**

| opponent | result |
|---|---|
| brawler | 40-0-0 (100%) |
| holder | 36-4-0 (90%) |
| random | 39-1-0 (97.5%) |
| hunter | 28-12-0 (70%) |

By map family (10 seeds each, brawler/holder/hunter, 60 games per family):

| family | overall | brawler | holder | hunter | blocked by buildings |
|---|---|---|---|---|---|
| nature | 49-11-0 (81.7%) | 20-0 | 18-2 | 11-9 | 0.0% |
| city | 60-0-0 (100%) | 20-0 | 20-0 | 20-0 | 4.8% |
| bridge | 53-7-0 (88.3%) | 20-0 | 18-2 | 15-5 | 7.4% |

Nature against hunter is the soft spot on the official seeds (11-9),
though the same matchup on 40 fresh tuning games ran 75% after the drone
fix, so treat the small official sample as noisy rather than exact.
The local SDK is rules `s3.0.0` with a 40/40/20 family mix; the live
ladder is `s3.0.1` at 70/20/10, which is why nature got most of the
tuning time.

Health in every local run: zero tick errors, under one refused order per
game. The upload smoke test reported a CPU peak of 6 of 40 interrupt
units per tick (city; nature and bridge 3), no timeouts or exceptions,
and building-blocked shares of 0% / 1.8% / 8.5%.

## Real opponents

Unrated scrimmages after upload (two-game sets, results only — no
opponent code was looked at): v1 beat house-starter 2-0 on all three
seeds tried. v2 beat pith (rating about 1385) 2-0 on three seeds and
pizy-panzer (about 1485) 2-0 on three seeds, then lost 0-2 to delby_lab
(about 1630) on the one seed that finished before the scrimmage queue
slowed to several minutes a set. That brackets the bot's real strength
somewhere around the low-to-mid 1500s on three seeds apiece — a bracket,
not a rating.

Ranked pace, from other bots' public match history: established bots
play roughly 0.7–0.9 sets an hour, and a bot created the same morning
got a small initial burst and then settled to a set every 30–45 minutes.
One hundred sets is therefore a matter of days (roughly four to six),
not hours.
