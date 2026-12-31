import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from '../worker/index.js';
import { SNAPSHOT_SQL } from '../functions/api/league.js';

const config = JSON.parse(readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8')
  .replace(/^\s*\/\/.*$/gm, ''));

test('existing Worker, assets, URLs and actual D1 binding configuration', () => {
  assert.equal(config.name, 'kicks-website');
  assert.equal(config.main, 'worker/index.js');
  assert.equal(config.assets.directory, './dist');
  assert.deepEqual(config.assets.run_worker_first, ['/api/finance', '/api/finance/*', '/api/visits', '/api/perks/*', '/api/reactions', '/api/seven', '/api/keeper', '/api/freekick', '/api/ratings', '/api/league', '/api/league/*', '/api/members/*', '/api/recruit/*', '/auth/*', '/api/auth/*', '/api/my', '/api/my/*', '/players/*', '/hall-of-fame/', '/api/staff/*']);
  assert.equal(config.workers_dev, false);
  assert.equal(config.preview_urls, false);
  assert.equal(config.keep_vars, true);
  assert.equal('routes' in config, false);
  assert.equal('route' in config, false);
  assert.deepEqual(config.d1_databases, [{
    binding: 'VISITS_DB', database_name: 'kicks-visits',
    database_id: 'bc3cc827-6e9c-43b1-a092-f40636eded48', migrations_dir: 'migrations',
  }, {
    binding: 'LEAGUE_DB', database_name: 'kicks-league',
    database_id: 'e957989e-ef3b-4842-b8ef-bf98fa026f12', migrations_dir: 'migrations-league',
  }, {
    binding: 'FINANCE_DB', database_name: 'kicks-finance',
    database_id: 'edbdeee8-6bb7-49cd-996f-acf954e08370', migrations_dir: 'migrations-finance',
  }, {
    binding: 'MEMBERS_DB', database_name: 'kicks-members',
    database_id: '65f25177-aa55-408c-8189-91cb7f080b3c', migrations_dir: 'migrations-members',
  }]);
});

test('members: no Access team or audience (Google sign-in only), semester, Turnstile site key and submit limit; never the secret or the recovery opening', () => {
  const v = config.vars;
  // Empty, not missing: keep_vars would keep the old value of a missing one on the live Worker.
  for (const k of ['ACCESS_TEAM_DOMAIN', 'ACCESS_AUD', 'FINANCE_ACCESS_AUD', 'STAFF_ACCESS_AUD', 'RECRUIT_ACCESS_AUD', 'RECOVERY_ACCESS_AUD']) assert.equal(v[k], '', `${k}: no API accepts an Access token`);
  assert.equal(v.KICKS_CURRENT_SEASON, 'SP27');
  assert.equal(v.TURNSTILE_SITEKEY, '0x4AAAAAAG1k_JLoQwfkr6K1');
  // The Google sign-in's public client id (one OAuth client, both hosts' callbacks registered).
  assert.equal(v.GOOGLE_CLIENT_ID, '303623894180-c191dc7ttm8o93gkt6jj6hvi0hkqtddg.apps.googleusercontent.com');
  // Receipts to applicants are on; the Gmail keys are secrets, never here.
  assert.equal(v.RECEIPT_MAIL, 'on');
  // Members can't sign in or ask to join yet; only the president and vice president get into
  // /my/ ("preview"). Written out, since keep_vars keeps an old value.
  assert.equal(v.MEMBER_JOIN, 'preview');
  for (const k of ['TURNSTILE_SECRET', 'MEMBERS_RECOVERY_UNTIL', 'LEAGUE_DEV_EMAIL', 'FINANCE_AI_LOCAL', 'GOOGLE_CLIENT_SECRET', 'GMAIL_CLIENT_ID', 'GMAIL_CLIENT_SECRET', 'GMAIL_REFRESH_TOKEN']) assert.equal(k in v, false, k);
  assert.deepEqual(config.ratelimits, [
    { name: 'RECRUIT_SUBMIT_LIMIT', namespace_id: '2701', simple: { limit: 10, period: 60 } },
    { name: 'LOGIN_LIMIT', namespace_id: '2702', simple: { limit: 20, period: 60 } },
    { name: 'JOIN_LIMIT', namespace_id: '2704', simple: { limit: 150, period: 60 } },
  ]);
  const text = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
  assert.doesNotMatch(text, /kicks-members-test|members-test\.kicksuiuc\.com|72c6f23a|0x4AAAAAAG0OxJkrJ_vLrfq6/, 'nothing of the test environment');
});

test('members paths go to the members handlers, never to the static files', async () => {
  const env = { ASSETS: { fetch() { throw Error('members API must not fall through to assets'); } } };
  for (const path of ['/api/recruit/form?season=SP27&form=new_player', '/api/recruit/submit', '/api/members/nothing', '/api/recruit/admin/me', '/api/members/admin/me', '/api/members/recovery/state']) {
    const response = await worker.fetch(new Request(`https://kicksuiuc.com${path}`), env);
    assert.equal(response.headers.get('X-Robots-Tag'), 'noindex, nofollow', path);
    assert.equal(response.headers.get('X-Frame-Options'), 'DENY', path);
    assert.ok(response.status >= 400, `${path}: ${response.status}`);
  }
});

