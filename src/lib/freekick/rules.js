// Free kick rules, shared by the browser and (later) the Worker: a kick's
// result is worked out from the swipe alone, so a replay gives the same result.
//
// World units are metres. x runs across the goal (right is +), y is height,
// z is the distance from the goal line toward the kicker. The goal is a futsal
// goal: 3 m wide, 2 m high. The camera sits behind the ball.
export const VERSION = 2;
export const KICKS = 10;
export const VIEW = { w: 640, h: 560 };
export const GOAL_W = 3;
export const GOAL_H = 2;
export const BALL_R = 0.11;
export const WALL_GAP = 5; // futsal: the wall stands 5 m from the ball
export const WALL_H = 1.7;
export const WALL_HALF = 0.23; // half a player's width in the wall
export const JUMP_H = 0.45;
export const JUMP_TIME = 0.5;
export const V_REF = 15; // the speed at which the ball goes exactly where the swipe ended
export const V_MIN = 7;
export const V_MAX = 26;
export const POINTS = 100;
const POST = GOAL_W / 2;

function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 0x100000000; };
}

// Ten kicks that start close and open and get further, wider, with a bigger
// wall that starts to jump and a quicker keeper.
export function kicksFor(seed) {
  const r = rng(seed);
  let previous = 0;
  const angles = [0, 7, 12, 16, 8, 21, 25, 14, 29, 34];
  return Array.from({ length: KICKS }, (_, index) => {
    const D = 9.5 + index * 0.3 + r() * 1.2;
    const roll = r() * 2 - 1;
    // Keep the opener familiar. Vary the flank, avoiding two similar angles in a row.
    const degrees = angles[index] + Math.abs(roll) * 3;
    const flank = Math.abs(roll) < 0.65 || Math.abs(angles[index]-angles[index-1]) < 7
      ? -previous : Math.sign(roll);
    const x0 = index ? flank * D * Math.tan(degrees * Math.PI / 180) : roll * 0.3;
    const side = x0 > 0.05 ? 1 : x0 < -0.05 ? -1 : r() < 0.5 ? -1 : 1; // the wall covers this post
    previous = side;
    const n = index < 2 ? 2 : index < 6 ? 3 : 4;
    // The wall starts just outside the line from the ball to the near post and
    // runs toward the middle.
    const line = x0 + (side * POST - x0) * (WALL_GAP / D);
    // Tuck in the ends of the four-player wall to leave room around it.
    const edge = n === 4 ? 0.075 : 0.12;
    const spacing = n === 4 ? 0.43 : WALL_HALF * 2;
    const wall = Array.from({ length: n }, (_, i) => line + side * (edge - i * spacing));
    const jump = index >= 2 && r() < 0.22 + 0.047 * (index - 2);
    const jumpDelay = 0.04 + r() * 0.12;
    // Specials: a golden ball now and then (×2), wind from the 4th kick (it
    // pushes the ball sideways and isn't aimed for), the last kick ×2.
    const golden = index >= 1 && index < KICKS - 1 && r() < 0.2;
    const wind = index >= 3 && r() < 0.5 ? Math.round((r() < 0.5 ? -1 : 1) * (0.8 + r() * 1.0) * 10) / 10 : 0;
    return {
      index, D, x0, side, wall, jump, jumpDelay, golden, wind, last: index === KICKS - 1,
      keeper: { level: index, x: -side * (n >= 3 ? 0.10 : 0.12), react: 0.319 - 0.010 * index, speed: 1.48 + 0.049 * index },
    };
  });
}

// The camera for a kick and the projection to canvas units.
export function camera(kick) {
  // Pan around the ball. Leave a little of the angle visible on screen.
  const residual = Math.max(-1.9, Math.min(1.9, kick.x0));
  const yaw = Math.atan2(kick.x0, kick.D) - Math.atan2(residual, kick.D);
  return { x: kick.x0, y: 2.6, z: kick.D + 7.5, F: 1400, hor: 55,
    D: kick.D, offset: residual * 0.15, c: Math.cos(yaw), s: Math.sin(yaw) };
}
export function project(cam, x, y, z) {
  const dx = x - cam.x, dz = z - cam.D;
  const depth = 7.5 - dx * cam.s - dz * cam.c, k = cam.F / Math.max(0.1, depth);
  return [VIEW.w / 2 + (dx * cam.c - dz * cam.s + cam.offset) * k, cam.hor - (y - cam.y) * k, k];
}

