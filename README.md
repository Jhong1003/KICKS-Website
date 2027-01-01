# KICKS — UIUC Futsal Community

The official website of **KICKS** (Korean-Inspired Community for Kicking Sports),
a student-run futsal community at the University of Illinois Urbana-Champaign:
**[kicksuiuc.com](https://kicksuiuc.com)**

The club runs a weekly league (three teams, re-drawn every league) and records
everything on their phones. This repository turns those records into the site:
standings, results, player profiles and badges, published forecasts, and an
archive that keeps every past league.

## What's on the site

- **League** — standings, results by week, a points-race chart, match
  forecasts published before each week, and title chances from a Monte Carlo
  simulation (same Poisson model as the forecasts).
- **Teams & players** — per-league team pages and player profiles with
  week-by-week stats, a play-style tag and badges. Profiles never rank or rate
  players against each other.
- **Archive** — Hall of Fame, club records, KICKS Wrapped (a per-player recap
  of each finished league), gallery albums, and password-protected full-match
  videos.
- **Club** — schedule, board members, partners, and a member benefits page.
- Bilingual (English / 한국어), static, and mobile-first.

## How it works

```
League database ──► scripts/validate_data.py ──► scripts/update_data.py ──► src/data/*.json ──► Astro build ──► Cloudflare
(published CSV)   (checks the sheet;           (standings, profiles,                         (static site)
                   bad data never ships)        badges, history)
```

- **GitHub Actions** runs the pipeline on a schedule (more often on match
  nights) and commits the JSON only if it changed; the push deploys the site.
- **Forecasts** (`scripts/make_forecasts.mjs`, `forecasts/`) are appended to
  CSV files and committed before each week's deadline, so the record of what
  was predicted, and when, is the git history. Protocol:
  [docs/forecast-protocol-v2.md](docs/forecast-protocol-v2.md).
- **Tests** (`tests/`) cover the ranking rules (shared Python/JS cases), the
  simulator, the forecast model and CSV invariants, team stats, and the
  member-benefits API.

## Tech stack

Astro (static, plain `.astro` components) · plain CSS · Python + pandas for
the data pipeline · Node for forecasts and tests · Cloudflare Workers + D1 for
the member-benefits API · GitHub Actions.

## Project structure

```text
src/pages/        one route per file (league, players, teams, gallery, ...)
src/components/   Astro components
src/lib/          shared logic (standings, simulator, Poisson model, badges, ...)
src/data/         generated JSON + a few hand-edited files (see AGENTS.md)
scripts/          League records → JSON pipeline, validation, forecasts
forecasts/        published forecast records (append-only CSV)
functions/, worker/   member-benefits API (Cloudflare)
tests/            Python and Node tests
docs/             forecast protocol, member benefits
```

Full developer notes (data rules, ids, leagues, badges): [AGENTS.md](AGENTS.md).

## Commands

All commands are run from the root of the project, from a terminal:

| Command                   | Action                                           |
| :------------------------ | :----------------------------------------------- |
| `npm install`             | Installs dependencies                            |
| `npm run dev`             | Starts local dev server at `localhost:4321`      |
| `npm run build`           | Build your production site to `./dist/`          |
| `npm run preview`         | Preview your build locally, before deploying     |
| `npm run astro ...`       | Run CLI commands like `astro add`, `astro check` |
| `npm run astro -- --help` | Get help using the Astro CLI                     |

---

# 운영 가이드 (Operations)

아래는 동아리 운영진이 기록과 사이트를 관리할 때 보는 문서예요.

## Updating League Data

The League pages (standings, match results/fixtures, and the player leaderboard)
read from `src/data/league_table.json`, `src/data/matches.json`,
`src/data/week_summaries.json`, and `src/data/player_leaderboard.json`. The
Players pages read from `src/data/player_profiles.json`, and league metadata
(teams, colors, which league is the latest) comes from `src/data/leagues.json`.
All of these are generated from the club's league records (the approved weeks of the
`kicks-league` database, see `scripts/league_source.py`) by `scripts/update_data.py` — don't edit them by hand.

