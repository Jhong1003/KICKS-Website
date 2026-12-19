#!/usr/bin/env node
// After the members database is restored from an older copy: the kept deletion lists
// (members, whole applications, evaluation/contact records), and the SQL files that
// apply them again. See src/lib/members/restore.js. The steps and where the files live
// are in the private backup runbook.
//
// This tool never runs wrangler and never opens a network connection. It reads a
// database export (a .sql file from `wrangler d1 export`, or a .sqlite file) or a lists
// file, and writes files OUTSIDE this repository only (the encrypted work space). The
// president runs the SQL files against the live database with wrangler themself.
//
//   node d1/members_restore.mjs export   <export.sql|.sqlite> <lists.json>
//        the three lists from the CURRENT database, taken before restoring
//   node d1/members_restore.mjs sql      <lists.json> <out-dir> --by <M_... president>
//        one SQL file per entry, in run order (members, records, applications), and last
//        one that clears every join request and ticket of the copy (people ask again)
//   node d1/members_restore.mjs rehearse <restored.sql|.sqlite> <lists.json> --by <M_...> [--season SP27]
//        on a copy in memory: runs the files one by one, twice, and checks the result
//   node d1/members_restore.mjs check    <export.sql|.sqlite> <lists.json> [--season SP27]
//        right after the live run (a fresh export): is anything on the lists back?
//        --season (the club's current semester) also counts its usable presidents
//   node d1/members_restore.mjs schema   <export.sql|.sqlite>
//        are the tables, indexes and triggers exactly those of migrations-members/,
//        letter for letter? (after the emergency recovery procedure, or any repair)
//
// Output is counts only: no name, address or answer is printed, and errors are fixed
// messages (never a database error's text, which could quote a row).
//
// A .sql export is run in a database in memory. Only what `wrangler d1 export` writes
// is accepted, so a changed export cannot reach other files: SQLite's authorizer refuses
// ATTACH, DETACH, load_extension and any PRAGMA but defer_foreign_keys / foreign_keys
// while it runs, and before that a scan of the text outside quotes and comments refuses
// those words and VACUUM. Foreign keys are checked once everything is in.
import { DatabaseSync, constants as SQL } from "node:sqlite";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { checkLists, checkRestored, exportLists, renderSqlFiles } from "../src/lib/members/restore.js";

const REPO = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), ".."));

class ToolError extends Error {}
function fail(message) {
	throw new ToolError(message);
}

/** The SQL with quoted text and comments taken out, to look for statements we refuse. */
export function unsafeSql(text) {
	let bare = "", i = 0;
	while (i < text.length) {
		const c = text[i];
		if (c === "'" || c === '"' || c === "`") {
			const end = text.indexOf(c, i + 1);
			if (end === -1) return true;
			i = end + 1;
			while (text[i] === c) { const next = text.indexOf(c, i + 1); if (next === -1) return true; i = next + 1; }
			bare += " ";
			continue;
		}
		if (c === "[") { const end = text.indexOf("]", i + 1); if (end === -1) return true; i = end + 1; bare += " "; continue; }
		// SQLite reads a comment as a space: keep one, so two words never join.
		if (c === "-" && text[i + 1] === "-") { const end = text.indexOf("\n", i); i = end === -1 ? text.length : end; bare += " "; continue; }
		if (c === "/" && text[i + 1] === "*") { const end = text.indexOf("*/", i + 2); if (end === -1) return true; i = end + 2; bare += " "; continue; }
		bare += c;
		i++;
	}
	if (/\b(ATTACH|DETACH|VACUUM|load_extension)\b/i.test(bare)) return true;
	// Every PRAGMA must be followed directly by one of the two allowed names (a quoted or
	// schema-qualified name leaves something else there and is refused).
	for (const m of bare.matchAll(/\bPRAGMA\b\s*([\w.]*)/gi)) if (!["defer_foreign_keys", "foreign_keys"].includes(m[1].toLowerCase())) return true;
	return false;
}

