import { isAutomatedName } from './automated.js';

const KEY = 'kicks-last-visit';
const WINDOW_MS = 30 * 60 * 1000;
// A visit counts once someone is really there: the page stayed in view this long, or they
// touched, scrolled or typed before that. Most bots open a page and are gone at once.
const STAY_MS = 5000;
const SIGNS = ['pointerdown', 'touchstart', 'wheel', 'keydown'];
interface Report { date: string; visits: number; now: number }
interface Visit { date: string; at: number }
const chicagoDay = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit',
});

export function visibleFor(report: Report): number {
  let low = 0;
  let high = 60_000;
  // Hide at Chicago midnight even if the next refresh has not finished yet.
  if (chicagoDay.format(new Date(report.now + high)) !== report.date) {
    while (high - low > 1) {
      const middle = Math.floor((low + high) / 2);
      if (chicagoDay.format(new Date(report.now + middle)) === report.date) low = middle;
      else high = middle;
    }
  }
  return high;
}

export function needsVisit(last: Visit | null, report: Report): boolean {
  return !last || last.date !== report.date || !Number.isFinite(last.at) ||
    last.at > report.now || report.now - last.at >= WINDOW_MS;
}

async function readReport(method: 'GET' | 'POST'): Promise<Report> {
  const response = await fetch('/api/visits', {
    method, cache: 'no-store', credentials: 'omit',
    headers: method === 'POST' ? { 'X-Kicks-Visit': '1' } : {},
    keepalive: method === 'POST', // the tap that counts may also be the one that leaves the page
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error('Counter unavailable');
  const data = await response.json();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(data.date) || !Number.isSafeInteger(data.visits) ||
      data.visits < 0 || !Number.isSafeInteger(data.now)) throw new Error('Invalid counter');
  return data;
}

export function startVisitCounter(element: HTMLElement) {
  let expires: ReturnType<typeof setTimeout> | undefined;
  let stay: ReturnType<typeof setTimeout> | undefined;
  let waiting = false;
  let queue = Promise.resolve();
  const hidden = () => document.visibilityState === 'hidden';
  const hide = () => { element.hidden = true; clearTimeout(expires); };
  const display = (report: Report) => {
    hide();
    if (report.visits === 0 || hidden()) return;
    element.querySelectorAll('[data-visit-count]').forEach(count => {
      count.textContent = String(report.visits);
    });
    element.hidden = false;
    // Do not leave an old date/count visible when the page is left open or offline.
    expires = setTimeout(hide, visibleFor(report));
  };
  // One after another, so an older total never lands on top of a newer one.
  const next = (job: () => Promise<void>) => { queue = queue.then(job); };
  const refresh = async () => {
    if (hidden()) return;
    try { display(await readReport('GET')); } catch { hide(); }
  };
  const addVisit = async () => {
    const report = await readReport('GET');
    const raw = localStorage.getItem(KEY);
    let last: Visit | null = null;
    try { last = raw ? JSON.parse(raw) : null; } catch { /* Treat corrupt state as a new visit. */ }
    if (!needsVisit(last, report)) return;
    // Reserve this window before POST. A lost response must not trigger an
    // automatic second increment. Failed attempts can undercount for 30 min.
    localStorage.setItem(KEY, JSON.stringify({ date: report.date, at: report.now }));
    const counted = await readReport('POST');
    localStorage.setItem(KEY, JSON.stringify({ date: counted.date, at: counted.now }));
    display(counted);
  };
  // Automated browsers only read the total. So does a browser without persistent storage or
  // cross-tab locks, rather than inflate it on every refresh or simultaneous tab opening.
  const counts = Boolean(navigator.locks) && !navigator.webdriver && !isAutomatedName(navigator.userAgent);
  const stopWaiting = () => { waiting = false; clearTimeout(stay); };
  const someoneIsHere = () => {
    if (!waiting) return;
    stopWaiting();
    next(async () => { try { await navigator.locks.request(KEY, addVisit); } catch { /* The total on screen stays. */ } });
  };
  // Once per opening of (or return to) the page: an idle tab never starts a visit.
  const start = () => {
    next(refresh);
    stopWaiting();
    if (!counts || hidden()) return;
    waiting = true;
    stay = setTimeout(someoneIsHere, STAY_MS);
  };
  for (const sign of SIGNS) {
    window.addEventListener(sign, event => { if (event.isTrusted) someoneIsHere(); }, { capture: true, passive: true });
  }
  start();
  setInterval(() => next(refresh), 60_000); // Refreshes the public total, read-only.
  document.addEventListener('visibilitychange', () => {
    hide();
    stopWaiting();
    if (!hidden()) start();
  });
  window.addEventListener('pageshow', event => { if (event.persisted) start(); });
  window.addEventListener('pagehide', () => { hide(); stopWaiting(); });
}