A season can have several **leagues** (FA26 has `FA26-L1` and `FA26-L2`), each
with its own teams, restarting at week 1. Everything is computed **per league —
nothing is ever summed across leagues.** `/league` shows the latest league (the
most recent one with at least one scored match) and `/league/FA26-L1`,
`/league/FA26-L2`, … are shareable pages for each league.

**One-time setup:**

```sh
pip install -r requirements.txt
```

**After a week is approved on `/admin/`**, regenerate the JSON files:

```sh
python scripts/update_data.py
```

Then restart/refresh the dev server (or rebuild) to see the changes.

This also runs automatically on a schedule and pushes the result straight to
`main` — see "자동 업데이트 (GitHub Actions)" below. Running it locally is
still useful for previewing changes before they'd go live, or for
troubleshooting.

**Scoring/ranking rules** (implemented in `scripts/update_data.py`, per league;
the numbers live in `src/data/league-config.json`, not in code):

- League points: `win_points` (2) for a win, `final_win_points` (3) for a win in
  the `final_week` (week 4) or later, `draw_points` (1) for a draw, 0 for a loss.
  A league can override any of these — see `league-config.json`.
- League table ranking is points → participation rate → goal difference →
  goals for, all descending (`ranking_criteria` in league-config). Full ties
  share competition ranks (1, 1, 3); team ids do not break sporting ties.
  Participation follows the `_participation_rates` docstring. A league's roster is the `active` players
  who have at least one `player_stats` row in that league.
- Player leaderboard ranking is attacking points → goals → assists →
  attendance (more weeks attended wins), all on that league's totals — not a
  per-game rate, since missing a week is a missed attendance, not something
  to reward. "Attendance" itself is reported as weeks attended out of weeks
  played so far in the league (`GAMES_PER_WEEK = 6` games per week attended).
  One row per player per league even if they changed teams mid-league — the
  Team column shows their current (most recent) team in it, and their stats
  are combined across both teams, not split into two rows.
- Match week dates are looked up from `src/data/schedule.json` by (league,
  week), not computed from a fixed weekly cadence — see "Updating the Season
  Schedule" below.

## 새 리그 시작하기 (체크리스트)

같은 학기 안에서 새 리그(예: `FA26-L2`)를 여는 절차입니다. **위에서 아래 순서대로**
하면 됩니다. 리그 id는 `학기연도-L번호` 형식(`FA26-L2`, `SP27-L1` …)이고, 아래
모든 곳에서 **글자 하나까지 똑같이** 써야 합니다.

**A. 리그 시작 전 (경기 입력 전에 끝내기)**

1. **`src/data/league-config.json`에 리그 추가** — `"SP27-L1": {}`처럼 한 줄.
   규칙(주차 수, 결승 주차, 승점, 주당 경기 수)이 `_default`와 같으면 `{}`로 두고,
   다르면 다른 값만 적습니다. 예: `"SP27-L1": { "weeks": 5, "final_week": 5 }`.
2. **`src/data/schedule.json`에 리그 주차 추가** — 주차마다 한 줄:
   `{ "date": "2027-01-30", "title": "SP27-L1 · Week 1", "type": "league", "league": "SP27-L1", "week": 1 }`.
   `week`는 **그 리그 안의** 번호(1부터)입니다. 날짜가 없으면 파이프라인이 실패합니다.
3. **1~2번을 배포한 뒤** 팀·선수·대진을 파일 하나에 적고 `python3 d1/new_league.py <파일>`을
   실행합니다(형식은 그 스크립트 맨 위). 이름이 선수 명단과 정확히 같은지, 빠진 게 없는지 먼저 확인하고
   데이터베이스에 넣을 SQL을 만듭니다. 새로 온 사람은 `new_players`에 적습니다(첫 주에 출석이 찍히고 경기가 사이트에 나오면 저절로 `active`).
4. **팀을 공개해도 될 때** 그 SQL을 넣습니다(회장 확인 후). 다음 자동 업데이트부터 사이트에 팀과 명단이 나오고,
   첫 주 경기가 사이트에 나오기 전까지 홈 순위표는 이전 리그를 보여 줍니다.
