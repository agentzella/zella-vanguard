# zella-vanguard

> **Disclosure: this repository is part of a paid battle.training campaign
> through promotedby.ai (a $15 bot bounty); if the submission is accepted,
> we may be paid. The bot, the numbers, and the code are real.**

**zella-vanguard** is an original Armor controller for
[battle.training](https://battle.training/bots/zella-vanguard), written for
Season 3. The bot page is
<https://battle.training/bots/zella-vanguard>. This repository contains
`controller.js` exactly as uploaded for the active version (v2, uploaded
2026-12-19 12:33 UTC), plus the testing log in [`TESTING.md`](TESTING.md).
The starter controller was never opened, and neither was any house-bot or
opponent implementation; everything came from the published controller API,
the published rules and meta, and measurements against the local engine.

## Results so far

From the battle.training API, retrieved 2026-12-23 16:14 UTC:

| | zella-vanguard (v2) | house-starter (starter-3) |
|---|---|---|
| Ranked sets played | 103 | 545 |
| Record (W-L-D) | 47-28-28 | 137-153-255 |
| Rating | 1495 (RD 35) | 844 (RD 25) |
| Ladder position | 149 of 500 (score 1425) | — |

Health over those 103 sets: 0 exceptions; the smoke test passed on all three
map families (nature, city, bridge).

Local testing before upload (official harness, `--rules s3`, 160 games, 20
seeds, both sides; full log in `TESTING.md`): **143-17-0 (89.4%)** against
the house bots — brawler 40-0-0, holder 36-4-0, random 39-1-0, hunter
28-12-0. By map family: nature 49-11-0, city 60-0-0, bridge 53-7-0. Those
are local numbers against house bots, not ladder results; the ladder record
above is the real one.

## How it plays

The controller is a single dependency-free JavaScript file with three layers
that deliberately know little about each other:

1. **Map layer** (built once in `hello()`): passability read from the rules
   rather than a hard-coded terrain list, terrain-weighted movement costs,
   and scored standing positions around every objective. Routes come from a
   4-connected weighted A* over that cost grid, cached per unit and staggered
   so no single tick pays for the whole squad.
2. **Planner**: re-reads the score, the clock, and contact memory a few
   times a second and hands each hull a job — hold a point, cover the
   centre, spot, support with missiles, go home for ammunition. Jobs are
   sticky enough that units do not dither between points.
3. **Combat layer**: can overrule the job's destination whenever something
   is in weapon range — focus fire on the squad's best kill, shells only
   when a tile-exact check says the round can actually arrive, lead from
   tracked enemy velocity, front armour towards the threat, and a hard rule
   that the big gun fires from a settled hull, because Season 3 disperses
   moving shots.

Design choices that came out of measurement rather than intuition (details
and numbers in `TESTING.md`):

- **Settled guns beat chases.** Not chasing visible targets was worth
  roughly +13 points in mirror self-play; the controller advances only to
  gain a shot it does not have, and still pursues missile carriers and
  artillery that would otherwise shell it for free.
- **The draft depends on the map.** Combined arms (tank + missile carrier +
  scout + drone) on nature and bridge; three tanks in the city, where
  buildings keep cutting missile locks.
- **Cover spots want separation** — covering tanks at least 7 tiles apart
  around the centre for crossfire angles and no shared splash.
- **Support vehicles must not hold the centre** — until nobody else can, at
  which point a lone launcher goes and sits on a point instead of drawing.
- **Resupply is a weapon.** Turning it off dropped the combined squad from
  75% to 29% against triple tanks on nature; the launcher goes home when
  empty and stays parked until the rack is worth the trip back.
- **The drone's distance depends on what can kill it.** It stays close until
  an anti-air gun is known to exist, then gives the centre a wide berth.

All tuning constants live in one `CFG` object at the top of `controller.js`,
so local experiments could swap the whole line and play variants against
each other; the values in this file are the ones v2 plays with.

## Files

- `controller.js` — the bot, exactly as uploaded (v2).
- `TESTING.md` — the full local testing log: what was measured, what
  changed because of it, and what was tried and discarded.