test('only exact API path uses existing visit handler (including query strings)', async () => {
  const env = { ASSETS: { fetch() { throw Error('API must not fall through to assets'); } } };
  for (const path of ['/api/visits', '/api/visits?check=1']) {
    const response = await worker.fetch(new Request(`https://kicksuiuc.com${path}`), env);
    assert.equal(response.status, 503); // deliberately absent local DB binding
    assert.deepEqual(await response.json(), { unavailable: true });
  }
});

test('static paths preserve request and response through ASSETS fallback', async () => {
  for (const path of ['/', '/about/', '/league/FA26-L1', '/_astro/app.js', '/missing', '/api/visits/']) {
    const request = new Request(`https://kicksuiuc.com${path}`);
    const expected = new Response('asset', { status: path === '/missing' ? 404 : 200 });
    const env = { ASSETS: { fetch(actual) { assert.equal(actual, request); return expected; } } };
    assert.equal(await worker.fetch(request, env), expected);
  }
});

// ---- The approved league records, open to anyone (the data workflow reads them) ----
function leagueDb() {
	const db = new DatabaseSync(":memory:");
	const dir = new URL("../migrations-league/", import.meta.url);
	for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) db.exec(readFileSync(new URL(f, dir), "utf8"));
	db.exec(`
		INSERT INTO seasons VALUES ('SP27', 'x', 0);
		INSERT INTO leagues VALUES ('SP27-L1', 'SP27', 1, 0);
		INSERT INTO players (player_id, name, status, sort_order) VALUES ('P001', 'A', 'active', 0), ('P002', 'B', 'new', 1);
		INSERT INTO teams (league_id, team_id, name, sort_order) VALUES ('SP27-L1', 'T1', 'Red', 0), ('SP27-L1', 'T2', 'Blue', 1);
		INSERT INTO matches (match_id, league_id, week, home_team_id, away_team_id, sort_order) VALUES ('SP27-L1-W01-M01', 'SP27-L1', 1, 'T1', 'T2', 0);
		INSERT INTO league_weeks (league_id, week) VALUES ('SP27-L1', 1);
		INSERT INTO accounts VALUES ('someone@x.com', 'Someone', 'owner', 'x', NULL);
	`);
	return { raw: db, prepare: (sql) => ({ async first() { return db.prepare(sql).get() ?? null; } }) };
}
const publicRecords = async (LEAGUE_DB, init) => {
	const res = await worker.fetch(new Request("https://kicksuiuc.com/api/league/public?x=1", init), { LEAGUE_DB });
	return { res, data: await res.json() };
};

test("approved league records are open to anyone; drafts, accounts and the change log are not in them", async () => {
	const db = leagueDb();
	const before = await publicRecords(db);
	assert.equal(before.res.status, 200);
	assert.equal(before.res.headers.get("X-Robots-Tag"), "noindex");
	assert.deepEqual(Object.keys(before.data).sort(), ["attendance", "goal_events", "matches", "players", "published_version", "teams"]);
	db.raw.exec(`INSERT INTO attendance (league_id, week, player_id, team_id, games, sort_order) VALUES ('SP27-L1', 1, 'P002', 'T1', 6, 0);
		INSERT INTO goal_events (client_id, match_id, for_team_id, minute, scorer_player_id, own_goal, sort_order) VALUES ('g1', 'SP27-L1-W01-M01', 'T1', 3, 'P002', 0, 0);`);
	const draft = await publicRecords(db);
	assert.deepEqual(draft.data, before.data, "a week that isn't approved stays out");
	assert.ok(!JSON.stringify(draft.data).includes("someone@"), "no account");
	db.raw.exec("UPDATE league_weeks SET approved_at = 'x', approved_by = 'someone@x.com', approved_version = draft_version");
	const { data } = await publicRecords(db);
	assert.deepEqual([data.attendance.length, data.goal_events.length, data.players[1].status], [1, 1, "active"]);
	assert.ok(!JSON.stringify(data).includes("@"));
	assert.equal((await publicRecords(db, { method: "POST" })).res.status, 401, "reading only");
	assert.equal((await publicRecords({ prepare() { throw Error("down"); } })).res.status, 503);
});

test("the Worker's copy of the public league query is d1/public_snapshot.sql", () => {
	const file = readFileSync(new URL("../d1/public_snapshot.sql", import.meta.url), "utf8")
		.split("\n").filter((line) => !line.startsWith("--")).join("\n").trim().replace(/;$/, "");
	assert.equal(SNAPSHOT_SQL, file);
});

test("a cancelled match is marked in the public records only once its week is approved", async () => {
	const db = leagueDb();
	db.raw.exec("UPDATE matches SET status = 'cancelled'");
	assert.equal((await publicRecords(db)).data.matches[0].cancelled, 0);
	db.raw.exec("UPDATE league_weeks SET approved_at = 'x', approved_by = 'someone@x.com', approved_version = draft_version");
	const { data } = await publicRecords(db);
	assert.deepEqual([data.matches[0].cancelled, data.matches[0].home_score], [1, null]);
});