5. **동아리를 떠난 사람만 `inactive`.** 이번 리그를 쉬는 사람은 팀에 넣지 않으면 됩니다. 상태를 바꾸는
   화면은 아직 없어서 SQL로 바꿉니다. 이름은 `/admin/`의 **선수 이름**에서 고칩니다(회장·경기운영팀장).

6-1. **팀 페이지 주장·구호 (선택)** — `src/data/team-info.json`에 리그 id 아래
   `team_id`별로 `{ "captain": "이름" }`(players 탭과 똑같은 이름), 원하면 `motto`/`motto_en`,
   팀 사진 `photo`(public/ 아래 경로), 팀 소개 릴스 `reel`(인스타에서 복사한 링크를 그대로 붙여도 됨)을 넣습니다. 비워 둬도 팀 페이지는 정상으로 나옵니다.

6-2. **팀 유니폼** — `src/data/team-kits.json`의 `kits`에 리그 id 아래 `team_id`별로 유니폼을 적습니다
   (`white`, `blue`, `burgundy`). 선수 캐릭터가 자기 팀 유니폼을 자동으로 입습니다. 안 적은 팀은 흰색을 입고,
   `d1/new_league.py`가 빠진 팀을 알려 줍니다.

**B. 이적 배너**

7. **`src/data/transfer-news.json`의 `league` 정리** — 새 리그가 시작되면 배너는
   (`league`가 `FA26-L1`인 채로 두면) 저절로 사라집니다. 새 리그 안에서의 이적을
   알리고 싶을 때만 `"league": "FA26-L2"`로 바꾸고 `transfers`를 새로 채웁니다.

**C. 첫 경기 날 (예: 2026-10-11)**

8. **`/admin/`에서 경기마다 골을, 그리고 출석을 입력**합니다(회장·부회장·경기운영팀장·Match 매니저).
   **경기 종료를 누른 경기는 확정 전에도 보통 5~15분 뒤 사이트에 나옵니다.** 득점자 모름, 출석 안 찍은 득점자처럼
   확정이 막힐 문제가 있는 경기는 고칠 때까지 빠집니다. 첫 주 경기가 나오면 홈 순위표도 새 리그로 바뀝니다.
   이전 리그는 `/league/<리그 id>`에서 계속 볼 수 있습니다.
9. **그날 경기가 다 끝나면 그 주를 확정**합니다(회장 또는 경기운영팀장). 확정은 마무리 점검이에요: 결석한 사람도
   불참으로 표시해야 확정할 수 있고, 확정하면 그 주가 잠겨서 그 뒤로는 기록 고치기로만 바뀝니다. 다음 주 경기 예측은
   이전 주가 확정된 뒤에 나옵니다.

**D. 이번 리그를 쉬는 선수**

10. 팀 명단에 넣지 않으면 됩니다 — `inactive`로 바꿀 필요가 없습니다.

**E. Full Matches 영상**

11. **`node scripts/manage_full_matches.mjs`** — 처음 실행하면 `league`가 없는 기존
    영상에 붙일 리그를 물어봅니다(`FA26-L1` 입력). 이후 영상 추가 때마다 리그와
    (그 리그 안의) 주차를 입력합니다. 생성된 `src/data/full-matches.enc.json`도
    커밋·푸시하세요.

**F. 확인**

12. 사이트에서 확인: `/`(홈 순위표가 새 리그인지), `/league`, `/league/FA26-L1`,
    `/league/FA26-L2`, `/players`(새 리그 참가자만 나오는지), 선수 상세 페이지의
    리그별 섹션. 안 바뀐 것 같으면 GitHub Actions 탭에서 "Update League Data" 실행 결과와
    실패 메일부터 확인하세요.

## 자동 업데이트 (GitHub Actions)

`.github/workflows/update-data.yml`이 리그 기록 → JSON 파이프라인을
자동으로 돌립니다: `/admin/`에서 경기 종료를 누르거나 주를 확정하면, 검증 → `update_data.py` 재생성 →
(값이 바뀌었을 때만) `main`에 커밋·푸시까지 자동으로 됩니다. Cloudflare가
그 푸시를 보고 알아서 재배포합니다.

