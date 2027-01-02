// The visit counter at the bottom of every page, in Chrome against the built site and a
// made-up /api/visits on this computer. Build first; needs playwright-core and Chrome.
//
//   PLAYWRIGHT_MODULE=<playwright index.mjs> node tests/visit-counter.browser.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const root = fileURLToPath(new URL('../dist/', import.meta.url));
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.webp': 'image/webp', '.svg': 'image/svg+xml' };
const STAY = 5000; // STAY_MS in src/lib/visit-counter.ts
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Its own server and total for each scenario, so they can run side by side. */
async function site(visits = 7) {
  const state = { visits, posts: 0, failed: false, now: Date.parse('2026-09-25T17:00:00Z'), date: '2026-09-25' };
  const server = http.createServer((req, res) => {
    if (req.url === '/api/visits') {
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Cache-Control', 'no-store');
      if (state.failed) { res.writeHead(503).end('{}'); return; }
      if (req.method === 'POST') { state.visits++; state.posts++; }
      res.end(JSON.stringify({ date: state.date, now: state.now, visits: state.visits }));
      return;
    }
    let file = path.join(root, decodeURIComponent(new URL(req.url, 'http://localhost').pathname));
    if (!file.startsWith(root)) { res.writeHead(403).end(); return; }
    if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
    if (!fs.existsSync(file)) { res.writeHead(404).end(); return; }
    res.setHeader('Content-Type', TYPES[path.extname(file)] || 'application/octet-stream');
    res.end(fs.readFileSync(file));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return Object.assign(state, { origin: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(resolve => server.close(resolve)) });
}

// `people` looks like an ordinary Chrome (no navigator.webdriver, no "Headless" in its name);
// `robots` is the browser exactly as our own checks of the live site open it.
const launch = args => chromium.launch({ channel: 'chrome', headless: true, args });
const [people, robots] = await Promise.all([launch(['--disable-blink-features=AutomationControlled']), launch([])]);
const ORDINARY = { userAgent: (await (await robots.newPage()).evaluate(() => navigator.userAgent)).replace('HeadlessChrome', 'Chrome') };
const errors = [];
const open = async (browser, options = {}) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'en-US', ...options });
  await context.route(/^https?:\/\/(?!127\.0\.0\.1)/, route => route.abort());
  context.on('page', page => page.on('pageerror', error => errors.push(error.message)));
  return context;
};
const shown = (page, number) => page.waitForFunction(n => {
  const box = document.querySelector('#daily-visits');
  return box && !box.hidden && box.innerText.trim() === `Today · ${n} visitors`;
}, number, { timeout: 3000 });
const until = async (check, ms, what) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(25)) if (check()) return; assert.fail(what); };

