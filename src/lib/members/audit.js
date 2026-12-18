// Reading the members audit log (15 §7): the president sees every row; the vice
// president sees manager role (PR, CL, MM) and task (evaluator, contact, intake,
// withdrawal) changes only — board roles, account and removal rows never leave the
// database for them. The limit is in the query itself, not in what a page shows.
import { authorize, MANAGER_ROLES } from "./authz.js";

const MANAGER_ACTIONS = MANAGER_ROLES.flatMap((r) => [`role.grant.${r}`, `role.revoke.${r}`]);
const MANAGER_FILTER = `(action IN (${MANAGER_ACTIONS.map((a) => `'${a}'`).join(", ")})
	OR action LIKE 'assign.%' OR action LIKE 'unassign.%')`;
const COLUMNS = "audit_id, at, actor, action, target_type, target_id";

/**
 * The audit rows this person may see, newest first, or { allow: false, status } as
 * authorize gives it. `db.all(sql, ...params)` as in authz.js; `limit` 1–500. With
 * `memberId` (the member already checked for this request), an address that belongs to
 * anyone else by now is refused.
 */
export async function readAudit(db, { email, season, limit = 100, memberId = null }) {
	const n = Math.min(Math.max(Math.trunc(Number(limit)) || 100, 1), 500);
	const all = await authorize(db, { email, season, action: "audit.read_all" });
	if (memberId != null && all.memberId !== memberId) return { allow: false, status: "no_member" };
	if (all.allow) return { allow: true, scope: "all", rows: await db.all(`SELECT ${COLUMNS} FROM audit_log ORDER BY audit_id DESC LIMIT ?1`, n) };
	if (all.status !== "no_permission") return all;
	const manager = await authorize(db, { email, season, action: "audit.read_manager" });
	if (!manager.allow) return manager;
	return { allow: true, scope: "manager", rows: await db.all(`SELECT ${COLUMNS} FROM audit_log WHERE ${MANAGER_FILTER} ORDER BY audit_id DESC LIMIT ?1`, n) };
}