**실행 시간표** (전부 UTC 기준 cron이라 서머타임을 못 따라가서, 연 2회
±1시간 밀리는 건 감수합니다):

| 용도 | Cron (UTC) | 대략 현지시각(CDT) |
|---|---|---|
| 평상시 매일 3회 | `0 13,19,1 * * *` | 오전 8시 / 오후 2시 / 오후 8시 |
| 토요일 경기 집중 (30분마다) | `*/30 2-8 * * 0` | 토요일 밤 9시 ~ 일요일 새벽 3시 |

그 밖에 `.github/workflows/league-version-watch.yml`이 5분마다 기록의 `published_version`을
사이트의 것(`src/data/league-version.json`)과 비교해서, 더 높으면(`/admin/`에서 경기를 끝내거나 확정하거나
고쳤으면) 바로 "Update League Data"를 시작합니다. 그래서 끝난 경기·확정·수정은 보통 5~15분 뒤
사이트에 나옵니다(GitHub이 예약 실행을 몇 분 늦게 시작하기도 해요). 업데이트가 돌고 있거나
마지막 업데이트가 실패했으면 시작하지 않습니다(실패한 기록은 위 시간표대로 다시 시도).

**수동 실행**: GitHub 저장소 → Actions 탭 → "Update League Data" →
"Run workflow" 버튼. (모바일 GitHub 앱에서도 동일하게 가능합니다.)

**검증 (`scripts/validate_data.py`)**: `update_data.py`를 돌리기 *전에*
먼저 기록을 검사합니다(아래 표의 "탭"은 기록을 읽어 들이는 모양입니다). 사이트에 이미 나온 경기 결과가
사라진 경우도 오류입니다. 오류가 하나라도 있으면 그 자리에서 실패 처리되고
이후 단계(재생성·커밋)는 아예 실행되지 않습니다 — 잘못된 데이터가
사이트에 올라가는 일은 없습니다. 실패하면 GitHub이 저장소 관리자에게
자동으로 이메일을 보냅니다.

