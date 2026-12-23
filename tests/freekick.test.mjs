import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from '../worker/index.js';
import {
  VERSION, KICKS, BALL_R, V_REF, BONUS, ballAt, WALL_H, WALL_GAP, kicksFor, camera, project, goalPoint, validSwipe, shotFromSwipe, judgeKick, replay,
} from '../src/lib/freekick/rules.js';
import { validSwipes } from '../functions/api/freekick.js';

// A swipe from the ball to a point on the goal plane: n steps of `step` ms,
// bowed sideways by `bow` (share of its length), integer canvas units.
function swipeTo(kick, x, y, { step = 9, bow = 0, n = 14 } = {}) {
  const cam = camera(kick);
  const [bx, by] = project(cam, kick.x0, BALL_R, kick.D);
  const [ex, ey] = project(cam, x, y, 0);
  const len = Math.hypot(ex - bx, ey - by);
  return Array.from({ length: n + 1 }, (_, i) => {
    const p = i / n, b = bow * len * Math.sin(Math.PI * p);
    return [i * step, Math.round(bx + (ex - bx) * p + b * (ey - by) / len), Math.round(by + (ey - by) * p - b * (ex - bx) / len)];
  });
}
// The far top corner, away from the wall.
const farCorner = (kick) => [-kick.side * 1.3, 1.7];

test('kicks are deterministic and get harder', () => {
  assert.deepEqual(kicksFor(9), kicksFor(9));
  assert.notDeepEqual(kicksFor(1), kicksFor(2));
  const kicks = kicksFor(5);
  assert.equal(kicks.length, KICKS);
  assert.equal(kicks[0].wall.length, 2);
  assert.equal(kicks.at(-1).wall.length, 4);
  assert.ok(kicks.at(-1).keeper.speed > kicks[0].keeper.speed);
  assert.ok(kicks.at(-1).keeper.react < kicks[0].keeper.react);
  assert.equal(kicks[0].jump, false);
  assert.ok(kicks.every((k) => !k.golden || (k.index > 0 && !k.last)));
  assert.ok(kicks.at(-1).last);
  assert.ok(kicks.slice(0, 3).every((k) => k.wind === 0));
});

test('swipes must go up from the ball, in time order, and not too long', () => {
  const kick = kicksFor(1)[0];
  const ok = swipeTo(kick, ...farCorner(kick));
  assert.equal(validSwipe(ok), true);
  assert.equal(validSwipe(ok.slice(0, 2)), false, 'too few points');
  assert.equal(validSwipe([[0, 320, 400], [10, 320, 410], [20, 320, 420]]), false, 'downward');
  assert.equal(validSwipe([[0, 320, 490], [20, 320, 400], [10, 320, 300]]), false, 'time going back');
  assert.equal(validSwipe([[0, 320, 490], [900, 320, 400], [1600, 320, 300]]), false, 'too slow');
  assert.equal(validSwipe([[0, 320, 490], [10, 320, 400], [20, NaN, 300]]), false);
  assert.equal(validSwipes([ok]), false, 'a finished run has ten swipes');
});

test('the swipe end is the aim; a short flick carries on toward the goal', () => {
  const kick = kicksFor(1)[0];
  const shot = shotFromSwipe(kick, swipeTo(kick, 1.2, 1.5));
  assert.ok(Math.abs(shot.aim[0] - 1.2) < 0.05 && Math.abs(shot.aim[1] - 1.5) < 0.05);
  // a short flick stopping far below the goal still aims at its upper half
  const short = swipeTo(kick, 1.2, 1.5).slice(0, 6);
  assert.ok(shotFromSwipe(kick, short).aim[1] > 1.4);
});

test('a soft shot arrives lower than a hard one aimed at the same spot', () => {
  const kick = kicksFor(1)[0];
  const hard = judgeKick(kick, swipeTo(kick, -kick.side * 1.3, 1.6, { step: 5 }));
  const soft = judgeKick(kick, swipeTo(kick, -kick.side * 1.3, 1.6, { step: 22 }));
  assert.ok(hard.shot.v > soft.shot.v);
  const height = (r) => r.at[1];
  assert.ok(height(hard) > height(soft) + 0.3, `${height(hard)} vs ${height(soft)}`);
  assert.ok(soft.shot.v < V_REF);
});

test('a curled swipe bends the ball the way it bows, and the bonuses add up', () => {
  const kick = kicksFor(1)[0];
  const straight = shotFromSwipe(kick, swipeTo(kick, 1.2, 1.6));
  const bowed = shotFromSwipe(kick, swipeTo(kick, 1.2, 1.6, { bow: 0.25 }));
  assert.equal(Math.abs(straight.curl), 0, 'a nearly straight line has no curl');
  assert.ok(Math.abs(bowed.curl) >= 0.13);
  // find a corner goal and check its points
  let found = null;
  for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
    const k = kicksFor(seed)[0];
    const r = judgeKick(k, swipeTo(k, ...farCorner(k)));
    if (r.kind === 'goal') { found = r; break; }
  }
  assert.ok(found, 'a far top-corner shot scores on the first kick');
  assert.ok(found.bonuses.some(([key, pts]) => key === 'top' && pts === BONUS.top));
});