const scenarios = {
  'an automated check reads the total and never adds to it, however long it stays or taps': async s => {
    const page = await (await open(robots)).newPage();
    await page.goto(s.origin + '/about/');
    await shown(page, 7);
    await page.mouse.click(5, 400);
    await page.mouse.wheel(0, 400);
    await sleep(STAY + 1500);
    assert.equal(s.posts, 0);
    await shown(page, 7);
  },
  'a browser named Headless is left out by its name alone': async s => {
    const page = await (await open(people, { userAgent: ORDINARY.userAgent.replace('Chrome/', 'HeadlessChrome/') })).newPage();
    await page.goto(s.origin + '/about/');
    assert.equal(await page.evaluate(() => navigator.webdriver), false);
    await page.mouse.click(5, 400);
    await sleep(STAY + 1500);
    assert.equal(s.posts, 0);
  },
  'someone who just reads is counted after five seconds, once': async s => {
    const context = await open(people, ORDINARY), page = await context.newPage();
    await page.goto(s.origin + '/about/');
    await shown(page, 7);
    await sleep(STAY - 1500);
    assert.equal(s.posts, 0, 'not before the five seconds');
    await until(() => s.posts === 1, 3000, 'counted after five seconds');
    await shown(page, 8);
    await page.reload();
    await page.mouse.click(5, 400);
    await page.goto(s.origin + '/schedule/');
    await page.keyboard.press('Shift');
    await sleep(STAY + 500);
    assert.equal(s.posts, 1, 'the same visit for 30 minutes');
    s.now += 30 * 60_000;
    await page.reload();
    await page.mouse.wheel(0, 200);
    await until(() => s.posts === 2, 2000, 'a new visit after 30 minutes');
  },
  'a page opened and left at once, untouched, is not a visit': async s => {
    const page = await (await open(people, ORDINARY)).newPage();
    await page.goto(s.origin + '/about/');
    await shown(page, 7);
    await page.evaluate(() => { // what a script can do to itself is no sign of a person
      window.scrollTo(0, 500);
      for (const type of ['pointerdown', 'touchstart', 'wheel', 'keydown']) window.dispatchEvent(new Event(type));
    });
    await sleep(1500);
    await page.goto('about:blank');
    await sleep(STAY);
    assert.equal(s.posts, 0);
  },
  'a tap counts at once, also the tap that leaves the page': async s => {
    const context = await open(people, { ...ORDINARY, hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } }), page = await context.newPage();
    await page.goto(s.origin + '/join/');
    await page.touchscreen.tap(5, 300);
    await until(() => s.posts === 1, 1500, 'counted by the tap');
    await shown(page, 8);
    s.now += 31 * 60_000;
    await page.goto(s.origin + '/about/');
    await page.locator('footer a[href="/app/"], footer a[href="/app"]').first().tap();
    await page.waitForURL(/\/app\/?$/);
    await page.touchscreen.tap(5, 300);
    await until(() => s.posts === 2, 1500, 'counted on the way or on the next page');
    await sleep(500);
    assert.equal(s.posts, 2, 'never twice');
  },
  'time in the background is not time on the page': async s => {
    const page = await (await open(people, ORDINARY)).newPage();
    await page.addInitScript(() => {
      let state = 'visible';
      Object.defineProperty(document, 'visibilityState', { get: () => state });
      window.show = next => { state = next; document.dispatchEvent(new Event('visibilitychange')); };
    });
    await page.goto(s.origin + '/about/');
    await shown(page, 7);
    await page.evaluate(() => window.show('hidden'));
    await sleep(STAY + 500);
    assert.equal(s.posts, 0);
    await page.evaluate(() => window.show('visible'));
    await until(() => s.posts === 1, STAY + 1500, 'counted once back in view');
  },
  'a new Chicago day counts again before 30 minutes have passed': async s => {
    const page = await (await open(people, ORDINARY)).newPage();
    await page.goto(s.origin + '/about/');
    await page.mouse.click(5, 400);
    await until(() => s.posts === 1, 1500, 'first day');
    Object.assign(s, { date: '2026-09-26', now: Date.parse('2026-09-26T05:00:00Z'), visits: 0 });
    await page.reload();
    await page.mouse.click(5, 400);
    await until(() => s.posts === 2, 1500, 'next day');
    await shown(page, 1);
  },
  'two tabs opened at the same moment are one visit': async s => {
    const context = await open(people, ORDINARY);
    const [a, b] = [await context.newPage(), await context.newPage()];
    await Promise.all([a.goto(s.origin + '/about/'), b.goto(s.origin + '/schedule/')]);
    await until(() => s.posts === 1, STAY + 2000, 'counted');
    await sleep(1500);
    assert.equal(s.posts, 1);
  },
  'blocked storage: the total is read only; zero or a failure hides it': async s => {
    const page = await (await open(people, ORDINARY)).newPage();
    await page.addInitScript(() => { Storage.prototype.setItem = () => { throw Error('blocked'); }; });
    await page.goto(s.origin + '/about/');
    await page.mouse.click(5, 400);
    await sleep(700);
    assert.equal(s.posts, 0);
    await shown(page, 7);
    s.visits = 0;
    await page.reload();
    await sleep(400);
    assert.equal(await page.locator('#daily-visits').isVisible(), false);
    s.failed = true;
    await page.reload();
    await sleep(400);
    assert.equal(await page.locator('#daily-visits').isVisible(), false);
    assert.equal(await page.locator('h1').first().isVisible(), true);
  },
  'the footer fits at 1440, 390 and 320 pixels': async s => {
    const page = await (await open(robots)).newPage();
    await page.goto(s.origin + '/about/');
    await shown(page, 7);
    for (const width of [1440, 390, 320]) {
      await page.setViewportSize({ width, height: 900 });
      await page.locator('footer').scrollIntoViewIfNeeded();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `${width}`);
      const box = await page.locator('#daily-visits').boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= width, `${width}`);
    }
  },
};

let failed = 0;
try {
  await Promise.all(Object.entries(scenarios).map(async ([name, run]) => {
    const s = await site();
    try { await run(s); console.log(`ok - ${name}`); } catch (error) { failed++; console.log(`FAILED - ${name}\n${error.stack}`); }
    await Promise.race([s.close(), sleep(50)]);
  }));
  assert.deepEqual(errors, [], 'no script error');
} finally { await Promise.all([people.close(), robots.close()]); }
console.log(failed ? `${failed} failed` : `${Object.keys(scenarios).length} checks passed`);
process.exit(failed ? 1 : 0);
