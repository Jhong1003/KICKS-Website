// Checks the live Worker bundle: the members, recruiting and recovery APIs are in it
// (launch step E, through worker/members.js), and none of the local stand-ins or local
// tools are.
//
//   npm run build && node d1/worker_bundle_check.mjs
//
// Builds the Worker exactly as `wrangler deploy` would from wrangler.jsonc, but with
// --dry-run (compile and check only, nothing uploaded) into a temporary folder, with
// no sign-in of any kind in its environment. Then reads esbuild's list
// of files that went into the bundle (--metafile) and the bundle text itself.
// wrangler gets only the variables in RECRUIT_ENV_ALLOW (d1/local_guard.mjs).
// Passes only if none of the local-only files are inputs and none of the stand-ins'
// marker strings are in the output, while the live API files (a control) are.
//
// If wrangler asks for a login or the build fails, it stops and says so: an
// alternative bundler is NOT a substitute for this check.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RECRUIT_ENV } from "./local_guard.mjs";

if (process.argv.length > 2) { console.error("No arguments: this only runs `wrangler deploy --dry-run`."); process.exit(2); }
const WRANGLER = "node_modules/.bin/wrangler";
if (!existsSync(WRANGLER)) { console.error("node_modules/.bin/wrangler is missing"); process.exit(2); }
if (!existsSync("dist")) { console.error("dist/ is missing: run npm run build first"); process.exit(2); }

/** Files that must never be part of the live Worker: local tools, the local and test Workers, the restore tool. */
export const FORBIDDEN_INPUTS = [/^functions\/api\/members-recovery\.js$/, /^d1\//, /^src\/lib\/members\/restore\.js$/, /^src\/lib\/members\/test-build\.js$/, /^scripts\//, /^tests\//];
/** Strings found only in the local stand-ins (made-up sign-in, test Turnstile, recovery opening by cookie). */
export const FORBIDDEN_TEXT = ["standInTurnstile", "kicks-local-as", "kicks-local-recovery-until", "XXXX.DUMMY.TOKEN.XXXX",
	"1x0000000000000000000000000000000AA", "@example.test", "members-test.kicksuiuc.com"];
/** Live API files that must be there (shows the metafile is the real one, and the members APIs are routed). */
const CONTROL_INPUTS = ["worker/index.js", "worker/members.js", "functions/api/league.js", "functions/api/finance.js",
	"functions/api/recruit.js", "functions/api/recruit-admin.js", "functions/api/members-admin.js"];

const out = mkdtempSync(join(tmpdir(), "kicks-worker-bundle-"));
let failed = false;
try {
	let log;
	try {
		log = execFileSync(WRANGLER, ["deploy", "--dry-run", "--outdir", out, "--metafile", join(out, "meta.json")], {
			encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: RECRUIT_ENV, timeout: 180000,
		});
	} catch (e) {
		console.error("STOPPED: wrangler deploy --dry-run did not finish. Nothing else was tried.\n" + String(e.stderr ?? e.message).slice(0, 2000));
		process.exit(3);
	}
	// The binding table lists LOGIN_LIMIT (the sign-in rate limit): leave binding names out.
	const prose = log.replace(/\benv\.[A-Z0-9_]+\b|\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b(?<!CLOUDFLARE_API_TOKEN)/g, "");
	if (/log ?in|login|authenticat|CLOUDFLARE_API_TOKEN/i.test(prose)) {
		console.error("STOPPED: wrangler asked for a Cloudflare login during the dry run.\n" + log.slice(0, 2000));
		process.exit(3);
	}
	if (!/--dry-run: exiting now/i.test(log)) console.log("note: wrangler did not print its usual dry-run line; output follows\n" + log.slice(0, 1500));
	const meta = JSON.parse(readFileSync(join(out, "meta.json"), "utf8"));
	const inputs = Object.keys(meta.inputs).map((p) => p.replace(/\\/g, "/").replace(/^(\.\.\/)+/, ""));
	const walk = (dir) => readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? walk(join(dir, n)) : [join(dir, n)]));
	const outputs = walk(out).filter((f) => !f.endsWith("meta.json"));
	const text = outputs.map((f) => readFileSync(f, "utf8")).join("\n");
	const report = (ok, line) => { console.log(`  ${ok ? "ok  " : "FAIL"} ${line}`); if (!ok) failed = true; };
	console.log(`Worker bundle (wrangler deploy --dry-run, wrangler.jsonc): ${inputs.length} input files, ${outputs.length} output files`);
	for (const c of CONTROL_INPUTS) report(inputs.includes(c), `control: ${c} is in the bundle`);
	const bad = inputs.filter((p) => FORBIDDEN_INPUTS.some((re) => re.test(p)));
	report(bad.length === 0, `no local stand-in files among the inputs${bad.length ? `: ${bad.join(", ")}` : ""}`);
	for (const m of FORBIDDEN_TEXT) report(!text.includes(m), `"${m}" not in the bundle`);
} finally {
	rmSync(out, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