test('replay: streak, golden and last-kick multipliers', () => {
  // seed whose first kicks score with a far-corner shot
  let seed = 1;
  for (; seed < 200; seed++) {
    const ks = kicksFor(seed);
    if ([0, 1].every((i) => judgeKick(ks[i], swipeTo(ks[i], ...farCorner(ks[i]))).kind === 'goal')) break;
  }
  const ks = kicksFor(seed);
  const res = replay(seed, ks.slice(0, 2).map((k) => swipeTo(k, ...farCorner(k))));
  const [a, b] = res.outcomes;
  assert.equal(a.kind, 'goal'); assert.equal(b.kind, 'goal');
  assert.equal(a.points, Math.round(a.base * (ks[0].golden ? 2 : 1)));
  assert.equal(b.points, Math.round(b.base * 1.5 * (ks[1].golden ? 2 : 1)), 'second in a row is ×1.5');
  assert.equal(res.score, a.points + b.points);
  assert.equal(res.finished, false);
});

// ---------- API, against real SQLite with the migration applied ----------
function sqliteD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../migrations/0005_freekick.sql', import.meta.url), 'utf8'));
  const statement = (sql, args = []) => ({
    bind: (...next) => statement(sql, next),
    async first() { return db.prepare(sql).get(...args) ?? null; },
    async all() { return { results: db.prepare(sql).all(...args) }; },
    async run() { const { changes } = db.prepare(sql).run(...args); return { meta: { changes: Number(changes) } }; },
  });
  return { raw: db, prepare: (sql) => statement(sql), async batch(list) { return Promise.all(list.map((s) => s.run())); } };
}
const ORIGIN = 'https://kicksuiuc.com';
const ASSETS = { fetch() { throw Error('API must not fall through to assets'); } };
function client(env) {
  let cookie = '';
  const call = async (body, headers = {}) => {
    const response = await worker.fetch(new Request(`${ORIGIN}/api/freekick`, body ? {
      method: 'POST', body: JSON.stringify(body),
      headers: { Origin: ORIGIN, 'X-Kicks-Freekick': '1', 'Content-Type': 'application/json', Cookie: cookie, ...headers },
    } : { headers: { Cookie: cookie } }), env);
    const set = response.headers.get('Set-Cookie');
    if (set) cookie = set.split(';')[0];
    return { status: response.status, data: await response.json(), set };
  };
  return { call };
}
function clock(start = 1_800_000_000_000) {
  const real = Date.now;
  let now = start;
  Date.now = () => now;
  return { advance(ms) { now += ms; }, restore() { Date.now = real; } };
}
const allCorners = (seed) => kicksFor(seed).map((k) => swipeTo(k, ...farCorner(k)));

test('API: start → finish replays the swipes, keeps the best, one row per name', async () => {
  const time = clock();
  try {
    const env = { ASSETS, VISITS_DB: sqliteD1() };
    const me = client(env);
    const start = await me.call({ action: 'start', name: ' 킥스  회장 ' });
    assert.equal(start.status, 200);
    assert.match(start.set, /kicks-freekick=.*HttpOnly; Secure; SameSite=Strict/);
    const swipes = allCorners(start.data.seed);
    const expected = replay(start.data.seed, swipes);
    time.advance(5000);
    assert.deepEqual((await me.call({ action: 'finish', id: start.data.id, version: VERSION, swipes })).data, { error: 'timing' });
    time.advance(30000);
    const done = await me.call({ action: 'finish', id: start.data.id, version: VERSION, swipes });
    assert.deepEqual(done.data, { score: expected.score, goals: expected.goals, bestKick: expected.bestKick, newBest: true });
    assert.equal((await me.call({ action: 'finish', id: start.data.id, version: VERSION, swipes })).status, 409, 'a run counts once');

    // the same name from another browser with a lower score: still one row
    const other = client(env);
    time.advance(3000);
    const s2 = await other.call({ action: 'start', name: '킥스 회장' });
    time.advance(30000);
    const low = kicksFor(s2.data.seed).map((k) => swipeTo(k, 0, 0.3));
    await other.call({ action: 'finish', id: s2.data.id, version: VERSION, swipes: low });
    const board = await me.call();
    assert.equal(board.data.entries.length, 1);
    assert.equal(board.data.entries[0].name, '킥스 회장');
    assert.equal(board.data.entries[0].score, expected.score);
    assert.deepEqual(Object.keys(board.data.entries[0]), ['name', 'score', 'goals', 'best_kick']);
    assert.equal(board.data.rank, 1);
  } finally { time.restore(); }
});