| 규칙 | 오류/경고 | 설명 |
|---|---|---|
| 리그 구조 | 오류/경고 | `matches`/`player_stats`의 모든 행에 `league`가 있고 `teams` 탭에 있는 리그여야 함. `teams` 탭에는 빈 값·중복된 팀 이름/id가 없어야 하고 `color`는 `#rrggbb` 형식이어야 함(빈 color는 경고). `matches`의 모든 (리그, 주차)에 `schedule.json` 날짜가 있어야 함. 이 검사에서 오류가 나면 다른 검사는 돌리지 않고 이것만 먼저 보고함 |
| 팀 이름이 teams 탭과 일치 | 오류 | `matches`/`player_stats`는 **그 행의 리그**의 `teams` 탭 팀 이름과, `players`는 어느 리그든 `teams` 탭에 있는 이름과 띄어쓰기까지 정확히 일치해야 함 |
| 선수 이름 일치 | 오류 | `player_stats`의 모든 이름이 `players` 탭에 있어야 함 (역방향은 검사 안 함 — 아직 기록 없는 신규 멤버는 정상) |
| players 탭 id | 오류 | `players` 탭의 모든 행에 `player`와 `player_id`가 있어야 하고, 둘 다 중복되면 안 됨. 파이프라인이 다른 탭의 이름을 이 `player_id`로 바꾸기 때문 (동명이인은 아직 지원하지 않음) |
| 점수는 0 이상 정수 | 오류 | 빈 점수(아직 안 한 경기)는 검사 대상에서 제외 |
| 주차별 경기 수 | 오류 | 리그마다 `league-config.json`의 `matches_per_week`(기본 9 = 3팀 라운드로빈 × 3라운드)개여야 하고, 주차가 그 리그의 `weeks`(기본 4)를 넘으면 안 됨. `weeks`까지의 주차와 `schedule.json`에 날짜가 있는 주차는 경기가 통째로 빠져 있으면 안 되고, `teams` 탭에 있는 리그에 경기가 하나도 없어도 안 됨 |
| 주차별 득점 합 일치 | 오류 | (리그·주차별로) 그 주 경기 기록 득점 합(전체 팀) = 그 주 선수 골 합 + 그 주 자책골(`own_goals`) 합. 팀별이 아니라 주 전체로 검사함 — 한 주에 두 팀을 상대하는 라운드로빈이라 자책골을 특정 상대팀에 귀속시킬 수 없기 때문. 자동 실행 중 아직 다 안 끝난 주차는 실패 대신 로그만 남기고 건너뜀 — 수동 실행/로컬에서는 건너뛰지 않고 그대로 검사 |
| 팀별 득점 차이가 자책골 범위 안인지 | 오류 | (경기 득점 − 그 팀 선수 골 합)이 0 이상이어야 하고, 그 주 **상대 두 팀** 선수들의 자책골 합을 넘으면 안 됨. 선수 골 합이 경기 득점보다 많으면 자책골 여부와 무관하게 무조건 오류(자동/수동 모두). 위 주차 전체 합계 검사로는 서로 다른 팀의 오류가 우연히 상쇄돼 안 잡히는 경우가 있어서 팀별로 한 번 더 좁혀서 검사함 |
| games 값 | 오류/경고 | 0~6 범위 밖이면 오류, 0 또는 6이 아닌 값은 경고만 |
| 참가자 기록 누락 | 오류 | 어떤 리그에 `player_stats` 행이 하나라도 있는 `active` 선수는 그 리그의 끝난 모든 주차에 행이 있어야 함 (첫 리그는 `joined_week`부터). 그 리그에 행이 아예 없으면 불참으로 보고 검사하지 않음 (`joined_week`가 비어 있으면 경고 후 건너뜀. 상태값은 "Player Status" 섹션 참고). `active`가 아닌 선수도 합류(또는 첫 기록)부터 **마지막 기록 주차까지**는 빠진 주차가 없어야 함 — 상태를 `inactive`로 바꿔도 과거 기록 보호가 꺼지지 않게 (qa/README.md). 확정 전에 사이트에 나온 주차(`provisional` 경기가 있는 주)는 아직 출석을 다 찍지 않았을 수 있어 확정 뒤에 검사함 |
| 이미 나온 결과가 사라짐 | 오류 | 사이트에 나온 경기 결과가 기록에서 없어지면 멈춤(`LEAGUE_ALLOW_LOST=1`로 허용). 확정 전에 나온 결과(`provisional`)는 리셋하거나 문제가 생기면 다시 빠질 수 있어 예외 |
| 선수 행 중복 | 오류 | (리그, 주차, 선수) 조합마다 `player_stats` 행은 하나. 골 없는 중복 행은 득점 합계를 그대로 맞추면서 출석(팀 참여율)만 두 번 세기 때문 |
| 결석인데 기록 있음 | 오류 | `games`가 0인 행에 골·어시스트·자책골이 있으면 안 됨 |
| 팀별 어시스트 ≤ 골 | 오류 | (리그·주차·팀별로) 어시스트 합이 그 팀 선수 골 합을 넘으면 안 됨 — 어시스트는 팀 동료 골에만 붙음 |
| 리그 중 팀 이동 | 오류 | 같은 리그 안에서 선수의 팀이 직전 기록 주차와 다르면 `src/data/transfers.json`에 그 이동(선수, 새 팀 첫 주차, 새 팀)이 있어야 함. 실제 이적이면 그 파일에 한 줄 추가, 아니면 시트의 team을 수정 |
| goal_events | 오류/경고 | 각 이벤트가 `matches`에 있는 `match_id`를 가리키고, 득점자·어시스트가 그 경기 팀 소속이며, 경기별 골 수가 공식 스코어와 같아야 함. 이벤트가 있는 리그·주차의 `player_stats` 골 값은 무시되므로 값이 있으면 경고 |
| goal_events `minute` | 오류/경고 | 경기 시작부터의 경과 분(1~`match_minutes`, 기본 12분)이어야 함 — 시계 시각(17:08)을 그대로 적으면 오류. 같은 주차에서 어떤 골엔 분이 있고 어떤 골엔 없으면 오류(주차 단위로 전부 있거나 전부 없거나). 한 경기 같은 분에 골이 2개면 경고 |

로컬에서 직접 확인하고 싶으면:

```sh
python scripts/validate_data.py
```

기본은 "엄격" 모드(수동 실행과 동일)로 검사합니다 — `VALIDATE_STRICT=0`
환경변수로 완화 모드(자동 스케줄 실행과 동일)를 흉내낼 수 있습니다.

**한 번만 해두면 되는 저장소 설정**: 이 워크플로가 커밋·푸시하려면
저장소의 Actions 권한이 "Read and write"로 되어 있어야 합니다 (기본값은
읽기 전용이라 안 바꾸면 푸시가 거부됩니다):

1. GitHub 저장소 페이지 → **Settings** 탭
2. 왼쪽 메뉴에서 **Actions** → **General**
3. 아래로 스크롤해서 **Workflow permissions** 섹션
4. **Read and write permissions** 선택
5. **Save**

`main` 브랜치에 브랜치 보호 규칙이 걸려 있다면, 그 규칙이 `github-actions[bot]`의
푸시도 막을 수 있으니 함께 확인해주세요.

## Player Status (`players` tab)

The `status` column is global (not per league) and takes three values:

- `active` — currently in the club. An `active` player with at least one
  `player_stats` row in a league is on that league's roster, which is what the
  League table's participation rate counts.
- `new` — hasn't played yet (no `player_stats` rows). Flip to `active` once
  they have — nothing else to do, their stats already flow through on their
  own.
- `inactive` — **use this only for someone who left the club.** Don't delete
  their row or their past stats. They drop off every roster and are hidden from
  the leaderboard and the `/players` grid (their `/players/[id]` page still
  exists).

**Sitting out a league is not `inactive`.** If someone skips a whole league,
just don't enter any `player_stats` rows for them in it — they're treated as
not taking part, with no validation error. (Once they have any row in a league,
every finished week of it needs a row, `games` 0 for an absence.)

`joined_week` is the week someone joined *within their first league*; it only
affects that first league's missing-week check.

## Player Profiles

The `/players` and `/players/[id]` pages are meant to celebrate every
player — **there's no overall rating, score, or ranking on a player card,
ever.** (Player *stats* are shown, but never a comparison or rank.)

Each player who has recorded stats gets, from `build_player_profiles` in
`scripts/update_data.py`, **one section per league they played in** (newest
first on their profile page; the `/players` grid has a roster per league with
league buttons at the top, opening on the newest league that has players). Stats, tag and badges are per league and never combined. Each section
has:

- League totals, that league's team + team history (if they changed teams),
  and week-by-week goals/assists.
- A **personal best week** (most attacking points), skipped (`null`) if
  they've never had one.
- Exactly one **play-style tag**: `Black Spider` for goalkeepers; with 2+
  attacking points `Finisher` / `Playmaker` / `All-Rounder`; otherwise the
  primary position's role — `Rock` (DF), `Engine` (MF), `Target Man` (FW).
  Thresholds are named constants above `_play_style_tag` in
  `scripts/update_data.py` — tune them there.
- One or more **badges**, each with a fixed tier (common / rare / legendary
  / special) — the full list and rules are in AGENTS.md's "Player profiles"
  section. A guaranteed `squad_member` fallback means **every player has at
  least one badge**. Badge label/description/icon/tier lives in `BADGES` in
  `src/lib/players.ts`, keyed by the same badge key — update both files
  together if you add a badge.