/** A D1-shaped wrapper over node:sqlite: batch() is one transaction, as in D1. */
function wrap(raw) {
	const isRead = (sql) => /^\s*(SELECT|WITH)\b/i.test(sql);
	const statement = (sql, args = []) => ({
		bind: (...next) => statement(sql, next),
		async first() { return raw.prepare(sql).get(...args) ?? null; },
		async all() { return { results: raw.prepare(sql).all(...args) }; },
		now() { return isRead(sql) ? { results: raw.prepare(sql).all(...args), meta: { changes: 0 } } : { results: [], meta: { changes: Number(raw.prepare(sql).run(...args).changes) } }; },
	});
	return {
		raw,
		prepare: (sql) => statement(sql),
		async batch(list) {
			raw.exec("BEGIN");
			try { const out = list.map((s) => s.now()); raw.exec("COMMIT"); return out; }
			catch (e) { raw.exec("ROLLBACK"); throw e; }
		},
	};
}

/** Copies a .sqlite file's tables, then its indexes and triggers, into the database in memory (read only). */
function loadSqlite(raw, path) {
	raw.exec(`ATTACH DATABASE 'file:${encodeURI(resolve(path)).replaceAll("'", "''").replaceAll("?", "%3F").replaceAll("#", "%23")}?mode=ro' AS src`);
	const objects = raw.prepare("SELECT type, name, sql FROM src.sqlite_master WHERE sql IS NOT NULL AND substr(name, 1, 7) <> 'sqlite_'").all();
	for (const o of objects.filter((x) => x.type === "table")) raw.exec(o.sql);
	for (const o of objects.filter((x) => x.type === "table")) raw.exec(`INSERT INTO main."${o.name.replaceAll('"', '""')}" SELECT * FROM src."${o.name.replaceAll('"', '""')}"`);
	for (const o of objects.filter((x) => x.type !== "table")) raw.exec(o.sql);
	raw.exec("DETACH DATABASE src");
}

/** The database in memory: from a .sql export or a .sqlite file. The file itself is never changed. */
export function loadDatabase(path) {
	if (!existsSync(path)) fail("the database file was not found");
	const raw = new DatabaseSync(":memory:");
	raw.exec("PRAGMA foreign_keys = OFF");
	if (/\.sql$/i.test(path)) {
		const text = readFileSync(path, "utf8");
		if (unsafeSql(text)) fail("the export has statements a D1 export does not have (ATTACH, VACUUM, PRAGMA …): not loaded");
		const PRAGMAS = ["defer_foreign_keys", "foreign_keys"];
		raw.setAuthorizer((action, a1) => {
			if (action === SQL.SQLITE_ATTACH || action === SQL.SQLITE_DETACH) return SQL.SQLITE_DENY;
			if (action === SQL.SQLITE_PRAGMA && !PRAGMAS.includes(String(a1).toLowerCase())) return SQL.SQLITE_DENY;
			if (action === SQL.SQLITE_FUNCTION && /load_extension/i.test(String(a1 ?? ""))) return SQL.SQLITE_DENY;
			return SQL.SQLITE_OK;
		});
		try { raw.exec(text); } catch { fail("the export could not be loaded"); }
		raw.setAuthorizer(null);
	} else if (/\.(sqlite3?|db)$/i.test(path)) {
		try { loadSqlite(raw, path); } catch { fail("the database file could not be loaded"); }
	} else {
		fail("the database must be a .sql export or a .sqlite file");
	}
	raw.exec("PRAGMA foreign_keys = ON");
	if (raw.prepare("PRAGMA foreign_key_check").all().length) fail("the export has rows that point at nothing (foreign keys): not used");
	return wrap(raw);
}

/** Refuses any path inside this repository: the lists and SQL files hold member and application ids. */
export function outsideRepo(path) {
	const full = resolve(path);
	let probe = full;
	while (!existsSync(probe)) probe = dirname(probe);
	const real = resolve(realpathSync(probe), full.slice(probe.length).replace(/^[/\\]/, ""));
	if (real === REPO || real.startsWith(REPO + sep)) fail("write the lists and SQL files outside the repository (the encrypted work space)");
	return full;
}