// Invert the same rotation for the swipe endpoint and the held ball.
export function goalPoint(cam, sx, sy) {
  const q = (sx - VIEW.w / 2) / cam.F;
  const dx = (q * (7.5 + cam.D * cam.c) - cam.D * cam.s - cam.offset) / (cam.c + q * cam.s);
  const depth = 7.5 + cam.D * cam.c - dx * cam.s;
  return [cam.x + dx, cam.y - (sy - cam.hor) * depth / cam.F];
}

// Swipe → shot. Points are [ms, x, y] in canvas units, in time order.
// - Where the finger lifts, seen on the goal plane, is where the ball goes at V_REF.
// - The fastest 50 ms sets the power: harder flies higher and
//   quicker (less time for the keeper), softer drops lower.
// - How much the line bows sets the curl; the ball bends back the way it bows.
export function validSwipe(points) {
  if (!Array.isArray(points) || points.length < 3 || points.length > 60) return false;
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (!Array.isArray(p) || p.length !== 3 || !p.every(Number.isFinite)) return false;
    if (p[1] < -200 || p[1] > VIEW.w + 200 || p[2] < -200 || p[2] > VIEW.h + 200) return false;
    if (i && p[0] < points[i - 1][0]) return false;
  }
  const dur = points.at(-1)[0] - points[0][0];
  return dur > 0 && dur <= 1500 && points[0][2] - points.at(-1)[2] >= 50;
}

export function shotFromSwipe(kick, points) {
  const cam = camera(kick);
  const last = points.at(-1);
  // Power comes from the fastest moment of the swipe (over any 50 ms), so a
  // finger that slows or pauses before lifting still counts as a hard flick.
  let speed = 0;
  for (let i = 1, j = 0; i < points.length; i++) {
    while (j < i - 1 && points[i][0] - points[j + 1][0] >= 50) j++;
    const dt = Math.max(16, points[i][0] - points[j][0]);
    speed = Math.max(speed, Math.hypot(points[i][1] - points[j][1], points[i][2] - points[j][2]) / dt);
  }
  // Short strokes are low drives. Keep enough pace for a thumb stroke to
  // reach a jumping wall. Longer swipes give lift independently of speed.
  const rise = points[0][2] - last[2];
  const low = rise <= 110;
  const v = Math.min(V_MAX, Math.max(low ? 12 : V_MIN, V_REF * (speed / 2.5) ** 0.42));
  // curl: the largest sideways bow from the straight line, as a share of its length
  const [, x1, y1] = points[0], cx = last[1] - x1, cy = last[2] - y1, len = Math.hypot(cx, cy) || 1;
  let bow = 0;
  for (const [, x, y] of points) {
    const d = (cx * (y - y1) - cy * (x - x1)) / len; // + is to the right of the line on screen
    if (Math.abs(d) > Math.abs(bow)) bow = d;
  }
  // Anchor the sideways bow to distance travelled. A quick curve still
  // clears a defender; a slow one doesn't wander several metres sideways.
  const raw = bow / len;
  const curl = Math.sign(raw) * Math.min(0.25, Math.max(0, Math.abs(raw) - 0.035));
  // Bending the ball trades some forward speed for spin. The strongest
  // swipes must still be kept below the crossbar.
  // Let moderate swipes keep their pace, tapering the help at extreme spin.
  const bend = Math.abs(curl);
  const assist = Math.min(1, Math.max(0, (0.18 - bend) * 22));
  const forward = v * (1 - bend * (0.93 - 0.21 * assist));
  const T = kick.D / forward, k = v / V_REF;
  const ax = -8 * curl * 3.6 * 1.3 / (T * T);
  const foot = project(cam, 0, 0, 0)[1];
  let ex = last[1], ey = last[2];
  if (ey > foot) {
    const lift = Math.max(0, Math.min(1, (rise - 110) / 22));
    const reach = project(cam, 0, BALL_R + (1.57 - BALL_R) * lift, 0)[1];
    // Ease into direct aiming close to the goal line.
    const carry = Math.min(1, (ey - foot) / 56);
    ey = foot + (reach - foot) * carry;
    ex = x1 + (ey - y1) * cx / cy;
  }
  const [wx, wy] = goalPoint(cam, ex, ey);
  const aimX = Math.max(-2.6, Math.min(2.6, wx));
  const aimY = low ? BALL_R : Math.max(BALL_R, Math.min(2.6, wy));
  // A skimmer rolls along the turf. For lofted strikes, fit a dipping
  // parabola through the aim point. A higher aim increases topspin.
  const ground = aimY < 0.24;
  const y = ground ? BALL_R : Math.max(BALL_R, aimY + (k >= 1 ? 0.76 : 1.45) * (k - 1));
  const arc = Math.min(1.62, Math.max(0, aimY - 0.24) * (0.83 + kick.index * 0.013));
  const G = ground ? 0 : 8 * arc / (T * T);
  const vx = (aimX - kick.x0 - 0.5 * ax * T * T) / T;
  const vy = (y - BALL_R + 0.5 * G * T * T) / T;
  // wind bends the ball on top of the curl, and the aim doesn't allow for it
  return { v: forward, ground, power: v / V_MAX, curl, ax: ax + (kick.wind || 0), vx, vy, G, aim: [aimX, aimY] };
}

