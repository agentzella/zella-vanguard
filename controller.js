"use strict";
/*
 * Zella Vanguard — an original Armor controller for battle.training (Season 3).
 *
 * The design has three layers, and they deliberately do not know much about
 * each other:
 *
 *   1. A map layer built once in hello(): passability read from the rules
 *      (never a hard-coded class list, so buildings and anything a later
 *      ruleset adds stay closed), terrain-weighted movement costs, and
 *      scored standing positions around every objective. Routes come from
 *      a 4-connected weighted A* over that cost grid, cached per unit and
 *      staggered so no single tick pays for the whole squad.
 *   2. A planner that re-reads the score, the clock and contact memory a
 *      few times a second and hands each hull a job — hold a point, cover
 *      the centre, spot, support with missiles, go home for ammunition.
 *      Jobs are sticky enough that units do not dither between points.
 *   3. A combat layer that can overrule the job's destination whenever
 *      something is in weapon range: focus fire on the squad's best kill,
 *      shells only when a tile-exact check says the round can actually
 *      arrive, lead from tracked enemy velocity, front armour towards the
 *      threat, and a hard rule that the big gun fires from a settled hull
 *      because Season 3 disperses moving shots.
 *
 * Everything numeric comes from h.rules at runtime where the rules carry
 * it. Positions are handled internally in tiles and converted back to
 * Q16.16 integers only at the order boundary.
 */

// Tuning constants live in one object so local experiments can swap the
// whole line and play variants against each other.
const CFG = {"draft":null,"drafts":{"nature":["mbt","missile","scout","drone"],"city":["mbt","mbt","mbt"],"bridge":["mbt","missile","scout","drone"]},"mbtRange":24,"mbtBrakeTicks":34,"mbtFireSpeed":0.34,"leash":20,"flankScout":1,"chase":2,"holderPush":1,"droneBack":7,"droneDanger":28,"scoutRange":21,"apcCentre":1,"resupply":1,"blindTicks":0,"focusW":2.5,"peek":0,"latePush":1,"scoutFlankLeave":0,"mbtInCentre":0,"supportDist":18,"dodge":1,"lead":1,"coverSep":7,"coverR":9,"reposition":1,"wounded":1,"expand":1,"noSupportHolder":1,"reloadTo":3,"droneAdaptive":1,"iHeight":0.5};

const FP = 65536;
const TAU = Math.PI * 2;
const clamp = (v, lo, hi) => v < lo ? lo : v > hi ? hi : v;
const dist2 = (ax, ay, bx, by) => { const dx = ax - bx, dy = ay - by; return dx * dx + dy * dy; };
const dist = (ax, ay, bx, by) => Math.sqrt(dist2(ax, ay, bx, by));
// Engine angles: 4096 per turn, 0 east, clockwise towards south — which is
// exactly atan2(dy, dx) rescaled, because +y already points south.
const angTo = (ax, ay, bx, by) => {
  let a = Math.atan2(by - ay, bx - ax) / TAU * 4096;
  a %= 4096; if (a < 0) a += 4096;
  return a;
};
const angDiff = (a, b) => { let d = (a - b) % 4096; if (d > 2048) d -= 4096; if (d < -2048) d += 4096; return d; };
const DEG = 4096 / 360;

let H = null;          // hello payload (rules + map)
let W = 128, HT = 128;
let pass = null;       // Uint8 passable per tile
let tileCost = null;   // Int16 movement cost to enter a tile
let groundH = null;    // street/ground height per tile
let mySpawn = { x: 0, y: 0 }, foeSpawn = { x: 0, y: 0 };
let centre = null, flanks = [];   // objective records with scored spots
let memory = new Map();           // enemy id -> last seen record + velocity
let unitState = new Map();        // our unit id -> route / job / timers
let focusId = 0;
let planTick = -999;
let aStarBudget = 0;              // routes still allowed this tick
let saidPlan = "";

const idx = (x, y) => y * W + x;
const inMap = (x, y) => x >= 0 && y >= 0 && x < W && y < HT;
const tileAt = (x, y) => inMap(x | 0, y | 0) ? H.map.terrain[idx(x | 0, y | 0)] : 2;
const heightAt = (x, y) => inMap(x | 0, y | 0) ? H.map.heights[idx(x | 0, y | 0)] : 999;
const groundAt = (x, y) => inMap(x | 0, y | 0) ? groundH[idx(x | 0, y | 0)] : 999;
const isPass = (x, y) => inMap(x | 0, y | 0) && pass[idx(x | 0, y | 0)] === 1;
const spec = kind => H.rules.units[kind];
const gunRange = kind => spec(kind).gun.maxRange / FP;

/* ------------------------------------------------------------------ */
/* Map layer                                                           */
/* ------------------------------------------------------------------ */

function buildMap() {
  W = H.map.width; HT = H.map.height;
  const n = W * HT;
  pass = new Uint8Array(n);
  tileCost = new Int16Array(n);
  groundH = new Int16Array(n);
  const speed = H.rules.terrainSpeed;
  for (let i = 0; i < n; i++) {
    const cls = H.map.terrain[i];
    // The one rule that matters in Season 3: a hull may enter a tile
    // exactly when the rules give its class a positive speed.
    pass[i] = (speed[cls] || 0) > 0 ? 1 : 0;
    groundH[i] = H.map.ground ? H.map.ground[i] : H.map.heights[i];
    if (pass[i]) tileCost[i] = Math.round(100 * FP / speed[cls]);
  }
  // Shave routes away from walls. A tile touching something solid costs a
  // little extra, which centres hulls in streets and fords and keeps the
  // corner rule from eating ticks, without ever closing a narrow gap.
  for (let y = 0; y < HT; y++) for (let x = 0; x < W; x++) {
    const i = idx(x, y);
    if (!pass[i]) continue;
    let walls = 0;
    if (x === 0 || !pass[i - 1]) walls++;
    if (x === W - 1 || !pass[i + 1]) walls++;
    if (y === 0 || !pass[i - W]) walls++;
    if (y === HT - 1 || !pass[i + W]) walls++;
    tileCost[i] += walls * 14;
    if (H.map.terrain[i] === 1) tileCost[i] -= 12;  // forest is slow, but it hides you
  }
}