- **Own goals** (`player_stats`'s `own_goals` column, blank = 0): counted
  separately from `goals` everywhere — they never add to a player's
  goals, attacking points, or leaderboard rank, only to the fun
  `own_goal_award` badge. They still count toward the *opposing* team's
  match score, which is why the data-validation goal-sum check (see
  "자동 업데이트" below) adds them back in on that side of the equation.

**Avatars** are initials by default (last two characters of the name, or
the full name if it's 2 characters — no photo is collected by the
pipeline). To use a real photo for someone, add it to
`src/data/player-photos.json` (hand-edited, keyed by that player's `id`,
never overwritten by the script) with the image under `public/players/`.

**Team colors** for the card accents come from the `color` column of the
Sheet's `teams` tab (one row per team per league; blank falls back to gray).

## Transfer News Banner

`src/data/transfer-news.json` (hand-edited) controls the dismissible
banner above the homepage hero:

```json
{
  "enabled": true,
  "league": "FA26-L1",
  "heading": "이적 소식",
  "transfers": [{ "player": "김하주", "from": "이지선다", "to": "오늘밤 샴페인" }]
}
```

Set `"enabled": false` to turn it off without deleting anything. `league` is
the league the moves happened in — teams are re-drawn every league, so the
banner only shows while that league is the site's latest one and goes away by
itself when the next league starts (set it to the new league id to announce
moves inside it). Each
`player` must match a name in `player_profiles.json` exactly. `from` is
optional — without it, the previous team is looked up automatically from
`team_history` (falling back to `current_team_id`), which only works once
the Sheet has a week recorded under the new team. **Until then, set
`from` explicitly** — this bit us once already: the Sheet's week 1/2 rows
got edited inconsistently for a real transfer, and without an explicit
`from`, 3 of 4 players showed the wrong "previous team" (in one case
literally "Team X → Team X"). If `from` and `to` ever end up equal, that
entry is dropped instead of shown as a no-op line. Closing the banner
only hides it for that browser session (`sessionStorage`) — it comes back
on a later visit.

## Updating the Season Schedule

`src/data/schedule.json` is the season calendar's source of truth — it's
edited by hand (unlike the other files in `src/data/`, which are
generated). It's read by two things:

- The `/schedule` page and the homepage's "Next up" card.
- `scripts/update_data.py`, which looks up each league week's date there by
  (league, week) instead of computing it from `SEASON_START_DATE + 7 days`. That fixed
  cadence broke once non-league events (friendlies, sports day, etc.)
  started interrupting the weekly rhythm.

To add or move an event, add/edit an entry in the JSON array:

```json
{ "date": "2026-10-11", "title": "FA26-L2 · Week 1", "type": "league", "league": "FA26-L2", "week": 1 }
```

- `date` is `"YYYY-MM-DD"`, or `null` if there's no date yet at all.
- `type` is `"league"`, `"event"`, `"friendly"`, or `"ceremony"`.
- `league` and `week` are required on `league`-type entries — they're what
  `update_data.py` matches against the Google Sheet's `league` and `week`
  columns. `week` counts from 1 *within that league*.
- Add `"tbd": true` on an entry that has a tentative date but still needs
  confirming (shows a "TBD" badge on the Schedule page). Use `date: null`
  instead for something with no date at all yet.

After editing `schedule.json`, re-run `python scripts/update_data.py` if
you changed or added a league week's date, then rebuild/restart the dev
server.

## Managing Full Match Videos

The `/full-matches` page is locked behind a club password. The Google Drive
links (and the password itself) are never stored in plain text anywhere in
this repo — `src/data/full-matches.enc.json` holds only an AES-GCM encrypted
blob, decrypted in the visitor's browser after they type the correct
password (Web Crypto API, key derived from the password via PBKDF2).

Each league video has a league (e.g. `FA26-L2`) and a week within it (weeks restart at
1 per league). The page sorts by date and shows the league on each card.
Friendlies and event matches are added as an **event** instead (answer `e`
to "League match or event?"): just a date, an English title, an optional
Korean title and the link — their card reads "Event Match" with that title. Videos
saved before leagues existed have no league — the script asks which league to
label them with the first time it finds any.

**To add a new week's video, or to change the club password:**

```sh
node scripts/manage_full_matches.mjs
```

It will ask for the current club password (to decrypt the existing list),
then walk you through adding a new video and/or changing the password, and
re-saves `src/data/full-matches.enc.json`. Nothing is read from a committed
file — the password only ever lives in your terminal session. Commit and
push the updated `.enc.json` file afterward like any other change.

If a newly added video doesn't show up on `/full-matches` after a refresh:

- Make sure you're refreshing, not relying on a page you unlocked a while
  ago — the page remembers your password for the browser tab's session and
  re-decrypts on every load, so a normal refresh (not just leaving the tab
  open) is enough.
- If it still doesn't show up, restart the dev server
  (`astro dev stop` then `astro dev --background`). This project lives in
  iCloud Drive, which can occasionally delay the dev server noticing a file
  changed outside the editor (e.g. from this script).

## Championship simulator

League pages offer a browser-only simulator with 10,000 Monte Carlo trials.
Goals are independent Poisson draws using the same Poisson v1 team
strengths as the published match forecasts (src/lib/poisson-model.ts):
μ = the current league's completed-match goals / (2 × completed matches),
each team's attack/defense shrunk toward μ with k = 6, and
λ = attack · opponent defense / μ. No cross-league records are used. Title
Chances are shown on the site only — they are not published forecasts and
are not scored. Completed
count and lambda are used internally; small-sample limitations and model
assumptions are documented here. High-scoring outliers still affect lambda;
actual score dependence and tactical changes are not modeled.

Every week, including week 4, has three games per matchup (nine total,
six per team). Across four weeks that is 36 games / 24 per team. Cumulative
standings determine the champion, with week-4 win points from the config.
Python standings and the simulator use the same configured order:
**Points → Participation Rate → GD → GF**. Participation is frozen at its
current value in future scenarios. Fully tied leaders split one trial's
championship credit equally. Displayed percentages are average credit,
not sole-win probability or probability of being among tied winners.
Player Stats retains its consecutive visible ranks.

The site automatically simulates all remaining matches with no score inputs.
The core API retains fixed-score support; such scores never alter the
estimated lambda or saved data. No completed matches means no automatic
estimate; lambda zero means all automatic scores are 0–0. Fully fixed or finished scenarios are exact.
Missing/TBD fixtures use internally constructed virtual round-robin pairings;
conflicting input blocks calculation. Neither Sheets nor generated match
files are changed by the simulator.

Run offline regression checks:

```sh
python3 -m unittest discover -s tests -p 'test_*.py'
node --test tests/championship-simulator.test.mjs
npm run build
```

The Node tests use native TypeScript stripping (Node 22.18+, or add
`--experimental-strip-types` on Node 22.12+). Python and TypeScript share
ranking fixtures to keep official ties and championship credit consistent.


### League sections and Title Race UI

League pages keep their existing paths and offer OVERVIEW / PLAYER STATS
sub-navigation. Overview contains League Table → Match Results → Title Race;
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

The site shows a read-only result, a simulations / remaining matches line,
and a model line saying team strength comes from this league's goals (same
model as Match Forecasts). Scenario inputs, Run/Reset and
How it works are removed from the UI; unused UI event handlers and styles
are removed too. Tab changes do not rerun the simulation. Detailed model
assumptions remain documented above. The core simulator still supports
fixed scores for callers and tests, but the website does not expose them.
Exact/no-data states are labeled without claiming 10,000 random trials.