test('API: refuses bad names, bad swipes, cross-site posts and rapid restarts', async () => {
  const time = clock();
  try {
    const env = { ASSETS, VISITS_DB: sqliteD1() };
    const me = client(env);
    for (const name of ['', 'x'.repeat(17), '<b>', 'a;b']) assert.deepEqual((await me.call({ action: 'start', name })).data, { error: 'name' });
    assert.equal((await me.call({ action: 'start', name: 'ok' }, { Origin: 'https://evil.example' })).status, 403);
    assert.equal((await me.call({ action: 'start', name: 'ok' }, { 'X-Kicks-Freekick': '' })).status, 403);
    const start = await me.call({ action: 'start', name: 'ok' });
    assert.equal((await me.call({ action: 'start', name: 'ok' })).status, 429);
    time.advance(30000);
    const swipes = allCorners(start.data.seed);
    const nine = swipes.slice(0, 9);
    assert.equal((await me.call({ action: 'finish', id: start.data.id, version: VERSION, swipes: nine })).data.error, 'input');
    const fractional = swipes.map((s, i) => (i ? s : s.map(([t, x, y]) => [t, x + 0.5, y])));
    assert.equal((await me.call({ action: 'finish', id: start.data.id, version: VERSION, swipes: fractional })).data.error, 'input');
    assert.equal((await me.call({ action: 'finish', id: start.data.id, version: VERSION + 1, swipes })).data.error, 'input');
    assert.equal((await client(env).call({ action: 'finish', id: start.data.id, version: VERSION, swipes })).status, 400, 'another browser cannot finish it');
    assert.equal(env.VISITS_DB.raw.prepare('SELECT COUNT(*) n FROM freekick_scores').get().n, 0);
    time.advance(31 * 60000);
    assert.equal((await me.call({ action: 'finish', id: start.data.id, version: VERSION, swipes })).status, 409, 'expired');
  } finally { time.restore(); }
});

test('API without a database answers 503', async () => {
  const response = await worker.fetch(new Request(`${ORIGIN}/api/freekick`), { ASSETS });
  assert.equal(response.status, 503);
});

test('a low drive only goes under a wall that jumps in time', () => {
  const k = kicksFor(7)[0];
  const low = [[0, 327, 520], [32, 337, 478], [64, 347, 436]];
  assert.equal(judgeKick(k, low).kind, 'wall');
  const r = judgeKick({ ...k, jump: true }, low);
  assert.equal(r.kind, 'goal');
  assert.equal(r.at[1], BALL_R);
  assert.ok(r.bonuses.some(([key]) => key === 'under'));
  assert.equal(judgeKick({ ...k, jump: true, jumpDelay: 0.6 }, low).kind, 'wall');
});

test('a straight chip clears the standing wall and dips under the crossbar', () => {
  const k = kicksFor(7)[0];
  const r = judgeKick(k, swipeTo(k, 1.2, 1.55, { step: 11 }));
  assert.equal(r.kind, 'goal');
  assert.equal(r.shot.curl, 0);
  const [x, y] = ballAt(k, r.shot, WALL_GAP / r.shot.v);
  assert.ok(k.wall.some(px => Math.abs(px - x) < 0.23));
  assert.ok(y > WALL_H + BALL_R && r.at[1] < y && r.at[1] < 2);
});

test('mirrored curls avoid the wall on either side and return to the same aim', () => {
  const k = kicksFor(7)[0];
  const aim = [1.2, 0.11];
  assert.equal(judgeKick(k, swipeTo(k, ...aim)).kind, 'wall');
  for (const bow of [-0.21, 0.21]) {
    const r = judgeKick(k, swipeTo(k, ...aim, { bow, step: 11 }));
    assert.equal(r.kind, 'goal');
    const [x] = ballAt(k, r.shot, WALL_GAP / r.shot.v);
    assert.ok(bow < 0 ? x > Math.max(...k.wall) : x < Math.min(...k.wall));
    assert.ok(Math.abs(r.at[0] - aim[0]) < 0.02);
  }
});

test('keeper targets agree with saves and goals at every difficulty', () => {
  let saves = 0, goals = 0, wrongFeet = 0;
  for (const k of kicksFor(87)) {
    for (const x of [-1.3, -0.5, 0, 0.5, 1.3]) for (const bow of [-0.2, 0, 0.2]) {
      const r = judgeKick(k, swipeTo(k, x, 1.55, { bow }));
      if (!r.keeper) continue;
      if (r.keeper.wrongFoot) wrongFeet++;
      assert.ok(r.keeper.react < r.t);
      if (r.kind === 'save') {
        saves++;
        assert.deepEqual([r.keeper.x, r.keeper.y], r.at.slice(0, 2));
      } else {
        goals++;
        assert.ok(Math.abs(r.keeper.x - r.at[0]) > 0.2);
      }
    }
  }
  assert.ok(saves && goals && wrongFeet);
});