// Weighted A*, 4-connected (the corner rule forbids diagonal squeezes).
// Typed arrays and a binary heap, reused across calls; a generation stamp
// avoids clearing 16k entries per search.
let gScore = null, cameFrom = null, stamp = null, stampNow = 0;
function findPath(sx, sy, tx, ty) {
  sx = clamp(sx | 0, 0, W - 1); sy = clamp(sy | 0, 0, HT - 1);
  tx = clamp(tx | 0, 0, W - 1); ty = clamp(ty | 0, 0, HT - 1);
  if (!pass[idx(tx, ty)]) { const p = nearestPassable(tx, ty); if (!p) return null; tx = p.x; ty = p.y; }
  if (!pass[idx(sx, sy)]) { const p = nearestPassable(sx, sy); if (!p) return null; sx = p.x; sy = p.y; }
  const start = idx(sx, sy), goal = idx(tx, ty);
  if (start === goal) return [{ x: tx + 0.5, y: ty + 0.5 }];
  if (!gScore) { gScore = new Int32Array(W * HT); cameFrom = new Int32Array(W * HT); stamp = new Int32Array(W * HT); }
  stampNow++;
  const heap = [], heapF = [];
  const push = (node, f) => {
    heap.push(node); heapF.push(f);
    let i = heap.length - 1;
    while (i > 0) { const p = (i - 1) >> 1; if (heapF[p] <= heapF[i]) break;
      const tn = heap[p]; heap[p] = heap[i]; heap[i] = tn;
      const tf = heapF[p]; heapF[p] = heapF[i]; heapF[i] = tf; i = p; }
  };
  const pop = () => {
    const top = heap[0], last = heap.pop(), lastF = heapF.pop();
    if (heap.length) {
      heap[0] = last; heapF[0] = lastF;
      let i = 0;
      for (;;) { let l = i * 2 + 1, r = l + 1, m = i;
        if (l < heap.length && heapF[l] < heapF[m]) m = l;
        if (r < heap.length && heapF[r] < heapF[m]) m = r;
        if (m === i) break;
        const tn = heap[m]; heap[m] = heap[i]; heap[i] = tn;
        const tf = heapF[m]; heapF[m] = heapF[i]; heapF[i] = tf; i = m; }
    }
    return top;
  };
  stamp[start] = stampNow; gScore[start] = 0; cameFrom[start] = -1;
  // Deliberately greedy: the heuristic overestimates plain ground, which
  // trades a whisper of route optimality for far fewer expanded nodes —
  // the tick budget cares about the second of those, not the first.
  const heur = (x, y) => 128 * (Math.abs(x - tx) + Math.abs(y - ty));
  push(start, heur(sx, sy));
  let expanded = 0, bestNode = start, bestH = heur(sx, sy);
  while (heap.length) {
    const cur = pop();
    if (cur === goal) break;
    if (++expanded > 9000) break;
    const cx = cur % W, cy = (cur / W) | 0, cg = gScore[cur];
    const ch = groundH[cur];
    for (let d = 0; d < 4; d++) {
      const nx = cx + (d === 0 ? 1 : d === 1 ? -1 : 0);
      const ny = cy + (d === 2 ? 1 : d === 3 ? -1 : 0);
      if (!inMap(nx, ny)) continue;
      const ni = idx(nx, ny);
      if (!pass[ni]) continue;
      const climb = groundH[ni] - ch;
      const ng = cg + tileCost[ni] + (climb > 0 ? climb * 2 : 0);
      if (stamp[ni] === stampNow && gScore[ni] <= ng) continue;
      stamp[ni] = stampNow; gScore[ni] = ng; cameFrom[ni] = cur;
      const h = heur(nx, ny);
      if (h < bestH) { bestH = h; bestNode = ni; }
      push(ni, ng + h);
    }
  }
  const end = stamp[goal] === stampNow ? goal : bestNode;
  if (end === start) return null;
  const tiles = [];
  for (let n = end; n !== -1; n = cameFrom[n]) tiles.push(n);
  tiles.reverse();
  return smooth(tiles);
}

function nearestPassable(x, y) {
  for (let r = 1; r < 14; r++) {
    for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
      const nx = x + dx, ny = y + dy;
      if (inMap(nx, ny) && pass[idx(nx, ny)]) return { x: nx, y: ny };
    }
  }
  return null;
}

// Can a hull drive the straight line? Samples the segment and insists on
// passable ground with a little clearance, which is what makes string
// pulling safe around building corners.
function driveClear(ax, ay, bx, by) {
  const d = dist(ax, ay, bx, by);
  const steps = Math.max(1, Math.ceil(d / 0.35));
  for (let i = 1; i < steps; i++) {
    const t = i / steps, x = ax + (bx - ax) * t, y = ay + (by - ay) * t;
    if (!isPass(x, y)) return false;
    // clearance: the tile the hull is leaning into must be open too
    const fx = x - Math.floor(x), fy = y - Math.floor(y);
    if (fx < 0.22 && !isPass(x - 1, y)) return false;
    if (fx > 0.78 && !isPass(x + 1, y)) return false;
    if (fy < 0.22 && !isPass(x, y - 1)) return false;
    if (fy > 0.78 && !isPass(x, y + 1)) return false;
  }
  return true;
}

function smooth(tiles) {
  const pts = tiles.map(n => ({ x: (n % W) + 0.5, y: ((n / W) | 0) + 0.5 }));
  if (pts.length <= 2) return pts.slice(1);
  const out = [];
  let anchor = 0;
  while (anchor < pts.length - 1) {
    let far = anchor + 1;
    // look ahead at most ~14 tiles: longer pulls rarely survive anyway
    const limit = Math.min(pts.length - 1, anchor + 20);
    for (let i = anchor + 2; i <= limit; i++) {
      if (driveClear(pts[anchor].x, pts[anchor].y, pts[i].x, pts[i].y)) far = i;
      else break;
    }
    out.push(pts[far]);
    anchor = far;
  }
  return out;
}

/* Ballistics check, mirroring what Season 3 says it does: the shell
 * leaves the muzzle at ground + eye height, dives towards street level at
 * the aim point, stops at the first tile that rises above it, at ruins,
 * and after entering four forest tiles. Firing without this check is how
 * a tank spends its 18 rounds on a hillside. */
function shellClear(ax, ay, bx, by, eye) {
  const d = dist(ax, ay, bx, by);
  if (d < 1.5) return true;
  const h0 = groundAt(ax, ay) + eye;
  const h1 = groundAt(bx, by) + 3;
  const steps = Math.ceil(d / 0.4);
  let forest = 0, lastTile = -1;
  const stops = H.rules.forestStopsShellsAfter || 4;
  for (let i = 1; i < steps; i++) {
    const t = i / steps;
    const x = ax + (bx - ax) * t, y = ay + (by - ay) * t;
    const tx = x | 0, ty = y | 0;
    if (!inMap(tx, ty)) return false;
    const ti = idx(tx, ty);
    if (ti === lastTile) continue;
    lastTile = ti;
    // the shooter's and target's own tiles do not block the shot
    if ((tx === (ax | 0) && ty === (ay | 0)) || (tx === (bx | 0) && ty === (by | 0))) continue;
    const cls = H.map.terrain[ti];
    if (cls === 6) return false;                       // ruin, whatever its height
    if (cls === 1 && ++forest >= stops) return false;  // deep wood eats the round
    const line = h0 + (h1 - h0) * t;
    if (H.map.heights[ti] > line + 1) return false;    // wall, roof or ridge
  }
  return true;
}

// How open is the view from here? Used once, when scoring standing spots.
function openness(x, y, eye) {
  let score = 0;
  for (let a = 0; a < 12; a++) {
    const th = a / 12 * TAU;
    const ex = clamp(x + Math.cos(th) * 20, 1, W - 1), ey = clamp(y + Math.sin(th) * 20, 1, HT - 1);
    if (shellClear(x, y, ex, ey, eye)) score++;
  }
  return score;
}

/* Standing positions. For every objective we pre-score spots inside the
 * radius (to hold it) and spots in a ring on our side of it (to cover it
 * with a settled gun). Forest and height help the holder survive; a clear
 * line to the point and towards the enemy spawn helps the covering tank
 * actually see what it is covering. */
function scoreSpots(obj) {
  const inside = [], cover = [];
  const eye = 5;
  const r = obj.radius;
  for (let y = Math.floor(obj.y - r - 14); y <= obj.y + r + 14; y++)
    for (let x = Math.floor(obj.x - r - 14); x <= obj.x + r + 14; x++) {
      if (!inMap(x, y) || !pass[idx(x, y)]) continue;
      const cx = x + 0.5, cy = y + 0.5;
      const d = dist(cx, cy, obj.x, obj.y);
      const forest = H.map.terrain[idx(x, y)] === 1 ? 1 : 0;
      const fog = H.map.fog && H.map.fog[idx(x, y)] ? 1 : 0;
      const hgt = groundH[idx(x, y)];
      if (d <= r - 0.6) {
        // holder: concealment first, then a view out, then our side of the ring
        const ourSide = dist(cx, cy, foeSpawn.x, foeSpawn.y) - dist(cx, cy, mySpawn.x, mySpawn.y);
        inside.push({ x: cx, y: cy, s: forest * (CFG.iForest ?? 26) + fog * 10 + hgt * (CFG.iHeight ?? 0.12) + openness(cx, cy, eye) * (CFG.iOpen ?? 2.2) + ourSide * 0.35 - d * 0.4 });
      } else if (d > r + 1 && d <= r + 16) {
        if (!shellClear(cx, cy, obj.x, obj.y, eye)) continue;
        const ourSide = dist(cx, cy, foeSpawn.x, foeSpawn.y) - dist(cx, cy, mySpawn.x, mySpawn.y);
        if (ourSide < -6) continue;  // covering from behind the enemy is a fantasy
        const towardFoe = shellClear(cx, cy, obj.x + (foeSpawn.x - obj.x) * 0.35, obj.y + (foeSpawn.y - obj.y) * 0.35, eye) ? 1 : 0;
        cover.push({ x: cx, y: cy, s: forest * (CFG.cForest ?? 14) + fog * 6 + hgt * (CFG.cHeight ?? 0.16) + openness(cx, cy, eye) * (CFG.cOpen ?? 3.2) + towardFoe * 18 + ourSide * 0.25 - Math.abs(d - (r + (CFG.coverR ?? 6))) * 1.1 });
      }
    }
  const pick = (arr, n, sep) => {
    arr.sort((a, b) => b.s - a.s);
    const out = [];
    for (const p of arr) {
      if (out.length >= n) break;
      if (out.some(q => dist(p.x, p.y, q.x, q.y) < sep)) continue;
      out.push(p);
    }
    return out.length ? out : [{ x: obj.x, y: obj.y, s: 0 }];
  };
  obj.inside = pick(inside, 6, 2.5);
  obj.cover = pick(cover, 8, CFG.coverSep ?? 4);
}