export function ballAt(kick, shot, t) {
  const y = BALL_R + shot.vy * t - 0.5 * shot.G * t * t;
  return [kick.x0 + shot.vx * t + 0.5 * shot.ax * t * t, Math.max(BALL_R, y), kick.D - shot.v * t];
}
// Use the very same individual dimensions and timing for drawing and contact.
export const wallHeight = i => WALL_H + [0.04, -0.045, 0.065, -0.02][i % 4];
export const takeoff = (kick, i) => kick.jumpDelay + [0, 0.033, -0.022, 0.016][i % 4];
export function jumpAt(kick, t, i = 0) {
  if (!kick.jump) return 0;
  const p = (t - takeoff(kick, i)) / JUMP_TIME;
  return p <= 0 || p >= 1 ? 0 : JUMP_H * Math.sin(Math.PI * p);
}

// Where the keeper can reach by time t (seconds after the strike).
export function keeperReach(kick, t, screened) {
  const react = kick.keeper.react + (screened ? 0.09 : 0);
  return Math.min(2.2, 0.69 + 0.011 * kick.keeper.level + Math.max(0, t - react) * kick.keeper.speed);
}

// What happens to a kick: the first thing the ball meets.
// kind: wall | post | over | wide | save | goal; t is seconds after the strike.
export function judgeKick(kick, points) {
  if (!validSwipe(points)) return { kind: 'miss', t: 0, shot: null };
  const shot = shotFromSwipe(kick, points);
  const tw = WALL_GAP / shot.v;
  const [wx, wy] = ballAt(kick, shot, tw);
  let screened = false;
  let under = false;
  for (const [i, x] of kick.wall.entries()) {
    if (Math.abs(wx - x) >= WALL_HALF + BALL_R * 0.5) continue;
    const lift = jumpAt(kick, tw, i);
    const top = lift + wallHeight(i);
    if (wy + BALL_R > lift && wy - BALL_R < top) {
      return { kind: 'wall', defender: i, t: tw, shot, at: [wx, wy, kick.D - WALL_GAP] };
    }
    screened = true;
    if (wy + BALL_R <= lift) under = true; // went under the jumping wall
  }
  const tg = kick.D / shot.v;
  const [gx, gy] = ballAt(kick, shot, tg);
  const at = [gx, gy, 0];
  // The woodwork is a thin band (ball centre within 6 cm of the line), so a
  // corner shot mostly counts as in or out rather than off the post.
  const nearPost = Math.abs(Math.abs(gx) - POST) < 0.06 && gy < GOAL_H + 0.06;
  const nearBar = Math.abs(gy - GOAL_H) < 0.06 && Math.abs(gx) < POST + 0.06;
  if (nearPost || nearBar) return { kind: 'post', t: tg, shot, at };
  if (gy > GOAL_H) return { kind: 'over', t: tg, shot, at };
  if (Math.abs(gx) > POST) return { kind: 'wide', t: tg, shot, at };
  const keeper = keeperMove(kick, shot, gx, gy, screened);
  if (keeper.margin <= 0) {
    const stretch = Math.abs(gx - kick.keeper.x);
    const save = gy < 0.52 ? (stretch < 0.72 ? 'scoop' : 'lowDive')
      : gy > 1.6 ? 'tip' : stretch > 0.72 ? 'dive'
      : shot.power >= 0.74 ? 'punch' : 'catch';
    return { kind: 'save', save, t: tg, shot, at, screened, keeper };
  }
  return { kind: 'goal', t: tg, shot, at, screened, keeper, bonuses: bonusesFor(kick, shot, gx, gy, under, keeper.margin) };
}