test('keeper uses a range of saves and every wall contact identifies the defender', () => {
  const styles = new Set();
  const defenders = new Set();
  for (const k of kicksFor(152)) {
    for (const x of [-1.2, -0.6, -0.2, 0, 0.3, 0.7, 1.1]) {
      for (const y of [0.12, 0.9, 1.35, 1.7, 1.85]) {
        for (const step of [5, 9, 12, 16, 21]) {
          const r = judgeKick(k, swipeTo(k, x, y, { step }));
          if (r.kind === 'save') styles.add(r.save);
          if (r.kind === 'wall') {
            assert.ok(Math.abs(k.wall[r.defender] - r.at[0]) < 0.29);
            defenders.add(r.defender);
          }
        }
      }
    }
  }
  assert.deepEqual(styles, new Set(['catch', 'scoop', 'tip', 'punch', 'dive', 'lowDive']));
  assert.deepEqual(defenders, new Set([0, 1, 2, 3]));
});

test('angled kicks keep both posts and the ball in frame and preserve goal-plane aiming', () => {
  for (let seed = 1; seed <= 100; seed++) {
    const kicks = kicksFor(seed * 7919);
    let previous = 0;
    for (const kick of kicks) {
      const cam = camera(kick);
      const [bx, by] = project(cam, kick.x0, BALL_R, kick.D);
      assert.ok(bx > 200 && bx < 440 && by > 480 && by < 540);
      for (const x of [-1.5, 0, 1.5]) {
        for (const y of [0, 2]) {
          const [sx, sy] = project(cam, x, y, 0);
          assert.ok(sx > 30 && sx < 610 && sy > 50 && sy < 300);
          const [wx, wy] = goalPoint(cam, sx, sy);
          assert.ok(Math.hypot(wx - x, wy - y) < 1e-8);
        }
      }
      const angle = Math.atan2(kick.x0, kick.D) * 180 / Math.PI;
      if (kick.index) assert.ok(Math.abs(angle - previous) > 3);
      if (kick.last) assert.ok(Math.abs(angle) >= 33.99);
      previous = angle;
    }
  }
});

test('a single hard outside curl cannot sweep the round; late corners remain reachable', () => {
  let scored = 0, stopped = 0;
  for (let i = 1; i <= 24; i++) {
    const kicks = kicksFor(i * 12787);
    for (const k of kicks) {
      const shot = swipeTo(k, k.side * 1.1, 1.4, { step: 5, bow: -0.22 * k.side });
      const result = judgeKick(k, shot);
      if (result.kind === 'goal') scored++;
      if (result.kind === 'save') stopped++;
    }
    const last = kicks.at(-1);
    const targets = [-1.7,-1.55,-1.38,-1.28,-1.15,-1,-.85,.85,1,1.15,1.28,1.38,1.55,1.7];
    assert.ok(targets.some(x => [.11,1.25,1.47,1.62,1.72].some(y =>
      [4,5,6,7,9,11].some(step => [-.22,0,.22].some(bow =>
        judgeKick(last, swipeTo(last, x, y, { step, bow })).kind === 'goal')))));
  }
  assert.ok(scored > 0 && scored < 144 && stopped > 0);
});

test('season two starts empty and preserves the same browser’s legacy best', async () => {
  const time = clock();
  try {
    const env = { ASSETS, VISITS_DB: sqliteD1() };
    const me = client(env);
    const start = await me.call({ action: 'start', name: 'Player' });
    const token = start.set.split(';')[0].split('=')[1];
    const db = env.VISITS_DB.raw;
    const insert = db.prepare('INSERT INTO freekick_scores VALUES (?, ?, ?, 10, 800, 1)');
    insert.run(token, 'Player', 99999);
    insert.run(crypto.randomUUID(), 'Other', 99998);
    const old = db.prepare('SELECT * FROM freekick_scores WHERE player_id = ?').get(token);
    assert.deepEqual((await me.call()).data, { entries: [], best: null, rank: null, version: VERSION });
    time.advance(30000);
    const swipes = allCorners(start.data.seed);
    const done = await me.call({ action: 'finish', id: start.data.id, version: VERSION, swipes });
    assert.equal(done.data.newBest, true);
    const board = (await me.call()).data;
    assert.equal(board.entries.length, 1);
    assert.equal(board.best, done.data.score);
    assert.equal(board.rank, 1);
    assert.deepEqual(db.prepare('SELECT * FROM freekick_scores WHERE player_id = ?').get(token), old);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM freekick_scores').get().n, 3);
  } finally { time.restore(); }
});