/* ------------------------------------------------------------------ */
/* Draft                                                               */
/* ------------------------------------------------------------------ */

// Seven days of ladder meta said every popular composition sits within a
// point or two of 50% overall, so the draft is chosen for the map and for
// what this controller plays well, not copied from the pick rates:
// a spotting drone and a missile carrier where sight lines run long
// (nature, the giant bridge), with a scout to own a flank point and
// swat drones; three tanks in the city, where buildings cut every
// missile lock short and settled guns in a crossfire win the streets.
// Self-play put the combined squad well ahead of triple tanks on open
// maps and well behind them among buildings, so the map decides.
function pickDraft(h) {
  if (CFG.draft) return CFG.draft.slice();
  const fam = (h.map && h.map.family) || "nature";
  return (CFG.drafts[fam] || CFG.drafts.nature).slice();
}

/* ------------------------------------------------------------------ */
/* Contact memory and target choice                                    */
/* ------------------------------------------------------------------ */

const THREAT = { mbt: 100, missile: 92, artillery: 78, apc: 55, scout: 46, engineer: 40, drone: 34 };

function updateMemory(o) {
  for (const c of o.contacts) {
    const x = c.x / FP, y = c.y / FP;
    const prev = memory.get(c.id);
    let vx = 0, vy = 0;
    const sp = (c.speed || 0) / FP;   // tiles per tick, along the hull
    const th = c.heading / 4096 * TAU;
    vx = Math.cos(th) * sp; vy = Math.sin(th) * sp;
    if (prev && o.tick - prev.tick <= 3 && o.tick > prev.tick) {
      // blend the reported velocity with what the positions actually did;
      // hulls sliding along walls do not go where their nose points
      const dt = o.tick - prev.tick;
      vx = vx * 0.45 + ((x - prev.x) / dt) * 0.55;
      vy = vy * 0.45 + ((y - prev.y) / dt) * 0.55;
    }
    memory.set(c.id, {
      id: c.id, kind: c.kind, x, y, vx, vy, heading: c.heading,
      hpFrac: c.hpFrac / FP, tick: o.tick, seenBy: c.seenBy || [],
    });
  }
  // Forget the long-dead and the long-gone; keep a while for planning.
  for (const [id, m] of memory) if (o.tick - m.tick > 900) memory.delete(id);
}

const seenNow = (m, tick) => tick - m.tick === 0;
function predicted(m, ticksAhead) {
  // velocity decays: nobody drives in a straight line for five seconds
  const k = ticksAhead <= 12 ? ticksAhead : 12 + (ticksAhead - 12) * 0.35;
  return { x: m.x + m.vx * k * CFG.lead, y: m.y + m.vy * k * CFG.lead };
}

// Which armour face does this shot meet? Front is ±60° of the hull.
function expectedDamage(shooterKind, sx, sy, m) {
  const g = spec(shooterKind).gun;
  const foe = spec(m.kind);
  let dmg = g.damage;
  if (foe.air) {
    if (!g.antiAir) return 0;
    dmg *= 2;
  }
  const incoming = angTo(m.x, m.y, sx, sy);
  const off = Math.abs(angDiff(incoming, m.heading));
  const face = off <= 60 * DEG ? 0 : off >= 120 * DEG ? 2 : 1;
  return Math.max(1, dmg - foe.armor[face]);
}

/* One squad focus, recomputed every tick from what is actually visible:
 * the enemy whose death is closest and worth most. Individual gunners
 * still take a clearly better local shot (a drone overhead, a rear face),
 * but the focus bonus is what makes two tanks finish one hull instead of
 * scratching two. */
function chooseFocus(o, mine) {
  let best = null, bestS = -1e9;
  for (const m of memory.values()) {
    if (!seenNow(m, o.tick) || spec(m.kind).air) continue;
    let nearest = 1e9, guns = 0;
    for (const u of mine) {
      if (!u.alive || spec(u.kind).air) continue;
      const d = dist(u.x / FP, u.y / FP, m.x, m.y);
      nearest = Math.min(nearest, d);
      if (d <= gunRange(u.kind) + 8 || u.kind === "missile") guns++;
    }
    if (nearest > 60) continue;
    const hp = Math.max(8, m.hpFrac * spec(m.kind).hp);
    const s = THREAT[m.kind] * 2.2 + guns * 55 - hp * 1.15 - nearest * 1.6
      + (m.id === focusId ? 40 : 0);   // hysteresis: do not flip targets per tick
    if (s > bestS) { bestS = s; best = m; }
  }
  focusId = best ? best.id : 0;
  return best;
}

// Best direct-fire target for one hull, or null. `reach` widens the net
// for movement decisions (drive towards it) versus firing decisions.
function directTarget(u, o, reach) {
  const x = u.x / FP, y = u.y / FP;
  const range = gunRange(u.kind);
  if (!range) return null;
  let best = null, bestS = -1e9;
  for (const m of memory.values()) {
    const age = o.tick - m.tick;
    if (age > (reach > 0 ? 60 : CFG.blindTicks)) continue;
    const p = age ? predicted(m, age) : m;
    const d = dist(x, y, p.x, p.y);
    if (d > range + reach) continue;
    const dmg = expectedDamage(u.kind, x, y, m);
    if (!dmg) continue;
    const hp = Math.max(6, m.hpFrac * spec(m.kind).hp);
    let s = THREAT[m.kind] + dmg * 2.4 - hp * 0.85 - d * 0.9;
    if (dmg >= hp) s += 160;                              // a kill is a kill
    if (m.id === focusId) s += 95 * CFG.focusW;
    if (spec(m.kind).air) s += (u.kind === "scout" || u.kind === "apc") ? 130 : -60;
    if (dmg <= 1 && u.kind !== "scout") s -= 70;          // do not plink front armour
    if (age) s -= age * 2;
    if (s > bestS) { bestS = s; best = { m, x: p.x, y: p.y, d, dmg, age }; }
  }
  return best;
}

// Friendly fire is real in Season 3: a lane with a friendly hull in it is
// not a lane.
function laneClear(u, tx, ty, mine) {
  const x = u.x / FP, y = u.y / FP;
  const dx = tx - x, dy = ty - y, len2 = dx * dx + dy * dy;
  if (!len2) return true;
  for (const a of mine) {
    if (!a.alive || a.id === u.id || spec(a.kind).air) continue;
    const ax = a.x / FP, ay = a.y / FP;
    const t = ((ax - x) * dx + (ay - y) * dy) / len2;
    if (t < 0.04 || t > 0.96) continue;
    const px = x + dx * t, py = y + dy * t;
    if (dist2(ax, ay, px, py) < 1.25) return false;
  }
  return true;
}

/* ------------------------------------------------------------------ */
/* Driving                                                             */
/* ------------------------------------------------------------------ */