// The renderer uses the same set position, reaction and contact point as
// the referee. A keeper tracking the initial line can be wrong-footed.
export function keeperMove(kick, shot, gx, gy, screened) {
  const T = kick.D / shot.v;
  const dx = gx - kick.keeper.x;
  const firstRead = kick.x0 + shot.vx * T - kick.keeper.x;
  const wrongFoot = firstRead * dx < 0 && Math.abs(firstRead) > 0.35;
  // A shot hidden by jumping feet comes into view later than a chip.
  const delay = (wrongFoot ? 0.085 : 0) + (screened && shot.ground ? 0.14 : 0);
  const react = Math.min(T - 0.235, kick.keeper.react + (screened ? 0.09 : 0) + delay);
  const cost = Math.max(0, gy - 1.48) * 0.65 + Math.max(0, 0.60 - gy) * 0.61;
  const reach = keeperReach(kick, T - delay, screened);
  // Limit a single dive. Extra flight time lets the keeper take another step.
  const limit = 1.18 + 0.039 * kick.keeper.level + Math.max(0, T - 0.86) * 0.55;
  const range = Math.max(0.26, Math.min(limit, reach) - cost);
  const margin = Math.abs(dx) - range;
  const saved = margin <= 0;
  const x = saved ? gx : kick.keeper.x + Math.sign(dx) * Math.max(0, range - 0.22);
  return { x, y: gy, react, margin, wrongFoot };
}

// What made a goal special, each worth extra points.
export const BONUS = { top: 100, banana: 60, cannon: 50, under: 120, fingertip: 40 };
function bonusesFor(kick, shot, gx, gy, under, margin) {
  const out = [];
  if (Math.abs(gx) > 1.05 && gy > 1.35) out.push(['top', BONUS.top]);
  if (Math.abs(shot.curl) >= 0.13) out.push(['banana', BONUS.banana]);
  if (shot.power >= 0.72) out.push(['cannon', BONUS.cannon]);
  if (under) out.push(['under', BONUS.under]);
  if (kick.D >= 11) out.push(['long', Math.round((kick.D - 10) * 10)]);
  if (margin <= 0.15) out.push(['fingertip', BONUS.fingertip]);
  return out;
}

// A whole run: 10 kicks. A goal is 100 plus its bonuses; a streak multiplies
// that (×1, ×1.5, ×2 … up to ×3), and a golden ball or the last kick doubles it.
export function replay(seed, swipes) {
  return scoreKicks(kicksFor(seed), swipes);
}

export function scoreKicks(kicks, swipes) {
  let score = 0, goals = 0, combo = 0, bestCombo = 0, bestKick = 0;
  const outcomes = [];
  for (const kick of kicks) {
    const swipe = swipes[kick.index];
    if (!swipe) break;
    const result = judgeKick(kick, swipe);
    let points = 0, base = 0, multiplier = 1;
    const bonuses = result.bonuses ?? [];
    if (result.kind === 'goal') {
      combo++; goals++; bestCombo = Math.max(bestCombo, combo);
      base = POINTS + bonuses.reduce((sum, [, p]) => sum + p, 0);
      multiplier = Math.min(3, 1 + 0.5 * (combo - 1)) * (kick.golden ? 2 : 1) * (kick.last ? 2 : 1);
      points = Math.round(base * multiplier);
      score += points;
      bestKick = Math.max(bestKick, points);
    } else combo = 0;
    outcomes.push({ index: kick.index, kind: result.kind, points, base, multiplier, bonuses, combo });
  }
  return { score, goals, combo, bestCombo, bestKick, outcomes, finished: outcomes.length === KICKS };
}
