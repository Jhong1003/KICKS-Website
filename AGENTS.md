## Project Context

KICKS (Korean-Inspired Community for Kicking Sports) is a UIUC futsal community. This repo is the club's public site plus
the offline pipeline that turns the club's league records into the data the
site reads.

### Tech stack

- **Astro** (`^7.3.3`, static site, no UI framework added — plain `.astro`
  components), Node `>=22.12.0`.
- Plain CSS in [src/styles/global.css](src/styles/global.css) using CSS
  custom properties for the color palette — no Tailwind or CSS-in-JS.
- Python (`pandas`, see [requirements.txt](requirements.txt)) for the
  Google Sheets → JSON data pipeline.
- Node (built-in `webcrypto`, no extra deps) for the Full Matches password
  manager script.

### Folder structure

- [src/pages/](src/pages/) — one route per file (`index`, `about`,
  `league`, `league/[league]`, `players`, `players/[id]`, `schedule`, `join`, `partners`,
  `gallery` (album cards) + `gallery/[album]` (one album: photo grid + lightbox; photos in
  `src/assets/gallery/<album-id>/`, titles/dates in the hand-edited `src/data/gallery-albums.json`,
  loaded by `src/lib/gallery.ts` — a folder not in the JSON still shows, titled by its name),
  `full-matches`, `benefits` + `benefits/admin` (member benefits, linked from Partners),
  `league/[league]/team/[team]` — one team's page within one league (record, squad
  forwards→GK by name, never by a stat, results week by week); linked from team names in
  the standings tables, the /players team view and the player page; numbers in
  `src/lib/team-stats.ts`, tested by `tests/team-stats.test.mjs`; plus a "Team Style" hexagon,
  `TeamRadar.astro` over `src/lib/team-profile.ts` (tested by `tests/team-profile.test.mjs`):
  attack, link-up, one team, attendance, defense, late goals on FIXED scales with the league
  average dashed behind, shown from 12 matches; late goals read `goal_events.json` and stay
  empty until a team has LATE_MIN_GOALS timed goals); plus "Duos"
  (`TeamDuos.astro` over `src/lib/duos.ts`, tested by `tests/duos.test.mjs`) — the
  pairs inside the team who have combined for the most goals, one assisting the
  other, from `goal_events.json`. **Direction is ignored on purpose**: A setting
  up B and B setting up A are the same duo, since splitting them files a pair who
  scored one for each other as two one-goal pairs and halves every count. Two
  gates keep it from claiming things on a tiny sample, the same way the hexagon
  waits for MIN_MATCHES: a pair needs DUO_MIN_GOALS (2) goals together, and the
  team needs DUO_MIN_TEAM_GOALS (6, more than one week can produce) assisted
  goals before any pair shows at all — so the section appears around week 2 and
  never appears for FA26-L1, which has no goal_events rows. Top DUO_LIMIT (3)
  only, and on the team page rather than a player page, since /players never
  ranks one player against another.
- [src/components/](src/components/) — Astro components used by the pages
  (e.g. `LeagueView`, `StandingsTable`, `PlayerStatsTable`, `WeeklyResults`,
  `ScheduleTimeline`, `PlayerCard`, `WeeklyStatsChart`, `PhotoGallery`,
  `PartnerGrid`/`PartnerInquiryForm`, `Header`/`Footer`).
- [src/layouts/BaseLayout.astro](src/layouts/BaseLayout.astro) — shared page
  shell.
- [src/data/](src/data/) — generated JSON the pages read at build/render
  time (`league_table.json`, `standings_history.json`, `matches.json`, `week_summaries.json`,
  `player_leaderboard.json`, `player_profiles.json`, `leagues.json`,
  `goal_events.json`, `partners.json`, plus the encrypted `full-matches.enc.json`). **Never
  hand-edit the generated files** — regenerate them instead (see pipeline
  below). Twelve files in this folder are the hand-edited exception, never
  touched by the pipeline: [perks.json](src/data/perks.json) (member perks,
  see "Member perks" below), [board.json](src/data/board.json)
  (the club board: role, major, favorite player, fun fact, Instagram; each
  has a `player_id` if they play or a `member_id` like `M001` if not — the
  latter is what lets non-playing staff use member perks; also shown on the About page's "Meet the Board" cards, `BoardSection.astro`, with optional `fun_fact_en` and `photo`), [schedule.json](src/data/schedule.json) (season
  calendar, see below), [league-config.json](src/data/league-config.json)
  (per-league rules, see "Leagues" below),
  [player-photos.json](src/data/player-photos.json) (optional real player
  photos, see "Player profiles" below),
  [transfer-news.json](src/data/transfer-news.json) (homepage transfer
  banner, see below), [transfers.json](src/data/transfers.json) (the permanent
  record of approved mid-league team moves, read only by `scripts/validate_data.py` —
  unlike the banner it is never reset between leagues), [gallery-albums.json](src/data/gallery-albums.json)
  (gallery album titles/dates/cover), [awards.json](src/data/awards.json)
  (board-chosen awards — Best Defender, OG Award, Ballon d'Or, Puskás — and
  trophy photos for any award, read by `src/lib/awards.ts` for the Hall of
  Fame; photos go in `public/trophies/`), [team-kits.json](src/data/team-kits.json) (which uniform each team's
  characters wear, see "내 캐릭터 만들기"), [past-managers.json](src/data/past-managers.json) (semester → managers from before the 운영진 tab, see "The managers' row"), and [team-info.json](src/data/team-info.json)
  (per league → team_id: optional `captain` (exact player name), `motto` /
  `motto_en`, `photo` (a path under public/), `reel` (the team intro Instagram
  reel — share link or bare ID; a "Watch team intro" button in the team header
  opens it in a pop-up; the embed loads only when opened) for the team pages).
- [src/lib/schedule.ts](src/lib/schedule.ts) — shared helpers (date
  formatting, past/upcoming/next-up flags, month grouping) used by both
  the Schedule page and the homepage's "Next up" card.
- [src/lib/leagues.ts](src/lib/leagues.ts) — loads `leagues.json`: the
  `League` types, `latestLeague`, `getLeague`, and `getTeamColor` (a team's
  color from its league's teams-tab entry). See "Leagues" below.
- [src/lib/players.ts](src/lib/players.ts) — shared types/helpers for
  player profiles: per-league profile sections (`getSection`), badge
  label/description/icon lookup, transfer resolution, and the name/team
  sort (see "Player profiles" below).
- [src/lib/goals.ts](src/lib/goals.ts) — the homepage's all-time goal
  countdown (see "All-time goal countdown" below).
- [scripts/update_data.py](scripts/update_data.py) — Google Sheets → JSON
  pipeline.
- [scripts/validate_data.py](scripts/validate_data.py) — sanity-checks the
  Sheet before `update_data.py` runs; see "Automated updates" below.
- [scripts/manage_full_matches.mjs](scripts/manage_full_matches.mjs) —
  encrypt/decrypt tool for the Full Matches video list.
- [.github/workflows/update-data.yml](.github/workflows/update-data.yml) —
  runs the two scripts above on a schedule (or on demand) and pushes the
  regenerated JSON if it changed.
- [public/](public/) — static assets served as-is (favicon, logos, partner
  logos).
- Search: [src/pages/sitemap.xml.ts](src/pages/sitemap.xml.ts) builds `/sitemap.xml`
  from the same data as the pages (leagues, team pages, player profiles, gallery
  albums); [public/robots.txt](public/robots.txt) points to it and keeps
  `/benefits/` out. Every indexable page gets a trailing-slash `<link rel="canonical">`
  (BaseLayout); the homepage carries SportsOrganization JSON-LD. The site is
  registered in Google Search Console (verified through Google Analytics).

### Season schedule

[src/data/schedule.json](src/data/schedule.json) is the single source of
truth for the season calendar — the club's events, and the date each
league week falls on. It's edited by hand (not generated), and read by
two things:

- The [Schedule page](src/pages/schedule.astro), which renders it as a
  timeline grouped by month, plus the homepage's "Next up" card.
- [scripts/update_data.py](scripts/update_data.py), which looks up each
  league week's date here instead of computing it from a fixed weekly
  cadence (see League rules below).

Each entry has a `date` (`"YYYY-MM-DD"`, or `null` for fully TBD), a
`title`, an optional `location` (shown as "📍 …" on the Schedule page, as written in
both languages), an optional `time` / `time_ko` (on the Schedule page only with
`"show_time": true`, for confirmed times), a `type` (`league` / `event` / `friendly` / `ceremony`), and for
`league` entries a `league` id (e.g. `"FA26-L2"`) and a `week` number
*within that league* (weeks restart at 1 in every league). A `league`-type
entry's `date` is what `update_data.py` uses for that league week — add or
edit one whenever the calendar changes (a new week, a rescheduled event, a
new league). Each one also links to `/league/<league>?week=<week>`. Set `"tbd": true` on an entry that has a tentative date but
still needs confirming — it renders with a "TBD" badge instead of `null`,
which is reserved for events with no date at all (e.g. a friendly not
yet scheduled).

Past/upcoming styling and the "Next up" pick are **not** just baked in at
build time — this is a static site rebuilt manually, so "today" at build
time would otherwise go stale until the next deploy. `ScheduleTimeline.astro`
and `index.astro`'s "Next up" card each embed the raw schedule JSON in a
`data-schedule-events` attribute and re-run `buildScheduleView`/
`getNextUpEvent` (from `src/lib/schedule.ts`) client-side on load against
the visitor's actual date, then patch classes/text/visibility to match.
The server-rendered version (as of build time) is still there as the
no-JS fallback and first paint.

### Moving league data to SQL (D1)

**Since 2026-12-19 the site is built from D1**, not the Sheet: the data workflow reads
the approved weeks and the ended matches of open weeks (see "Ended matches on the site" below)
from `GET /api/league/public` (open to anyone, no key: only what the
site shows; `d1/public_snapshot.sql`, the same text in functions/api/league.js) through
[scripts/league_source.py](scripts/league_source.py), turns them back into the Sheet's tabs
and runs the same validation and pipeline. `LEAGUE_SOURCE=sheet` (in update-data.yml, or
locally) reads the Sheet instead; it holds FA26 only, so first bring it up to date with
`python3 d1/build_from_d1.py --csv <folder>`. `validate_data.py` refuses records in which a
result the site already shows is gone, or whose `published_version` is lower than the
site's (`src/data/league-version.json`, generated); `LEAGUE_ALLOW_LOST=1` allows both, for
a database put back on purpose. A correction made with SQL must raise `published_version`. The Sheet is an
old record now: what is typed there doesn't reach the site. League records go in their **own D1 database, `kicks-league`**
(migrations in `migrations-league/`), never in `kicks-visits`: perks,
reactions, game boards and the private ratings stay apart, so a league
restore never touches them. Not tried yet: a real match night (SP27-L1 week 1 is the
first). An approved week is never reopened; it is fixed as it stands, on the page (see
"Corrections" below). A player's status is still SQL, run with the owner's go-ahead. **A cancelled match counts as
never planned** (the club's rule, 2026-12-19): 경기 취소 on its screen (before kick-off, two taps;
취소 되돌리기 until 확정). It keeps its row with status `cancelled` in matches.json, shown as
취소, and is in no result, table, point, goal or game count; a week or league is finished
without it (`is_settled` in update_data.py, `allSettled` in src/lib/league-banner.ts), and
playing all of the team's other games is a full week attended (`full_games`; the page
never changes attendance for a cancellation, the data update takes the games off). So never
write "every match completed": ask that none is still `scheduled`.

- Schema: [migrations-league/0001_league_core.sql](migrations-league/0001_league_core.sql) —
  seasons, leagues, teams, players, matches (`status` scheduled / played /
  cancelled), league_weeks (`draft_version`, `approved_at`), publish_state
  (`published_version`), goal_events, attendance (games + team per week),
  weekly_totals (FA26-L1's typed weekly totals), squad_moves (transfers.json),
  schedule_events, awards + award_winners, issues, accounts, change_log.
- **Write rules** ([src/lib/league-writes.js](src/lib/league-writes.js),
  tests [tests/league-writes.test.mjs](tests/league-writes.test.mjs)): each
  operation is one D1 batch. A goal carries the phone's `client_id` (UNIQUE,
  same on every resend); every batch run gets a **fresh** server `write_id`,
  stamped only on rows it really changed, and the week's `draft_version` bump
  and the change_log row run only where that `write_id` is found — so a
  resend, a no-op or a refused write leaves no trace. Never reuse a
  `write_id`. A week is open for managers until the owner approves it at the
  `draft_version` they reviewed (otherwise 409, "stale"); approval is blocked
  by a live goal with no scorer, a match still `scheduled`, no attendance at
  all, or a (non-inactive) player of the previous attended week not yet
  marked present or absent this week, and it writes played
  matches' scores from their live goals, keeps cancelled ones scoreless, and
  bumps `published_version`. The approve route also refuses while any `block`
  problem is left at the version being approved: a goal whose scorer or assist
  isn't marked present, a goal on the wrong side for its scorer's team (the
  other side for an own goal), a live goal in a cancelled match, or a player marked
  for another team than in the nearest earlier or later recorded week with no such
  move in transfers.json, among all recorded weeks or the confirmed ones alone (`team_moved`, `unlistedMoves`: the data update would refuse it). Goals are
  voided, never deleted. A fix (고치기) is one batch, `replaceGoal`: the
  corrected goal goes in and the old one is voided together, or neither.
  Attendance and match-status writes carry `from` (what the phone saw before
  the change); a row that has changed since is left alone and the answer is
  `changed_elsewhere`, so an old request sent late never undoes a newer one.
  An ended match is on the site from the next data update, before 확정 (below). A goal stores
  the team whose score went up (`for_team_id`); the scorer's team that week
  comes from attendance.
- **Corrections** ([src/lib/league-corrections.js](src/lib/league-corrections.js), tests
  `tests/league-corrections.test.mjs` and, on the page, `tests/league-corrections.browser.mjs`),
  by 회장, 경기운영팀장 and 부회장 (`canCorrect`; 확정 stays 회장·경기운영팀장). *A confirmed week*: 기록 고치기 collects
  goal, attendance and played/cancelled changes on the page, and `POST correct` applies them in
  one batch or not at all, at the `draft_version` the page showed (409 `stale`; the same
  `requestId` again = `already_saved`; no reason is asked, the page logs "확정 후 수정"). Refused if it would add a `block` problem, or if the
  week has no goal-by-goal record (FA26-L1: its scores would be counted as 0). Someone added
  needs a row in every later confirmed week and the team of the weeks beside it. Scores are
  counted again from the goals, `published_version` goes up, and change_log keeps every change
  with before / after and the reason. *A name*: `POST player-name`, unique, logged.
  [scripts/apply_renames.py](scripts/apply_renames.py) then carries it into the files that spell
  players by name (`FILES`: captains, moves, awards, board, spotlight) at the next data update,
  and the player keeps their page address (`_player_slugs`).
- **Goal times** before 확정 and in a correction: all of a week's goals have one or none does,
  none past the match's minutes; a goal timed by the clock may be up to `EXTRA_MINUTES` (3)
  later, the same in validate_data.py.
- **API** [functions/api/league.js](functions/api/league.js) (`/api/league/*`,
  Worker-first, binding `LEAGUE_DB`): `GET me`, `GET week?league=&week=` (the
  week for the entry / approval screens, with last week's squad offered before
  anyone is marked, and `problems`: `block` ones also stop the approval,
  `check` ones are worth a look), `POST goal`, `goal/void`, `goal/replace`, `attendance`,
  `match-status`, and `approve` (owner only). POSTs need same-origin +
  `X-Kicks-League: 1`. Sign-in is **Cloudflare Access**; the Worker also
  verifies the Access JWT itself (`ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` vars),
  so a request that reaches it without passing Access is still refused
  (`workers_dev` and `preview_urls` are off; see wrangler.jsonc), and the email must
  be an enabled row in `accounts` (owner / manager). `LEAGUE_DEV_EMAIL`
  stands in for it only on localhost (`wrangler dev`). Tests:
  `node --test tests/league-api.test.mjs`.
- **Admin page** [src/pages/admin/index.astro](src/pages/admin/index.astro)
  (`/admin/`, Korean only, behind the same Access app, which covers the same paths on
  kicksuiuc.com and www.kicksuiuc.com and lets in an approved list of emails only): 경기·골 is a list of
  the week's matches; tapping one opens its own screen — big clock, each
  team's score inside its team-coloured goal button (tap anywhere on it:
  scorer, then assist), 일시정지 / 경기 종료 (two taps; then back to the
  list) under them, 리셋 (two
  taps: clock to 00:00, the match's goals voided as "경기 다시 시작", back to
  경기 전), goals with − / + (3 s a tap, saved as one fix once the taps stop), 고치기
  (saves the corrected goal, voids the old one) and 삭제 (two taps, no reason asked; the
  goal is voided). The goal popup: the team's colour along the top, the goal time with
  − / +, then ① who scored (big team-tinted buttons; own goal and "don't know" below),
  ② who passed (도움 없음 first). No other status buttons (경기 취소 apart): every match is timed with 킥오프 → 경기 종료, and
  경기 종료 marks it played (a cancelled one reads 취소됨); 출석 (tap a name: present = the team's games that week, absent =
  0; present is a filled olive chip with ✓, absent grey with 불참, not yet
  entered plain white; a full-width 전원 출석 per team marks only those not
  entered yet, so a 불참 stays; last week's squad is offered unmarked; 확정
  waits until everyone is marked; "+ 명단에 없는 선수" opens the add form), and 확인·확정 for the owner (the
  weekly sign-off is called **확정** on screen). Every write is queued in the
  phone's localStorage until the server gives a JSON answer (the Access
  sign-in page coming back instead keeps it queued), so a weak signal never
  loses a goal; resends are safe through `client_id`. A write the server
  refuses (week closed, changed on another phone, fixed goal already gone) is
  kept in `kicks-admin-held` with the reason, shown at the bottom until
  someone taps 확인. 리셋 voids every goal of the match, ones still on their
  way included (the voids queue behind them). Each match has the old
  match log's clock (킥오프 / 일시정지 / 재개 / 경기 종료, kept on the phone in
  localStorage `kicks-admin-clock`; 경기 종료 marks the match played): tapping
  "+ 팀 골" fixes the goal's time from it, shown and stored to the second —
  `goal_events.elapsed_s` (migration 0002; 5'20" = 320), with `minute` still
  the elapsed minute (6) so everything reading minutes is unchanged. No fixed
  amount is taken off for the tap delay: measure it against the match videos
  first. On the public site a goal with `elapsed_s` reads 5'20" in the match
  timeline (`goalTimeLabel` in src/lib/match-timeline.ts, sits at that second
  on the bar); `build_goal_events` carries `elapsed_s` into goal_events.json
  only when present, so the Sheet era's file is unchanged.
- **Local D1 check** [d1/remote_write_test.mjs](d1/remote_write_test.mjs)
  (name kept from when it ran on the live D1): `node d1/remote_write_test.mjs`
  runs the Worker on your computer (`wrangler dev --local`,
  [wrangler.league-test.jsonc](wrangler.league-test.jsonc), never deployed)
  against a throwaway local D1 in `.wrangler/test-state` and sends it the write
  cases, two copies of one goal at once included, in a throwaway league
  `ZZ99-L1` with made-up players; it puts back its rows, change_log lines and
  `published_version` (saved first in `d1/out/`, so an interrupted run is
  undone by the next).
- **Phone test** [d1/phone_test.mjs](d1/phone_test.mjs): `node d1/phone_test.mjs
  setup` adds a throwaway league `ZZ98-L1` to the same local test D1 (3 teams
  of 3 made-up players, week 1 already 확정, week 2 open) for trying /admin end
  to end on `localhost` (the steps are at the top of the file); `cleanup`
  removes it and puts change_log and `published_version` back. A real phone
  would need its own test environment, which is not set up.
- **Local only**: both scripts start with [d1/local_guard.mjs](d1/local_guard.mjs),
  which stops them before anything runs if `--remote` is passed or the test
  config has `"remote": true`, a live database id or name, or any binding but
  `LEAGUE_DB` and the static files. Never point them at the live databases.
- **New league** [d1/new_league.py](d1/new_league.py): one JSON file (teams,
  colours, players by exact name, `new_players`, weeks, rounds per week, or
  explicit `fixtures`) → `d1/out/new_league_<id>.sql`, checked first on a
  throwaway copy with every constraint on; nothing is guessed (unknown names
  stop it), players and teams from the live records. The drawn teams go into `league_rosters` (migration 0003): week 1
  has no earlier week, so the admin page offers that roster and 확정 waits
  for everyone on it; until week 1 is approved the site shows that roster too (week 1
  rows with 0 games), so load the SQL only when the teams may be seen. Warns when schedule.json / league-config.json disagree.
- **Comparing** [d1/build_from_d1.py](d1/build_from_d1.py): builds the site files from
  D1 (wrangler, `--site`, or a saved copy) into a temp folder and compares them with the
  committed src/data; writes nothing there.
- **Loading an export back**: a `wrangler d1 export` file doesn't load into D1 as it is
  (tables come after rows that refer to them); put it through
  [scripts/backup/restore_order.py](scripts/backup/restore_order.py) first.
- **Backup and restore** (Korean runbook): [docs/league-d1-backup.md](docs/league-d1-backup.md) —
  the three D1 databases and the R2 receipts, exported inside an encrypted work
  space and kept only as `age`-encrypted archives (never plain files, never the
  repo: they hold emails, money and private ratings), then read back on the
  owner's computer with [scripts/backup/check_tar.py](scripts/backup/check_tar.py)
  and [scripts/backup/verify_restore.py](scripts/backup/verify_restore.py)
  (tests: `python3 -m unittest tests.test_backup_scripts`). Also Time Travel
  restore by timestamp with the previous bookmark noted. Anything that changes a
  live database needs the owner's go-ahead first.
- [d1/public_snapshot.sql](d1/public_snapshot.sql): everything the site is
  built from in **one SELECT** (one consistent point in time): the approved weeks, plus
  `open`, the raw rows of weeks not approved yet, which only `publishOpen` reads and which
  is never served as it is.
- **Ended matches on the site** (club rule, 2026-12-20): a match is public once it has ended,
  and 확정 is the week's closing check, not the publish button. `publishOpen` in
  functions/api/league.js shows an open week's match when it is played or cancelled and
  `weekProblems` on that match against the week's attendance finds nothing 확정 would refuse
  (unknown scorer, scorer or assist not marked present, a goal on the wrong side, a goal in a
  cancelled match, a goal timed past the match); one week's shown matches have every goal
  timed or none, and a week with an unlisted team move (`unlistedMoves`) waits whole. The score comes from its live goals, as at 확정, with `provisional: 1`; that
  week's attendance and goals join the records (a marked 'new' player counts as active; in week
  1 a marked player's real row replaces the drawn roster's). matches.json carries
  `"provisional": true` on those until 확정. A write that can move the site raises
  `published_version` in its batch (`bumpPublished` in league-writes.js: any match status change;
  a goal in an ended match; attendance in a week with an ended match), so the 5-minute watcher
  starts an update. A provisional result may disappear (리셋, a problem found) without stopping
  the update (`lost_results` skips it), a provisional week isn't checked for players not marked
  yet (확정 still waits for everyone), and match forecasts wait for the week before to be
  confirmed. A league whose last matches have all ended shows as finished (champion banner)
  before 확정. Read straight from the database (wrangler), `open` is ignored: approved weeks
  only. Tests: `tests/league-writes.test.mjs`, `tests/test_league_source.py`.
- [d1/sheet_to_d1.py](d1/sheet_to_d1.py) copies the Sheet tabs plus
  schedule.json, team-info.json, transfers.json and awards.json in
  (`python d1/sheet_to_d1.py` writes `d1/out/seed.sql`, not committed; every
  Sheet week is imported as approved), and reads them back.