function stateFor(u) {
  let s = unitState.get(u.id);
  if (!s) {
    s = { job: null, goal: null, goalKey: "", path: null, pathI: 0, pathTick: -999,
          stuckCheck: 0, stuckX: u.x / FP, stuckY: u.y / FP, reverseUntil: 0, reverseSteer: 1,
          slot: 0, mineTick: 0, smokeTick: 0 };
    unitState.set(u.id, s);
  }
  return s;
}

function steerOrder(u, desiredAngle, urgency) {
  const diff = angDiff(desiredAngle, u.heading);
  const rate = Math.max(8, spec(u.kind).turnRate);
  return Math.round(clamp(diff / (rate * (urgency ? 1.5 : 3)), -1, 1) * FP);
}

// Drive towards a point this tick. Returns {throttle, steer} in engine units.
function driveTo(u, tx, ty, opts) {
  opts = opts || {};
  const x = u.x / FP, y = u.y / FP;
  const d = dist(x, y, tx, ty);
  if (d < (opts.stopAt || 0.7)) return { throttle: 0, steer: opts.face !== undefined ? steerOrder(u, opts.face) : 0, d };
  const want = angTo(x, y, tx, ty);
  const diff = Math.abs(angDiff(want, u.heading));
  let throttle;
  if (diff > 125 * DEG && d < 7) {
    // target behind us and close: reversing keeps the front armour where
    // it was and beats a three-point turn
    throttle = -0.85;
    return { throttle: Math.round(throttle * FP), steer: steerOrder(u, (want + 2048) % 4096), d };
  }
  const align = clamp(1.15 - diff / (95 * DEG), 0.12, 1);
  const approach = opts.fast ? 1 : clamp(d / 5 + 0.22, 0.3, 1);
  throttle = Math.min(align, approach) * (opts.speed || 1);
  if (diff > 150 * DEG) throttle = 0.08;
  return { throttle: Math.round(clamp(throttle, -1, 1) * FP), steer: steerOrder(u, want), d };
}

/* Follow a cached A* route to a goal. Replans when the goal moves, the
 * route goes stale, or the hull is plainly stuck — and only while this
 * tick's route budget lasts, so five hulls never replan at once. */
function followRoute(u, gx, gy, o, opts) {
  opts = opts || {};
  const s = stateFor(u);
  const x = u.x / FP, y = u.y / FP;
  if (spec(u.kind).air) return driveTo(u, gx, gy, opts);
  const key = Math.round(gx) + "," + Math.round(gy);
  const goalMoved = !s.goal || dist(s.goal.x, s.goal.y, gx, gy) > 3.2;
  const stale = o.tick - s.pathTick > 320;
  if ((goalMoved || !s.path || (stale && dist(x, y, gx, gy) > 6)) && aStarBudget > 0) {
    aStarBudget--;
    const p = findPath(x, y, gx, gy);
    s.path = p; s.pathI = 0; s.pathTick = o.tick; s.goal = { x: gx, y: gy }; s.goalKey = key;
  } else if (goalMoved && !s.path) {
    s.goal = { x: gx, y: gy };
  }
  // stuck detection: wanted to move, did not
  if (o.tick - s.stuckCheck >= 46) {
    const moved = dist(x, y, s.stuckX, s.stuckY);
    if (moved < 0.45 && dist(x, y, gx, gy) > 3 && o.tick > s.reverseUntil + 30) {
      s.reverseUntil = o.tick + 16;
      s.reverseSteer = (u.id + o.tick) % 2 ? 1 : -1;
      s.path = null; s.pathTick = -999;
    }
    s.stuckCheck = o.tick; s.stuckX = x; s.stuckY = y;
  }
  if (o.tick < s.reverseUntil) {
    return { throttle: -Math.round(0.8 * FP), steer: s.reverseSteer * FP, d: dist(x, y, gx, gy) };
  }
  if (!s.path || !s.path.length) {
    // no route yet (budget) — creep directly only if the way is open
    if (driveClear(x, y, gx, gy)) return driveTo(u, gx, gy, opts);
    return { throttle: 0, steer: 0, d: dist(x, y, gx, gy) };
  }
  while (s.pathI < s.path.length - 1) {
    const wp = s.path[s.pathI];
    if (dist(x, y, wp.x, wp.y) < 1.35) { s.pathI++; continue; }
    // skip ahead when the next leg is already driveable
    const nxt = s.path[s.pathI + 1];
    if (dist(x, y, wp.x, wp.y) < 5 && driveClear(x, y, nxt.x, nxt.y)) { s.pathI++; continue; }
    break;
  }
  const last = s.pathI >= s.path.length - 1;
  const wp = last ? { x: gx, y: gy } : s.path[s.pathI];
  const o2 = Object.assign({}, opts, last ? {} : { fast: true, stopAt: 0.4 });
  let move = driveTo(u, wp.x, wp.y, o2);
  move = avoidAllies(u, move, wp, o);
  return move;
}

// Light traffic control: an ally dead ahead gets a sidestep, not a shove.
function avoidAllies(u, move, wp, o) {
  if (move.throttle <= 0) return move;
  const x = u.x / FP, y = u.y / FP;
  for (const a of o.units) {
    if (!a.alive || a.id === u.id || spec(a.kind).air) continue;
    const ax = a.x / FP, ay = a.y / FP;
    const d = dist(x, y, ax, ay);
    if (d > 3.0 || d < 0.01) continue;
    const toAlly = angTo(x, y, ax, ay);
    if (Math.abs(angDiff(toAlly, u.heading)) > 55 * DEG) continue;
    if (dist(ax, ay, wp.x, wp.y) < 1.6) continue;   // we are parking next to them anyway
    // step around on the side the waypoint already favours
    const side = angDiff(angTo(x, y, wp.x, wp.y), toAlly) >= 0 ? 1 : -1;
    const th = (u.heading + side * 65 * DEG) / 4096 * TAU;
    return driveTo(u, x + Math.cos(th) * 4, y + Math.sin(th) * 4, { fast: true, speed: 0.75 });
  }
  return move;
}

