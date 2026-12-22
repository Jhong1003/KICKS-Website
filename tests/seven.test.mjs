import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from '../worker/index.js';
function sqliteD1(migrate = true) {
  const db = new DatabaseSync(':memory:');
  if (migrate) db.exec(readFileSync(new URL('../migrations/0007_seven.sql', import.meta.url), 'utf8'));
  const statement = (sql, args = []) => ({
    bind: (...next) => statement(sql, next),
    async first() {
      return db.prepare(sql).get(...args) ?? null;
    },
    async all() {
      return { results: db.prepare(sql).all(...args) };
    },
    async run() {
      const { changes } = db.prepare(sql).run(...args);
      return { meta: { changes: Number(changes) } };
    },
  });
  return {
    raw: db,
    prepare: (sql) => statement(sql),
    async batch(list) {
      return Promise.all(list.map((s) => s.run()));
    },
  };
}
import { VERSION, replay, attempt } from '../src/lib/seven/rules.js';
const origin = 'https://kicksuiuc.com';
function client(db) {
  let cookie = '';
  return async (body, headers = {}) => {
    const res = await worker.fetch(
      new Request(
        origin + '/api/seven',
        body
          ? {
              method: 'POST',
              headers: { Origin: origin, 'X-Kicks-Seven': '1', Cookie: cookie, ...headers },
              body: JSON.stringify({ version: VERSION, ...body }),
            }
          : {},
      ),
      { VISITS_DB: db },
    );
    if (res.headers.has('Set-Cookie')) cookie = res.headers.get('Set-Cookie').split(';')[0];
    return { status: res.status, ...(await res.json()) };
  };
}
test('7v7 verifies checkpoints, keeps partial progress and rejects duplicate or foreign attempts', async () => {
  const db = sqliteD1(),
    play = client(db),
    guest = client(db);
  const start = { action: 'start', name: '지환' };
  assert.equal((await play(start, { Origin: 'https://example.org' })).status, 403);
  assert.equal((await play({ ...start, name: '<x>' })).status, 400);
  const { id, seed } = await play(start);
  assert.ok(id);
  assert.equal((await play(start)).status, 429);
  db.raw.exec('UPDATE seven_runs SET started=started-60000');
  const inputs = [[18, 155, 20]];
  const { steps, won } = replay(seed, 0, -1, false, inputs);
  const body = { action: 'attempt', id, try: 1, clear: Number(won), steps, inputs };
  assert.notEqual((await guest(body)).status, 200);
  assert.equal((await play({ ...body, clear: 10 })).status, 422);
  assert.equal((await play({ ...body, inputs: [[0, 0, 800]] })).status, 400);
  assert.equal((await play(body)).best.place, 1);
  assert.equal((await play(body)).status, 409);
  assert.deepEqual((await guest()).entries, [
    { name: '지환', clear: Number(won), tries: 1, seconds: steps / 100 },
  ]);
  const row = db.raw.prepare('SELECT * FROM seven_runs').get();
  const next = replay(row.seed, row.cleared, row.prior, !!row.special, []);
  assert.equal((await play({ ...body, try: 2, inputs: [], steps: next.steps })).status, 200);
  assert.equal((await guest()).entries[0].tries, 1);
});
test('7v7 ranking sorts by clear, tries and time and never replaces a better result', async () => {
  const db = sqliteD1();
  const add = (name, cleared, tries, ticks) => {
    const id = crypto.randomUUID();
    db.raw
      .prepare('INSERT INTO seven_runs(id,player,name,seed,started,updated,tries) VALUES(?,?,?,1,1,1,?)')
      .run(id, id, name, tries - 1);
    db.raw
      .prepare('UPDATE seven_runs SET tries=tries+1,cleared=?,ticks=? WHERE id=?')
      .run(cleared, ticks, id);
  };
  add('Best', 10, 12, 5000);
  add('best', 9, 9, 500);
  add('Slow', 10, 12, 7000);
  add('More', 10, 13, 500);
  add('Partial', 9, 9, 500);
  assert.deepEqual(
    (await client(db)()).entries.map((x) => x.name),
    ['Best', 'Slow', 'More', 'Partial'],
  );
});
test('7v7 fixed ticks reproduce attempts for all ten stages', () => {
  for (let n = 0; n < 10; n++)
    for (let seed = 1; seed < 30; seed++) {
      const game = attempt(seed, n),
        taps = [];
      while (game.state === 'play' && game.steps < 2000) {
        if (game.steps % 35 === 0) {
          const tap = [game.steps, game.steps ? 246 : 92, game.steps ? 20 : 132];
          game.kick(tap[1], tap[2]);
          taps.push(tap);
        }
        game.step();
      }
      const r = replay(seed, n, -1, false, taps);
      assert.equal(r.steps, game.steps);
      assert.equal(r.won, game.state === 'win');
    }
});
import { schema, withSchema } from '../src/lib/seven/schema.js';
test('first request initializes only seven tables and the later migration preserves scores', async () => {
  const migration = readFileSync(new URL('../migrations/0007_seven.sql', import.meta.url), 'utf8');
  assert.equal(schema.join('\n'), migration.replace(/^--.*\n/gm, '').trim());
  for (const startFirst of [false, true]) {
    const db = sqliteD1(false);
    db.raw.exec('CREATE TABLE keeper_scores(score INTEGER); INSERT INTO keeper_scores VALUES(123);');
    const call = client(db);
    if (!startFirst) assert.deepEqual((await call()).entries, []);
    const { id, seed } = await call({ action: 'start', name: 'First' });
    assert.ok(id);
    db.raw.exec('UPDATE seven_runs SET started=started-60000');
    const { steps, won } = replay(seed, 0, -1, false, []);
    assert.equal(
      (await call({ action: 'attempt', try: 1, id, steps, clear: Number(won), inputs: [] })).status,
      200,
    );
    db.raw.exec(migration);
    assert.equal((await call()).entries[0].name, 'First');
    assert.equal(db.raw.prepare('SELECT score FROM keeper_scores').get().score, 123);
  }
  await assert.rejects(
    withSchema({}, async () => {
      throw new Error('no such table: keeper_scores');
    }),
    /keeper_scores/,
  );
});