- [d1/roundtrip_check.py](d1/roundtrip_check.py) loads everything into a
  throwaway SQLite with all constraints on, checks the tabs and JSON read
  back — from the tables and from the public snapshot — are identical to the
  originals, then runs the whole pipeline on the Sheet, the tables and the
  snapshot and checks every generated file is byte-for-byte the same. Run it,
  and `node --test tests/league-writes.test.mjs`, after any change here.

### Club money (/admin/finance)

President and treasurer keep one ledger per semester; other staff only send
their own reimbursement requests (president/treasurer may file one for a person on the list: `forEmail`, logged as `entered_for`). Korean runbook: [docs/finance.md](docs/finance.md).
Own D1 database **`kicks-finance`** (`FINANCE_DB`, `migrations-finance/`) and a
private R2 bucket **`kicks-receipts`** (`RECEIPTS`, no public URL), never shared
with the league or visits databases, the site build or the data workflows.
API [functions/api/finance.js](functions/api/finance.js) (`/api/finance/*`, its own
Access app "KICKS finance" over /admin/finance and /api/finance on kicksuiuc.com and www,
letting in an approved list of emails kept apart from the league app's list, checked with `accessEmail` from league.js against `FINANCE_ACCESS_AUD`; roles
only from the finance `people` table: president = treasurer rights, staff = own requests and
uploads only). Integer cents; every total comes from live `entries`; entries
are voided, never deleted (cancelling anything booked — `entry/void`, `dues/unpay`, `reimb/unpay`, `charge/unpay` — is the president's alone); amount fixes logged with before/after and reason;
one live entry per dues payment and per reimbursement payout (partial unique
indexes); SORF is a checklist per application (`grants` → `grant_items`): each
item requested → approved/denied → bought with club money (`item/buy`, a direct
entry with its receipt, or a reimbursement approved for the item) → refund asked
(`refund_requested_on`) → refund received (a `grant` entry linked to one or
several items through `refund_items`); asking and approval never touch the balance; money held in more
than one account (`money_accounts`), moves between them are `transfer` pairs
outside income/spending; balance checks store the book `revision`, so any later
change shows. Same write_id pattern as the league writes. Also: events (a tag on
entries and requests, per-event in/out/net), budgets per category (plan vs
actual, never in a balance), full-field entry fixes (`entry/edit` with `seen`
and `next`, refused if the row moved on), semester-end counts (`count`: the amount actually held per account, set against the ledger, a difference needs a note; the month-end statement screens are kept in the code but hidden, since the club gets no statements) and month-end checks per account as of a statement date (`checks`: entries up to `as_of` only;
`held` accounts = club money in a personal account, closed line by line, never by a total — each ledger
line is `check_marks` state `found` or `deferred` (reason + `next_check`, carried into the month it falls
due), void once the entry's amount/date/account changes, and `check_gaps` for statement lines missing
from the ledger, linked to one ledger entry each (an entry backs at most one gap) or closed with a reason;
`bank` = balance, a difference needs `explained_cents` equal to it (sign = direction), a note and
`next_check`, and the next month can't close until that check is marked resolved (`check/check-resolve`,
the original note kept); closing needs the check dated the month's last day; stale once anything on or before `as_of` changes), month close
(`month_locks`, only when every account has an up-to-date check with its statement kept and any
difference explained — checked in the INSERT itself; nothing dated in a closed month is added,
fixed or voided, the opening balance stays while any month is closed, only the president reopens
one, with a reason), SORF refunds split into per-item parts (`refund_items.cents`, approved and
bought items only; partial until covered or closed with a reason), payouts booked only for the
request as the treasurer saw it (`seenCents` + `seenVersion`), self-approvals flagged in the log,
per-account `opening_on` (nothing earlier goes in), unlinked receipt photos listed and deleted by the president, the last active president kept in the UPDATE itself, payment method and
note on entries, bulk dues (`dues/pay-many`), request fixes before payout (`reimb/edit`), the people list managed on the page
by the president (`people/*`, never without one active president), a
printable semester report, and a short how-to on every tab plus the bank
statement rule (statements kept outside the site). Receipts: JPEG/PNG/
WebP sniffed on the server, up to 2 MB (the page shrinks photos first), served
`private, no-store` only to president/treasurer, the uploader or the requester.
Entries carry `proof` ('receipt' or 'payment' — a transfer/bank capture). A semester carries on with
`book/create` + `carryFrom`: closing balances become the new openings, unpaid requests and unfinished SORF
items move (old rows marked carried, bought amounts kept), and the old book takes nothing on or after
`ends_on`. A receipt is deleted only while still unlinked, and a request or entry is filed only while its
receipt row exists (both in SQL), so the two can't cross. Drafts from photos (`drafts`, `draft/add|book|drop|edit`): receipt photos uploaded together make one draft
each; each draft is reviewed next to its photo and booked as a direct entry (once, only while pending) or dropped
with a reason; drafts never touch the balance. `draft/read` fills a draft's empty fields from its
photo with Workers AI (`AI` binding, `@cf/meta/llama-3.2-11b-vision-instruct`, licence accepted once by the president with `ai/agree`; `sources` marks fields read from the photo or
taken from the last pick, and the page keeps unsaved edits across reloads), at most
`FINANCE_AI_DAILY` (30) reads a UTC day (`ai_reads`) to stay inside the free allowance; without the binding it says so.
On localhost (`wrangler dev`) the binding would still reach the real Workers AI, so `workersAi` treats it as missing
there unless `FINANCE_AI_LOCAL` is `"1"` (the tests set it, with a stand-in AI). Never pass
`FINANCE_AI_LOCAL` to `wrangler dev` with wrangler.jsonc: that run would reach the real Workers AI.
**Club charges** (agenda 8-1, migration 0003): money the club itself collects (official
dinners and the like) — `charges` (title, due, `pay_note` shown to the people charged, an INCOME
category, optional event) → `charge_lines` (one per person: name, `player_id` and/or `member_ref`
(a kicks-members `M_…` id, checked against MEMBERS_DB when given), cents, waived). An even split
is `splitEven` ([src/lib/settle/split.js](src/lib/settle/split.js): extra cents 1 each to the
first lines, nobody 0). A line is paid by one live `direct` entry with `charge_line_id` (partial
unique index), booked by `charge/pay` / `pay-many` only at the amount the screen read (`seenCents`), never on a
cancelled charge; a group (`pay-many`, dues too) goes in whole or not at all: every INSERT checks the
whole list and that no other entry holds any of its client ids, voided ones included, and a resend is
taken as such only when the stored entry is the same booking; unpay and refunds name the payment
(`entryId` / `paymentId`); a member and their linked player are one person (`resolvePeople`), one line
each per charge or dues book; lists go to SQL as one JSON value (D1 binds at most 100 values); refunds are negative entries on the same line (`charge/refund`, never more than
paid); `charge/unpay` is the president's, refused while a refund stands; `entry/edit` and
`entry/void` never touch a charge's payment (a refund may be voided). Amounts change and lines
go only before any money (`line-amount`, `line-remove`). Cancelling a charge keeps what was paid;
the rest is no longer owed. `dues_members.member_ref` links a dues line to a member who isn't a
player (`dues/link`, one line per member per book). `pay_reports` are members' "송금했어요"
(written by My KICKS' 정산 tab): at most one open report per line, never money; the payment
that books the line closes it in the same batch (`closeReport`), `report/reject` turns it down
with a reason, and while one is open the line can't be waived, unlinked or its charge cancelled.
`GET members` (president/treasurer) lists this semester's active members for the pickers. Charges
stay in their book (no carry-over). Member-to-member settlements (staff paying for a meal) are
not here: they stay apart from the club ledger.
Tests: `node --test tests/finance-api.test.mjs tests/finance-charges.test.mjs`; screens:
`PLAYWRIGHT_MODULE=<playwright index.mjs> node tests/finance-charges.browser.mjs` (after `npm run build`).

### Members on the live site (launch step E)

The members, recruiting and recovery code below now runs on the live Worker too, but
**nobody can use it yet**: the three Access apps let no one in until their allow lists
are filled, and the live database `kicks-members` (`MEMBERS_DB`, migrations-members/
0001–0005, 0007, 0008) has no rows until the first president (step F). /join opens the
site's own forms (step H, 2026-12-18; `recruitment.json` `player_status` and
`returning_player_status`, `open` since 2027-01-01, when that switch was opened, the first one
still `upcoming`: words only, changed by hand when a switch is opened or closed); the Google
Forms are only a closed emergency backup.
The Player card's button is always the new players' (grey and not a link while `upcoming` or `closed`); the
returning player form is a small link under it, only while it is open ([src/lib/join-status.js](src/lib/join-status.js),
tests `tests/join-status.test.mjs`). The Manager card goes by its own `manager_status`
(`upcoming` or `open`, `open` since 2027-01-01: managers can apply all year), never by the players'.

- [worker/members.js](worker/members.js): `/api/members/*` and `/api/recruit/*`, in the
  same order and to the same handlers as the test Worker, with no stand-ins: real Access
  tokens per app (`STAFF_ACCESS_AUD` /api/members/admin, `RECRUIT_ACCESS_AUD`
  /admin/recruitment + /api/recruit/admin, `RECOVERY_ACCESS_AUD` /admin/recovery +
  /api/members/recovery; the league app still covers the rest of /admin), roles for
  `KICKS_CURRENT_SEASON`, real Siteverify for kicksuiuc.com or www (secret
  `TURNSTILE_SECRET`, none = nothing accepted), at most 10 sends a minute per address
  (`RECRUIT_SUBMIT_LIMIT`, Workers Rate Limiting, approximate and per Cloudflare
  location; refused = 429, which the form treats as "send again"; a failing limiter
  refuses the send with 503 instead of letting it through). The live build stops if
  the site key in wrangler.jsonc is missing or malformed. Every answer noindex, no
  framing. There is no web recovery on the live site: `/api/members/recovery/*`,
  `/api/recruit/admin/claim` and `/admin/recovery/` are 404 whatever is set (the bundle check
  keeps members-recovery.js out); see "First president and recovery".
- The live build makes the screens (`MEMBERS_LIVE_BUILD` in
  [src/lib/members/test-build.js](src/lib/members/test-build.js), defined by
  astro.config.mjs with the live Turnstile site key from wrangler.jsonc): the four forms
  at /apply-preview/<form>/, /admin/recruitment/ and /admin/recovery/, noindex, no
  analytics, not in the sitemap, `Disallow` in robots.txt. The local switches (made-up
  sign-in, recovery opening, preview states and the built-in preview fallback) exist
  only under `astro dev`.
- Tests: `node --test tests/members-live.test.mjs tests/worker.test.mjs
  tests/application-isolation.test.mjs`; `npm run build && node d1/worker_bundle_check.mjs`
  (the members APIs are in the bundle, no local stand-in or tool is).

### Members and permissions

The base for recruitment and staff accounts. Own database `kicks-members`
(`migrations-members/`, binding `MEMBERS_DB`), not connected to the league or finance
sign-in:
`members` (one permanent `member_id`), `member_emails` (sign-in addresses, one
live owner each), `member_terms` (active / inactive per semester), `role_grants`
(H, V, MD, TR, TD, PR, CL, MM per semester), `assignments` (evaluator, contact,
intake, withdrawal — for a track, one application or `*`), `audit_log` (ids and
action codes only), `write_claims` (every write_id ever used) and `deletion_ledger`
(approved removals, one row per person, no personal details, exported with
`LEDGER_EXPORT_SQL` and applied again after a restore with `reapplyLedger`, which
keeps the original `done_at`/`done_by` and records the reapply in the audit log).

- [src/lib/members/authz.js](src/lib/members/authz.js): `authorize` decides one
  action from the rows on every request — member, active this semester, a known
  action, then a role or a matching assignment. Unknown actions and failed lookups
  are refused. `canChangeRole`: the president any role (their own too), the vice
  president PR/CL/MM for others only.
- [src/lib/members/audit.js](src/lib/members/audit.js): `readAudit` — the president
  gets every row, the vice president only manager role and task changes (filtered
  in the query).
- [src/lib/members/writes.js](src/lib/members/writes.js): one batch per change,
  same write_id rule as the league writes (no change = no audit row); each batch
  claims its write_id first, so a reused id fails the whole batch, and
  `writeOutcome` says applied / no_change / not_run. A semester never loses its
  last usable president (H grant, active, not purged, a live address): revoke,
  inactive, removing the last address and purge do nothing then. `removeEmail` and
  `purgeMember` take the current semester from the server, so an old semester's
  grants never block clean-up. This is the database side only; Access is separate.
- After restoring an older copy: [src/lib/members/restore.js](src/lib/members/restore.js)
  and [d1/members_restore.mjs](d1/members_restore.mjs) apply the three kept lists again —
  `deletion_ledger` (members), `record_deletions` (evaluation/contact records) and
  `application_deletions` (whole applications), always in that order, so nothing removed
  comes back (records before applications: a record_deletions row goes back only while its
  application is there; `check` fails on `recordLedgerMissing` when that row is missing for an
  application later deleted as a whole). ids, times and codes only; a list with anything else is refused before
  anything runs. The tool never runs wrangler and never writes inside the repo: `export`
  (lists from a `wrangler d1 export` .sql or a .sqlite, taken before restoring), `sql` (one
  SQL file per entry, `--by` the president's member id), `rehearse` (runs the files twice on
  a copy in memory and checks), `check` (after the live run). The president runs the files
  with wrangler themself. D1 does not document a whole file as one transaction, so every
  step of every file can be repeated on its own: if one stops partway, run `sql` again into
  a new folder (fresh write ids) and run every new file; the audit row a stopped file missed
  is then written once, under the write id that file left. The last file also marks the copy (`restore.done`): links made by
  name alone (`auto`) are taken back and nobody in the copy gets one again, since the president may have undone one after the copy was
  made; the president links those people on the 회원 tab. Until that file has run, register no staff, keep the 회원 tab closed and `MEMBER_JOIN` off (a join link cancelled after the copy was made would still work). Member files use their own
  repeat-safe steps (`memberStatements`), not `reapplyEntry`. A reapply never skips an
  approved removal, even of the copy's last president: `check --season SP27` prints the
  semester's usable presidents (`usableH`; 0 = recovery's grant_h). A .sql export is run
  under SQLite's authorizer (no ATTACH, DETACH, load_extension, other PRAGMAs) after a text
  scan that also refuses VACUUM; paths and database errors are never printed.
  `verify_restore.py` checks the members tables and all 35 triggers.
  Tests: `node --test tests/members-restore.test.mjs`.
- Local test D1 only: [wrangler.members-test.jsonc](wrangler.members-test.jsonc)
  (placeholder id, `MEMBERS_DB` only), checked by `d1/local_guard.mjs`
  (`MEMBERS_TARGET`). Tests: `node --test tests/members-authz.test.mjs` (made-up
  people only).

### Ordinary members joining (My KICKS, steps 1–4)

