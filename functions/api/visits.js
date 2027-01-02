import { isAutomatedName } from '../../src/lib/automated.js';

// Aggregate only: no visitor identifiers, IP addresses, or request logging.
export function chicagoDate(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now);
}

export const incrementSQL = `INSERT INTO daily_visits (date, visits) VALUES (?1, 1)
  ON CONFLICT(date) DO UPDATE SET visits = daily_visits.visits + 1
  RETURNING visits`;

// Only the real site counts. Preview deployments (and local dev) show the
// current total but never add to it.
export const COUNTED_HOSTS = new Set(['kicksuiuc.com', 'www.kicksuiuc.com']);

// Server networks that bots with an ordinary browser name came from (1 January 2027):
// Google, Tencent, Huawei Cloud. Hardly anyone browses from these (a person on a VPN there is
// missed). Cloudflare, Fastly and Akamai must stay out of this list: they carry iCloud
// Private Relay, so real iPhones. Only read from the request, never stored.
const BOT_NETWORKS = new Set([15169, 396982, 45090, 132203, 136907]);

/** Crawlers and automated checks read the total but never add to it. */
export function countsAsVisit(request) {
  return COUNTED_HOSTS.has(new URL(request.url).hostname) &&
    !isAutomatedName(request.headers.get('User-Agent')) && !BOT_NETWORKS.has(request.cf?.asn);
}

export async function onRequest({ request, env }) {
  const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
  const respond = (body, status = 200) => Response.json(body, { status, headers });
  if (!['GET', 'POST'].includes(request.method)) return respond({ unavailable: true }, 405);
  if (request.method === 'POST') {
    // Blocks cross-site forms/fetches, not a determined caller forging HTTP headers.
    const site = request.headers.get('Sec-Fetch-Site');
    if (request.headers.get('Origin') !== new URL(request.url).origin ||
        request.headers.get('X-Kicks-Visit') !== '1' || (site && site !== 'same-origin')) {
      return respond({ unavailable: true }, 403);
    }
  }
  try {
    if (!env.VISITS_DB) return respond({ unavailable: true }, 503);
    const now = Date.now();
    const date = chicagoDate(new Date(now));
    const count = request.method === 'POST' && countsAsVisit(request);
    const row = await env.VISITS_DB.prepare(count
      ? incrementSQL : 'SELECT visits FROM daily_visits WHERE date = ?1').bind(date).first();
    const visits = row?.visits ?? 0;
    if (!Number.isSafeInteger(visits) || visits < 0) return respond({ unavailable: true }, 503);
    return respond({ date, visits, now });
  } catch {
    return respond({ unavailable: true }, 503);
  }
}