function readLists(path) {
	if (!existsSync(path)) fail("the lists file was not found");
	let parsed;
	try { parsed = JSON.parse(readFileSync(path, "utf8")); } catch { fail("the lists file is not JSON"); }
	const c = checkLists(parsed);
	if (!c.ok) fail(`the lists file is not valid: ${c.problems.join(", ")}`);
	return c.lists;
}

const ALNUM = "0123456789abcdef";
const newWriteId = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => ALNUM[b >> 4] + ALNUM[b & 15]).join("");
const sizes = (l) => `members ${l.members.length}, applications ${l.applications.length}, records ${l.records.length}`;

function option(args, name) {
	const i = args.indexOf(name);
	if (i === -1) return undefined;
	const v = args[i + 1];
	args.splice(i, 2);
	return v;
}

/** D1's own tables (and their indexes), named one by one. */
const D1_TABLES = new Set(["_cf_KV", "_cf_METADATA", "d1_migrations"]);

/**
 * Tables, indexes and triggers by name. Left out: SQLite's own objects, and D1's own
 * tables and their indexes. A trigger is always compared, whatever its name or table.
 */
export function schemaObjects(raw) {
	const rows = raw.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type, name").all();
	const own = (r) => r.type !== "trigger" && (/^sqlite_/.test(r.name) || D1_TABLES.has(r.tbl_name));
	return new Map(rows.filter((r) => !own(r)).map((r) => [`${r.type} ${r.name}`, `${r.tbl_name}\n${r.sql}`]));
}

/** The schema migrations-members/ makes, applied in name order as wrangler does. */
export function migrationSchema(dir = resolve(REPO, "migrations-members")) {
	const raw = new DatabaseSync(":memory:");
	for (const f of readdirSync(dir).filter((n) => /^\d{4}_[\w-]+\.sql$/.test(n)).sort()) raw.exec(readFileSync(resolve(dir, f), "utf8"));
	return schemaObjects(raw);
}

/** Names that differ between a database and the migrations: missing, extra, changed. */
export function compareSchema(actual, expected) {
	const missing = [...expected.keys()].filter((k) => !actual.has(k));
	const extra = [...actual.keys()].filter((k) => !expected.has(k));
	const changed = [...expected.keys()].filter((k) => actual.has(k) && actual.get(k) !== expected.get(k));
	return { missing, extra, changed, same: expected.size - missing.length - changed.length, ok: !missing.length && !extra.length && !changed.length };
}

function printCheck(result) {
	for (const [k, v] of Object.entries(result.counts)) console.log(`  ${v === 0 ? "ok  " : "BACK"} ${k}: ${v}`);
	console.log(result.ok ? "Nothing on the lists is back." : `NOT CLEAN: ${result.problems.join(", ")}`);
	if (result.counts.recordLedgerMissing) console.log("recordLedgerMissing: a records entry's row (who removed the records, and when) did not come back because its application was already gone. Files run out of order, or a copy from before the application existed: see the runbook.");
	const p = result.info.presidents;
	console.log(p === null ? "Usable presidents: not counted (add --season)"
		: `Usable presidents this semester: ${p}${p ? "" : " (none: recovery's grant_h is next, see the runbook)"}`);
}

