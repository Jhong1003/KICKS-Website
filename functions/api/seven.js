import { withSchema } from '../../src/lib/seven/schema.js';
import { VERSION, nextSeed, replay } from '../../src/lib/seven/rules.js';

const order = 'cleared DESC, tries, ticks, updated, name';
const board =
  'SELECT name, cleared AS clear, tries, ticks/100.0 AS seconds FROM seven_scores ORDER BY ' +
  order +
  ' LIMIT 20';
const send = (data, status = 200, headers = {}) =>
  Response.json(data, {
    status,
    headers: {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...headers,
    },
  });
const fail = (error, status) => send({ error }, status);
const uuid = /^[a-f0-9-]{36}$/;
export async function onRequest({ request, env }) {
  const db = env.VISITS_DB;
  const cookie = request.headers.get('cookie')?.match(/(?:^|;\s*)kicks-seven=([^;]+)/)?.[1] || '';
  if (!db) return fail('unavailable', 503);
  try {
    if (request.method === 'GET') {
      const { results } = await withSchema(db, () => db.prepare(board).all());
      return send({ entries: results, version: VERSION });
    }
    if (request.method !== 'POST') return fail('method', 405);
    if (
      request.headers.get('Origin') !== new URL(request.url).origin ||
      request.headers.get('X-Kicks-Seven') !== '1'
    )
      return fail('origin', 403);
    if (Number(request.headers.get('content-length')) > 8192) return fail('size', 413);
    const raw = await request.text();
    if (raw.length > 8192) return fail('size', 413);
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      return fail('input', 400);
    }
    if (body?.version !== VERSION) return fail('version', 409);
    const now = Date.now();
    if (body.action === 'start') {
      const name =
        typeof body.name === 'string' ? body.name.normalize('NFKC').trim().replace(/\s+/gu, ' ') : '';
      if (!/^[\p{L}\p{N} ._-]{1,12}$/u.test(name)) return fail('name', 400);
      const player = uuid.test(cookie) ? cookie : crypto.randomUUID();
      const recent = await withSchema(db, () =>
        db
          .prepare('SELECT started FROM seven_runs WHERE player=? ORDER BY started DESC LIMIT 1')
          .bind(player)
          .first(),
      );
      if (recent && now - recent.started < 2500) return fail('rate', 429);
      const id = crypto.randomUUID(),
        seed = crypto.getRandomValues(new Uint32Array(1))[0];
      await db.batch([
        db.prepare('DELETE FROM seven_runs WHERE updated < ?').bind(now - 3600000),
        db
          .prepare('INSERT INTO seven_runs(id,player,name,seed,started,updated) VALUES(?,?,?,?,?,?)')
          .bind(id, player, name, seed, now, now),
      ]);
      return send({ id, seed, version: VERSION }, 200, {
        'Set-Cookie':
          'kicks-seven=' + player + '; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=31536000',
      });
    }
    if (body.action !== 'attempt' || !uuid.test(cookie) || typeof body.id !== 'string' || !uuid.test(body.id))
      return fail('input', 400);
    const row = await db
      .prepare('SELECT * FROM seven_runs WHERE id=? AND player=?')
      .bind(body.id, cookie)
      .first();
    if (!row || row.updated < now - 3600000 || row.cleared >= 10 || body.try !== row.tries + 1)
      return fail('stale', 409);
    const result = replay(row.seed, row.cleared, row.prior, !!row.special, body.inputs);
    if (!result) return fail('input', 400);
    const ticks = row.ticks + result.steps,
      clear = row.cleared + Number(result.won);
    if (ticks * 10 > now - row.started + 150 || result.steps !== body.steps || clear !== body.clear)
      return fail('mismatch', 422);
    const updated = await db
      .prepare(
        `UPDATE seven_runs SET seed=?,updated=?,cleared=?,tries=tries+1,ticks=?,prior=?,special=?
    WHERE id=? AND player=? AND tries=? RETURNING tries`,
      )
      .bind(
        nextSeed(row.seed),
        now,
        clear,
        ticks,
        result.won ? -1 : result.plan,
        result.special,
        row.id,
        cookie,
        row.tries,
      )
      .first();
    if (!updated) return fail('stale', 409);
    const best = await db
      .prepare(
        `SELECT place,cleared AS clear,tries,ticks/100.0 AS seconds FROM
    (SELECT *,row_number() OVER (ORDER BY ${order}) AS place FROM seven_scores) WHERE name=? COLLATE NOCASE`,
      )
      .bind(row.name)
      .first();
    return send({ best, clear, tries: updated.tries });
  } catch {
    return fail('unavailable', 503);
  }
}
