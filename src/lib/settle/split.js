// Shared by the club charges (functions/api/finance.js) and the staff's personal settlements:
// how a total is split among people, in whole cents.

/**
 * `total` cents split among `n` people as evenly as cents allow: everyone gets the same,
 * and the cents left over go one each to the first people, so the parts always add up to
 * exactly the total. Null when that can't give everyone at least one cent.
 */
export function splitEven(total, n) {
	if (!Number.isSafeInteger(total) || total <= 0 || !Number.isSafeInteger(n) || n < 1 || total < n) return null;
	const base = Math.floor(total / n), extra = total - base * n;
	return Array.from({ length: n }, (_, i) => base + (i < extra ? 1 : 0));
}
