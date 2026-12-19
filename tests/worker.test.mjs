import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import worker from '../worker/index.js';

const config = JSON.parse(readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8')
  .replace(/^\s*\/\/.*$/gm, ''));

test('existing Worker, assets, URLs and actual D1 binding configuration', () => {
  assert.equal(config.name, 'kicks-website');
  assert.equal(config.main, 'worker/index.js');
  assert.equal(config.assets.directory, './dist');
  assert.deepEqual(config.assets.run_worker_first, ['/api/finance', '/api/finance/*', '/api/visits', '/api/perks/*', '/api/reactions', '/api/keeper', '/api/freekick', '/api/ratings', '/api/league', '/api/league/*', '/api/members/*', '/api/recruit/*', '/auth/*', '/api/auth/*']);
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
  for (const k of ['TURNSTILE_SECRET', 'MEMBERS_RECOVERY_UNTIL', 'LEAGUE_DEV_EMAIL', 'FINANCE_AI_LOCAL', 'GOOGLE_CLIENT_SECRET', 'GMAIL_CLIENT_ID', 'GMAIL_CLIENT_SECRET', 'GMAIL_REFRESH_TOKEN']) assert.equal(k in v, false, k);
  assert.deepEqual(config.ratelimits, [
    { name: 'RECRUIT_SUBMIT_LIMIT', namespace_id: '2701', simple: { limit: 10, period: 60 } },
    { name: 'LOGIN_LIMIT', namespace_id: '2702', simple: { limit: 20, period: 60 } },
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