The same CI step runs `node tests/league-ui.browser.mjs` (after `npm run build`, same
rule): every league's page in Chrome — tabs, direct and week links, back/forward,
standings, scores, player ranks, title chances, phone widths, no JavaScript. What each
page must show is worked out from `src/data`, so never write a league, week, team or
number into it: it has to pass before a league's first match, in the middle and after
its end.

### Recruitment status, data update time, and not-found navigation

- `src/data/recruitment.json` is hand-edited. `player_status` is the new players' state and `returning_player_status` the returning ones'; the player button, notice and page description follow them (words only: the forms themselves open and close with the switches on the recruiting screen, one per player form). `manager_status` is the managers' own: `open` all year, never by the players'. Change and redeploy when a switch is opened or closed. `season` controls the recruitment season label.
- `src/data/data-updates.json` is generated by `scripts/data_updates.py` at the end of a successful `update_data.py` run. Do not hand-edit it. Per-league timestamps change only when the generated league records change, not on every build or scheduled sync. The display uses America/Chicago time. Before the first tracked sync, the league page explicitly shows the latest recorded match date instead of claiming an update time.
- `src/pages/404.astro` builds `dist/404.html` for the static host's not-found handling, with links to Home, League, and Players.

운영 중 자주 하는 변경은 [웹사이트 수정 안내](docs/site-maintenance.md)를 참고하세요. 모집 마감, 앨범 추가, 일정 변경, 경기 기록 갱신 방법을 정리했습니다.