export async function main(argv) {
	const args = [...argv];
	const command = args.shift();
	const by = option(args, "--by");
	const season = option(args, "--season");
	if (season !== undefined && !/^[A-Z]{2}\d{2}$/.test(season)) fail("--season looks like SP27");
	if (command === "export") {
		const [db, out] = args;
		if (!db || !out || args.length !== 2) fail("usage: export <export.sql|.sqlite> <lists.json>");
		const target = outsideRepo(out);
		if (existsSync(target)) fail("the lists file exists already: pick a new name");
		const lists = await exportLists(loadDatabase(db));
		writeFileSync(target, `${JSON.stringify(lists, null, 1)}\n`, { mode: 0o600, flag: "wx" });
		console.log(`Lists written (${sizes(lists)}).`);
		return;
	}
	if (command === "sql") {
		const [listsPath, outDir] = args;
		if (!listsPath || !outDir || !by || args.length !== 2) fail("usage: sql <lists.json> <out-dir> --by <M_... president>");
		const lists = readLists(listsPath);
		const dir = outsideRepo(outDir);
		// A new folder only, made here and readable by the owner alone: file names carry ids.
		if (existsSync(dir)) fail("the output folder exists already: name a new one");
		const files = renderSqlFiles(lists, { by, at: new Date().toISOString(), newWriteId });
		mkdirSync(dir, { mode: 0o700 });
		for (const f of files) writeFileSync(resolve(dir, f.name), f.sql, { mode: 0o600, flag: "wx" });
		console.log(`${files.length} SQL files written (${sizes(lists)}). Run them in name order. To retry after a stop, run sql again into a new folder and run every new file.`);
		return;
	}
	if (command === "rehearse") {
		const [dbPath, listsPath] = args;
		if (!dbPath || !listsPath || !by || args.length !== 2) fail("usage: rehearse <restored.sql|.sqlite> <lists.json> --by <M_... president>");
		const lists = readLists(listsPath);
		const db = loadDatabase(dbPath);
		// Each file on its own, as wrangler would run it. Rows changed, not counting the
		// write-id claims every member and record file makes even when nothing else changes.
		const run = () => {
			const n = (sql) => Number(db.raw.prepare(sql).get().n);
			const before = n("SELECT total_changes() AS n"), claims = n("SELECT COUNT(*) AS n FROM write_claims");
			for (const f of renderSqlFiles(lists, { by, at: new Date().toISOString(), newWriteId })) db.raw.exec(f.sql);
			return n("SELECT total_changes() AS n") - before - (n("SELECT COUNT(*) AS n FROM write_claims") - claims);
		};
		const first = run();
		const second = run();
		console.log(`First run: ${first} rows changed. Second run: ${second} rows changed (0 = running the files again is safe).`);
		const result = await checkRestored(db, lists, { season });
		printCheck(result);
		if (second !== 0 || !result.ok) process.exitCode = 2;
		return;
	}
	if (command === "check") {
		const [dbPath, listsPath] = args;
		if (!dbPath || !listsPath || args.length !== 2) fail("usage: check <export.sql|.sqlite> <lists.json>");
		const result = await checkRestored(loadDatabase(dbPath), readLists(listsPath), { season });
		printCheck(result);
		if (!result.ok) process.exitCode = 2;
		return;
	}
	if (command === "schema") {
		const [dbPath] = args;
		if (!dbPath || args.length !== 1) fail("usage: schema <export.sql|.sqlite>");
		const r = compareSchema(schemaObjects(loadDatabase(dbPath).raw), migrationSchema());
		// Names of tables, indexes and triggers only (from the migrations), never a row.
		const count = (type) => [...migrationSchema().keys()].filter((k) => k.startsWith(`${type} `)).length;
		console.log(`Migrations: ${count("table")} tables, ${count("index")} indexes, ${count("trigger")} triggers. Same as the migrations: ${r.same}.`);
		for (const k of r.missing) console.log(`  MISSING ${k}`);
		for (const k of r.changed) console.log(`  CHANGED ${k}`);
		for (const k of r.extra) console.log(`  EXTRA   ${k}`);
		console.log(r.ok ? "The schema is exactly the migrations'." : "NOT THE SAME: see the lines above.");
		if (!r.ok) process.exitCode = 2;
		return;
	}
	fail("commands: export, sql, rehearse, check, schema (see the top of this file)");
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main(process.argv.slice(2)).catch((e) => {
		// Only this tool's own messages are printed; anything else could quote a row.
		console.error(`members_restore: ${e instanceof ToolError ? e.message : "stopped on an unexpected error (nothing written after it)"}`);
		process.exitCode = 1;
	});
}