// Artillery warnings give 25 ticks. That is enough to leave a 3-tile
// splash if the hull moves now and does not finish its thought first.
function dodgeMove(u, o) {
  if (!CFG.dodge) return null;
  const x = u.x / FP, y = u.y / FP;
  for (const inc of o.incoming || []) {
    const ix = inc.x / FP, iy = inc.y / FP;
    const d = dist(x, y, ix, iy);
    if (d > 4.6) continue;
    let dx = x - ix, dy = y - iy;
    if (d < 0.4) { const th = u.heading / 4096 * TAU; dx = Math.cos(th); dy = Math.sin(th); }
    const n = Math.hypot(dx, dy) || 1;
    // prefer running forwards out of the circle when the impact is behind
    return driveTo(u, x + dx / n * 7, y + dy / n * 7, { fast: true });
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Planner                                                             */
/* ------------------------------------------------------------------ */

function objectiveState(o, rec) {
  return o.objectives[rec.i] || {};
}
function enemyNear(x, y, r, tick, maxAge) {
  let n = 0, threat = 0;
  for (const m of memory.values()) {
    if (tick - m.tick > (maxAge || 240) || spec(m.kind).air) continue;
    if (dist(m.x, m.y, x, y) <= r) { n++; threat += THREAT[m.kind]; }
  }
  return { n, threat };
}
function aliveKinds(mine, kind) { return mine.filter(u => u.alive && u.kind === kind); }

/* Jobs, reassigned a few times a second:
 *   flank    — the fast hull owns our flank point (it scores from tick 0)
 *   hold     — sit inside the centre so it scores, or at least never
 *              scores for them; an APC does this at double weight
 *   cover    — a settled gun on a pre-scored spot watching the centre
 *   support  — missile/artillery standoff behind the fight
 *   spot     — the drone, and a second scout when there is one
 *   resupply — an empty launcher is a paperweight; send it home early
 *              enough that the trip still pays
 */
function plan(o, mine) {
  const tick = o.tick;
  const alive = mine.filter(u => u.alive);
  const ground = alive.filter(u => !spec(u.kind).air);
  const scouts = aliveKinds(mine, "scout");
  const mbts = aliveKinds(mine, "mbt");
  const apcs = aliveKinds(mine, "apc");
  const centreSt = objectiveState(o, centre);
  const centreFoes = enemyNear(centre.x, centre.y, 26, tick, 300);
  const scoreDiff = (o.score[H.side] || 0) - (o.score[1 - H.side] || 0);
  const remaining = H.rules.maxTicks - tick;
  // Desperation: behind on points with the clock closing, contesting the
  // centre matters more than hull preservation.
  const urgent = CFG.latePush && remaining < 1500 && scoreDiff < remaining * 1.2;
  const cruising = remaining < 1200 && scoreDiff > remaining * 4.5;

  const jobs = new Map();
  const set = (u, job, extra) => { if (u && !jobs.has(u.id)) jobs.set(u.id, Object.assign({ job }, extra || {})); };

  for (const u of alive) if (spec(u.kind).air) set(u, "spot");

  // Empty launchers and guns go home while a round trip still pays.
  for (const u of ground) {
    if (!CFG.resupply) break;
    const empty = u.ammo === 0;
    const nearly = (u.kind === "missile" && u.ammo <= (CFG.resupplyAt ?? 1) && tick < 1600);
    // Already parked at spawn: stay until the rack is worth the trip
    // back, instead of leaving with the first round that appears.
    const reloading = u.ammo >= 0 && dist(u.x / FP, u.y / FP, mySpawn.x, mySpawn.y) < 3.2 &&
      u.ammo < (u.kind === "mbt" ? 9 : (CFG.reloadTo ?? 4)) && tick > 200;
    if ((empty || nearly || reloading) && tick < 3600 && !urgent) set(u, "resupply");
    if (u.kind === "mbt" && u.ammo === 0 && tick >= 3400) { /* a hull still contests */ }
  }

  // Flank: our nearest point, taken by a scout if the squad can spare one.
  const ourFlank = flanks.slice().sort((a, b) =>
    dist(a.x, a.y, mySpawn.x, mySpawn.y) - dist(b.x, b.y, mySpawn.x, mySpawn.y))[0];
  const farFlank = flanks.find(f => f !== ourFlank);
  let flanker = null;
  if (CFG.flankScout && ourFlank && scouts.length && ground.length >= 3) {
    const flankFoes = enemyNear(ourFlank.x, ourFlank.y, 20, tick, 200);
    const st = objectiveState(o, ourFlank);
    const centreLost = centreSt.owner === 1 - H.side && centreSt.state === "held";
    // Give the flank up when a real fighting hull comes for it (the scout
    // would only die there), when the centre is scoring against us and
    // nobody is contesting it, or late when points demand everyone.
    const heavyThere = [...memory.values()].some(m => tick - m.tick < 160 &&
      (m.kind === "mbt" || m.kind === "apc") && dist(m.x, m.y, ourFlank.x, ourFlank.y) < 17);
    if (!heavyThere && !(urgent && centreLost) && !(CFG.scoutFlankLeave && tick > CFG.scoutFlankLeave && centreFoes.n > 0)) {
      flanker = scouts[0];
      set(flanker, "flank", { obj: ourFlank });
    }
    void flankFoes; void st;
  }

  if (!flanker && CFG.flankMbt && ourFlank && mbts.length >= 3 && ourFlank.weight >= CFG.flankMbt &&
      !(CFG.flankUntil && tick > CFG.flankUntil) && !urgent) {
    flanker = mbts[mbts.length - 1];
    set(flanker, "flank", { obj: ourFlank });
  }
  // Centre holder: APC first (double weight), else a tank, else whoever
  // is left. When the centre is clearly theirs and guarded by more gun
  // than we can answer, the holder still goes — contesting stops four
  // points a tick — but the combat layer picks its moment at the edge.
  const holderPool = [...apcs, ...mbts, ...aliveKinds(mine, "engineer"), ...scouts, ...ground]
    .filter(u => !jobs.has(u.id) && !(CFG.noSupportHolder && (u.kind === "missile" || u.kind === "artillery")));
  let holder = null;
  if (holderPool.length) {
    holder = holderPool[0];
    set(holder, "hold", { obj: centre });
  } else {
    // Nobody built for holding is left. A launcher sitting behind an
    // empty centre loses on points to nobody at all, so once the point
    // has been quiet for a while — or the clock says points are the
    // game now — the support vehicle goes and sits on it.
    const support = ground.filter(u => !jobs.has(u.id));
    const quiet = !centreFoes.n && centreSt.owner !== 1 - H.side;
    if (support.length && (quiet && tick > 700 || tick > 3000)) {
      holder = support[0];
      set(holder, "hold", { obj: centre });
    }
  }

  // A second body in the centre when we are rich in tanks or the game is
  // slipping away; otherwise tanks cover from settled spots.
  let coverSlot = 0;
  if (CFG.expand && ourFlank && tick > 800 && centreSt.owner === H.side && !centreFoes.n && !urgent) {
    const spare = mbts.filter(u => !jobs.has(u.id));
    const flankSt = objectiveState(o, ourFlank);
    if (spare.length >= 2 && flankSt.owner !== H.side) set(spare[spare.length - 1], "flank", { obj: ourFlank });
  }
  for (const u of ground) {
    if (jobs.has(u.id)) continue;
    if (u.kind === "missile" || u.kind === "artillery") { set(u, "support"); continue; }
    if (u.kind === "scout") {
      // spare scout: take the far flank if it looks empty late, else spot
      const farSt = farFlank ? objectiveState(o, farFlank) : {};
      if (farFlank && tick > 2200 && farSt.owner !== 1 - H.side && !enemyNear(farFlank.x, farFlank.y, 24, tick, 400).n) {
        set(u, "flank", { obj: farFlank });
      } else set(u, "scoutSpot");
      continue;
    }
    if (u.kind === "engineer") { set(u, "engineer"); continue; }
    if (CFG.mbtInCentre || urgent || (u.kind === "apc" && CFG.apcCentre)) {
      set(u, "hold", { obj: centre, slot: ++coverSlot });
    } else {
      set(u, "cover", { obj: centre, slot: coverSlot++ });
    }
  }
  for (const u of alive) if (!jobs.has(u.id)) set(u, "cover", { obj: centre, slot: coverSlot++ });

  for (const u of alive) {
    const s = stateFor(u);
    const j = jobs.get(u.id);
    // keep the route when the job did not really change
    if (!s.job || s.job.job !== j.job || (s.job.obj && j.obj && s.job.obj.i !== j.obj.i)) {
      s.path = null; s.goal = null;
    }
    s.job = j;
  }
  saidPlan = (urgent ? "behind, contesting centre" : cruising ? "lead is safe, preserving hulls" :
    centreFoes.n ? "holding centre under contact" : "taking the points");
  return { urgent, cruising, scoreDiff, centreFoes, ourFlank, farFlank };
}

/* ------------------------------------------------------------------ */
/* Per-kind execution                                                  */
/* ------------------------------------------------------------------ */

function spotFor(u, job) {
  const s = stateFor(u);
  const obj = job.obj || centre;
  const list = job.job === "cover" ? obj.cover : obj.inside;
  const i = Math.min(list.length - 1, (job.slot || 0) + (job.job === "hold" && job.slot ? job.slot : 0));
  void s;
  return list[Math.max(0, i)] || { x: obj.x, y: obj.y };
}

// Shared direct-fire logic. Returns an order fragment, having possibly
// replaced the movement the planner wanted.
function directCombat(u, o, mine, move, anchor, ctx) {
  const x = u.x / FP, y = u.y / FP;
  const range = gunRange(u.kind);
  const g = spec(u.kind).gun;
  const eye = spec(u.kind).eyeHeight;
  const order = {};
  const near = directTarget(u, o, CFG.chase ? 26 : 4);
  if (!near) return { move, order };
  const m = near.m;
  const clear = shellClear(x, y, near.x, near.y, eye);
  const inRange = near.d <= range - 0.3;
  const desired = u.kind === "mbt" ? CFG.mbtRange : u.kind === "scout" ? CFG.scoutRange : 12.5;
  const foeGun = spec(m.kind).gun.maxRange / FP;
  const speedFrac = Math.abs(u.speed || 0) / Math.max(1, spec(u.kind).maxSpeed);

  // Aim where the target will be, not where it was.
  const flight = g.shellSpeed ? near.d / (g.shellSpeed / FP) : 0;
  const aim = predicted(m, near.age + flight);
  order.aimAt = [Math.round(aim.x * FP), Math.round(aim.y * FP)];

  const canShoot = inRange && clear && near.age <= CFG.blindTicks && near.dmg > 0;
  if (canShoot) {
    const bigGun = u.kind === "mbt";
    const settling = bigGun && u.reload <= CFG.mbtBrakeTicks;
    if (settling) {
      // Brake early enough to be steady when the gun is ready, nose
      // towards the threat so the reply meets front armour. Stop
      // turning just before firing: a swinging hull disperses too.
      const face = angTo(x, y, near.x, near.y);
      const off = Math.abs(angDiff(face, u.heading));
      move = { throttle: 0, steer: (u.reload > 3 || off > 55 * DEG) ? steerOrder(u, face, true) : 0 };
    } else if (bigGun) {
      // Between shots, fix the range: close a long shot, reverse out of
      // a knife fight without showing the rear.
      if (CFG.wounded && u.hp < u.maxHp * 0.4 && near.d < 27 && u.reload > CFG.mbtBrakeTicks) {
        const face = angTo(x, y, near.x, near.y);
        move = { throttle: -Math.round(0.95 * FP), steer: steerOrder(u, face) };
      } else if (near.d > desired + 3.5) move = driveTo(u, near.x, near.y, { fast: true });
      else if (near.d < desired - 9) {
        const face = angTo(x, y, near.x, near.y);
        move = { throttle: -Math.round(0.9 * FP), steer: steerOrder(u, face) };
      } else if (anchor && dist(x, y, anchor.x, anchor.y) > 3) {
        move = followRoute(u, anchor.x, anchor.y, o, {});
      } else move = { throttle: 0, steer: steerOrder(u, angTo(x, y, near.x, near.y)) };
    } else {
      // Light guns keep moving: their dispersion is small and a stopped
      // scout is a dead scout. Hold a range band, preferring the flank
      // of the target where armour is thin.
      const wantR = u.kind === "scout"
        ? clamp(Math.min(desired, range - 1), 9, range - 0.5)
        : clamp(desired, 8, range - 0.5);
      const radial = near.d > wantR + 1.5 ? 1 : near.d < wantR - 2.5 ? -1 : 0;
      if (radial > 0 && !(u.kind === "scout" && foeGun >= 28 && near.d < 24 && !ctx.urgent)) {
        move = driveTo(u, near.x, near.y, { fast: true });
      } else if (radial < 0 || (u.kind === "scout" && foeGun >= 28 && near.d < 17)) {
        const away = angTo(near.x, near.y, x, y) / 4096 * TAU;
        const tx = clamp(x + Math.cos(away) * 8, 2, W - 2), ty = clamp(y + Math.sin(away) * 8, 2, HT - 2);
        move = isPass(tx, ty) ? driveTo(u, tx, ty, { fast: true }) : followRoute(u, mySpawn.x, mySpawn.y, o, { fast: true });
      } else if (anchor) {
        // in the band: drift back to the job, gun still working
        move = dist(x, y, anchor.x, anchor.y) > 2.5 ? followRoute(u, anchor.x, anchor.y, o, {}) : { throttle: 0, steer: 0 };
      }
    }
    // Fire discipline.
    const aligned = Math.abs(angDiff(angTo(x, y, aim.x, aim.y), u.turret)) <= Math.max(6, (g.aimTolerance || 12) * 0.85);
    const steady = !bigGun || speedFrac <= CFG.mbtFireSpeed || near.d < 11;
    const worthwhile = near.dmg > 1 || u.kind === "scout" || near.dmg >= m.hpFrac * spec(m.kind).hp;
    if (u.reload === 0 && u.ammo !== 0 && aligned && steady && worthwhile && laneClear(u, aim.x, aim.y, mine)) {
      order.fire = [Math.round(aim.x * FP), Math.round(aim.y * FP)];
    }
    return { move, order, engaged: true };
  }

  // Seen but not shootable: close the distance or find the line, within
  // a leash of the job so one retreating scout cannot tow the squad off
  // the points. Holders do not chase at all unless the game demands it.
  const job = stateFor(u).job || {};
  const holder = job.job === "hold" || job.job === "flank";
  if (CFG.chase === 2 && near.age < 40) {
    // Disciplined advance: a settled gun is worth more than a chase, so
    // the hull moves only to gain a shot it does not have — into range of
    // a visible target, onto a pre-scored spot that can see a hidden one,
    // or after a support vehicle that would otherwise shell us for free.
    const supportFoe = m.kind === "missile" || m.kind === "artillery";
    if ((supportFoe && !holder) || ctx.urgent) {
      // fall through to the general chase below
    } else {
      if (!holder && clear && near.d > range - 1 && near.d < range + 18) {
        const th = angTo(near.x, near.y, x, y) / 4096 * TAU;
        let gx = near.x + Math.cos(th) * (range - 4), gy = near.y + Math.sin(th) * (range - 4);
        if (!isPass(gx, gy)) { const q = nearestPassable(gx | 0, gy | 0); if (q) { gx = q.x + 0.5; gy = q.y + 0.5; } }
        return { move: followRoute(u, gx, gy, o, { fast: true }), order, engaged: true };
      }
      if (CFG.reposition && !clear && near.d < 42) {
        const obj = job.obj || centre;
        const spots = holder ? obj.inside : [...obj.cover, ...obj.inside];
        let best = null, bestS = 1e9;
        for (const q of spots) {
          const dq = dist(q.x, q.y, near.x, near.y);
          if (dq > range - 2 || dq < 6) continue;
          if (!shellClear(q.x, q.y, near.x, near.y, eye)) continue;
          const sc = dist(x, y, q.x, q.y);
          if (sc < bestS) { bestS = sc; best = q; }
        }
        if (best && bestS > 2) return { move: followRoute(u, best.x, best.y, o, { fast: true }), order, engaged: true };
      }
      return { move, order, engaged: true };
    }
  }
  const leashOk = !anchor || m.kind === "missile" || m.kind === "artillery" || dist(near.x, near.y, anchor.x, anchor.y) <= CFG.leash + (ctx.urgent ? 10 : 0);
  if (CFG.chase && leashOk && near.age < 40 && (!holder || ctx.urgent || (CFG.holderPush && near.d < 34 && job.job === "hold" && u.kind === "mbt"))) {
    if (u.kind === "scout" && foeGun >= 28 && !spec(m.kind).air) {
      // a scout's job against a tank is to keep it lit from outside the
      // tank's own sensors, not to trade shells it cannot win
      const standoff = CFG.scoutStand ?? 24;
      if (Math.abs(near.d - standoff) > 2.5 || !clear) {
        const away = angTo(near.x, near.y, x, y) / 4096 * TAU;
        let tx = clamp(near.x + Math.cos(away) * standoff, 2, W - 2), ty = clamp(near.y + Math.sin(away) * standoff, 2, HT - 2);
        if (!isPass(tx, ty)) { const p = nearestPassable(tx | 0, ty | 0); if (p) { tx = p.x + 0.5; ty = p.y + 0.5; } }
        move = followRoute(u, tx, ty, o, { fast: true });
      } else move = { throttle: 0, steer: 0 };
    } else {
      // stop a little inside weapon range of where they are heading
      const stopR = Math.min(range - 2, desired + 2);
      const th = angTo(near.x, near.y, x, y) / 4096 * TAU;
      let gx = near.x + Math.cos(th) * Math.max(6, stopR * (CFG.chaseF ?? 0.72));
      let gy = near.y + Math.sin(th) * Math.max(6, stopR * (CFG.chaseF ?? 0.72));
      if (!isPass(gx, gy)) { const p = nearestPassable(gx | 0, gy | 0); if (p) { gx = p.x + 0.5; gy = p.y + 0.5; } }
      move = followRoute(u, gx, gy, o, { fast: true });
    }
    return { move, order, engaged: true };
  }
  return { move, order };
}

function missileOrder(u, o, mine, ctx) {
  const x = u.x / FP, y = u.y / FP;
  const g = spec("missile").gun;
  const order = {};
  // Anchor behind the centre on our side, close enough that 40 tiles of
  // missile covers the point and the enemy's approach to it.
  const dirx = mySpawn.x - centre.x, diry = mySpawn.y - centre.y;
  const n = Math.hypot(dirx, diry) || 1;
  let ax = centre.x + dirx / n * CFG.supportDist, ay = centre.y + diry / n * CFG.supportDist;
  const job = stateFor(u).job || {};
  if (job.job === "hold" || job.job === "flank") { const p = spotFor(u, job); ax = p.x; ay = p.y; }
  if (!isPass(ax, ay)) { const p = nearestPassable(ax | 0, ay | 0); if (p) { ax = p.x + 0.5; ay = p.y + 0.5; } }

  // Target: keep an existing lock above all else — switching restarts
  // 2.5 seconds of lock, which is most of a fight.
  let target = null;
  const visible = [...memory.values()].filter(m => seenNow(m, o.tick));
  if (u.lockTarget) target = visible.find(m => m.id === u.lockTarget) || null;
  if (!target) {
    let bestS = -1e9;
    for (const m of visible) {
      const d = dist(x, y, m.x, m.y);
      if (d < g.minRange / FP - 2 || d > g.maxRange / FP + 6) continue;
      const hp = Math.max(6, m.hpFrac * spec(m.kind).hp);
      let s = THREAT[m.kind] * 1.6 - hp * 0.7 - d * 0.5 + (m.id === focusId ? 80 : 0);
      if (spec(m.kind).air) s -= 150;          // six rounds; drones are the scout's problem
      if (hp <= 66 && !spec(m.kind).air) s += 90;   // a missile that kills
      if (s > bestS) { bestS = s; target = m; }
    }
  }
  let move;
  const threat = visible.filter(m => !spec(m.kind).air && spec(m.kind).gun.maxRange / FP >= 17)
    .sort((a, b) => dist(x, y, a.x, a.y) - dist(x, y, b.x, b.y))[0];
  const threatD = threat ? dist(x, y, threat.x, threat.y) : 999;
  if (threat && threatD < 21) {
    // Kite: the launcher outranges everything and survives nothing.
    const away = angTo(threat.x, threat.y, x, y) / 4096 * TAU;
    let gx = clamp(x + Math.cos(away) * 12, 2, W - 2), gy = clamp(y + Math.sin(away) * 12, 2, HT - 2);
    if (!isPass(gx, gy)) { gx = mySpawn.x; gy = mySpawn.y; }
    move = followRoute(u, gx, gy, o, { fast: true });
  } else if (target && dist(x, y, target.x, target.y) > g.maxRange / FP - 3) {
    move = followRoute(u, target.x + (x - target.x) * 0.35, target.y + (y - target.y) * 0.35, o, { fast: true });
  } else {
    move = followRoute(u, ax, ay, o, {});
  }
  if (target) {
    order.target = target.id;
    order.aimAt = [Math.round(target.x * FP), Math.round(target.y * FP)];
    const d = dist(x, y, target.x, target.y);
    const locked = u.lockTarget === target.id && u.lockTicks >= (g.lockTicks || 50);
    if (locked && u.reload === 0 && u.ammo !== 0 && d >= g.minRange / FP && d <= g.maxRange / FP) {
      order.fire = true;   // target rides along, or the lock resets
    }
  }
  void mine; void ctx;
  return { move, order };
}

function artilleryOrder(u, o, mine, ctx) {
  const x = u.x / FP, y = u.y / FP;
  const g = spec("artillery").gun;
  const order = {};
  const dirx = mySpawn.x - centre.x, diry = mySpawn.y - centre.y;
  const n = Math.hypot(dirx, diry) || 1;
  let ax = centre.x + dirx / n * (CFG.supportDist + 6), ay = centre.y + diry / n * (CFG.supportDist + 6);
  if (!isPass(ax, ay)) { const p = nearestPassable(ax | 0, ay | 0); if (p) { ax = p.x + 0.5; ay = p.y + 0.5; } }
  let move = followRoute(u, ax, ay, o, {});
  const visible = [...memory.values()].filter(m => seenNow(m, o.tick) && !spec(m.kind).air);
  const threat = visible.sort((a, b) => dist(x, y, a.x, a.y) - dist(x, y, b.x, b.y))[0];
  if (threat && dist(x, y, threat.x, threat.y) < 17) {
    move = followRoute(u, mySpawn.x, mySpawn.y, o, { fast: true });
  }
  if (u.reload === 0 && u.ammo !== 0) {
    let best = null, bestS = -1e9;
    for (const m of visible) {
      const d = dist(x, y, m.x, m.y);
      if (d < g.minRange / FP + 1 || d > g.maxRange / FP - 1) continue;
      const flight = 40 + d;   // 2 s + 0.05 s per tile, in ticks
      const aim = predicted(m, flight);
      // never shell our own hulls; splash does not check uniforms
      if (mine.some(a => a.alive && !spec(a.kind).air && dist(a.x / FP, a.y / FP, aim.x, aim.y) < 5)) continue;
      const still = Math.hypot(m.vx, m.vy) < 0.03 ? 70 : 0;
      const clustered = visible.filter(q => dist(q.x, q.y, m.x, m.y) < 4).length * 45;
      const s = THREAT[m.kind] + still + clustered - m.hpFrac * 40 + (m.id === focusId ? 50 : 0);
      if (s > bestS) { bestS = s; best = aim; }
    }
    if (best) order.fire = [Math.round(best.x * FP), Math.round(best.y * FP)];
  }
  void ctx;
  return { move, order };
}

/* The drone is a sensor with 30 hp, not a scout plane in a film. It sits
 * where its 36-tile eye covers the centre and the enemy approach, and it
 * leaves the moment anything that can shoot it comes within reach —
 * scouts and APCs carry the anti-air guns, tanks cannot touch it. */
function droneOrder(u, o, mine, ctx) {
  const x = u.x / FP, y = u.y / FP;
  const dirx = mySpawn.x - centre.x, diry = mySpawn.y - centre.y;
  const n = Math.hypot(dirx, diry) || 1;
  // Tanks cannot touch a drone; scouts and APCs kill it in two hits.
  // Sit close while the enemy has shown no anti-air gun, and give the
  // centre a wide berth the moment one is known to exist.
  const aaKnown = [...memory.values()].some(m => spec(m.kind).gun.antiAir) ||
    (CFG.droneCautiousStart && memory.size < 3);
  const back = CFG.droneAdaptive && aaKnown ? (CFG.droneBackAA ?? 12) : CFG.droneBack;
  let gx = centre.x + dirx / n * back, gy = centre.y + diry / n * back;
  // When nothing has been seen for a while, go and look: an unspotted
  // squad is usually coming around a flank.
  const lastSeen = Math.max(0, ...[...memory.values()].map(m => m.tick));
  if (o.tick - lastSeen > 420 && o.tick > 600) {
    const sweep = ((o.tick / 500) | 0) % 3;
    const p = sweep === 0 ? centre : (flanks[sweep - 1] || centre);
    gx = p.x + (mySpawn.x - p.x) * 0.12; gy = p.y + (mySpawn.y - p.y) * 0.12;
  }
  // Repulsion from anything that can kill it, weighted by reach.
  let rx = 0, ry = 0, danger = 0;
  for (const m of memory.values()) {
    if (o.tick - m.tick > 120) continue;
    const g = spec(m.kind).gun;
    const canHit = g.antiAir || m.kind === "missile" || m.kind === "artillery";
    if (!canHit) continue;
    const d = dist(x, y, m.x, m.y);
    const keep = m.kind === "missile" ? 34 : CFG.droneDanger;
    if (d < keep && d > 0.01) {
      const w = (keep - d) / keep;
      rx += (x - m.x) / d * w * 26; ry += (y - m.y) / d * w * 26;
      danger = Math.max(danger, w);
    }
  }
  gx = clamp(gx + rx, 3, W - 3); gy = clamp(gy + ry, 3, HT - 3);
  const move = driveTo(u, gx, gy, { fast: danger > 0.15, stopAt: 1.2 });
  void mine; void ctx;
  return { move, order: {} };
}

function engineerExtras(u, o, mine) {
  const s = stateFor(u);
  const x = u.x / FP, y = u.y / FP;
  const order = {};
  const charges = u.charges || {};
  // Smoke the crossing when the squad is seen and hurting; mine the
  // enemy's side of the centre on the way in.
  const foes = enemyNear(x, y, 24, o.tick, 30);
  const hurtAlly = mine.some(a => a.alive && a.hp < a.maxHp * 0.55 && dist(a.x / FP, a.y / FP, x, y) < 9);
  if (charges.smoke > 0 && foes.n && hurtAlly && o.tick - s.smokeTick > 320) {
    order.ability = "smoke"; s.smokeTick = o.tick;
  } else if (charges.mine > 0 && o.tick - s.mineTick > 260) {
    const d = dist(x, y, centre.x, centre.y);
    const onRoad = tileAt(x, y) === 5 || tileAt(x, y) === 3 || tileAt(x, y) === 7;
    if ((d > 5 && d < 15 && onRoad) || (d < 8 && o.tick > 700)) {
      order.ability = "mine"; s.mineTick = o.tick;
    }
  }
  return order;
}

/* ------------------------------------------------------------------ */
/* Controller                                                          */
/* ------------------------------------------------------------------ */

globalThis.controller = {
  draft(h) {
    H = h;
    return pickDraft(h);
  },

  hello(h) {
    H = h;
    memory = new Map(); unitState = new Map(); focusId = 0; planTick = -999; saidPlan = "";
    buildMap();
    const sp = h.map.spawns;
    mySpawn = { x: sp[h.side][0] + 0.5, y: sp[h.side][1] + 0.5 };
    foeSpawn = { x: sp[1 - h.side][0] + 0.5, y: sp[1 - h.side][1] + 0.5 };
    const objs = h.objectives.map((o, i) => ({
      i, x: o.x / FP, y: o.y / FP, radius: o.radius / FP, weight: o.weight,
    }));
    // The centre is the heaviest point (the bridge mid-span counts too);
    // ties go to the point nearest the middle of the map.
    centre = objs.slice().sort((a, b) =>
      b.weight - a.weight || dist(a.x, a.y, W / 2, HT / 2) - dist(b.x, b.y, W / 2, HT / 2))[0];
    flanks = objs.filter(o => o !== centre);
    for (const o of objs) scoreSpots(o);
  },

  tick(o) {
    if (!H || !centre) return { units: [] };
    aStarBudget = 1;
    updateMemory(o);
    const mine = o.units;
    if (o.tick - planTick >= 20 || planTick < 0) {
      planTick = o.tick;
      plan(o, mine);
    }
    const scoreDiff = (o.score[H.side] || 0) - (o.score[1 - H.side] || 0);
    const remaining = H.rules.maxTicks - o.tick;
    const ctx = {
      urgent: !!(CFG.latePush && remaining < 1500 && scoreDiff < remaining * 1.2),
      cruising: remaining < 1200 && scoreDiff > remaining * 4.5,
    };
    chooseFocus(o, mine);

    const orders = [];
    for (const u of mine) {
      if (!u.alive) continue;
      const s = stateFor(u);
      const job = s.job || { job: "cover", obj: centre };
      const x = u.x / FP, y = u.y / FP;
      let move = { throttle: 0, steer: 0 }, extra = {}, anchor = null;

      if (!o.canMove) continue;   // startup: any order part is refused

      if (spec(u.kind).air) {
        ({ move, order: extra } = droneOrder(u, o, mine, ctx));
      } else if (job.job === "resupply") {
        anchor = mySpawn;
        const d = dist(x, y, mySpawn.x, mySpawn.y);
        // parked with a cold gun is what resupply asks for
        move = d < 2.2 ? { throttle: 0, steer: 0 } : followRoute(u, mySpawn.x, mySpawn.y, o, { fast: true });
        if (d >= 2.2 && u.kind === "mbt") ({ move, order: extra } = directCombat(u, o, mine, move, anchor, ctx));
      } else if (u.kind === "missile") {
        ({ move, order: extra } = missileOrder(u, o, mine, ctx));
      } else if (u.kind === "artillery") {
        ({ move, order: extra } = artilleryOrder(u, o, mine, ctx));
      } else {
        // Ground fighting hulls: the job gives an anchor, combat edits it.
        if (job.job === "scoutSpot") {
          const dirx = foeSpawn.x - centre.x, diry = foeSpawn.y - centre.y;
          const n = Math.hypot(dirx, diry) || 1;
          anchor = { x: centre.x - dirx / n * 4 + (u.id % 2 ? 7 : -7) * (diry / n),
                     y: centre.y - diry / n * 4 - (u.id % 2 ? 7 : -7) * (dirx / n) };
          if (!isPass(anchor.x, anchor.y)) { const p = nearestPassable(anchor.x | 0, anchor.y | 0); if (p) anchor = { x: p.x + 0.5, y: p.y + 0.5 }; }
        } else if (job.job === "engineer") {
          anchor = spotFor(u, { job: "hold", obj: centre, slot: 1 });
        } else {
          anchor = spotFor(u, job);
        }
        const dAnchor = dist(x, y, anchor.x, anchor.y);
        const faceFoe = angTo(x, y, foeSpawn.x, foeSpawn.y);
        move = dAnchor < 1.1
          ? { throttle: 0, steer: u.kind === "mbt" ? steerOrder(u, faceFoe) : 0 }
          : followRoute(u, anchor.x, anchor.y, o, { fast: job.job === "flank" || o.tick < 700 });
        const fought = directCombat(u, o, mine, move, anchor, ctx);
        move = fought.move; extra = fought.order;
        if (!fought.engaged && u.kind !== "engineer") {
          // Turret towards the likely approach while travelling or waiting,
          // so first contact does not start with a two-second slew.
          const remembered = [...memory.values()]
            .filter(m => o.tick - m.tick < 300 && !spec(m.kind).air)
            .sort((a, b) => dist(x, y, a.x, a.y) - dist(x, y, b.x, b.y))[0];
          const look = remembered || { x: foeSpawn.x, y: foeSpawn.y };
          extra.aimAt = [Math.round(look.x * FP), Math.round(look.y * FP)];
        }
        if (u.kind === "engineer") Object.assign(extra, engineerExtras(u, o, mine));
      }

      // Incoming artillery overrules everything except the drone.
      if (!spec(u.kind).air) {
        const dodge = dodgeMove(u, o);
        if (dodge) move = dodge;
      }

      const order = { id: u.id, throttle: Math.round(clamp(move.throttle || 0, -FP, FP)),
                      steer: Math.round(clamp(move.steer || 0, -FP, FP)) };
      if (extra.aimAt) order.aimAt = extra.aimAt;
      if (extra.fire !== undefined) order.fire = extra.fire;
      if (extra.target) order.target = extra.target;
      if (extra.ability) order.ability = extra.ability;
      orders.push(order);
    }

    const out = { units: orders };
    if (o.tick % 400 === 40 && saidPlan) out.say = saidPlan;
    return out;
  },
};
