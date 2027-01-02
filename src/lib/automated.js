// Which browsers the daily visit counter leaves out: crawlers and automated checks, by the
// name they give themselves. Read by the page (visit-counter.ts) and again by the server
// (functions/api/visits.js). Nothing is stored about anyone.
const NAMES = /bot|crawl|spider|slurp|scrap|index(?:er|ing)|headless|phantomjs|puppeteer|playwright|selenium|lighthouse|externalhit|inspectiontool|read-aloud|googleother|bingpreview/i;

/** A browser without a name is no browser a person uses. CUBOT is a phone brand, not a bot. */
export function isAutomatedName(userAgent) {
	return !userAgent || NAMES.test(userAgent.replace(/cubot/gi, ""));
}