Own Google account → name → waiting → the president approves; before approval there is no
member, link or session. **On since 2027-01-01** (operator's decision): `MEMBER_JOIN` in
wrangler.jsonc, only `"on"` opens it. To close it, write `"off"` and deploy (`keep_vars` would
keep a removed value): /my/ then reads "현재 준비 중입니다" and every /api/my/* route and
`/api/auth/join` answer 404; nobody's membership or link is lost, a waiting request stays (until its
day 30, as ever), and the 회원 tab and the staff sign-in keep working. My KICKS is in the menu (Header.astro).
A third value, `"preview"`, shuts it for everyone except this semester's president and vice
president (`PREVIEW_ROLES`, `previewMember` in login.js), who, signed in at /staff/ or /my/, see
/my/ as a member would. Anyone else gets exactly the answers of `"off"` (404, before anything else
is looked at), reads the same words, and can't ask to join. In both, those words come with a small
운영진 로그인 link, `/auth/login?next=/my/`: under `"preview"` that is the staff sign-in, by the
staff rules alone (`finishMember` without `join`), that comes back to /my/. Whoever it refuses gets
no session, no ticket and no reason.

- The person's page: [/my/](src/pages/my.astro) (one address for the QR and the link; noindex,
  no analytics; in the menu since 2026-12-24, not in the sitemap). Every state is in the HTML, hidden; `GET /api/auth/join` names the
  one to show: signed_out, name, pending, season_pending, member (404 = switched off = "coming
  soon"). In another app's browser (KakaoTalk, Instagram …), where Google refuses to sign
  anyone in, it offers to open Safari or Chrome instead.
- Server: [functions/api/auth.js](functions/api/auth.js). `/auth/login?next=/my/` is the same
  Google sign-in; its state ends in `.my`, so even without its cookie a failed one returns to
  `/my/?e=<code>`, never the staff error page. `/auth/callback` tries the staff rules first
  (`openSession`), then `startJoin`: no session, only the cookie `__Host-kicks-join` (the name
  form's ticket, or `pending` / `season_pending`), and the session that browser had ends.
  `POST /api/auth/join {name, form}` (same origin, `X-Kicks-Auth: 1`) makes the request; `form`
  is the id of the ticket the name form was drawn for, so a name typed before another sign-in
  in that browser is refused (`changed`), never filed under the other account. Someone unknown
  gets the same answers whoever is registered. A failure after Google's answer, a staff sign-in
  and a sign-out all clear what the last person left in the browser.
- A member's own record: `GET /api/my/record` ([functions/api/my.js](functions/api/my.js)), behind the
  same switch. The session's member → their live player link → that player's leagues from the
  generated player_profiles.json (what the site shows) and their own line in this semester's dues
  (paid / unpaid / waived / none / checking when there are two lines). Any parameter = 400; never an
  internal id, a note or another line.
  Tests: `node --test tests/members-record.test.mjs`.
- **The member's screens** on /my/ ([src/lib/my-app.ts](src/lib/my-app.ts), drawn as text only, no
  innerHTML): 홈 (next match, what to answer, coming dates, benefits), 경기 날 (the member's team and
  matches, 참석 / 불참, who on each team has answered: names of this semester's active, still-linked
  members only), 내 시즌 (this semester's league: team, place, attendance, goals, assists, week by
  week; "리그 기록 없음" without a player link) and 혜택 (/benefits/, its usual look, the card filled
  from the session: `GET /api/my/perks`, `POST /api/my/perk` logs a coupon under the player id, or
  the member id for someone who isn't a player, without the member code). 정산 (agenda 8-1, [src/lib/my-settle.js](src/lib/my-settle.js)):
  `GET /api/my/settle` — this semester's dues line and club charge lines that are the member's (a line's
  `member_ref`, else their linked player; two dues lines = "확인 중", nothing to report), from FINANCE_DB
  (unreadable = said so, the rest still shows), and their shares of staff settlements with whom to pay;
  `POST /api/my/settle/report` (송금했어요, two taps, at the amount on screen; ownership, owed, not waived,
  live and no open report all checked in the INSERT; the player link is read again once the body is in,
  and a club report is taken back if the link or the member's place changed meanwhile, as the two
  databases are never joined; a report whose check can't run is taken back at once (503: a new tap
  reports again), and the same request sent again settles one whose take-back failed too, also once the
  member has left; a request id stands for one line at one amount) and `POST /api/my/settle/withdraw`
  (their own open one, this semester's book only). A turned-down report shows its reason until the next
  one; someone else's open report on a line that is the member's now reads as waiting, with nothing of
  theirs. Where to send money shows only while something is owed; every open share shows, settled ones
  the latest `CLOSED_SHOWN`. The screen's buttons wait while a request is on its way, and an answer whose
  refresh fails shows no old buttons. /api/my/record's 회비 follows the same ownership rule. The home
  screen's 할 일 counts what is still owed and not reported. Tests:
  `node --test tests/my-settle.test.mjs`; `PLAYWRIGHT_MODULE=<playwright index.mjs> node tests/my-settle.browser.mjs`. `GET /api/my/match` / `POST /api/my/rsvp`: the next league week of this semester
  from schedule.json; answering only that week, only for someone drawn into the league, until
  `RSVP_CLOSE` in functions/api/my.js (two days before the match day, 23:59 Chicago, that minute included; change it
  there). **An answer is a plan, never attendance**: table `rsvp` (migrations-members/0011_rsvp.sql,
  one row per member and league week, deleted with a purge and again by the restore tool), never
  read by the league records. Try it: `node d1/recruit_dev.mjs`, then sign in as m2@example.test
  (a player), m1 (a captain), m3 (another team, with a made-up original) or m4 (no player) on `http://127.0.0.1:8798/my/` — a made-up SP27
  league (`localMyData` in d1/local_members.mjs). Browser test:
  `PLAYWRIGHT_MODULE=<playwright index.mjs> node tests/members-my.browser.mjs` (wipes its state).
- **One person's answers only**: `GET /api/auth/join` (member) and every /api/my/* answer the page draws carry `key`
  (`screenKey` in login.js: stands for the member, never their id). Another key than the one on screen empties the
  screens before anything new shows; answers with different keys are never drawn together (asked again once), and an
  attendance answer or a character is refused (409 `changed`) with another member's key. A sign-out or sign-in in another tab
  (BroadcastChannel `kicks-staff`) hides the page until it has asked again; /my/ opened in another tab (perhaps by
  someone who just signed in there) makes a member's /my/ and an open staff page ask who this is now, once.
- **내 캐릭터 만들기** (`/my/#character`, opened from the greeting on 홈): a member picks the parts — face, skin, hair and its colour, eyes,
  eyebrows, mouth, glasses — of a pixel character, and what it wears: socks, boots, earrings, a number 0–99 (belly and shorts of a uniform).
  **Nobody picks a uniform: it is the team's** (operator's decision, 2026-12-30), for the original too. Only
  the codes and the number are kept (`member_characters`, [migrations-members/0020_member_characters.sql](migrations-members/0020_member_characters.sql) and
  [0022](migrations-members/0022_character_outfit.sql), [0023](migrations-members/0023_character_mouth_hair.sql), one row per member), never a picture; no player link needed to make one. **Once saved it is
  public** (operator's decision, 2026-12-26): in the circle on /players/ and full-length on /players/<id>/, for a member linked to a league
  player, always, with no setting to hide it (deleting it takes it off); the save screen and /privacy/ say so. Since 2026-12-31 in the Hall of Fame too (below). Nowhere else: link cards, team pages and
  staff screens keep the initials. The pages stay static; the Worker serves them (`/players/*` and `/hall-of-fame/` in `run_worker_first`) and
  [functions/players.js](functions/players.js) (`readShown`; read on every visit, not behind `MEMBER_JOIN`) writes a `data-look` next to the
  `data-character="<id in /players/<id>/>"` of everyone with one: the codes and number to draw it with (the uniform is in the built page, below), and nothing else about anyone
  (no member or league id, name, address or time). So the page knows before its first paint: that place is empty and already as big as
  the drawing, never the initials or an older picture first, and nothing moves when the browser has drawn it
  ([src/lib/character/on-page.ts](src/lib/character/on-page.ts)). A save shows on the next load without a build. The initials (`.k-stand-in`, shell.css)
  show when they can't be read (the page goes out as built, also after 2 seconds), a picture doesn't load, nothing is drawn within 10 seconds, or
  scripts don't run, in the same place and size. Under `astro dev` alone nobody has one. Being active this semester isn't asked there. Rules [src/lib/my-character.js](src/lib/my-character.js): `GET /api/my/character`, `POST …/save` and
  `…/remove`; the last save wins; a write carries the `key` of the screen it was made on, so a look
  made before someone else signed in there is refused (409 `changed`), and a save checks inside its SQL that the member is active this semester (and, under `preview`,
  still president or vice president). Deleting removes the row; so does a purge (trigger, and `memberStatements` after a restore).
  **The captain's armband** is only for the captain of a team now (`isCaptain` in functions/api/my.js: the member's linked player, in the newest league that has
  players, by team-info.json's `captain`) and for a member with an original: only they get its tab, anyone else's save with it on is refused inside the SQL, and once
  someone is captain no more it is off in what they read. On /players/<id>/ it is drawn only in the leagues they were a captain in (the C's rule; `data-band="off"` in the
  built page elsewhere), the original's too; what was saved stays, and My KICKS shows it as saved.
  **A hand-drawn original** (`member_originals`, [migrations-members/0021_member_originals.sql](migrations-members/0021_member_originals.sql)): one member has one besides the parts. Rows are put in by hand with SQL (never in this repo who);
  the site can only change one, so nobody else sees the choice or can save it. That member switches between 원본 and 조합형, each with its own clothes; the one saved last is shown,
  the other stays, and deleting the parts shows the original again.
  **The manager** (`member_managers`, [migrations-members/0026_member_managers.sql](migrations-members/0026_member_managers.sql) and [0027](migrations-members/0027_manager_options.sql); [src/lib/character/manager.js](src/lib/character/manager.js),
  tests in the same files as the rest): one more character beside the player's, the club's own design (operator, 2027-01-02) with its own body, faces (3), hair (12), eyes (6), eyebrows (5),
  mouths (4), glasses (4), headbands (8) or a hairpin (2) in the same place, earrings (4), something carried (staff pass, board, camera, bottle), each of these or none, and the MANAGER shirt in four colours; the player's six skin tones, 8 hair
  colours, 4 eye colours and 4 steps of blush; no team uniform, number or armband. Offered to anyone with a role this semester (`role_grants`, asked inside the save too); whoever
  has one keeps it and may change it after that. The switch is 선수 | 매니저 (원본 | 조합형 | 매니저 with an original); someone on the staff who isn't a player and has saved nothing starts on 매니저. Whichever was saved last is the one shown (`shown`), in My KICKS and on
  /players/ and /players/<id>/ for someone linked to a player; the others stay as they are. **The Hall of Fame has none**: its poses are drawn on the player's body (`managers` in `readShown`).
  **The managers' row on /players/** (operator, 2027-01-01; from SP27 on, below the teams, in no count of players): whoever holds a PR, Club or Match role of that semester and is active in it, by role then name, two roles on one card;
  the character they saved last in the circle, else initials, large when pressed; no player link needed. The built page has only an empty hidden row (`data-managers`); the Worker writes `data-people` into it on every visit
  (`readManagers` in my-character.js: name, role, codes, uniform; never an id), so the 운영진 tab decides and nothing needs a build; unreadable = the row stays away. The privacy page says so, and My KICKS tells a manager (`listed`) that a save shows at once.
  FA26 has no roles in the database: its managers are only those in the hand-edited [past-managers.json](src/data/past-managers.json) (`board` = their `member_id` in board.json, which has the name, and the role they had), whom the president asks for one by one.
  Their character is that of the one manager account with exactly that name; taking the line out takes them off.
  A season without squads yet can be picked there for its managers; the page still opens on `currentLeague`.
  Its pictures are `mgr-…` on the same sheet, in the drawing's own colours, which a row from before 0027 keeps; any other colour is put on when drawn ([manager-paint.js](src/lib/character/manager-paint.js): skin everywhere at once, never the uniform). What is carried has its own arm, and a body without that arm (`managerLayers`). A headband is moved to sit on each hair (`SEAT`), and a bun, a ponytail or a tall headband gets a wider frame (`managerBox`), so nothing is cut off.
  **What a team wears** is in the hand-edited [src/data/team-kits.json](src/data/team-kits.json): `kits` (league → team_id → a code of `KITS`; a team not there wears white, and
  `d1/new_league.py` says so) and `vest_numbers`. The same file decides the **small uniform before a team's name**
  (`TeamMark.astro`, drawn in My KICKS too; rule `teamMark` in [src/lib/team-mark.js](src/lib/team-mark.js), colours from `KITS`; tests `tests/team-mark.test.mjs`;
  operator's choice, 2027-01-01): a team with a uniform gets it in place of the coloured square, and its uniform's colour as its one colour everywhere on the site (`getTeamColor`:
  the white team navy, since white doesn't show on the page), whatever colour its league record has. FA26 (vests) keeps its squares and colours. The admin page, the link
  cards and the report slides still use the league record's colour. SP27 has three uniforms (white, blue, burgundy: final); FA26 had none, so its teams wear the vest they played in, over a black
  short-sleeved shirt, with one number 1–14 per player drawn once at random (a few changed on request) and kept, no two alike in a team; the number a member picks is only for uniforms. `wornIn` in
  [src/lib/character/team-kit.js](src/lib/character/team-kit.js) is the one rule: on /players/ the team of the league shown and on /players/<id>/ their team in the league on screen (a figure per league), both built into the page
  (`data-kit`, `data-vest`), in My KICKS the last team (`uniformNow` in functions/api/my.js); never had a team, or not a player: white. It is never stored, so new rosters change everyone by themselves.
  The columns `kit` keep what was picked before; they are read only for socks saved as "match" then, which keep the colours they had (`toWorn`).
  **Every colour of what is worn is changed only in `KITS` and `WEAR`** ([src/lib/character/outfit.js](src/lib/character/outfit.js); two colours per piece: cloth, and stripes / letters / collar / cuffs;
  no brand marks on the boots). The shoulder stripes stop at the end of the shoulder, and the Korean flag is on the right sleeve only. Uniform, socks and boots are coloured when drawn, from layers without a colour of their own, the same ones for the parts and the
  original; the number is blocks drawn in code (`numberBlocks`).
  The parts, their codes, order and both names: [src/lib/character/parts.js](src/lib/character/parts.js) — a code never changes meaning, and one taken off the list falls back to the
  first look's. Three characters to start from (`STARTS`: A is the first look) are offered until one is saved; none has a part taken from the original. The six skin tones and the hair colours are
  recoloured in the browser ([src/lib/character/skin.js](src/lib/character/skin.js), [hair.js](src/lib/character/hair.js); black hair is the drawing's own), drawing in `draw.ts`, the screen in `maker.ts` + `src/styles/character.css`
  (loaded only when opened). Pictures: `src/assets/character/*.webp` + `src/lib/character/pack.json`, made from the confirmed PNG parts by
  `node scripts/make_character_parts.mjs <parts folder> <clothes folder>` (a later folder's file wins; only the parts given are made again, the others stay; lossless; never edit by hand).
  **In the Hall of Fame** ([src/lib/character/pose.ts](src/lib/character/pose.ts); operator's decision, 2026-12-31): a champions' captain sits on the bench with the cup, and an award's winner
  holds its trophy, in the clothes of their team in that league (a season's award: the last league they played in that season); someone's first award on the page in both hands, the next with a thumb up, then with a V. No
  new pose without the operator's go. Head and clothes are the ones drawn anywhere else, moved; arms, hands, knees, bench and cup are `pose-…` pictures, skin-toned like the rest. The
  trophies ([src/lib/character/trophies.js](src/lib/character/trophies.js), one per personal award but the Participation Award; also `Trophy.astro`, by itself) are dots in code and the season or league is written on them when drawn, so a new season needs no picture.
  Nobody with a character: the cup icon, or the trophy by itself, as built. Tests: `node --test tests/trophies.test.mjs`; the page's in `tests/pages-smoke.browser.mjs`.
  Tests: `node --test tests/members-record.test.mjs`; `PLAYWRIGHT_MODULE=<playwright index.mjs> node tests/my-character.browser.mjs` (wipes its state).
- Own rate limit `JOIN_LIMIT` (150 a minute per address, about 3 a person): a meeting may share
  one Wi-Fi address. The staff's `LOGIN_LIMIT` isn't touched by it.
- Try it: `node d1/recruit_dev.mjs`, then `http://127.0.0.1:8798/my/` (a made-up Google account
  list instead of Google). Tests: `node --test tests/members-signup.test.mjs`;
  `PLAYWRIGHT_MODULE=<playwright index.mjs> node tests/members-signup.browser.mjs` (wipes its state).

- Screen: the 회원 tab ([src/components/admin/MembersTab.astro](src/components/admin/MembersTab.astro))
  of /admin/recruitment/, H only, over `/api/members/admin/members`, `join/approve`,
  `join/approve-list`, `join/reject`, `join/rename`, `member/rename`, `player/link`, `player/unlink`, `sign-out`, `terms`
  (functions/api/members-admin.js). Players are read from `LEAGUE_DB` on every call (none =
  503, so the test site, which has no league database, can't show it). 승인 대기: filter by day
  and time (Chicago), only exact-name matches ticked beforehand, approved in parts of `BULK_MAX`; a
  flagged request is settled on its own. 회원: link / unlink, and `setTerms`, activity for this or
  the next semester, several at once, never for someone with a role or task that semester.
- **이름 저장** (`renameRequest`, `renameMember` in join.js, H only, the president's own name included): corrects a
  waiting request's name or a member's, by `cleanName`, only while it still is the name the screen showed (`from`, else
  409 `stale`); one ids-only audit row (`join.rename`, `member.rename`), neither name in it. Without a player link the
  name is looked at again at once by the rules below; a link already made, the player's name and the league records stay,
  and so do names already written into the books (dues and charge lines). An approval and a
  link by hand carry the `name` the screen showed, checked again in the batch, so neither goes by a name corrected since;
  a list approved together also stops at a name some member has by then.
- 로그인 끊기 (both tabs, two taps; `sign-out` → `endSignIns` in join.js): ends all of one
  person's Google sessions at once, the president's own included; roles, address and Google link
  stay, one `login.end` audit row. A phone still signed in to that Google account can sign in again.
- The 운영진 tab lists only people who ever held a role, task or lead (`staff` in `readStaff`);
  an ordinary member gets a first role from "일반 회원에게 역할 주기" there.
- **Linked by name, nobody pressing** (`autoLinkPlayers` in join.js; staff included): a member whose name is
  exactly one player's (current, `cleanName` on both sides) is linked, whichever was entered first. Runs after a staff
  registration (its answer carries `player`; the league database being away never fails the registration), when the
  회원 tab opens, and every hour (`scheduled` in worker/index.js, `triggers.crons` in wrangler.jsonc, minute 7 UTC).
  Only for people a president let in: a request is still approved first. `nameMatches` is the one rule, also what the tab
  shows: with any doubt nothing is linked and the row says 선수 연결 확인 필요 and why (filter in 보기) — several players or
  a left one by that name, that player already someone's, another member or a waiting request with the name, a player whose name
  was ever corrected on /admin/ (V and MD may do that; who a member is stays the president's call), a link of either side
  ever taken back, approved without the player that was offered (`noLink`, audit `player.decline`), a member from a backup put
  back (audit `restore.done`), or only nearly the name (`similar`: brackets, spaces, case, word order). `listRequests` flags the
  same doubts, so they aren't ticked beforehand. Nobody by that name = no link, no flag (a manager who doesn't play).
  Written as `auto` (`linked_by`, and the audit row's actor); one batch that writes nothing if any audit row is newer
  than its look, a request with the name came in, or recovery is needed.
- Try it: `node d1/recruit_dev.mjs` adds made-up players, members and requests
  ([d1/local_members.mjs](d1/local_members.mjs)). Browser test:
  `PLAYWRIGHT_MODULE=<playwright index.mjs> node tests/members-tab.browser.mjs` (wipes its state).
- Tables [migrations-members/0010_member_players.sql](migrations-members/0010_member_players.sql):
  `member_players` (a member's league player, kept across semesters, one live link each way, old
  ones kept as history), `join_tickets` (30 minutes between the first sign-in and the name form,
  hash only, used once), `join_requests` (one per Google account: name, address, Google id;
  deleted when approved or refused, and from day 30 on by the next request or list).
- Rules [src/lib/members/join.js](src/lib/members/join.js): `startJoin` / `submitJoin` (what the person
  is told never depends on the name or on who is registered), `listRequests` (time, the player whose
  name is exactly the same, flags to look at), `approveRequest`, `approveRequests` (at most `BULK_MAX` a
  call, one batch each, only unflagged ones or a name that is nobody's yet, linked to a player
  later), `rejectRequest`, `linkPlayer`, `unlinkPlayer` (by `link_id`, the link the screen showed). President only (`members.join.manage`),
  checked again inside each batch. A request makes a new member or gives an account to one with
  no role, task, lead or live address: never staff, nor the recovery operator. The staff sign-in must be tried first for an
  address on the staff list, or the request waits as `address_taken`. Audit rows never carry a
  player id.
- A purge deletes the player links (history too) and anything waiting under that account or address:
  a trigger, and again in `memberStatements` after a restore. The last restore file clears every
  waiting request, ticket and unused join link of the copy (one may have been refused or used since; people ask again), and
  `check`, run right after, fails while any is left. A copy from before the newest migration needs the migrations applied before the lists. What members changed on their own since the copy (an answer, a character saved or deleted), and a name corrected since, comes back as the copy has it.
- Tests: `node --test tests/members-join.test.mjs`.
- **One-time join links for accepted players** ([src/lib/members/invite.js](src/lib/members/invite.js), table `join_invites` in
  [0025](migrations-members/0025_join_invites.sql); operator's decision, 2027-01-01): a player whose application the president
  accepts gets no name form and no second approval. 합격 on the 선수 track in 모집 관리 makes a link at once (already accepted
  ones have "가입 링크 만들기"); the president sends it, and whoever signs in with Google through it (any Gmail) is a member
  this semester, under the application's name (latest correction; English without a Korean one), then linked to their player by the
  rule above. President only, players only (a manager is registered by hand, with a role), this semester only, and only
  while `MEMBER_JOIN` is `"on"` (making one too; taking one back always works). Routes: `GET invite`, `POST invite/create`, `invite/cancel` (recruit-admin.js, `seen` = the link on
  screen, else 409 `stale`); `POST /api/auth/invite {token}` (auth.js, `JOIN_LIMIT`), whose attempt cookie carries the link to the callback.
  - The address is `/my/#join=<token>`: what is behind the # reaches no server, log or link preview. Only its SHA-256 is stored; it is
    shown once, when made, and only until that application is closed. Audit rows: `join.invite.create`, `join.invite.cancel` (the application), `join.invite.use` (the member; actor =
    the president who made it), ids only.
  - Worth something only when used (`LIVE`): unused, under `INVITE_DAYS` (30), this semester, no decision but 합격 since, not withdrawn or a
    duplicate, its maker still a usable president, no recovery. Opening it or pressing its button uses nothing up; the one batch
    that makes the member does. A new link ends the one before; deleting the application deletes it; a restore drops every unused one.
  - It never touches an existing member: an account the club knows just signs in and the link stays unused; a member with that
    name or address = nobody is made and the page says to ask the staff (`invite_blocked`). A join request waiting under that
    Google account goes. `look_first`: a new player's form with a name some league player already had is never linked by
    name alone (선수 연결 확인 필요); decided when the link is made, again at its use if the application was corrected since.
  - The page says before the button that the Google account and the application's name are used to register, and names nobody.
    Inside KakaoTalk or Instagram the link goes along to Safari or Chrome, or is copied; people without a link ask as before.
  - Tests: `node --test tests/members-invite.test.mjs`; on the pages, in `tests/recruit-selection.browser.mjs`.

### Staff sign-in with Google (own sign-in, step 1)

The club's own staff sign-in, which replaced Cloudflare Access. **On since
2026-12-18 on the live site, and the only sign-in the live Worker accepts**: wrangler.jsonc
sets the Access team and audiences to empty (not missing: `keep_vars` would keep the old
values on the live Worker), so every API refuses Access tokens (`accessEmail` gives
null), wherever the sections here still describe the Access sign-in. The Access apps in front were
removed on 2026-12-18 too (settings kept outside the repo), so the pages under /admin open
for anyone as empty shells and every API answers 401 without a session. Off (404)
unless `GOOGLE_CLIENT_ID` (var), `GOOGLE_CLIENT_SECRET` (Worker secret, never in the repo)
and `MEMBERS_DB` are set, and only on kicksuiuc.com / www. The Google Cloud project for it
is its own, apart from the receipt e-mail's.

- [functions/api/auth.js](functions/api/auth.js) over [src/lib/members/login.js](src/lib/members/login.js):
  `GET /auth/login?next=` (Google's page; `next` only /staff… or /admin…), `GET
  /auth/callback`, `POST /auth/logout` (same origin + `X-Kicks-Auth: 1`), `GET
  /api/auth/me`. Code flow with PKCE S256, state and nonce in a 10-minute `__Host-` cookie;
  the ID token checked with `jose` (Google's keys, issuer, audience, RS256, ≤ 10 minutes old),
  then nonce, `azp`, `email_verified`. Login and callback: `LOGIN_LIMIT` (20 a minute per
  address; no binding or a failing one = 503).
- Linking ([migrations-members/0009_login.sql](migrations-members/0009_login.sql)): the first
  sign-in links Google's account id (`sub`) to the live `member_emails` row with that
  address, only where Google vouches for the address today (Gmail, or a Workspace account
  of the address's own domain, `hd`) and the member is active this semester; later sign-ins
  go by `sub`. One ids-only audit row per link (`login.link` / `login.relink`), none per
  sign-in. No address, name or Google token is stored.
- Sessions: `__Host-kicks-session` (HttpOnly, Secure, SameSite=Lax); it ends 30 days after
  the last visit, staff and members alike: `readSession` moves `expires_at` on, at most once a
  day and never past 180 days from the sign-in itself (`SESSION_MAX_DAYS`: then everyone signs
  in again), and never resends the cookie (kept 400 days; only the row decides). Only its
  SHA-256 is stored. It counts while the link's address row is live and the member isn't
  purged; removing the address ends its sessions (trigger), a purge deletes link and
  sessions (trigger), a moved link ends the old ones. Roles are read on every request for
  `KICKS_CURRENT_SEASON` (`memberCan`, `loadActorById` in authz.js).
- Step 2: `/api/members/admin/*` and `/api/recruit/admin/*` take a Google session first
  (`staffSignIn` in login.js: the staff address the session came through, and the member loaded by it must be the session's own; a failed session lookup is 503, never a fallback), then an
  Access token, which counts only where an audience is set (not on the live site). `/whoami`
  and the recovery path read Access only, so `/whoami` answers signed out there.
- Finance (`/api/finance/*`) takes the session too: rights then come from the members rows
  of the current semester, not from `people` — H = president, V or TR = treasurer (whole
  ledger), anyone else 403 (only 회장·부회장·재무장 use it, so no staff reimbursement
  requests through a session). The session's address is the books' `by`; all the member's addresses count as them (self-approval). `entry/void`, `dues/unpay`, `reimb/unpay` are
  the president's alone, for Access sign-ins too.
- League records (`/api/league/*`) take the session too: H (회장) or MD (경기운영팀장) =
  owner (enter, fix, 확정), MM (Match 매니저) or V (부회장) = manager (enter, fix an open week;
  since 2026-12-20 the four of them enter together), V also `canCorrect` (fixes confirmed
  weeks and players' names); 확정 stays H/MD; anyone else 401;
  `accounts` is not read for session users; the session's address is change_log's `by`
  (a disabled `accounts` row is added for it inside its first write batch, as change_log needs one).
- Screens: /staff/ shows a 구글 계정으로 로그인 / 로그아웃 box, and the league, finance and
  recruiting pages add a 구글 계정으로 로그인 link under their sign-in message — only on
  kicksuiuc.com / www and only while /api/auth/me answers (hidden while the sign-in is off).
  League and finance share it ([src/lib/staff-signin.js](src/lib/staff-signin.js)); the recruiting page keeps an
  inline copy (its scripts stay inline). The league page's tabs are `data-adm-tab` / `data-adm-pane`,
  so they never meet the recruiting page's `data-tab` / `data-pane` if the screens share a page.
- Tests: `node --test tests/members-login.test.mjs` (Google is a stand-in; tokens are signed
  with a made-up key and checked by the real `jose` code).

### First president and recovery

How the members database gets its first president, and what happens if no usable
president is left. **On the live site this is SQL the president runs with wrangler**:
[d1/members_runbook.mjs](d1/members_runbook.mjs) (Korean steps: [docs/members-runbook.md](docs/members-runbook.md);
tests `node --test tests/members-runbook.test.mjs`) — `check --season X` (one read-only
SELECT: H ever granted, set up, usable presidents, recovery flag; run it before switching
`KICKS_CURRENT_SEASON`), `first-president` (once: refused inside the SQL if an H was ever
granted, the database is set up or the address is taken; also writes `recovery_state`) and
`grant-h` (an existing member with a live address; made active for the semester when
they have no row for it, an inactive row stops it; also fills in missing audit rows of the
tool's own writes and `recovery_state`, so it finishes a stopped first-president file) and
`clear-flag --current-season` (clears needs_recovery_since only while that semester has a
usable president). Files only outside the repo, never overwritten;
every statement guarded on its own, audit actor `setup`, ids only. The web recovery below
(page, API, claim) is kept for the local site only; the test site dropped it with its
Access apps (2026-12-18).

- Tables [migrations-members/0007_recovery.sql](migrations-members/0007_recovery.sql)
  (0001–0005 unchanged; 0006 is kept for the receipt e-mail): `recovery_state` (one row:
  set up when, the one recovery operator, `needs_recovery_since`), `recovery_operations`
  + `recovery_evidence` + `recovery_op_steps` (kept for good: kind, operator, target,
  reason code, evidence codes, presidents left, no address or free text),
  `recovery_claims` (SHA-256 of a new address its owner signed in with, used once),
  `recovery_signins` (a usable president signed in while recovery was needed, with the id
  of the address row used: it counts only while that row is live).
- Rules [src/lib/members/recovery.js](src/lib/members/recovery.js), API
  [functions/api/members-recovery.js](functions/api/members-recovery.js)
  (`/api/members/recovery/state`, `op`): **closed unless opened** — it answers like a
  missing path unless `MEMBERS_RECOVERY_UNTIL` is a time ahead and at most 24 hours
  ahead. Sign-in is its own Access app (`RECOVERY_ACCESS_AUD`, refused if missing or the
  same as the staff or recruiting app's); no role in authz.js opens it, the vice
  president included. `bootstrap` runs once: the signed-in person
  becomes this semester's president and the operator, refused once set up or where an H
  was ever granted; any later "no president" goes through recovery. After that only the
  operator, at that exact live address, gets anything, and never on their own member
  (their own H goes only through an ordinary staff operation): `grant_h` (an existing active member, nothing else changes), `revoke_h` (keeps the
  last usable president), `lockout` (may take the last one: then recovery is needed),
  `email` (same person, new address: the owner first presses 복구용 새 이메일 확인 on the
  recruiting page while signed in with it, valid 30 minutes by the database clock; two different kinds of
  evidence; old addresses removed, member id, roles and history kept, never restores a
  revoked role), `resume` (only after a usable president pressed 로그인 확인 보내기 on the
  recruiting page after the lockout). Reasons: unreachable, lost_email, compromised,
  no_successor; evidence: in_person, video_call, club_channel, staff_confirm (one, two
  for e-mail). Every operation is one batch with guards re-checked inside it, an
  operation id (same request = same answer) and ids-only audit rows.
- While recovery is needed, `/api/members/admin/*` (except `signin-check` and `login`, a fixed
  text note answered before any check that only makes Access sign a president in to the staff
  app; the recruiting page links to it when that sign-in is missing or expired) and
  `/api/recruit/admin/*` answer 503 `recovery_needed` for everyone, and a staff operation
  already under way is stopped inside its batch; public pages, league and finance are
  untouched. Two recruiting paths stay: `claim` (part of recovery, only while the path is
  open) and `whoami` (reads nothing, shows the caller's own address). A recruiting write
  already past its check when a lockout lands is not stopped inside its batch.
- Page [src/pages/admin/recovery/[...page].astro](src/pages/admin/recovery/[...page].astro):
  built for the live and test sites without the local switches, Korean, for a phone, every action on a second tap. `node
  d1/recruit_dev.mjs` adds `OP` as the operator (the made-up staff are put in directly,
  so the database is marked as set up); the page's test switch sets the cookie
  `kicks-local-recovery-until`, which only the local Worker reads.
- Tests: `node --test tests/members-recovery.test.mjs`; `PLAYWRIGHT_MODULE=<playwright
  index.mjs> node tests/members-recovery.browser.mjs` (wipes its state); two first
  registrations at once in `node d1/recruit_concurrency_test.mjs`. Not checked: real
  Access, the live D1, session revocation.

### Members test environment

A test environment at `members-test.kicksuiuc.com`: the test D1, a Turnstile widget and
the test Worker, all on that host only, made-up data only. Its Cloudflare Access apps were
removed on 2026-12-18 (settings recorded outside the repo): staff sign in with Google only
(the test Worker's own client secret and LOGIN_LIMIT), and there is no web recovery, as on
the live site. Nothing here
changes the live site — Workers Builds deploys only wrangler.jsonc.

- [wrangler.members-test-remote.jsonc](wrangler.members-test-remote.jsonc): Worker
  `kicks-members-test`, one test database `kicks-members-test` (`MEMBERS_DB`), the custom domain above, the test build as static files,
  `workers_dev` / `preview_urls` off, no `keep_vars`. The test resources' ids, the
  public site key and the Google client id are in the file (none is a secret); no Access
  team or audiences; `TURNSTILE_SECRET` and `GOOGLE_CLIENT_SECRET` only through `wrangler
  secret put`.
- [d1/members_test_worker.mjs](d1/members_test_worker.mjs): the Google sign-in, the
  recruiting and members APIs and the test screens on that host only, everything else 404
  (web recovery included), every answer noindex. **No stand-ins**: real Google sign-in,
  real Siteverify (no secret = nothing accepted).
- Security checks against the deployed test host: `node d1/login_probe.mjs [--rate]
  [--live-off]` (from outside: sign-in redirect and cookies, open redirects, forged
  callbacks and cookies, logout CSRF, staff APIs closed without a session; no database
  writes) and `node d1/login_session_probe.mjs` (made-up `@example.test` staff get
  sessions written into the test database, then each role's reads, refused writes,
  tampered/expired cookies and logout are checked; its `probe-` rows are removed at the
  end). Both print status codes and check names only.
- [d1/remote_test_guard.mjs](d1/remote_test_guard.mjs) (run first, `--built` before a
  deploy): stops on the live Worker name, a live database name or id, a live host, a live
  Access audience, any other binding, workers.dev or previews, the recovery opening in the
  file, a placeholder id, or stand-in code in the test build.
- [astro.members-test.config.mjs](astro.members-test.config.mjs): `npx astro build --config
  astro.members-test.config.mjs --mode members-test` builds the dev-only screens
  (application forms, recruiting admin, recovery) into `dist-members-test/` (not committed)
  without the local "시험 로그인" / recovery-opening switches, with the test banners and
  the test widget's site key ([src/lib/members/test-build.js](src/lib/members/test-build.js);
  the live build is the same without the test banners, see "Members on the live site").
- `node d1/members_restore.mjs schema <export.sql|.sqlite>`: are the tables, indexes and
  triggers exactly those of migrations-members/ (applied in name order), letter for
  letter? Read-only; used after any repair of the members database.
- Tests: `node --test tests/members-test-env.test.mjs` (the build check needs a fresh
  test build).

### SP27 application forms (Application A)

The four application forms (new / returning × player / manager, 18+1 / 14+1 / 12 / 14
questions). Built on the live site at /apply-preview/<form>/ (see "Members on the live
site"), linked from /join since step H.

- [src/lib/application/forms.js](src/lib/application/forms.js): every question —
  id, Korean/English text (confirmed as `SP27-1`; change wording only, never meaning,
  required flag or choices, and bump `DEFINITION_VERSION`), choices, limits (code points:
  names/Kakao 50, email 254, major/favorite 100, Other 200, Open Field reason 500,
  long answers 1000) and who may read the answer (`access`: general / contact /
  academic / returning_opinion; since 2026-12-22 every staff member reads all four).
- [src/lib/application/validate.js](src/lib/application/validate.js): pure checks
  shared by the page and, later, the server — required, allowed codes only, unknown
  questions refused, hidden answers dropped, positions, "none" alone, PR camera, Open
  Field before/after (switched by hand), graduation term from the recruiting semester
  to +6 years or fully undecided, manager teams (a closed team can still be picked;
  all closed = form closed).
- Preview: `npm run dev` → `http://localhost:4321/apply-preview/new-player/` (also
  `new-manager`, `returning-player`, `returning-manager`); the "미리보기 전환" links switch
  recruiting states by URL (these links, the preview banners and the built-in fallback
  exist only under `astro dev`; [src/pages/apply-preview/[form].astro](src/pages/apply-preview/[form].astro)
  is built without them for the test and live sites). No analytics (`analytics={false}` on
  BaseLayout), noindex. The form has `method="dialog"`, stays hidden without
  JavaScript, keeps nothing in storage or the URL, and clears itself after the receipt
  and on back/forward. Under plain `astro dev` it sends nothing (LOCAL-TEST receipt);
  through the local recruitment Worker it really submits to the local test database
  (Application B-2 below).
- Tests: `node --test tests/application-forms.test.mjs tests/application-isolation.test.mjs`
  (the dist/ checks need a fresh build) and
  `PLAYWRIGHT_MODULE=<playwright index.mjs> node tests/application.browser.mjs`
  (starts its own dev server on 127.0.0.1; stop any other with `npx astro dev stop`).
- V01 privacy notice (`PRIVACY` in forms.js, `CLUB_EMAIL`): one small line at the top of
  the first step (staff only, deleted after a set period, the email) and the rest under
  "Details", Korean and English the same.
  Each line states what the code does (who reads what, what a delete removes, ids-only
  audit rows) or a decided rule (retention, backups at most 90 days, deletion requests by
  email); change a line only with what it describes. Every free-text box (long answers,
  "Other") carries `UI.sensitiveHelp`. Korean text names the board 임원진(Executive Board).
- Before any real use: putting the server side (B-1) and the page (B-2) live — neither is yet.

### SP27 application server (Application B-1)

Taking applications on the server. Routed on the live Worker by worker/members.js (see
"Members on the live site"); /join links these forms.

- Tables: [migrations-members/0002_recruitment.sql](migrations-members/0002_recruitment.sql),
  in the members database next to 0001 (which it doesn't change). `recruitment_settings`
  (per semester: `rev`, `paused`, `open_field_phase`), `recruitment_windows` (player,
  returning_player, pr, club, match: scheduled / open / closed; `player` is the new player
  form's, `returning_player` the returning one's since
  [0024](migrations-members/0024_returning_player_window.sql)), `form_versions` (every version as JSON, kept
  for good — triggers refuse UPDATE/DELETE), `form_active`, `submissions` (answers split
  by reader: general / contact / academic / opinion), `submission_requests` (SHA-256 of
  the request key, the request's fingerprint, "done" or "gone"), `selection_tracks`
  ('player', or one row per manager team picked; never a player track from a manager
  form), `email_outbox` (one pending receipt row, no address or text; sending is later),
  `application_deletions` (ids only).
- Definitions: [src/lib/application/definition.js](src/lib/application/definition.js) —
  the seed is forms.js as plain JSON (`definitionFromForm` in validate.js; the preview's
  `validateApplication` runs through the same `validateWithDefinition`). A new version
  must pass `validateDefinition` (name/e-mail kept and required; manager forms keep
  `preferred_teams` required, unconditional, choices exactly pr/club/match; korean_name,
  email and graduation types only on their own question; `showIf` only on an earlier
  question; `POLICY_LOCKS` for who reads existing answers and never-scored ones; every
  valid application fits in 32 KB, `requestUpperBound`) and `checkDefinitionChange` (ids
  keep their type, deleted ids never return, new questions flag a V01 review).
  `publishFormVersion` is refused while the form is open or recruitment paused.
  `seedRecruitment` is safe to re-run (changes nothing that exists).
- Which switch a form goes by is only in [src/lib/application/windows.js](src/lib/application/windows.js)
  (`formWindows`, `windowState`): the applicant's page, the submit check and its INSERT, the
  editor's lock and the recruiting screen read it there. A switch is not a selection track:
  both player forms stay on the one `player` track. Staff entry (직접 입력) goes by no switch.
- Submitting: [src/lib/application/submit.js](src/lib/application/submit.js) +
  [functions/api/recruit.js](functions/api/recruit.js) (`GET /api/recruit/form`,
  `POST /api/recruit/submit`: same origin, `X-Kicks-Recruit: 1`, JSON, 32 KB counted while
  reading). Order: shape → request key (same key + same fingerprint = the same receipt,
  even after closing, no Turnstile again; other content 409; deleted 410) → open, same
  version and `rev` as the page (else 409) → answers → Turnstile → one batch whose INSERT
  re-checks rev/open/paused/version and that the key and reference are unused → read back.
  The fingerprint only sorts object keys (no trim, no Unicode normalising, no reordering):
  anything else with the same key is a conflict. Any change to the switches or the active
  version raises `rev` (`updateRecruitment`). Turnstile is passed in
  (`deps.verifyTurnstile`); without one nothing is accepted. `makeSiteverify` is the real
  one for later (no remoteip; its own idempotency key per request key and token).
- Deleting: `deleteSubmission` (server function only, no route): one batch — id into
  `application_deletions`, pending e-mail and tracks removed, the key "gone" with no
  fingerprint, the row removed. `exportDeletions` / `reapplyDeletions` re-apply the kept
  id list after restoring an older copy; restoring to before an application existed can
  still let a resend of its key be taken again (ids-only ledger, accepted).
- Local run: [d1/recruit_local_worker.mjs](d1/recruit_local_worker.mjs) (stand-in Turnstile,
  127.0.0.1 only) with [wrangler.recruit-test.jsonc](wrangler.recruit-test.jsonc),
  checked by `d1/local_guard.mjs` (`RECRUIT_TARGET`: placeholder MEMBERS_DB only, own
  state folder, `--ip 127.0.0.1`, no Cloudflare credentials).
- Tests: `node --test tests/application-definition.test.mjs tests/application-submit.test.mjs`
  (SQLite stand-in), `node d1/recruit_concurrency_test.mjs` (wrangler's local D1 and the
  local Worker over HTTP; wipes its state), `npm run build && node d1/worker_bundle_check.mjs`
  (`wrangler deploy --dry-run`, nothing uploaded: no recruitment code in the live Worker).
- Not checked yet: a real Turnstile round trip (Siteverify unreachable here), how the live
  D1 and edge behave (FK, triggers, request streams), Rate Limiting on the free plan.

### SP27 application page on the server (Application B-2)

The same /apply-preview page, drawn from a definition in the browser and able to
submit. Built on the live site (no preview fallback there: no server answer = an error
message); /join links these forms.

- [src/lib/application/render.js](src/lib/application/render.js) draws each question
  from the stored definition with Application A's markup and classes (text set as text,
  both languages); `readAnswer` / `writeAnswer` / `answerNode` for reading, keeping and
  reviewing answers. ApplicationQuestion.astro is gone: the questions come from the
  server's active version now.
- [src/lib/application/client.js](src/lib/application/client.js): `loadForm` (GET
  /api/recruit/form; a plain-`astro dev` 404 page means "no server" → the built-in
  forms and the LOCAL-TEST preview), `createSender` (one request key per set of answers,
  kept in memory only; the same key and the exact same answers text again after a lost
  answer, a timeout or a 5xx; a new key after any change to the answers, version or rev;
  one request at a time), `classify` (what each server answer means), `carryAcross`
  (answers kept by id and type when the form is drawn again).
- ApplicationForm.astro on submit: 200 → the received screen (the reference number stays on the server, for resends and staff; applicants aren't shown it); connection trouble → "press submit
  again" (same request); Turnstile failed → new token, same key; 409 settings_changed →
  the form reloaded and drawn again with the answers kept where they fit, a notice, and
  back to the first question needing attention; closed → the closed message; 422 → the
  error on its question; 410 / key conflict → send again with a new key. Turnstile:
  explicit widget from challenges.cloudflare.com with Cloudflare's public test site key
  (always passes) — the real widget, a real key and Siteverify are not tried here.
- The local Worker passes every non-API GET to astro dev on 127.0.0.1:4321, so the page
  and /api/recruit share one address (the same-origin check holds as it would live), and
  accepts Cloudflare's test token `XXXX.DUMMY.TOKEN.XXXX`.
- Try it: `node d1/recruit_dev.mjs` (local test database with every window open, astro
  dev and the Worker; prints the four addresses on 127.0.0.1:8798; Ctrl-C stops),
  `node d1/recruit_dev.mjs set player=closed returning_player=open paused=1 …` (switches, rev up),
  `show` (what was submitted, no answers), `reset`.
- Tests: `node --test tests/application-client.test.mjs`; `PLAYWRIGHT_MODULE=<playwright
  index.mjs> node tests/application-b2.browser.mjs` (local D1 + Worker + astro dev +
  Chrome: each form, double press, lost answer, Turnstile, a switch flipped mid-fill,
  closed mid-fill, a server-only 422, manager teams, storage/network/console; Turnstile's
  script is replaced by a stand-in in the browser; wipes its state); and the Application
  A browser test (preview mode) still passes unchanged.

### Recruiting admin page (Recruitment Admin-1)

**Who may do what, since 2026-12-22** (operator decision; it overrides the role lists in this
section and the next two): every staff member of the semester (EB and the PR, Club and Match
managers) opens 모집 관리 and reads applications in full, email, KakaoTalk ID and academic
details included, and returning members' opinions too (still shown apart, never used for
evaluation or selection; operator, 2026-12-22). Everything that changes
recruiting is the president's alone (H): the switches and windows, the form, staff entries,
corrections and links, withdrawals, naming evaluators (only the president can be named, and only
the president writes evaluations), correcting and finalizing evaluations, leads, proposals, the
final decision, the applicant's answer, contact records, receipt e-mail handling and deleting.
Intake, contact and withdrawal tasks and track leads grant nothing any more (staff operations can
still give the first three; an evaluator task goes to an H only, `evaluator_president`, and counts
only with H: `withRole` in `ACTIONS`). Every POST batch of /api/recruit/admin/* runs inside
`presidentGuard` (`guardedDb` in recruit-admin.js), so a president who loses H, or the address
they signed in with, mid-request writes nothing (409 `stale`). The leads section is no longer
drawn. Rules in src/lib/members/authz.js (`ACTIONS`), plus `assignedTo` and `recordSelection` in
selection.js; the privacy notice's "보는 사람" line says only that KICKS staff see applications (operator's wording),
its "쓰는 곳" line and the returning-opinion note say the opinions are for club improvement, seen by KICKS staff only.

The recruiting switches, the president's form editor and the applications. On the live
site behind the "KICKS 모집" Access app (no one let in yet; see "Members on the live
site").

- API [functions/api/recruit-admin.js](functions/api/recruit-admin.js)
  (`/api/recruit/admin/*`: `me`, `status` GET/POST, `form` GET/POST, `applications`,
  `application`, `delete`) over [src/lib/application/admin.js](src/lib/application/admin.js).
  Sign-in by default is the Access JWT only (`accessEmail` with `RECRUIT_ACCESS_AUD`, no
  local stand-in); the local Worker passes its own. Roles come from the kicks-members rows
  for the club's current semester as the server knows it (`deps.roleSeason` /
  `KICKS_CURRENT_SEASON`, never the request; none set = 503). STAFF opens the pages;
  switches H only, one per player form (신규 선수, 기존 선수) and manager team; form edit and delete H only (`recruitment.form.edit`,
  `applications.delete` in authz.js); answers are cut in the server's answer: by
  role (since 2026-12-22 every part goes to every STAFF member, see the top of this section).
  A part someone may not read is left out — its questions and choice lists too.
- Writes never overwrite a newer state: switches only at the `rev` the screen showed
  (409 `stale` with the current state), a form only on top of the version the editor
  opened (409 `stale`), refused while open or paused (409 `locked`, checked again in the
  INSERT), `validateDefinition` + `checkDefinitionChange` (422). Delete = B-1's
  `deleteSubmission` (one batch, id only in `application_deletions`, no who/when/why, the
  pending receipt e-mail removed, the request key "gone").
- Page [src/pages/admin/recruitment/[...page].astro](src/pages/admin/recruitment/[...page].astro):
  built for the live and test sites without the "시험 로그인" switch, Korean only, noindex, no analytics; its script and styles are
  `is:inline` (bundled ones would leave a stray JS or CSS file in dist/). Text set as text,
  nothing in storage. Tabs 모집 상태 / 지원서 / 양식 편집 (president), delete with one
  confirm, a JSON box for anything the editor doesn't cover. The "시험 로그인" switcher sets
  the cookie `kicks-local-as`, which only the local Worker reads.
- Try it: `node d1/recruit_dev.mjs` also seeds made-up staff (`H`, `V`, `MD`, `TR`, `PR`,
  `CT` = Club manager with a Club contact task, `MEMBER`, `OLD` = inactive vice
  president; `<code>@example.test`) and prints `http://127.0.0.1:8798/admin/recruitment/`.
- Tests: `node --test tests/recruit-admin.test.mjs` (SQLite stand-in: every role against
  every route, reader cuts, lookup failure, rev and version races, locks, D6–D8, delete and
  re-applying it after a restore, HTTP checks); `PLAYWRIGHT_MODULE=<playwright index.mjs>
  node tests/recruit-admin.browser.mjs` (local D1 + Worker + astro dev + Chrome; wipes its
  state). Not checked: real Access, the live D1.

### Evaluations and selection (Recruitment Admin-2)

Same page and API, same sign-in and isolation as Admin-1.

- Tables [migrations-members/0003_selection.sql](migrations-members/0003_selection.sql)
  (0001/0002 unchanged): `selection_leads` (a track's lead board member, named by H/V),
  `evaluations` + `evaluation_scores` (1–5 or N/A per item: `na` = 1 with no score, never 0
  or 3), `evaluation_corrections` (reason + the values before, never changed),
  `contact_log` (when, who, kind, status — no text column), `selection_records`
  (proposal / final / response rows, added and never changed; the latest counts). Deleting
  an application removes all of these in the same batch (`deletionStatements` in submit.js),
  and `reapplyDeletions` does the same after a restore.
- Rules [src/lib/application/selection.js](src/lib/application/selection.js), items and
  anchors [src/lib/application/criteria.js](src/lib/application/criteria.js) (SP27-v2:
  6 / 6 / 8 items; the 100 anchors are marked for review, not settled wording). Evaluators:
  H/V name them per application (`assignments` evaluator, `app:<id>`, staff of this
  semester only); an evaluator writes only their own evaluation, only as a draft, and sees
  only their own; submitting needs every item scored or N/A. H/V see all, correct with a
  reason (any state) and finalize submitted ones. Proposals: H or the track's lead (a board
  member with a live `selection_leads` row); final: H only; the applicant's answer: EB or
  the contact person covering the application, only after a final "accept". No member is
  registered (Foundation B). Nothing adds, averages, weights or ranks scores; the waiting
  list has no order; returning players' opinions are never read here (the page shows them
  apart, marked as not used for selection). Every write is one batch with a
  claimed write_id and an ids-only audit row; evaluation writes carry `rev`, selection
  writes the track's last record id, and the evaluator task / lead is checked again inside
  the SQL.
- Routes: `staff`, `lead`, `evaluator`, `evaluations`, `evaluation`, `evaluation/correct`,
  `evaluation/finalize`, `selection` GET/POST, `contact` (see the top of recruit-admin.js).
  New actions in authz.js: `selection.propose` (H), `selection.leads.manage` (H, V),
  `selection.response.write` (EB, contact task).
- Page: an application's panel gets 평가 (evaluator assignment for H/V, forms for the
  evaluator, cards with 예외 정정 / 평가 확정 for H/V) and 선발 (one row, 합격 / 불합격 / 대기, and
  the result; contact records). Since 2027-01-01 (operator) the president's one press there is the
  whole decision (the `final` record): no proposal first, no waiting for the applicant's answer.
  The server still takes both kinds and the ones already kept stay, but the page neither enters
  nor shows them, and nothing else reads them. Under an accepted player's result: their one-time
  join link (see "Ordinary members joining").
  `node d1/recruit_dev.mjs` adds `EV` (a match manager to name as evaluator) and makes `MD`
  the player and Club lead.
- Tests: `node --test tests/recruit-selection.test.mjs`; `PLAYWRIGHT_MODULE=<playwright
  index.mjs> node tests/recruit-selection.browser.mjs` (wipes its state).

### Staff intake, corrections, duplicates, withdrawals, retention (Recruitment Admin-3)

Same page and API, same sign-in and isolation as Admin-1. No real Google Forms is read
and no e-mail is sent.

- Tables [migrations-members/0004_intake.sql](migrations-members/0004_intake.sql)
  (0001–0003 unchanged): `intake_records` (an application entered by staff: `exception`
  or `backup_form`, reason, who/when entered, applicant confirmation only when it happened,
  and for a backup the response id — once per semester —, the applicant's own time and
  form name when known, and the questions the old form did not ask), `answer_corrections`
  (added, never changed; the original answers stay as they were), `submission_links`
  (duplicate → kept application; only ever unlinked, never edited), `withdrawals` (channel
  kakao/email after an identity check; never changed or undone), `selection_periods`
  (the semester's selection end date, set once). A trigger refuses deleting an application
  that a live duplicate points at; deleting removes its 0004 rows in the same batch, and
  `reapplyDeletions` does the same (links included) after a restore.
- Rules [src/lib/application/intake.js](src/lib/application/intake.js) and
  `submitStaffApplication` in submit.js. Intake: H, V or the intake task for its tracks;
  the active form version and its checks, no open/paused check, the recruiting switches
  untouched, same request-key rules as a normal submission; nothing is filled in for a
  question the backup form did not ask (name, e-mail and teams always needed). The same
  e-mail on the same kind of form (player or manager) is only pointed out, never merged.
  Corrections and links: H/V (`applications.correct_merge`), with a reason; corrections use
  the question's own rules and the reader's access (every staff member reads them since 2026-12-22); preferred
  teams can't be corrected. Links: same semester and kind, never itself, no chains. A
  withdrawn or linked duplicate application takes no new evaluation or selection record
  (checked again inside the SQL); earlier records stay. Withdrawal: H, V or the withdrawal
  task. Retention: H only (`recruitment.retention.manage`) records the selection end once;
  the list (read-only, references only) shows not-accepted/withdrawn applications and
  every application's evaluation/contact records once today is past end + 6 calendar
  months (month end kept: Aug 31 → Feb 28/29). Accepted originals wait for the membership
  step. No automatic or batch deletion, no export.
- Removing records after that date ([migrations-members/0008_record_deletions.sql](migrations-members/0008_record_deletions.sql),
  `deleteRecords` in intake.js, route `records/delete`, H only: `applications.records.delete`):
  one application at a time, two taps on its line in the retention list. One batch removes
  its evaluations (scores, evidence, overall note), corrections (reason, values before),
  contact records and its evaluator / contact tasks (`app:<id>`); the application, its
  answers and selection records stay. The batch's first INSERT (`record_deletions`: id,
  when, who, nothing else, never changed) re-checks a usable president, no recovery, the
  same selection end and nothing removed yet; every DELETE and the ids-only audit row hang
  on it. Triggers then refuse a new evaluation, contact record or evaluator / contact task
  for that application (`records_deleted`). After a restore, `exportRecordDeletions` →
  `reapplyRecordDeletions` (original when / who kept, one `applications.records.reapply`
  audit row). Deleting a whole application also removes its `app:<id>` tasks, live or
  taken back. Deleting a whole application and recording the selection end also re-check,
  inside their batch, a usable president signed in with an address still theirs and no
  recovery (`presidentGuard` in submit.js, through `op_guards`; refused = 409 `stale`).
  Tests: `node --test tests/recruit-records.test.mjs`.
- Deleting applications from the retention list ([migrations-members/0012_activity_periods.sql](migrations-members/0012_activity_periods.sql),
  `setActivityEnd` / `retentionDelete` in intake.js, H only): not accepted or withdrawn ones once today is
  past selection end + 6 months; accepted ones once past the semester's activity end + 12 months (a date
  the president records once, on or after the selection end: each application is one semester's, so its
  activity ends with the semester's). Two taps on its line, one at a time, nothing automatic; the same
  deletion as `delete` (`deleteSubmission`), with the president and the retention date (kind, selection
  end, activity end) checked again inside its batch (`retentionGuard`, `op_guards`; refused = 409
  `stale`). The page reminds whoever deletes to remove the receipt e-mail from the club Gmail's Sent
  folder. Tests: `node --test tests/recruit-retention.test.mjs`.
- Routes: `intake/form`, `intake`, `intake/confirm`, `correct`, `link`, `unlink`,
  `withdraw`, `retention`, `retention/end`, `retention/activity-end`, `retention/delete` (see the top of
  recruit-admin.js).
- Page: a 수동 접수 tab (H/V/intake task); an application's panel shows the entry,
  confirmation, withdrawal and link facts with their buttons, and 정정 with the original
  and history; 모집 상태 gets 보존 기한 for H. `node d1/recruit_dev.mjs` adds `IN`
  (intake task, player) and `WD` (withdrawal task, player).
- Tests: `node --test tests/recruit-intake.test.mjs`; `PLAYWRIGHT_MODULE=<playwright
  index.mjs> node tests/recruit-intake.browser.mjs` (wipes its state).

### Receipt e-mail (Application C)

One receipt per application from the club Gmail, through the Gmail API (`gmail.send` only,
a Personal-mode Google app owned by the club account). Rules: the private receipt-email
plan.

- [migrations-members/0006_receipt_mail.sql](migrations-members/0006_receipt_mail.sql)
  (runs after 0007/0008 on a database that already has them; same schema either way):
  `email_outbox` made again with `pending / sending / sent / failed / unknown / skipped`,
  `created_at`, `attempted_at`, `sent_at`, `provider_message_id`, `error_code`,
  `attempt_id`, `write_id`; rows from before it become `skipped` (never sent).
  `mail_sender_state` (one row; missing = nothing is sent): sending stopped after Google
  refused the saved token. `mail_daily`: messages handed to Gmail per UTC day, counted at
  the claim and never lowered. Still no address or text stored.
- [src/lib/application/receipt-mail.js](src/lib/application/receipt-mail.js): off unless
  `RECEIPT_MAIL` is `"on"` and `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET`,
  `GMAIL_REFRESH_TOKEN` (Worker secrets, never in the repo) are set — staff resends too;
  only the president's test needs just the secrets. The submit route's `afterSaved` hook
  sends with `waitUntil`, only for a row created in the last 10 minutes (no loop over
  waiting rows, no back-dating). One batch claims the row (→ `sending` with a new
  `attempt_id`, finishing needs the same id) only while not stopped, under the day's cap
  (`RECEIPT_MAIL_DAILY`, default 300, counted in `mail_daily` in the same batch), the
  application still there and not a staff entry (intake). The token comes first; the
  claim, the application and the stop are checked again right before Gmail, and only then
  is the address read. No answer from Gmail = `unknown`, never re-sent by itself; a clear
  refusal = `failed`; `invalid_grant` stops all sending and leaves the row `pending`. The
  message carries the semester and the kind of form only (no reference number: staff find
  an application by its e-mail address).
- Admin (`/api/recruit/admin/mail*`, 모집 상태 → 접수 확인 메일): H/V see counts and the
  rows to check (references only: unknown, failed, `pending` past the 10 minutes,
  `sending` past the 5-minute lease) and settle one from the row exactly as they saw it
  (status + `attempt_id`, else 409 `stale`): 보낸편지함에 있음 (mark sent) or 한 번 더
  보내기 (only while receipts are on; a refused or held resend leaves the row as it was,
  with no audit row). The president alone sends a test to their own signed-in address and
  resumes after a stop (`recruitment.mail.manage` H/V, `recruitment.mail.admin` H).
  Ids-only audit rows.
- Manual step (the privacy notice promises it): whoever deletes an application also deletes
  its receipt from the club Gmail's Sent folder. Nothing here can, since only `gmail.send` is granted.
- Tests: `node --test tests/receipt-mail.test.mjs` (Google is a stand-in fetch).

### League records → Python → JSON pipeline

(The records come from D1 since 2026-12-19, see "Moving league data to SQL (D1)". Where
this file says the Sheet and its tabs, it is the shape the records are read in.)

The League pages (standings, match results/fixtures, player leaderboard)
read from `src/data/league_table.json`, `src/data/matches.json`,
`src/data/week_summaries.json`, and `src/data/player_leaderboard.json`. The
Players pages (`/players` and `/players/[id]`) read from
`src/data/player_profiles.json`, and league metadata (teams, colors, which
league is the latest) from `src/data/leagues.json`. The points-race chart
(`PointsRaceChart.astro`, a popup — `PointsRaceDialog.astro` — opened from the
"Points by week chart" link under each week's table in Match Results) reads `src/data/standings_history.json`:
the official table rebuilt after every week, whose last week is checked
against `league_table.json` (`_check_history`). Per-goal detail — who scored
when, and off whose pass — is in `src/data/goal_events.json` (see "Goal
events" below). All eight are generated by
[scripts/update_data.py](scripts/update_data.py) from published-to-web CSV
tabs of the club's Google Sheet (`matches`, `player_stats`, `players`,
`goal_events`, `teams`) — **don't hand-edit the JSON files.** Every row in
`matches` and `player_stats` carries a `league` column.

One-time setup:

```sh
pip install -r requirements.txt
```

Every time the Google Sheet changes (new match results, weekly player
stats, roster changes), regenerate the JSON:

```sh
python scripts/update_data.py
```

Then restart/refresh the dev server (or rebuild) to see the changes. This
also happens automatically — see "Automated updates" next — but running it
locally is still useful to preview a change or debug something.

### Names vs ids

People type **names** into the Sheet (players, teams), and that stays that
way. The pipeline swaps them for **ids** right after loading
(`resolve_ids` in `update_data.py`, runs after `load_sheets()`), and from
there on — every calculation and every generated JSON file — works on ids
only. The site joins names back in at render time.

- **Where the ids come from**: `player_id` is the `players` tab's
  `player_id` column; `team_id` is the `teams` tab's `team_id` column.
  `build_id_maps` is the *only* place a name becomes an id.
- **Team ids are per league** (every league has its own `T1`, `T2`, ...),
  so a team is always `(league, team_id)` — any lookup goes through the
  league.
- **Unresolvable name** (not on the players/teams tab): `resolve_ids`
  collects every one and raises, so the run fails instead of silently
  dropping rows. `validate_data.py` reports the same thing first, with
  sheet row numbers (`check_team_names`, `check_player_names_known`,
  `check_player_ids`). A **blank** team on a match is allowed and becomes
  `null` (a fixture whose teams aren't decided yet, e.g. finals week) —
  the site shows it as "TBD".
- **Same-name players aren't supported yet**: a duplicate name on the
  players tab is a validation error. If two members ever share a name,
  change `build_id_maps` (e.g. have staff type a disambiguated name) —
  nothing downstream looks at names.
- `validate_data.py` itself still works on names (it runs on
  `load_sheets()` output, before `resolve_ids`), so its messages quote
  what people actually typed.
- **Generated fields**: `matches.json` has `home_team_id`/`away_team_id`;
  `league_table.json` and `week_summaries.json` have `team_id`;
  `player_leaderboard.json` has `player_id` + `team_id` (no name);
  `player_profiles.json` sections have `current_team_id`, and
  `team_history[]`/`weekly_stats[]` entries have `team_id`. Names live only
  in `leagues.json` (`teams[].name`) and `player_profiles.json` (`name`).
- **Frontend join**: `getTeamName`/`getTeamColor`/`getTeamIdByName` in
  [src/lib/leagues.ts](src/lib/leagues.ts) take a `team_id` and a league.
  [LeagueView.astro](src/components/LeagueView.astro) and `index.astro`
  join names once and hand plain names to `StandingsTable`,
  `WeeklyResults` and `PlayerStatsTable`; player pages pass `teamName` to
  `PlayerCard`.

**Two different player ids — don't mix them up:**

| | Sheet `player_id` | URL slug (`id`) |
|---|---|---|
| Looks like | `P001`, `P024` | `88c25e9d` (8-char sha1 of the name) |
| Comes from | `players` tab, typed by staff | `_player_slug(name)` in `update_data.py` |
| JSON field | `player_id` (profiles, leaderboard) | `id` (profiles, leaderboard) |
| Used for | the player's identity in the data: every join, groupby and roster in the pipeline, and name lookup on the site (`player_id` → `name`) | the public URL only: `/players/<id>` routes/links, the `player-photos.json` key, and `ResolvedTransfer.playerId` |

They're never derived from each other. A new player's slug is a hash of their
name; a player already on the site keeps the slug they have, also when their
name is corrected (`_player_slugs` reads the committed player_profiles.json).

### Automated updates

[.github/workflows/update-data.yml](.github/workflows/update-data.yml) runs
the whole pipeline unattended: validate → regenerate → commit-and-push only
if the JSON actually changed. Cloudflare deploys on that push, so
경기 종료 (or a fix, or 확정) on /admin/ alone is enough to update the live site.

- **Triggers**: `schedule` (3x/day baseline, plus every 30 min from Saturday
  9pm to Sunday 3am Central, after league matches — see the cron comments in the workflow file
  for the UTC math) and `workflow_dispatch` (manual run from the Actions
  tab or GitHub mobile app). Cron is UTC-only and doesn't observe DST, so
  the local times drift ±1 hour twice a year — accepted rather than
  worked around.
- **Validation gate**: [scripts/validate_data.py](scripts/validate_data.py)
  runs *before* `update_data.py`. Any error fails that step, which stops
  the job before anything is regenerated or committed — bad Sheet data
  never reaches the site. Full rule list and rationale in README.md's
  "자동 업데이트 (GitHub Actions)" section (keep both in sync if a rule
  changes).
- **Strictness depends on the trigger**: a `schedule` run treats an
  incomplete week (some of a team's matches for that week still unscored)
  as expected mid-entry, and skips just that week's goal-sum cross-check
  with a logged note instead of failing. `workflow_dispatch` (and running
  the script locally) checks every week as-is, incomplete or not — the
  `_is_strict()` helper reads `GITHUB_EVENT_NAME`, overridable with
  `VALIDATE_STRICT=1`/`0`.
- **One-time repo setting required**: Settings → Actions → General →
  Workflow permissions must be "Read and write permissions", or the
  commit step's push is rejected. Also check `main` isn't branch-protected
  in a way that blocks `github-actions[bot]`.
- Needs no secrets — the approved records are open at `/api/league/public`.
- **Fast publish**: [.github/workflows/league-version-watch.yml](.github/workflows/league-version-watch.yml)
  runs every 5 minutes, compares `/api/league/public`'s `published_version` with
  `src/data/league-version.json` on main, and when the records are newer starts
  `update-data.yml` (workflow_dispatch with the job's own token, no secret). It starts nothing
  while an update is queued or running, or after the last one failed (no failure email every
  5 minutes; the schedule above still retries). So an ended match, a fix or a 확정 usually shows in 5–15 minutes.
- **Pencil (✎) on the league page**: each week with results in Match Results
  (`WeeklyResults.astro`) has a small grey pencil at the right end of its date line, a hidden link to `/admin/?league=&week=&fix=1`, shown only when
  localStorage `kicks-can-fix` is set (by /admin/ for someone with `canCorrect`) and
  `/api/league/me` still says `canCorrect`; so ordinary visitors' pages send no request.
  `fix=1` opens 기록 고치기 on that week (confirmed, goal-by-goal, `canCorrect`) and is
  dropped from the address.

### Leagues

A season can hold several leagues (FA26 has **FA26-L1** and **FA26-L2**).
Each league has its own teams and team names, restarts at week 1, and is
computed completely separately — **nothing is ever summed across leagues**
(standings, leaderboard, profile stats, badges are all per league). The
one deliberate exception is the homepage's club-wide goal total — see
[All-time goal countdown](#all-time-goal-countdown) for why it's allowed
and why it must stay the only one.

- **Ids and order**: a league id like `FA26-L2` is whatever the Sheet's
  `league` columns and `teams` tab say. The **order of leagues is the order
  they first appear on the `teams` tab** (oldest first), not alphabetical —
  append new leagues at the bottom.
- **`match_id`** looks like `FA26-L1-W01-M01` (league, week, match number);
  `goal_events` rows point at matches by it (`_event_key` in
  `update_data.py` pulls out `(league, week)`).
- **Teams and colors** come from the `teams` tab (`league`, `team_id`,
  `team_name`, `color` as `#rrggbb`). Team names and ids are only unique
  *within* a league, so anything that looks a team up (names, colors,
  `resolveTransfers`) goes through its league — see
  [Names vs ids](#names-vs-ids). A blank color falls back to a neutral gray
  (`getTeamColor` in [src/lib/leagues.ts](src/lib/leagues.ts)).
- **Rules** (weeks per league, finals week, points, matches per week) live
  in [src/data/league-config.json](src/data/league-config.json), not in
  code: `"_default"` applies to every league and a league lists only the
  values it overrides (`"FA26-L2": {}` = same as default). Read by both
  `update_data.py` (`league_rules(league)`) and `validate_data.py`.
- **`leagues.json`** (generated): per league its `id`, `teams` (with
  colors), resolved `rules`, `started` (has at least one completed match)
  and `latest`. **`latest` = the most recent league with at least one
  completed match** — so the site keeps showing the current league until
  the next one's first game is actually scored, even if its teams and
  fixtures are entered early.
- **Routes**: `/league` (the League menu) and `/players` open on
  `currentLeague` (src/lib/leagues.ts) — the newest league that already has
  players entered, so a new league becomes the default as soon as its
  rosters are on the Sheet. The homepage standings and finale banner keep
  using `latest` and link to `/league/<that id>`. `/league/<id>` (e.g.
  `/league/FA26-L1`) is a shareable page for any league on the teams tab,
  with a switcher between them. Both render
  [LeagueView.astro](src/components/LeagueView.astro). A league that
  isn't on the `teams` tab has no page (404).
- **Starting a new league** has a step-by-step checklist — README.md's
  "새 리그 시작하기 (체크리스트)". Keep it in sync when this changes.

### League rules

Implemented in `scripts/update_data.py`, per league; the numbers come from
[src/data/league-config.json](src/data/league-config.json).

- **Points**: `win_points` (default 2) for a win, `final_win_points`
  (default 3) for a win in `final_week` (default 4) or later, a draw is
  `draw_points` (1), a loss is 0 (`_match_points`).
- **League table ranking**: points → participation rate → goal difference →
  goals for (all descending), configured in `ranking_criteria`. All four
  equal means shared competition ranks (1, 1, 3); team ids are never a
  sporting tiebreaker. Participation rate is the share of a team's
  active roster that actually shows up, computed per team as
  `games played by roster / (roster size × games the team played)`
  (`_participation_rates`). The roster is per league: see
  [Player status](#player-status).
- **Player leaderboard ranking order**: attacking points (goals + assists)
  → goals → assists → attendance (more weeks attended wins ties) — all on
  the league's totals, not a per-game rate, since missing a week is a
  missed attendance rather than something a rate should reward. One row
  per (league, player), grouped by player and not by player+team, so a
  mid-league team change doesn't split their totals into two rows — the
  Team column shows their team in that league (most recent week's row).
  Ranks restart at 1 in each league. Players with `status` `inactive` are
  hidden from the leaderboard on the site.
- **Attendance**: reported as weeks attended out of weeks played so far *in
  that league* (`GAMES_PER_WEEK = 6` games counts as one full week
  attended).
- Match week dates are looked up from
  [src/data/schedule.json](src/data/schedule.json) by `(league, week)`
  (`_load_league_week_dates`), not computed from a fixed weekly cadence —
  non-league events (friendlies, sports day, etc.) interrupt what would
  otherwise be an every-7-days rhythm. A league week with matches but no
  schedule entry is an error (`validate_data.py` reports it;
  `update_data.py` raises).

### Player status

The `players` tab's `status` column is **global** (not per league) and has
three values:

- **`active`** — currently in the club. An `active` player who has at
  least one `player_stats` row in a league is on that league's **roster**,
  which is what the participation-rate tiebreaker counts (both the
  roster-size denominator and the "games played by the roster" numerator;
  `build_rosters` in `update_data.py`).
- **`new`** — hasn't recorded any `player_stats` rows yet (no team,
  usually). Not on any roster. Once they've played, flip this to
  `active` — nothing else needs to change, their `player_stats` rows
  already drive their profile/leaderboard entry.
- **`inactive`** — a player who **left the club**. Don't delete their
  `players` row or their past `player_stats` rows; just change `status`.
  They drop off every roster, and are hidden from the site's leaderboard
  and `/players` grid — their `/players/[id]` page still exists. One
  exception (`isShownInLeague` in [src/lib/finale.ts](src/lib/finale.ts)):
  in a *finished* league they played through to its last week, they stay
  listed for that league everywhere (`/players`, Player Stats, Hall of
  Fame champion roster and records, Wrapped, the badge guide, the finale
  banner), since they were part of it until the end. Someone who left
  mid-league stays hidden. The Dream Team builder and member benefits
  still use current members only.

**Sitting out a league is not `inactive`.** A league's roster is derived
from that league's `player_stats` rows, so a player who skips a whole
league (graduated for a term, busy, taking a break) simply has no rows in
it — no status change and no validation error. Once they have *any* row in
a league, though, every finished week of it is expected: a missing week
for a participant is an error (`check_active_players_missing_weeks`) —
enter a `games` 0 row for an absence.

`joined_week` (players tab) is the week they joined **within their first
league** (the earliest league they have any row in); weeks of that league
before it aren't checked. In later leagues they're checked from week 1.
An active player with rows but no `joined_week` is skipped with a warning.

`player_profiles.json` and `player_leaderboard.json` are built straight
from `player_stats` (see [Player profiles](#player-profiles)); `status`
only decides who is on a roster and who is hidden on the site. One
subtlety if you change `_participation_rates` again: "games the team
played" (the session-size half of the denominator) is computed from
*every* `player_stats` row of the league, not just the roster, so a
departing player doesn't retroactively shrink a past week's session size
— see that function's docstring.

### Player profiles

The `/players` grid and `/players/[id]` detail pages are a celebration of
the roster, not a second leaderboard — **no overall rating, score, or
ranking ever appears on a player card or profile.** League stats are shown
plainly (goals, assists, weeks attended), but a player is never compared
to or ranked against another on these pages. If you add anything here,
keep it positive and keep that rule.

`build_player_profiles` in `scripts/update_data.py` gives each player who
has at least one row in `player_stats` one profile with a `leagues` array —
**one section per league they played in, newest first**. Stats, play-style
tag and badges are all computed per league and never combined. There is no
top-level copy of "the current league's" values: a page picks its league
explicitly (`getSection(player, leagueId)` in
[src/lib/players.ts](src/lib/players.ts)). `/players` has one roster per
league (players with a section in it), switched with league buttons at the
top (`?league=<id>` opens one); it opens on the newest league that has any
players, even before that league's first game. Each roster is one grid in name
order (never by a stat); "By team" chips at the top (league leader first) link to
that league's team pages instead of grouping here, so /players and the team
pages don't show the same thing twice. The Dream Team link sits on the same row as the team chips.
`/players/[id]` shows one
section at a time with league buttons (newest first, opened by default), the header with it: that league's
team and its colour, captain's C, what the character wore there and its Wrapped (the career has the newest
league's). Every league is in the built page; `data-in` says where a part belongs and `data-view` on `<main>`
which one shows, by the stylesheet alone, set from the address before anything is drawn;
`?league=<id>` opens a specific one, and every link from a league-specific
place (that league's roster, Player Stats, Hall of Fame, records, badge
guide, finale banner, Wrapped) passes it, so a click from FA26-L1 lands on
the FA26-L1 record and badges. Each section has:

- League totals, that league's team, and team history (previous teams in
  that league, if any — most players only ever have one).
- Week-by-week goals/assists (`weekly_stats`).
- `personal_best_week`: the week with the most attacking points
  (goals + assists), or `null` if the player has never had one — there's
  nothing to spotlight in a scoreless week, so it's skipped rather than
  shown as 0-0.
- Exactly one **play-style tag**, and one or more **badges**.

**Play-style tag** — exactly one per player, from `_play_style_tag` in
`scripts/update_data.py` (thresholds are named constants above it):

1. **Black Spider** — primary position GK, always, whatever the numbers.
2. With at least `TAG_MIN_ATTACKING_POINTS` (2) goals + assists, an
   attacking style: **Finisher** (goals lead assists by
   `FINISHER_GOAL_MARGIN`, 2+), **Playmaker** (assists lead goals by
   `PLAYMAKER_ASSIST_MARGIN`, 2+), otherwise **All-Rounder**.
3. Otherwise the role of their primary position (`POSITION_TAGS`):
   **Rock** (DF), **Engine** (MF), **Target Man** (FW).
4. **Team Player** — only if the players tab has no primary position yet.

**Badges** — a player can have any number; keys are what's stored in
`player_profiles.json`, and label/description/icon/**tier** live in
`BADGES` in [src/lib/players.ts](src/lib/players.ts) (add a badge in both
places). Tiers are fixed per badge — never recalculated from how many
people hold one — and pages show badges rarest-first (`sortBadges`).
"Attended" means a week with `games > 0`; a player's rows start the week
they joined, so late joiners aren't penalised.

- Icon (above Legendary): `goat` (champion + first in the league's
  attacking-points ranking — AP → goals → assists, still level = shared
  first; attendance is not a condition — replaced `treble`, which also
  required every week attended), `poker` (4 goals in one
  match; FA26-L2 onward like `brace`), `back_to_back` (champion of two
  leagues in a row, consecutive in `league_order`; awarded in the second
  one, added in `build_player_profiles` since it spans leagues). In the
  "All Badges" popup (`BadgeGuide.astro`, opened from the player page) an
  Icon badge nobody has earned in any league yet shows as 🔒 "???" with
  only its condition; other tiers are never locked.
- Common: `off_the_mark` (scored in the league), `provider` (assisted),
  `iron_man` (attended every week since joining), `squad_member`
  (fallback when nothing else triggered, so **everyone has at least one
  badge** per league).
- Rare: `on_fire` (3+ goals + assists in one week), `libero` (primary DF
  with a goal or assist), `brace` (2 goals in one match), `comeback_king`
  (scored the goal that put the team ahead after trailing) and `late_winner`
  (scored the winning goal from minute 10 on) — the last two from
  `goal_roles`, so FA26-L2 onward like `brace`.
- Legendary: `champion` (on the rank-1 team of a *finished* league — every
  fixture scored; shown first among Legendary with its own gold look),
  `golden_boot` (most goals) and `playmaker_award` (most assists) in a
  *finished* league — same winners as the finale banner and Hall of Fame
  (`_league_award_winners` mirrors `getLeagueFinale` in `src/lib/finale.ts`:
  ties share, 0 never wins, inactive players only if they played the last
  week), `game_changer` (2+ goals and 2+ assists in one week), `crack`
  (2+ goals + assists in each of two consecutive attended weeks — once
  earned it stays), `fox_in_the_box` (5+ league goals), `maestro` (3+
  assists in one week), `delivery_service` (5+ league assists), `hat_trick`
  (3 goals in one match).
- Defender badges (primary DF/GK only, `_defender_badges`; only weeks the
  player attended count, using the team they played for that week):
  - Common: `clean_sheet` (a team clean sheet), `number_one` (primary
    position GK).
  - Rare: `giant_killer` (clean sheet vs the finished league's champion while on
    another team), `the_wall` (3+ clean sheets in one week).
  - Legendary: `great_wall` (5+ clean sheets in one week).
  These exist so defenders on any team can earn something, not only the
  champion's back line.
- Special (just for fun): `own_goal_award` (1+ own goal — the club runs an
  own-goal award), `journeyman` (played for more than one team in the
  league), `history_maker` (scored a club milestone goal — the 100th, 200th, …
  all-time goal across every league; `_milestone_scorers`, same count as the
  homepage goal counter in `src/lib/goals.ts`).

**Step-up badges** (`BADGE_LADDERS`, in both `update_data.py` and
`src/lib/players.ts`): off_the_mark → fox_in_the_box; provider →
delivery_service; brace → hat_trick → poker; clean_sheet → the_wall →
great_wall. A card keeps only the highest step reached, so one achievement
doesn't fill a card several times; the All Badges popup still lists a
higher-step player as a holder of the lower steps (`holdsBadge`). A ladder
only joins steps that measure the same thing on the same scale: `maestro`
(3+ assists in one week) is a one-week burst and `delivery_service` (5+ over
the league) a season total, so neither implies the other and `maestro` stands
alone, like `on_fire` and `game_changer`. It used to sit between them, which
hid it from anyone who also reached Delivery Service.

`brace`/`hat_trick` need per-match goals, which only `goal_events` has
(`_max_match_goals`), so they start in FA26-L2; FA26-L1 was recorded as
weekly totals. `comeback_king`/`late_winner` need goal minutes on top of
that (see "Goal events"), so they start there too. Apart from the defender set, team-based badges (`champion`) are kept
few, since they mostly reflect team strength rather than the player.

(There used to be `week1_starter` and `rookie` badges; they were dropped
because teams are re-drawn every league, which made "first week"/"just
joined" meaningless. The old week-based `brace`/`hat_trick` became
`on_fire`, and the Iron Man tag became the `iron_man` badge.)

**Career timeline** (`CareerTimeline.astro` at the bottom of `/players/[id]`, under
every league panel, over [src/lib/career.ts](src/lib/career.ts), tested by
`tests/career.test.mjs`): the player's career totals (leagues, goals, assists,
weeks played, titles) and a newest-first timeline of their own moments across
leagues — debut, each new league and its team, mid-league moves, first goal and
first assist, the first own goal (🪃, the first one only — never a count, never in
the totals or on a link-preview card; from `own_goals` in `weekly_stats`), the first brace / hat-trick / poker (from `goal_events`, so FA26-L2
on), career milestones (goals and assists 5/10/20/30/50/75/100 then every 50;
weeks played 10/20/…; only the highest crossed in one week), and honours
(champion, Golden Boot, Playmaker Award — `getLeagueFinale` winners and the
rank-1 team, with the `isShownInLeague` rule) dated to the league's last week.
Each line is dated from schedule.json and links to that league week. It sums
across leagues — the second exception to the rule above — and passes the same
test: one player, nobody ranked or compared, shown only on that player's page.

**Hall of Fame** (`/hall-of-fame`, in the main menu): season award blocks
(Ballon d'Or, Puskás from `src/data/awards.json`), then one `LeagueHonours.astro`
block per finished league, newest first — champion team with its (non-inactive)
roster, Golden Boot and Playmaker Award (most assists), plus any board-chosen
league awards and trophy photos from `awards.json`, with the winners' characters or the trophies (see "내 캐릭터 만들기") (shared on a tie; same logic as the
homepage finale banner, `src/lib/finale.ts`), kept for good. Below them is
`ClubRecords.astro`, the club's
all-time bests from [src/lib/records.ts](src/lib/records.ts): most goals /
assists / attacking points in a week, most goals / assists in a league,
biggest win, most team goals in a week. Ties share a record; inactive players
are left out. Per-match player records can join once goal_events has data.

**KICKS Wrapped** (`/wrapped/<league>/<id>`, [src/pages/wrapped/[league]/[id].astro](src/pages/wrapped/[league]/[id].astro),
rules in [src/lib/wrapped.ts](src/lib/wrapped.ts)): a per-player, per-league
recap as full-screen story slides, built only for *finished* leagues and
non-inactive players; linked from the player page (gold "Wrapped" button) and
the homepage finale banner. League ranks appear only when good (top 3 or top
25% of active players, ties shared). Every player gets their best three
highlights from a scored list (league rank, champion, team/position leader,
share of team goals, clean sheets, clutch final week, rising form, iron man,
joined mid-league, two teams, runner-up, team's best week, first goal/assist,
games played), each with a guard against hollow claims: position leader needs
3+ players in the group, share of team goals needs 2+ weeks played, "rising"
needs 2+ attacking points in the last week, team record only when winning,
no claims that a player caused a result, absences never spelled out. Own
goals get a fun slide but never a highlight or the shareable image. The last
slide saves a 1080×1920 image drawn on a canvas in the language on screen.

**Own goals**: `player_stats`'s `own_goals` column (blank/missing = 0,
normalized once in `load_sheets()` so every caller can assume it exists).
Tracked entirely separately from `goals` — never added into a player's
`goals`, `attacking_points`, or leaderboard rank, since it's the
*opposing* team's match score that an own goal actually contributes to,
not the player's own attacking output. `check_team_goal_sums` in
[scripts/validate_data.py](scripts/validate_data.py) accounts for that on
the match-score side of its comparison — see that function's docstring
for why it checks a whole week at once rather than one team at a time
(a round-robin week has each team facing two different opponents, so an
own goal's weekly total can't be attributed to a specific one).
`check_team_goal_diff_within_own_goal_budget` adds a tighter per-team
check on top: (match goals − that team's player goals) must be between 0
and that week's own goals from the *other* two teams — catches a
same-week error on one team that the whole-week total alone could miss
if it happens to cancel out against an opposite error elsewhere.

**Avatar**: no player photos are collected by the pipeline, so cards show
initials by default (last two characters of the name, or the full name if
it's only two characters — `_avatar_initials`). To show a real photo for a
specific player instead, add it to
[src/data/player-photos.json](src/data/player-photos.json) (hand-edited,
never touched by `update_data.py`) keyed by that player's `id` (the URL
slug, not the Sheet's `P001`-style `player_id`) — e.g.
`{"6c36530d": "/players/jongho.jpg"}` — with the image placed under
`public/players/`. The value can also be `{"card": "/players/x.jpg",
"portrait": "/players/x-portrait.jpg"}`: `card` is the small square photo in the
team-color circle (any page), `portrait` a tall 4:5 photo shown big in place of
the circle on that player's own page (`portraitPhoto` on `PlayerCard`). Read
through `getPlayerPhotos` in [src/lib/player-photos.ts](src/lib/player-photos.ts). `{"preview": ...}` is a picture for the
link-preview card alone (`make_og.mjs`), never shown on a page: an older drawing there would show before the
one saved now. A character the player saved in My KICKS takes the place of all of these on /players/ and their
own page (see "내 캐릭터 만들기"), not on link previews.

**Player id vs URL slug**: `player_profiles.json` and
`player_leaderboard.json` both carry `player_id` (the Sheet's `P001`, the
data identity) and `id` (`_player_slug(name)`, a short sha1 hash of the
name, used only for `/players/<id>` links) — deterministic across regens,
so links from the League leaderboard to a player's profile don't break
when the Sheet is updated. See [Names vs ids](#names-vs-ids) for the full
comparison.

**Team colors**: each card's accent color is the `color` of that team on
the Sheet's `teams` tab (see [Leagues](#leagues)), looked up in the
league the card is showing, with a neutral gray fallback if it's blank.

### Transfer news banner

The homepage can show a dismissible banner above the hero announcing
player moves — controlled entirely by
[src/data/transfer-news.json](src/data/transfer-news.json) (hand-edited,
never touched by the pipeline):

- `"enabled"`: `false` hides the banner without deleting the file.
- `"league"`: the league these transfers happened in (e.g. `"FA26-L1"`).
  Teams are re-drawn every league, so a move only means something inside
  one league: the banner shows only while this is the site's latest league
  and **disappears by itself when the next league starts**. To announce
  moves inside a new league, set this to that league's id.
- `"heading"`: the small label shown before the list (hidden on narrow
  screens to save space, but still read by screen readers).
- `"transfers"`: a list of `{"player": "<exact name>", "to": "<team>",
  "from": "<team>"}` — `from` is optional.

`resolveTransfers` in [src/lib/players.ts](src/lib/players.ts) looks each
`player` up in `player_profiles.json` to get their id (for the profile
link. The team shown as *before* the move is `from` when given;
otherwise it comes from the last entry in that league section's
`team_history`, falling back to its `current_team_id` if that's still empty (a transfer is often announced here
before the Sheet has a new week recorded under the new team). **Set
`from` explicitly whenever the Sheet hasn't caught up yet** —
`current_team_id`/`team_history` can't be trusted as "the pre-move team" in
that window (it may show the old team, or something edited ahead of
time), and this is what actually happened the first time this shipped:
three of four announced transfers ended up reading the wrong team because
the Sheet's week 1/2 rows had been edited inconsistently, and the banner
had no way to tell. `from` is safe to remove once the move shows up in
`team_history` for real after a regen.

Whatever the source, if `from` and `to` end up equal the entry is dropped
rather than rendered as a nonsensical "Team X -> Team X" line — this is
the safety net for exactly that kind of Sheet inconsistency. An entry
whose `player` doesn't match anyone in `player_profiles.json`, or whose
`to`/`from` isn't one of that league's team names, is also silently
skipped rather than breaking the homepage build. The file itself stays
name-based (it's typed by hand); `resolveTransfers` turns the names into
`team_id`s and compares ids.

Dismissing the banner (the ✕) only hides it for that browsing session —
it's stored in `sessionStorage`, not `localStorage`, on purpose, so it
reappears on a later visit rather than being gone for good. On narrow
screens the transfer list scrolls horizontally instead of wrapping to
multiple lines, so the banner stays a single compact row regardless of
how many transfers are listed.

### All-time goal countdown

The homepage hero shows a line right under "Next up", e.g. "KICKS 통산
93골 · 100호 골까지 7골": every completed match's score (`home_score` +
`away_score`, so own goals count, as they do in the match score) summed
across **all leagues**, and how many goals are left until the next
milestone. For `MILESTONE_CELEBRATION_DAYS` (7) after the match that
crossed a milestone, it switches to a celebration message instead ("KICKS
통산 100골 달성! 🎉"). Both constants, plus `GOAL_MILESTONE_STEP` (100),
are in [src/lib/goals.ts](src/lib/goals.ts).

**This and a player's own Career section (below) are the only places on the
site that sum across leagues, on purpose.** The no-cross-league rule exists because teams are re-drawn and
rosters change every league, so adding up standings, player stats or
badges across leagues would compare things that aren't comparable, and
would rank someone on numbers from a different setup. The goal total
doesn't rank or compare anyone: no team, no player, just one number for
the whole club celebrating how much it has played together. That's the
test for any future exception: a club-wide number that nobody is ranked
or compared on. Anything per team or per player stays per league — except a
player's career on their own page (see "Career timeline"), which is about one
person, never listed, ranked or set next to anyone else's.

It's computed on the frontend from `matches.json` rather than in
`update_data.py`. It's a plain sum of data that's already generated, and
whether a milestone is still "recent" depends on the visitor's date, so it
has to be re-checked client-side anyway. Same pattern as the "Next up"
card: the build-time render is the fallback, and `index.astro`'s script
re-runs `isCelebratingMilestone` against today's date. The line is hidden
while the total is 0.

### Homepage league strip and team reveal

The strip above the homepage hero follows the newest league (`currentLeague`) by
itself — `bannerMode` in [src/lib/league-banner.ts](src/lib/league-banner.ts)
(tests: `tests/league-banner.test.mjs`): **kickoff** (rosters in, no score yet:
"FA26-L2 kickoff D-n" + team chips, `LeagueStatusBanner.astro`), **week** (latest
scored week: leader(s) + that week's top scorer(s), ties shared, inactive left out;
during the `HALLOWEEN_BANNER_DAYS` before a Halloween final it swaps client-side to
"Halloween Final D-n" with the published title favourite), **finale** (every fixture
scored: the gold `LeagueFinaleBanner`). D-n uses the visitor's date. Closing hides it
for the visit (sessionStorage, per league/mode/week).

`TeamRevealPopup.astro` shows the newest league's teams (color, captain from
team-info.json, squad, team page link) once per league per browser (localStorage
`kicks-team-reveal-<league>`), only around kickoff — from the rosters going in until
the league's week 1 is played (hidden once any week-2+ match has a score).

There is no champion popup (removed); the finished league is announced by the
finale banner. The team reveal waits for `EventPopup.astro` and sits out a visit
where an event popup opens, so there are never two popups.

### Season themes

[src/lib/season-theme.ts](src/lib/season-theme.ts) lists date windows
(`SEASON_THEMES`, "MM-DD" inclusive; Halloween = Oct 1 – Nov 3). An inline script
in `BaseLayout.astro` checks the **visitor's** date before first paint and
sets `<html data-season="<id>">`; every decoration is CSS keyed off that
attribute ("Season themes" at the end of `global.css`), so it switches on and
off by itself with no redeploy. Halloween adds a wiggling 🎃 on the logo,
orange/purple bunting along the top of the hero and the header bar, an orange
Next-up dot and season pill, a few bats and a 👻 peeking over the hero photo,
a Halloween line in the logo easter egg (`.season-hide-halloween` hides the
usual one), and a "Halloween
Final" line when the current league's final week falls on Oct 31
(`halloweenFinal`), hidden once that day has passed. Christmas (Dec 10 – 26) adds a santa hat on the logo, a thin string of
twinkling lights along the top of the header, a red notice strip with a green-and-white
edge, light slow snow at the top of the page only, fading out by the photos (pale
blue-gray ❄ flakes of mixed sizes on wide tiles so they never line up; no motion under reduced motion), snow resting on the footer, a
red Next up card on the schedule, Christmas text in the notice strip and the logo
easter egg, and in the keeper and free kick games a santa hat on the keeper and a
red-and-green ball (src/lib/christmas-canvas.ts — looks only, no rule changes). The homepage also has Santa's sleigh
gliding across the header, easing off at 0–2 random spots each pass, starting every
45 s (script in index.astro, off under reduced motion), and a small tree stands on the footer snow; drawings in `public/season/`. Preview any time with `?theme=halloween` or `?theme=christmas` (sticks for the
tab; `?theme=none` turns it off). Without JavaScript nothing is themed.

### Full Matches encryption

The `/full-matches` page is locked behind a club password. It isn't its own
top-menu item: the "Media" menu item (사진·영상 in Korean, the /gallery page) covers it, and both
pages start with Photos | Full Matches tabs (`MediaTabs.astro`). **The Google
Drive links and the password itself must never be stored in plain text
anywhere in this repo.** `src/data/full-matches.enc.json` holds only an
AES-GCM encrypted blob (PBKDF2-derived key, 250,000 iterations), decrypted
client-side in the visitor's browser via the Web Crypto API after they
enter the correct password
([src/pages/full-matches.astro](src/pages/full-matches.astro)).

To add a new week's video, or change the club password, run locally
(never commit plaintext credentials or links):

```sh
node scripts/manage_full_matches.mjs
```

Each league video has a `league` and a `week` within it (weeks restart at 1 per
league). The page puts **one block per league**, newest video first within each
and the leagues ordered by their newest video, with the one-off events in a
block of their own at the end whatever their dates. A flat list sorted by date
interleaved two "Week 1"s and dropped the friendlies between them. A card
shows **only the date** above its title: the league is the block's heading and
the week is in the title right below, so naming either again just made the
line wrap. One-off
events (friendlies, 11v11 event matches) are saved as
`{ type: "event", date, title, titleKo?, driveUrl }` — no league or week —
and their card shows "Event Match" and the entry's own title (the script
asks "League match or event?").
Videos saved before leagues existed have no `league` — the script offers
to label them (once per run) when it finds any. It prompts for the current
password to decrypt the existing list, walks
through adding a video and/or changing the password, then re-encrypts and
overwrites `src/data/full-matches.enc.json`. The PBKDF2/AES-GCM parameters
in that script must stay in sync with `src/pages/full-matches.astro`.
Commit and push the updated `.enc.json` file afterward like any other
change.

### Instagram league report

**On the site**: `/league/<league>/report/?week=N` ([src/pages/league/[league]/report.astro](src/pages/league/[league]/report.astro))
shows each week's slides with week tabs ("결산" for the final) and a "save all"
button (phone share sheet → Save Images, else downloads), linked from each week
in Match Results ("📸 이번 주 리포트" / "리그 결산 리포트"). Open to every member.
The images are **generated, not hand-made**: the "Make Report Slides" workflow
([.github/workflows/make-report.yml](.github/workflows/make-report.yml)) runs
`node scripts/make_report.mjs --all` after every successful data update and
commits `public/report/<league>/W<nn>/*.jpg` + `src/data/reports.json` (the
manifest the page reads — never hand-edit) when something changed. A week is
drawn only once all its fixtures are scored; each week keeps a hash of its
HTML, so it's redrawn only when its numbers, names, photos or styles change.
`--all` covers the latest league and any already in the manifest (FA26-L1,
posted by hand, isn't). Run the workflow by hand after editing
`report/spotlight.json` or a league's backgrounds.

**By hand**:

`node scripts/make_report.mjs --league FA26-L2 --week 4` (no `--week` = latest
scored week) writes four 1080×1350 PNGs to `report/out/<league>-W<nn>/`. The
club posts only the **final** report (cover, final table, "Title Race" —
cumulative points by week from `standings_history.json`, with the final week's
3-point band — and player stats); a mid-league week still renders the weekly
set (cover, match results, table, stats). The look is the club's L1 post design
rebuilt (Antonio for Latin text, Noto Sans KR embedded as a 2,350-syllable subset for Hangul — so CI needs no font packages —
white panels on a darkened pitch photo, the league's team colours as the cover
rule). It reads the committed `src/data/*.json`, so run it after the data
update. Not part of the site build; nothing under `report/` is deployed.

- **Backgrounds change per league**: `report/backgrounds/<league>/{cover,results,table,stats}.jpg`
  (1080×1350). A league without a folder borrows the newest one that exists.
- **Final vs weekly** is automatic: "LEAGUE n FINAL", a 🏆 for the champion and
  "FINAL STANDINGS" only when the week is the league's last and every fixture
  is scored; otherwise "WEEK nn" titles and "WEEK nn STANDINGS".
- **The table is the one after that week** (`standings_history.json` for rank
  and points, P/W/D/L from matches up to that week) and player totals run
  through that week, so an old week can be remade later and still be right.
- **Leaders**: top 5 by goals / assists / G+A, ranks shared on the stat itself
  (01, 02, 02, 04), inactive players left out.
- **The box under the leaderboards is for defenders**: the board's Defensive
  Spotlight when entered (`report/spotlight.json`,
  `{ "<league>": { "<week>": [three names] } }`), otherwise an automatic
  **Best Defense** — the team(s) with the fewest goals conceded through that
  week, with the whole squad (non-inactive) by name — not only DF/GK, since
  everyone takes a turn in goal and it's 7v7. Up to five names a row, shorter rows first (9 = 4 + 5). A tie for fewest conceded shows the teams side by side, "n실점 · 공동", with no squads (two squads don't fit, and no hidden tiebreak picks one).
- PNGs need Playwright (`import("playwright")`, or a global install found via
  `NODE_PATH`); `--html-only` writes just `report.html`. The team colour word
  under a team name (RED / ORANGE / BLUE …) comes from the hue, with yellows
  called ORANGE as the club does.

### Link-preview cards (og:image)

What KakaoTalk, iMessage etc. show when a link is shared. Every page gets a
1200×630 card, the homepage included (`public/og-image.png`, kind `home`).
[scripts/make_og.mjs](scripts/make_og.mjs) draws them with Playwright into
`public/og/<dir>/`, and writes `src/data/og.json` (a hash per card, per kind — never
hand-edit). Pages pick a card through [src/lib/og.ts](src/lib/og.ts) → `ogImage` on
`BaseLayout` (default `homeOgImage()`), with `?v=<hash>` in the URL so a redrawn card
isn't hidden behind a chat app's cache. The look is KICKS 2.0 layout and type: white logo
top left on the club olive (no strip or small print along the bottom); the schedule
card lists the next dates (a month calendar was tried and read worse), Hall of Fame
dark gold-trimmed cards with a drawn trophy, Photos three prints;
Inter Tight for titles and numbers and Pretendard for Korean — both embedded from
`report/assets/` (`InterTight.woff2`, `Pretendard-subset.woff2`, the same 2,350
syllables as the report's Noto subset), so CI needs no fonts. No small caps labels.
The champion banner and Wrapped keep their dark olive and gold. The
"Make Report Slides" workflow runs it after every data update (and on pushes that
touch the script, gallery photos/albums, partners or team-info) and commits only
cards whose HTML changed. Locally: `NODE_PATH=<dir with playwright> CHROME_PATH=<chrome> node scripts/make_og.mjs`.

| Kind (og.json) | File | Page | Helper |
|---|---|---|---|
| `players` | `players/<id>.jpg` | `/players/<id>/` | `playerOgImage(id)` |
| `leagues` | `league/<league>.jpg` | `/league/`, `/league/<id>/`, its report and scenarios pages | `leagueOgImage(id)` |
| `teams` | `team/<league>-<team>.jpg` | `/league/<id>/team/<team>/` | `teamOgImage(league, team)` |
| `wrapped` | `wrapped/<league>-<id>.jpg` | `/wrapped/<league>/<id>/` (falls back to the player card) | `wrappedOgImage(league, id)` |
| `albums` | `album/<album>.jpg` | `/gallery/<album>/` | `albumOgImage(id)` |
| `pages` | `page/<key>.jpg` | about, schedule, players, join, partners, hall-of-fame, gallery, full-matches, dream-team, app, keeper, freekick | `pageOgImage(key)` |

- **Player card** = the player's newest league section (what their page opens
  on): name, team colour and name, primary position, play-style tag, that
  league's goals / assists / weeks attended, badges rarest-first (icons read from
  `BADGES` in `src/lib/players.ts`), a real photo if `player-photos.json` has
  one. **No rank or rating**, same rule as the player pages.
- **League card** = top three of `league_table.json` (W-D-L, points) with "AFTER
  WEEK n OF m" while it runs. **Once every fixture is scored it becomes the
  CHAMPIONS banner** — the club's champion banner design: dark green `#23311a`,
  KICKS logo (`public/kicks-logo-white.jpg`), "FA26 · LEAGUE 2" between gold rules,
  the gold CHAMPIONS lettering (an outline, `report/assets/champions-wordmark.svg`,
  so no slab font is needed), the champion's name between two bars in its team
  colour (co-champions side by side), and every `partners.json` logo on a cream
  strip.
- **Team card** = team name, colour disc, place / points / W-D-L, captain
  (team-info.json), squad size, 🏆 CHAMPION when the finished league's rank 1.
  Place is the official standings rank, which the team page shows too.
- **Wrapped card** = a teaser (KICKS Wrapped, league, name, team, badges, and the big gold
  number of the share image: goals, or games for a player without goals), drawn for
  the same players as `wrappedPlayers` (finished league, `isShownInLeague` rule
  repeated as `shownInLeague` in the script) — not the slides' contents.
- **Album card** = the album cover (same cover rule as `src/lib/gallery.ts`), the
  Korean and English titles, date and photo count.
- **Page cards** = English title and Korean name, and a picture that fits the
  page — never the bare ball logo (tried; it looked like filler): game stills
  (keeper, free kick), partner logos, Hall of Fame champions, three album covers
  (gallery), a club photo (about, join, full matches with a play button), the next dates on schedule.json with the
  latest past ones faded (schedule — English titles, redrawn as dates pass), the
  whole current roster in one white column per team — team colour and name,
  captain first with a C, then name order, never by a stat (players; initials
  circles were tried and read as random dots), an empty 7-a-side pitch (dream
  team), a phone with the app icon (app), a club photo behind the text (join;
  full matches, with a play button). To add one: add a key in `pageCards()` in the
  script and pass `pageOgImage("<key>")` on the page. Korean text must be inside
  the embedded 2,350-syllable subset (CI has no Korean fonts).
- KakaoTalk caches previews per URL: an old share can keep its old picture; the
  Kakao developers "공유 디버거" clears it.

### Staff page (/staff)

`/staff/` (reached by tapping the word "운영진" in the About page's "운영진 소개" heading — styled as plain text; noindex, robots-disallowed, no analytics) is the staff's own page, signed in with the club's Google sign-in (stage 1 of the staff page plan; the first 4 weeks are a trial). A tab per role (all eight, readable by any staff member of the current semester; one's own role opens first, a red dot on a role with a late task), and under a grey **관리** heading the admin screens the person may use: 모집 관리 (every staff member), 회계 (H, V, TR), 리그 기록 (H, V, MD, MM), 혜택 사용 기록 (H). Each keeps its own sign-in check; the list only hides links. The first three open inside the staff page (stage 3): the left menu stays and the real page is shown on the right in a same-site frame, made once and kept while another screen is looked at (so nothing typed in it is lost), and shown again only after a fresh board read says the same person still has that right (on opening it, and on coming back to the tab); a sign-out here or on /my/, or someone else signing in in another tab, makes every staff tab start over (BroadcastChannel `kicks-staff`), and a different member on the board drops every kept screen; on a phone 리그 기록 fills the window with "← 메뉴". Those pages are built with `embeddable` (BaseLayout): framed by /staff/ they drop the site header, footer and season look, links other than /admin/… open in the whole window, and a sign-in link returns to /staff/. [public/_headers](public/_headers) lets only this site frame /admin/* (`frame-ancestors 'self'`) and nobody frame /staff/*. The league and finance screens have no analytics, like the recruiting screen.

- Each role tab: the role's name with this semester's people beside it, small (`.role-people`; nobody = nothing, and never in the left menu: operator's choice, 2027-01-01), the club's shared links (president edits), the role's 인수인계 메모 (하는 일 / 자주 쓰는 링크 / 연락처; the role or the president edits), and its work list in 구분 (areas; seeded per role, more added by the role, renamed by the president), most urgent area first. A task: title, due date (7 days ahead unless the president sets one; the president alone changes title or date, or deletes), optional repeat (매주 / 매달 / 매 학기: ticking it done makes the next round in the same batch; undoing the tick removes that round while untouched), notes (the writer, while still holding the role, or the president edits or deletes). Done this week stays in the list; older under 지난 끝난 일 보기.
- Tables [migrations-members/0013_staff_board.sql](migrations-members/0013_staff_board.sql) in `kicks-members`: `staff_areas`, `staff_tasks` (soft delete, `rev`, `client_id` so a resend adds nothing), `staff_task_notes`, `staff_handover`, `staff_club_links`, and `staff_task_log` (add / done / reopen / edit / delete, `for_other` when the president acts for another role), kept as a record; the page shows nothing from it (its weekly numbers were taken off 전체 on 2027-01-01). Rules [src/lib/staff/board.js](src/lib/staff/board.js): every write re-checks inside its SQL that the person holds that role (or H) this semester, active and not purged; a tick carries `from`, edits carry `rev` (409 otherwise). A purged member's work stays, without a name; someone who wrote or ticked something earlier keeps their name on it after their role ends (only people who held a role can write here). Notes, tasks and the handover are free text and stay through a purge: a deletion request covering them is done by the president editing them. A resend with the same `client_id` must be the same request (`add_key`, SHA-256 of who and what) or it is 409; notes carry `rev` like tasks; `for_other` is read inside the log row's own SQL.
- API [functions/api/staff.js](functions/api/staff.js) (`/api/staff/*`, Worker-first): `GET board`, POST `task/add|check|edit|repeat|delete`, `note/add|edit|delete`, `area/add|rename`, `handover`, `links`; 404 while the Google sign-in is off or off kicksuiuc.com / www; POSTs same-origin + `X-Kicks-Staff: 1` + JSON ≤ 16 KB; no session 401, no staff role this semester 403. The page ([src/pages/staff/index.astro](src/pages/staff/index.astro) over [src/lib/staff/app.ts](src/lib/staff/app.ts)) draws text only, nothing in storage; while the API answers 404 it lists the admin screens as before.
- **전체** (the president only, first in the menu and where the president lands): 마감 지난 일 across every role (oldest first, with the last note), 이번 주 마감 (today to Sunday), and how many people still owe the next meeting an answer (회의 전 답 안 한 사람). Drawn from the same board answer everyone gets. A row opens its task.
- **회의** (after the role tabs, for every staff member; [migrations-members/0016_staff_meetings.sql](migrations-members/0016_staff_meetings.sql), rules in board.js under "meetings"): the next meeting and the record of the ended ones. At most one meeting is not ended (`staff_meetings`, unique on `ended_at IS NULL`): its day and time are set by the president (both may stay unset, never a past day), and the president starts it (held today, Chicago; none planned = one starts now) and ends it (two taps). Agenda items (`staff_agenda`, ≤ 40 characters typed): anyone on the staff puts one there (회의 screen "+ 안건", or 회의에 올리기 on their own role tab), optionally as a question to everyone (의견 모으기; one answer each, `staff_agenda_answers`); whoever put it there (while staff) or the president adds a question later once, or takes the item off while no decision stands on it (409 `decided`). A poll made with "다음 회의 안건으로도 올리기" gets its own item in the same batch (titled as the poll; shown with its result, a closed one as 결정됨: …). 회의 전 할 일 (`staff_meeting_prep`): the president gives one role something to do before the meeting; the role or the president marks it 했어요. A role tab shows what its people still owe the meeting (votes and answers on items not their own, their 회의 전 할 일), with the answer form there; 전체 counts the people who still owe something (회의 전 답 안 한 사람). The meeting itself (president): one item at a time with its votes and answers, 논의 내용 (`talk`, saved when the box is left; only while a meeting is under way, else 409 `not_started`), and decisions — "결정한 것 적기", then a role (its task, due 7 days on) or 기록만; a decision's `item_id` ties it to the item. Ending the meeting attaches every open item and 회의 전 할 일 to it in one batch and closes the still-open polls among its items; from then on they take no writes (409 `closed`) and are its record under 지난 회의 (per item: vote counts, 논의 내용, decisions), newest first, with the decisions written by date before this (`staff_decisions` without an item, [0014](migrations-members/0014_staff_decisions.sql)). Removing a decision (president, two taps, by `rev`) takes the task it made along while nobody has touched it (open, never changed, no note), otherwise the task stays. 요약 복사 (at the end of the meeting and per past meeting) copies `[KICKS 운영진 회의] 1/14 (목)`, a blank line, then `• 안건: 결정 (역할)` per decision in agenda order (no role = no brackets; an item with only a closed poll gives its result; no talk, counts or due dates; `(정한 것 없음)` when nothing was decided). Routes `meeting/next|start|end`, `agenda/add|ask|answer|remove|talk`, `prep/add|done|remove`, `decision/add` (with `item` during a meeting), `decision/delete`.
- **행사** (after 투표, the president only; [migrations-members/0018_staff_events.sql](migrations-members/0018_staff_events.sql), rules in board.js under "행사"): templates (`staff_event_templates`: a name and 1–20 rows of role · task · days before the event, negative = after, −60…180; 개강 행사, 리그 주간 and 종강 시상식 to start; the president adds, changes by `rev` and takes them off, events already made stay; only the president's board answer carries them) and events (`staff_events`). Making one: a template as the president saw it (`rev`, else 409), a name and a day from today on; one batch makes the event, every row's task for its role (`staff_tasks.event_id`, due its days before the day, never before today) and their `add` log rows, so a resend (`client_id`) makes nothing twice. The screen lists upcoming events (tasks done / all, each task opens on its role tab) and 지난 행사. On a role tab an event's tasks are their own group, tagged 행사, "name (M/D)", with no "+ 할 일"; the tasks are ordinary tasks after that (ticked, noted, deleted as usual). Routes `template/save`, `template/delete`, `event/add`.
- **확정 사항** (after 투표 and 행사, for every staff member): everything settled, newest first, by month, with a search box (text, role, source; filtered on the page): every meeting decision (`staff_decisions`, with its role), every closed poll that got votes (`제목 → 결과`; a poll nobody voted in is left out, dated by `closedOn`, the Chicago day it closed or its closing time passed), and what the president wrote in by hand with "+ 직접 적기" (`staff_settled`, [migrations-members/0017_staff_settled.sql](migrations-members/0017_staff_settled.sql): a date not after today and a line ≤ 80 characters; resend-safe by `client_id`; the president deletes one in two taps, by `rev`). No 논의 내용 here: that stays under 지난 회의. Routes `settled/add`, `settled/delete`.
- **투표** (after 회의, for every staff member; [migrations-members/0015_staff_polls.sql](migrations-members/0015_staff_polls.sql), `staff_polls` + `staff_poll_votes`): anyone on the staff makes one, either 선택지 고르기 (one pick each) or 시간 잡기 (every time that works, options `YYYY-MM-DD HH:MM`, kept in time order), with 2–12 options, an optional closing time (Chicago, `closes_at`; it closes by itself then) and "다음 회의 안건으로도 올리기" (`to_agenda`, ticked by default; shown on the meeting agenda once stage 2 has one). A vote is the whole set of one's picks (`poll/vote`, [] takes it back) plus an optional one-line reason (`poll/reason`). Everyone on the staff sees who picked what, the reasons and who hasn't voted yet. Whoever made it (while still staff) or the president closes it early (two taps, by `rev`); a closed one shows 결정됨 with the most-picked option(s). Every write checks inside its SQL that the person is staff this semester and the poll still open. Votes and reasons stay through a purge, without a name, like notes. A dot on 투표 while an open poll waits for my vote.
- **정산** (after 확정 사항, for every staff member; agenda 8-1, [migrations-members/0019_staff_settlements.sql](migrations-members/0019_staff_settlements.sql),
  rules [src/lib/staff/settle.js](src/lib/staff/settle.js), screen [src/lib/staff/settle-screen.ts](src/lib/staff/settle-screen.ts)): money a staff
  member paid for others (a meal), owed back to them, **kept apart from the club ledger** (kicks-finance never sees it). Anyone on the staff
  registers one: a title, the day, where to send the money (optional), members active this semester (never themself), and either a total split
  evenly (`splitEven`; "나도 같이" puts the registrant first, so an extra cent is theirs) or an amount each. **Only the registrant sees and
  handles it**, while they hold a staff role this semester; once they hold none it is the president's (`handedOn`, logged `for_other`), and it
  comes back if they get a role again. Nobody else sees it, the president included. Per share: 받았어요 (paid; an open 송금했어요 report is
  accepted in the same batch), amount (before any money, not while a report waits), 빼기, 확인 취소 (not with a refund), 환불 (the amount
  that went back, never more than paid); add people (someone taken off comes back); 정산 취소 keeps paid shares and cancels the rest (not
  while a report waits). `settlement_reports` (one open per share, partial unique index) are written by My KICKS' 정산 tab and turned down
  here with a reason the person sees (until the share is taken off and put back, judged by the log's order, never by time); a report can only be on the reporter's own share (a composite key) and keeps the amount they saw. Every write carries the share's
  or settlement's `rev` (adding people: the settlement's) and checks inside its SQL that the person still handles it; every change to a
  share moves the settlement's `rev` on too, so a cancel or an add from a screen that hasn't seen it is refused, and an open editor closes
  once its row moves on. The registrant is never a participant (the president handling it may join). Someone else's settlement answers
  like a missing one. `settlement_log` keeps ids and amounts (before / after). A purged person's share stays, without a name. Routes `settle/*`
  and `GET settle/people` in functions/api/staff.js; the board answer carries `settlements`. Tests: `node --test tests/staff-settle.test.mjs`;
  `PLAYWRIGHT_MODULE=<playwright index.mjs> node tests/staff-settle.browser.mjs` (wipes its state).
- Try it: `node d1/recruit_dev.mjs`, then `http://127.0.0.1:8798/staff/` as h@, v@, md@, tr@, pr@, ev@ (a match manager) or member@ example.test (made-up Workspace accounts on the local sign-in page). Tests: `node --test tests/staff-board.test.mjs`; `PLAYWRIGHT_MODULE=<playwright index.mjs> node tests/staff-board.browser.mjs` (wipes its state).
- The older match log (`/match-log/`, `/match-log/import/`) is no longer linked but still works by address. The team-balance pages (`/rate/admin`, `/rate/balance`) are owner-only and deliberately not listed; the president reaches them by tapping "회장" on their own board card.

### Member perks

`/benefits` is the members-only coupon screen ("Member Benefits", linked from
the Partners page) for partner
restaurants; `/benefits/admin` is the staff usage log. Members unlock once per
phone with a shared code (`PERKS_CODE` secret) + their name; each coupon
open is logged in D1 (`perk_redemptions`, same `VISITS_DB` binding) through
`functions/api/perks.js`. **The member code and staff key
(`PERKS_ADMIN_KEY`) are Worker secrets — never put them in this repo.**
Restaurants and offers live in `src/data/perks.json` (`active: false` =
"Coming soon"). Full details, setup and secrets:
[docs/member-perks.md](docs/member-perks.md).

### Player ratings (/rate)

Staff rate players for team balancing on their own phones, with no account.
**Ratings are private**: never in this repo or in public HTML. The scores need
the owner key `RATINGS_OWNER_KEY` (one person — not shared with the board).
Every staff call (`/rate/admin`, `/rate/balance`) needs it; the shared board key
`PERKS_ADMIN_KEY` opens nothing here. The older private tool
outside this repo can still hand its roster here and take results back as text
codes.

- `/rate/admin/` (owner key, kept for the tab as `kicks-ratings-owner-key`): paste the tool's `KICKS-RATE1:` code or one name per line
  ("이름 (신입)" or ", 신입" marks a newcomer) → "링크 만들기" makes a session and copies its rater
  link `/rate/?s=<16-char random id>`. The tool can open the page pre-filled as
  `/rate/admin/#new=<code>`. Per session: raters so far, who rated, "결과 복사"
  (one `KICKS-RES1:` line per rater — base64url JSON `{v, who, p, s, c}`, the
  format the tool reads), delete (two taps; deletes its results too).
- `/rate/?s=<id>`: rater types their name, then answers "who's better?" picks
  (better / about the same / don't know; least-compared player first; 40 at
  least). The 1–5 score tab is hidden; older score answers still count. Saves itself 2.5 s after each change and when the tab is hidden; one
  row per browser (random token in localStorage `kicks-rate-token`), a resend
  replaces it. Draft per session in localStorage `kicks-rate-<id>`.
- API [functions/api/ratings.js](functions/api/ratings.js) (`/api/ratings`,
  Worker-first): staff calls carry `Authorization: Bearer <PERKS_ADMIN_KEY>`;
  rater submits need same-origin + `X-Kicks-Rate: 1`. Validation: 2–80 unique
  names, scores 1–5 in halves keyed by player index, at most 3000 comparisons.
  Sessions close after `SESSION_DAYS` (180). Tables `rating_sessions` /
  `rating_results` in [migrations/0006_player_ratings.sql](migrations/0006_player_ratings.sql)
  (same `VISITS_DB`). Shared client code in [src/lib/rate.ts](src/lib/rate.ts).
- Link-only: `noindex`, not in the sitemap, `Disallow: /rate/` in robots.txt.

One-time setup before deploying: `npx wrangler d1 migrations apply kicks-visits --remote`.
Tests: `node --test tests/ratings.test.mjs`.

### One survey link, edited over time

A survey is meant to be kept and reused: "명단 수정" on /rate/admin edits its
names (POST `{action:'roster'}`). Answers point at name positions, so earlier
names keep their place and are only hidden (`[name, newbie, 1]`); new names go
at the end. Hidden names are skipped in the survey and left off teams, but their
picks still count. Editing also restarts the 180-day clock. The survey page
asks only "who's better?": Send (and auto-save) opens after 40 picks, then
shows a thank-you; people can keep going.

### Team balance (/rate/balance)

Owner-only page (owner key, kept as `kicks-ratings-owner-key` in sessionStorage)
that splits a rating session's players into 3–4 teams; the ratings come from `/api/ratings?s=<id>&results=1` in the browser
and never leave it. Logic in [src/lib/team-balance.ts](src/lib/team-balance.ts),
tests `node --test tests/team-balance.test.mjs`.

- "Who's better?" picks from all raters are pooled (Bradley–Terry, one
  same-as-average pick per player as a prior) and put on the 1–5 scale using the
  1–5 scores when 5+ players have them (same mean/spread); with picks only,
  by rank onto the score guide's rough shares (1 ≈ bottom 12.5% … 5 ≈ top 12.5%).
  The survey page asks only "who's better?" (the score tab is hidden), so a
  picks score from 2+ people counts as enough on its own (no 재평가 / newcomer
  default range). A player
  with 3+ picks from 2+ different people gets that as one extra rating (the
  roster shows "비교 3.47 (4명·12번)", or "부족" when short). Off switch under
  "설정 더 보기" (`pickScores` in team-balance.ts).
- Score = mean of the staff ratings (not rounded); ratings ≥1.5 apart are flagged
  "이견". Newcomers with fewer than 2 ratings use the chosen default range
  (2~3.5); existing players with fewer than 2 are flagged "재평가".
- Groups: the top T players are group 1, the next T group 2 (staff can override).
- Must hold: team sizes differ by at most 1; locks stay. Base rules: newcomer
  counts differ by ≤1, one of each group per team, ≥1 GK per team. Relaxed in
  stages, each tried at a 0.15 then 0.25 average gap: base → newcomer spread 2 →
  group compensation → GK.
- Position (DF/MF/FW): main position from `player_profiles.json`, staff pick it
  for newcomers. Soft rule: defender and forward counts differ by ≤1 per team.
- Plans are ranked by broken rules, gap (0.05 steps), position spread, top-group gap, attendance,
  newcomer gap, repeated teammates from last league, exact gap. Seeded search,
  up to 3 plans.
- Attendance isn't tracked for now: every week starts as "coming" (✓).
- Week check per team: confirmed ≥7 ok; confirmed + expected ≥7.5 expected;
  possible <7 short (confirm blocked). "확인" plans need a written reason.
- Answers from other surveys are pooled for the players they share with the
  picked one (matched by name; others' answers about players not in it are
  dropped). Each such survey has an on/off box under the picker (on by default,
  kept in the saved settings as `pool`).
- "사람별 응답 보기" (step 1) lists each person's scores and picks; "계산에서 빼기"
  leaves that person out of every score; tapping a player in someone's card
  leaves just that person's answers about that player out (scores and picks).
  Both are kept per session in localStorage; the stored answers never change.
- Staff inputs (GK, positions, locks, weeks; per-player ones keyed by name) are
  kept once in localStorage `kicks-balance-settings` (first load falls back to the
  older per-roster key), so they carry over when names change; the
  leave-outs ("계산에서 빼기", single players) are kept once for all surveys in
  `kicks-balance-leaveouts`; confirmed records in `kicks-balance-records`
  (last 20). CSV export has team and name only.
- Last-league attendance and teams come from public player data at build time.

### Languages (EN / 한)

The site is bilingual. Every translatable string is rendered in **both**
languages and CSS shows only the one matching `<html lang>` — switching never
re-renders anything. Pieces:

- [src/components/T.astro](src/components/T.astro): `<T en="..." ko="..." />`
  (or `slot="en"` / `slot="ko"` fragments for text with links); `as="p"` etc.
  picks the wrapping element.
- [src/lib/i18n.ts](src/lib/i18n.ts): `formatShortDate` ("Sun, Sep 27" /
  "9월 27일 (일)"), `weekLabel`, and `bilingualHtml` for text written by
  client-side scripts.
- The inline script at the top of
  [BaseLayout.astro](src/layouts/BaseLayout.astro) picks the language before
  first paint: a saved choice (localStorage `kicks-lang`) wins, otherwise
  Korean browsers get Korean and everyone else English. It also defines
  `window.kicksSetLang` (used by the header's EN | 한 button) and fills
  translated attributes from `data-i18n-attrs`. No JavaScript = English.

**Stays English in both languages, on purpose**: the hero slogan and brand
labels (logo, "KOREAN-INSPIRED FUTSAL COMMUNITY · UIUC", hero footer), badge and
play-style tag names (except Brace → 멀티골), and hand-edited JSON content
(partner names, video titles). The transfer banner has `heading` (Korean)
and `heading_en` in transfer-news.json. Schedule titles
are translated through an optional `title_ko` on each schedule.json entry
(league weeks build their own title). The nav menu, headings, section labels, sentences, buttons,
table labels, empty-state messages and badge descriptions are translated. When adding new visible
text, add both versions.

### Design

**KICKS 2.0** (branch `redesign-kicks-2`, merged in the winter break): white
background, content centered at 1240px, black logo in the middle of the header
(`public/kicks-logo-black.webp`) with EN | 한 on the left and Join KICKS on the
right, one menu row, an olive notice strip, olive footer. Inter Tight for menu,
titles and numbers, Pretendard for body text (both bundled from npm). Olive
`#3f5128` is the one accent; corners are square except avatars, badges and
team dots. Shared look and building blocks (`k-page`, `k-h1`, `k-chip`,
`k-btn`, `k-card`, `k-table`, `k-tabs`, `k-team-dot`, the mini-game layout)
live in [src/styles/shell.css](src/styles/shell.css), loaded after
`global.css`; page-specific styles sit in each page. No small caps labels over
titles, no emoji in page chrome, and the hidden attribute always hides.
Missing pages are served `dist/404.html` (`assets.not_found_handling` in
wrangler.jsonc).

**Keep the current design and styling by default.** Don't introduce a new
CSS framework, restyle components, or change the color palette
(`src/styles/global.css`) unless explicitly asked to.

## Commits

Everything that lands on `main` must show as **Verified** on GitHub under
Jhong1003. Never push straight to `main`. The Git and GitHub steps are run for
the owner (`git`, `gh`, signed in as Jhong1003), each only after the owner
approves it:

1. Commit on a branch as **Jihwan Hong
   <330735776+Jhong1003@users.noreply.github.com>**, and only him. Branch commits are **unsigned** (`git config --local
   commit.gpgsign false` first): a signing key that isn't on the Jhong1003
   account would make GitHub label them "Unverified".
2. Show the owner the final diff and the test and build results first.
   **Commit, push and opening the pull request go ahead together on one
   approval.** The PR title and body say what changed and how it was
   verified, nothing else.
3. **Merging needs its own approval, and merging is deploying**: Cloudflare
   Workers Builds deploys every push to `main` to the live site, and there is
   no branch protection. Say so when asking. Right before merging,
   check that the PR's head is exactly the code that was approved and that
   the tests and `npm run build` pass on it. The "PR checks" CI
   (.github/workflows/ci.yml) must have passed for that head against the
   current `main` (if `main` moved since, a re-run is not enough, as it tests
   the old `main`: update the branch from `main` so the check runs again); it
   is not enforced by GitHub, so confirm it before merging. Then squash-merge
   (`gh pr merge --squash` with an explicit subject and body), so GitHub signs
   the squash commit and `main` gets one Verified commit merged by Jhong1003.
   Delete the branch afterwards.
4. After merging, check the Workers Builds result on the merge commit and that
   the live site works, and report both.

**Jihwan is the only name on the work.** Commit messages, PR titles and
descriptions, and squash-merge messages carry no co-author trailers, session
lines, or tool-generated footers. Pass an explicit message when squash-merging
so nothing from the branch commits is carried over.

The data workflows (`update-data.yml`, `publish-forecasts.yml`) still push
their own bot commits to `main` — those are fine as they are. Don't rewrite or
force-push already pushed history to change authors or signatures —
`forecasts/*.csv` relies on commit history as its publication record.

## Development

When starting the dev server, use background mode:

```
astro dev --background
```

Manage the background server with `astro dev stop`, `astro dev status`, and `astro dev logs`.

## Documentation

Full documentation: https://docs.astro.build

Consult these guides before working on related tasks:

- [Adding pages, dynamic routes, or middleware](https://docs.astro.build/en/guides/routing/)
- [Working with Astro components](https://docs.astro.build/en/basics/astro-components/)
- [Using React, Vue, Svelte, or other framework components](https://docs.astro.build/en/guides/framework-components/)
- [Adding or managing content](https://docs.astro.build/en/guides/content-collections/)
- [Adding styles or using Tailwind](https://docs.astro.build/en/guides/styling/)
- [Supporting multiple languages](https://docs.astro.build/en/guides/internationalization/)


### Championship simulator

`ChampionshipSimulator.astro` runs only in the browser, using
`src/lib/championship-simulator.ts` and `src/lib/standings.ts`. Python's
`rank_team_rows` and the browser read the same `ranking_criteria` through
league-config → generated leagues.json. Shared cases in
`tests/standings-cases.json` verify both ranking implementations.
Player Stats keeps its existing consecutive visible ranks.

Every week (including week 4) has three matches per pair of teams, nine
matches overall and six per team. Four weeks total 36 matches / 24 per
team. `matches_per_pair_per_week` records this in league-config. There is
no knockout or separate final: cumulative week 1–4 standings decide the
championship. The final-week win points still apply.

Future goals are independent Poisson draws using the **same Poisson v1
team strengths as the published match forecasts** (src/lib/poisson-model.ts,
docs/forecast-protocol-v1.md §4.2): μ = the current league's completed-match
goals / (2 × completed matches); each team's attack/defense is shrunk toward
μ with k = 6; a team scores λ = attack · opponent's defense / μ. No other
league or home advantage is used. Early in a league the shrinkage keeps
teams close to equal. User scenario scores never change the strengths.
Participation stays at its current,
pipeline-rounded value. All four criteria tied means each co-leader gets
1 / number-of-co-leaders championship credit. UI percentages are mean
credit, not probability of sole victory or inclusion in a shared title.

The documentation records sample-size and model limits and the lambda
formula; the website shows only read-only results. The core calculation
API retains exact future score overrides for tests and other callers.
No observations blocks random simulation; a fully specified scenario can still be evaluated.
Lambda zero generates only 0–0. Finished leagues and fixed scenarios are
evaluated without random trials. Other scenarios run 10,000 trials in
small batches to keep the browser responsive.

Missing/TBD fixtures are filled as virtual pair slots within each league
and week, without modifying Sheet data, JSON, or assigning real match ids
to guesses. Duplicate/conflicting fixtures block simulation. Completed
match totals are accumulated exactly once; standings supplies participation.

Verification (offline):
- `python3 -m unittest discover -s tests -p 'test_*.py'`
- `node --test tests/championship-simulator.test.mjs` (Node 22.18+ for native
  TypeScript stripping, or Node 22.12+ with `--experimental-strip-types`)
- `npm run build`


### Title scenarios (우승 경우의 수)

`/league/<league>/scenarios/` ([src/pages/league/[league]/scenarios.astro](src/pages/league/[league]/scenarios.astro),
logic in [src/lib/title-scenarios.ts](src/lib/title-scenarios.ts), tests in
`tests/title-scenarios.test.mjs`): what each team needs from the final week, and a
"Try it yourself" board where each remaining match can be set to win/draw/loss.
**Exact and points-only** — every W/D/L combination of the remaining matches is
enumerated (3^9 = 19,683), no model, no randomness, no guessed scores, so it never
contradicts `titleStatus`. A tie on points is shown as "tied → participation
decides" and never settled here, because the final week's attendance still moves
participation. Per team: `clinchWins` (fewest own wins that guarantee being alone on
top whatever else happens → "자력 우승"), `minWins` (fewest wins that can still leave
it alone on top with help), `tieOnly`. Offered only when every remaining match is in
the final week (`scenarioAvailable`); the Title Chances block then links to it
("우승 경우의 수 보기"). After the league ends the page keeps the eve-of-final-week
picture (`scenarioSetup` "archive": final-week matches reset, participation from
`standings_history` week final−1) with the real results pre-filled; the link reads
"마지막 주 전 우승 경우의 수". A board state is shareable: `?s=` holds one letter
per remaining match (H/D/A, `-` = open).

### Home-screen app (PWA)

The site installs to a phone's home screen: [public/manifest.webmanifest](public/manifest.webmanifest)
(standalone, club green `#3f5128`), icons in `public/icons/` (192/512 + a maskable
512, the favicon ball on green), and theme-color / apple-mobile-web-app tags in
`BaseLayout.astro`. `/app` ([src/pages/app.astro](src/pages/app.astro), linked from
the footer as "앱 설치") shows the one guide that fits the visitor: already
installed, KakaoTalk in-app (button reopening the page through
`kakaotalk://web/openExternal`), Instagram in-app, iPhone (Safari → Share → Add to
Home Screen), Android (Chrome's one-tap install via `beforeinstallprompt`, or ⋮ →
Install app), and on a computer only a pointer to open it on a phone (no desktop
install — the app is for phones). No service worker / offline support yet.

### Match reactions

Each finished match card in Match Results (`WeeklyResults.astro`) has four emoji
buttons — 🔥 fire, 😂 laugh, 😭 cry, 👏 clap — with a running count. Counts live
in D1 (`match_reactions`, [migrations/0003_match_reactions.sql](migrations/0003_match_reactions.sql),
same `VISITS_DB` binding) behind [functions/api/reactions.js](functions/api/reactions.js)
(`/api/reactions`, Worker-first): `GET ?league=<id>` returns every count for that
league in one call, `POST {match, reaction, delta: 1|-1}` adds or takes one back
(never below 0; same-origin + `X-Kicks-Reaction: 1` header check like visits).
**Aggregate only** — no visitor ids, IPs or timestamps; which buttons a browser
pressed is kept in that browser's localStorage (`kicks-reactions`), so it's a
light toggle, not a vote anyone has to trust. The rows stay hidden until the
counts load, so nothing shows if the API or table is missing. One-time setup:
`npx wrangler d1 migrations apply kicks-visits --remote`. Tests:
`node --test tests/reactions.test.mjs`.

### Keeper game

`/keeper` ([src/pages/keeper.astro](src/pages/keeper.astro), reached from a "Keeper
Challenge" card in the homepage's MINI GAMES row (between the standings and the photos,
beside the Free Kick card; each card shows its game's current #1 from the API named in
its `data-game-leader` and a still of the game, `public/keeper/card.webp`);
not in the main menu or the footer) is a small goalkeeper reaction game in the site's flat 2D colours
(canvas). Shots go to one of five spots — four corners and the middle. **Corners
are a swipe toward that corner; the middle is a tap, or simply staying put**, since
the keeper starts there. Keyboard: Q E Z C corners, Space/S middle. Three goals end
the run (at most 30 shots, each a little faster).

Judging is the same from the first shot, in
[src/lib/keeper/rules.js](src/lib/keeper/rules.js) (shared by the page and the
Worker): right corner within ±`PERFECT_WINDOW` (50 ms) of the ball arriving =
**perfect save** (200), the right corner at any other time in the shot's window
(from the shot starting until `SAVE_WINDOW`, 100 ms, after the ball arrives) =
**save** (100), the wrong way or no dive = **goal**. An early dive to the right
corner is a save on purpose: the keeper is drawn there, so calling it a goal looked
broken. Middle shot: a tap within ±50 ms = perfect, any other
tap or no move at all = save, diving to a corner = goal. A streak adds +10 per three
saves in a row (capped at +100). One move per shot: a second move on the same shot
is ignored by the page and rejected by the Worker.

**Scores are replayed, never trusted.** [functions/api/keeper.js](functions/api/keeper.js)
(`/api/keeper`, Worker-first, same-origin + `X-Kicks-Keeper: 1`) hands out a seed
on `POST {action:"start", name}`; the browser sends only its moves on
`POST {action:"finish", id, version, inputs}` and the Worker replays them with the
same rules. A run is single-use, tied to the browser's `kicks-keeper` cookie (an
HttpOnly random id, no account), refused if finished faster than it could have been
played or more than 130 s after starting. `GET` returns the top 20 and this browser's
best + rank. Tables `keeper_runs` / `keeper_scores` in
[migrations/0004_keeper_arcade.sql](migrations/0004_keeper_arcade.sql) (same
`VISITS_DB`); **one best per browser**, kept only when beaten. The board then shows
**one row per name** (trimmed, ASCII case ignored): the best score under that name, so
the same nickname from several browsers appears once. This is done at read time; no rows
are deleted. Names are typed
nicknames (1–16 letters/numbers/space . _ -), not verified identities. Changing the
rules changes every replay: bump `VERSION` and treat old scores as a separate board.
If the API is down the game still plays as an unranked practice run.

One-time setup before deploying: `npx wrangler d1 migrations apply kicks-visits --remote`.
Tests: `node --test tests/keeper.test.mjs` (rules, plus the API against real SQLite
via `node:sqlite` with the migration applied).

The keeper's head is a team player's photo, `public/keeper/face.webp`: the face
and hair cut out with a transparent background (made with Apple Vision's
foreground mask, then trimmed to the head), 200 px tall, drawn with the chin on
the neck. The page falls back to a drawn head if it fails to load. The keeper
wears the KICKS home kit (cream shirt with olive V-neck, sleeve stripes and
cuffs, KICKS wordmark, K mark and crest; olive shorts; white socks with olive
hoops). The crest is `public/keeper/crest.webp`, cut from `public/kicks-logo.jpg`. Swap that file to change the face, with the player's agreement.

### Free kick game

`/freekick` ([src/pages/freekick.astro](src/pages/freekick.astro), the second card in
the homepage MINI GAMES row, still `public/freekick/card.webp`) is ten free kicks seen
from behind the kicker: a wall of opponents (2 → 4 players, jumping from the 3rd
kick), the same KICKS keeper as `/keeper` (face, kit, figure), and a kicker in the
home kit with a run-up, strike, follow-through and a cheer or hands-on-head. Drawing
is in [src/lib/freekick/draw.ts](src/lib/freekick/draw.ts); everything that decides
a result is in [src/lib/freekick/rules.js](src/lib/freekick/rules.js), shared by the
page and the Worker.

**Controls are one swipe up from the ball, measured in canvas units** (640 × 560, so a
phone and a desktop read the same gesture alike):

- **Aim** = where the finger lifts, on the goal plane. A short flick that stops below
  the goal is carried on in its own direction to 1.65 m, capped just outside the posts
  — phones mostly get short flicks, and aiming by the end point alone sent them into
  the wall.
- **Power** = the fastest 50 ms of the swipe (2.5 canvas px/ms ≈ a normal phone
  flick), not the last moment: fingers slow or pause before lifting, which read as
  minimum power. Harder arrives 0.8 m higher per 100% over `V_REF`, softer 2 m lower per
  100% under it, so a soft chip can't float over the wall.
- **Curl** = how far the line bows from straight, after ignoring a 4% bow (a thumb
  arcs anyway); the ball sets off the way it bows and bends back.
- The dip scales with speed², so **the path keeps its shape at any power** — a soft
  shot is slower and lower, never a loop off the screen.

A kick ends at the first thing the ball meets: wall (jumping walls can be gone
**under**), post/bar (a 6 cm band), over, wide, keeper (reach grows after a reaction
time, later if the wall hid the ball, quicker every kick) or goal. A goal is 100 plus
**bonuses** (`BONUS`: top corner, banana kick, cannon, under the wall, long range,
fingertip), times the streak (×1, ×1.5 … ×3), a **golden ball** (×2, now and then) and
the **last kick** (×2). Wind (from the 4th kick) pushes the ball sideways and isn't
aimed for; the page shows its direction. The headline climbs with the final points
(골! / 나이스 골! / 원더골! / 월드클래스!); a goal whose bonuses reach 250 also gets
confetti and a slow-motion replay. Shake, net ripple, fire trail, confetti and replay
are visual only.

**Scores are replayed, never trusted**, as for the keeper:
[functions/api/freekick.js](functions/api/freekick.js) (`/api/freekick`, Worker-first,
same-origin + `X-Kicks-Freekick: 1`, cookie `kicks-freekick`) hands out a seed on
`POST {action:"start", name}` and replays `POST {action:"finish", id, version, swipes}`
— exactly ten swipes of integer `[ms, x, y]` points. A run is single-use, refused under
20 s or over 30 min. Tables `freekick_runs` / `freekick_scores` in
[migrations/0005_freekick.sql](migrations/0005_freekick.sql); one best per browser, the
board one row per name (same read-time rule as the keeper). Changing anything in
rules.js changes every replay: bump `VERSION`.

One-time setup before deploying: `npx wrangler d1 migrations apply kicks-visits --remote`.
Tests: `node --test tests/freekick.test.mjs`. In `astro dev` (no Worker) the game plays
as practice; `window.__fkSeed` fixes the seed there for screenshots.

### Match Forecasts

`MatchForecasts.astro` (League page Overview, between Match Results and Title
Chances) shows the forecasts for a league's earliest week with a fixture not
yet completed (its last week once every fixture is done) from
[forecasts/forecasts.csv](forecasts/forecasts.csv), read at build time by
[src/lib/forecasts.ts](src/lib/forecasts.ts) (`?raw` import). **One stacked bar
per pairing** (team colors, gray for the draw), percentages rounded for display
only. One model is shown, never two: `displayRows` picks `poisson-v1` whenever
that week has it, so week 1 shows the baseline and every week after it shows
the Poisson forecast. The baseline keeps being published and scored — it's what
the protocol's skill scores are measured against — but it ignores who is playing
and would draw an identical bar under all three pairings, so model comparison
stays in the repo (protocol doc + scorecard), the same split already used for
scoring and interpretation. The "Forecast method" box describes only the model
on screen, plus the small-sample caution while it applies — nothing else.
It is the one place the page explains itself, so it stays short: an entry
about the before-kickoff publication rule was added and then cut as more
than a member reading the bars needs. Pairings appear in the same
order and home/away way round
as that week's fixtures (`orderLikeFixtures`, src/lib/forecast-order.ts, display only — the
CSV keeps id order). Hidden while that week's forecasts aren't published yet;
the "every pairing has the same forecast" note shows only for week 1. The CSV is
the publication record under [docs/forecast-protocol-v2.md](docs/forecast-protocol-v2.md):
append-only, committed before each Friday 23:59 deadline — the site never
writes to it.

### Weekly forecasts (protocol v2)

[scripts/make_forecasts.mjs](scripts/make_forecasts.mjs) makes one league
week's published forecasts and appends them to `forecasts/forecasts.csv`
(match: `baseline` + `poisson-v1` from week 2) and
`forecasts/title_forecasts.csv` (title: week-1 `baseline` 1/n, then
`poisson-v1-title`, 100,000 runs, seed derived from league+week and stored).
It reads the committed `src/data/*.json` (so the Sheet's results must have
gone through the data update first), uses the same
[src/lib/poisson-model.ts](src/lib/poisson-model.ts) and simulator as the
site, freezes participation from `standings_history.json` at week N−1,
refuses after the Friday 23:59 Chicago deadline, refuses if week N−1 isn't
fully scored, and never re-publishes a (league, week, model).
[.github/workflows/publish-forecasts.yml](.github/workflows/publish-forecasts.yml)
runs it with `--next` on Thursday and Friday evenings (Chicago) and commits
the CSVs; a failure email means results are missing — enter them and re-run
it from the Actions tab. It also runs after every successful "Update League
Data" run with `--auto`: the newest league's earliest week with no score yet,
published only if nothing for that (league, week) is in either CSV; mid-week,
already published or past the deadline exits quietly without writing. Try it on a finished league with
`--dry-run --replay`. `tests/forecasts.test.mjs` checks the CSV invariants.

### Goal events

`src/data/goal_events.json` (generated by `build_goal_events`) is the only
file with **per-goal** detail: one row per goal, in match then minute order,
with ids rather than names.

```json
{ "league": "FA26-L2", "week": 1, "match_id": "FA26-L2-W01-M01", "minute": 4,
  "scorer_id": "P024", "assist_id": "P021", "own_goal": false,
  "team_id": "T3", "scorer_team_id": "T3" }
```

- **`team_id` is the team whose score went up; `scorer_team_id` is the team
  the scorer actually played for that week** (from their `player_stats` row,
  since players change teams mid-league). They differ exactly when
  `own_goal` is true. Both are stored so nothing downstream has to
  re-derive the own-goal rule — getting that backwards is the easiest
  mistake to make here.
- **Two things can be missing, and every reader has to cope with both**: a
  league recorded as weekly totals has no rows at all (all of FA26-L1), and
  a league from before minutes were written down has rows with
  `minute: null`. Treat a null minute as "not known", never as minute 0.
- **`minute` is the elapsed minute of the match**, 1..`match_minutes`
  (league-config, 12 — one period, no half-time). The mistake it invites is
  a wall-clock reading: a goal at 17:08 in a match that kicked off at 17:04
  is minute 4, not 8. `check_goal_events` in `validate_data.py` enforces the
  range, fails a week where some goals have a minute and others don't
  (all-or-nothing per week, which is what catches one row left blank), and
  warns on two goals in the same minute of one match.

**Each goal also carries `roles`** (`_tag_goal_roles`), what it did to the
score, by replaying the match's goals in order. A goal can hold more than one:

- `opener` — the first goal of the match.
- `equalizer` — levelled the score for a team that was behind.
- `comeback` — put a team **that had been behind in this match** in front.
  Going ahead from level having never trailed is not a comeback and gets no
  role; that case is usually the `winner` anyway.
- `winner` — the goal the winning team was never caught after: their
  (loser's final score + 1)-th. Needs a completed, non-drawn match, so it's
  the one role a fixture in progress can't have.

A match whose goals aren't all timed can't be replayed, so every goal in it
gets an empty list rather than a guessed order. **Own goals are tagged** —
the score has to move — **but never counted for the scorer**
(`_goal_role_counts` skips them), the same rule that keeps own goals out of a
player's `goals`.

**None of this goes on a player page.** Three attempts shipped and each was
spotted from the site within the hour: counting every role a goal held made a
two-goal player read as three, because a 1-0 match's only goal is both the
opener and the winner; counting one role per goal (most consequential first)
fixed the total and then hid that another player's three goals had all been
openers; listing a line per goal was right but long. A single winning-goal
count, the stat the official leagues keep (GWG, 결승골), was correct and still
earned its space no better than the Late Winner badge already does. The roles
stay in the data; a profile says nothing about them.

`_goal_role_counts` is read only by the two badges, which ask whether a player
ever scored such a goal rather than how many: `comeback_king` (a comeback goal)
and `late_winner` (a winning goal from `LATE_WINNER_FROM_MINUTE`, 10, on). Like
Brace, they start in FA26-L2.

Read so far by the team page's late-goals corner (`src/lib/team-profile.ts`,
`lateAxis`: a team's share of goals from minute `LATE_FROM_MINUTE` on,
excluding own goals at both ends of the fraction, on a fixed scale that fills
at 2/3 and stays empty below `LATE_MIN_GOALS` timed goals). Per-match badges
(`brace`/`hat_trick`/`poker`) still read the raw sheet tab through
`_max_match_goals`, not this file.

`TitleChanceHistory.astro` draws the published title chances per week from
`title_forecasts.csv` once a league has two published weeks: frozen numbers, no
scores (its table repeats the chart's numbers, so it is kept for screen
readers and taken off the page) — scoring and interpretation stay on GitHub. It renders **inside** the
Title Chances block (`ChampionshipSimulator.astro`) **in a popup**, opened by
a "주차별 변화 그래프 보기" link under the percentages — the same pattern as
the points race under Match Results, so the page has one way of saying
"there's a weekly chart behind this". Both popups are
[ChartDialog.astro](src/components/ChartDialog.astro), which holds the dialog
markup, behaviour (opened by any `[data-race-open="<id>"]`, focus returned on
close) and styling once; `PointsRaceDialog.astro` is a thin wrapper over it.
The chart was tried inline under the percentages and then beside them in two
columns; both made a tall block that had to be aligned by hand against a
column of rows, and the popup is what the page already does elsewhere.
Deliberately **wordless**: just "주차별 변화" and the chart. There is no sentence
explaining that these were published before kickoff (the table's caption says so
for screen readers only, visually hidden) — the members' page shows the numbers,
and what they mean belongs in the repo. Don't add explanatory copy back here.
They match while a week's forecast is published but unplayed, and part company
as soon as results land: the live numbers above move with the data, the ones
below stay frozen at what was committed before kickoff. That contrast is the
point of showing them together.

### League sections and Title Race UI

League pages keep their existing paths and offer OVERVIEW / PLAYER STATS
sub-navigation. Overview reads **past then future**: League Table → Match
Results → **Forecasts**, the last being one section
(`league-forecasts` in `LeagueView.astro`, `<h2>예측</h2>`) holding Match
Forecasts, Title Chances and the week-by-week chart as `h3` blocks
(`.forecast-block`). They were three stacked `h2` sections of bars and
percentages and read as three of the same thing; they all come from the same
model, so they are one. Each keeps its own id (`#forecasts`, `#title-race`),
so existing anchors still work. The old wording below still describes the
panels; Overview contains League Table → Match Results → Title Race;
Player Stats contains the unchanged full leaderboard with consecutive ranks.
`#player-stats` selects that panel; `#overview` or no hash selects Overview.
The existing `#player-stats-title` anchor also selects Player Stats.
`?week=N#results` opens Overview and preserves the existing week selection.
Tabs retain query parameters and support reload, history navigation and
keyboard controls. Without JavaScript, both sections remain available.

Title Race automatically runs the existing 10,000-trial simulation once per
page load. Team rows stay in generated official standings order, including
tied teams' presentation order; only percentages and bars change. Teams
without standings rows are appended in league team order. "Title Chances" (우승 확률) is the
primary heading, with no subtitle or interactive controls.

Each team's figure goes through `titleStatus` / `formatTitleChance` in
`src/lib/championship-simulator.ts`: a team that can't reach another team's
current points even by winning every remaining match shows **Eliminated /
탈락**, a team whose points no one else can reach shows **Clinched / 우승
확정** (both decided by points alone, no randomness; a possible points tie
stays open because the tiebreakers can still change). Otherwise the
simulated share is shown, with anything under 0.1% as "<0.1%" and over 99.9%
as ">99.9%", so 10,000 runs never display a misleading 0.0% or 100.0%.

The site shows a read-only result, a simulations / remaining matches line,
and a model line saying team strength comes from this league's goals (same
model as Match Forecasts). Those two lines were three: the model line and a
small-sample caution moved into **Match Forecasts' "Forecast method" box**,
which already explains the same model, and the caution now covers both views
in one place (`smallSample` in `MatchForecasts.astro`, shown while fewer than
half the league's matches are played and gone by itself after that). Three
footnotes stacked under one short list of percentages was most of what made
this part of the page feel heavy — keep new explanation in the method box.
The model itself is never softened to suit the output: k and every
other Poisson v1 parameter are fixed for the whole league by
[docs/forecast-protocol-v2.md](docs/forecast-protocol-v2.md), and the k = 3/6/12
sensitivity check is a post-season analysis. If these percentages ever look
overconfident, change how they're presented, not the model mid-league. Scenario inputs, Run/Reset and
How it works are removed from the UI; unused UI event handlers and styles
are removed too. Tab changes do not rerun the simulation. Detailed model
assumptions remain documented above. The core simulator still supports
fixed scores for callers and tests, but the website does not expose them.
Exact/no-data states are labeled without claiming 10,000 random trials.

Every PR also opens the main pages (desktop and phone width) in Chrome: `node tests/pages-smoke.browser.mjs`
(after `npm run build`; same `PLAYWRIGHT_MODULE` rule), part of the "PR checks" CI.

The same CI step runs `node tests/league-ui.browser.mjs` (after `npm run build`, same
rule): every league's page in Chrome — tabs, direct and week links, back/forward,
standings, scores, player ranks, title chances, phone widths, no JavaScript. What each
page must show is worked out from `src/data`, so never write a league, week, team or
number into it: it has to pass before a league's first match, in the middle and after
its end.
