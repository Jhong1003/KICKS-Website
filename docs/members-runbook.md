# 운영진 명단 비상 열쇠 (회장용)

웹 복구 화면은 없어졌어요. **첫 회장 등록**과 **비상 복구**(쓸 수 있는 회장이 없거나, 회장이 계정을 잃었을 때)는
회장이 자기 컴퓨터에서 SQL 파일을 만들어 `wrangler`로 직접 실행해요. Cloudflare 관리 권한은 회장에게만 있으니,
이게 마지막 열쇠예요. 그래서 회장의 구글·Cloudflare 계정 보안(2단계 인증, 복구 수단)이 꼭 챙겨져 있어야 해요.

도구: `d1/members_runbook.mjs`. 파일은 **저장소 밖** 폴더에만 만들어요(이메일·회원 번호가 들어 있어요).
이 도구는 wrangler를 직접 실행하지 않아요. 파일을 다 쓰고 나면 지워 주세요.

## 0. 지금 상태 보기 (읽기만 함)

```sh
node d1/members_runbook.mjs check --season SP27
```

나온 SELECT 한 줄을 그대로 실행해요.

```sh
npx wrangler d1 execute kicks-members --remote --command "<위에서 나온 SELECT>"
```

- `h_ever_granted`: 회장(H)이 한 번이라도 지정된 적 있는 수
- `set_up`: 1이면 첫 회장 등록이 끝난 상태
- `usable_presidents`: 그 학기에 실제로 쓸 수 있는 회장 수 (활동 중, 살아 있는 로그인 이메일 있음)
- `recovery_flagged`: 1이면 예전 복구 표시가 남아 있어서 운영진 화면이 막혀 있음 (아래 4번으로 풀어요)
- `missing_audit`: 이 도구가 쓴 기록 중 감사 로그가 빠진 수 (파일이 중간에 멈춘 경우, 2번을 돌리면 채워져요)

## 1. 첫 회장 등록 (딱 한 번)

```sh
node d1/members_runbook.mjs first-president --season SP27 --name "이름" --email 회장의Gmail주소 --out ~/kicks-runbook-1
npx wrangler d1 execute kicks-members --remote --file ~/kicks-runbook-1/first-president.sql
```

그다음 0번으로 `usable_presidents`가 1인지 확인해요. 이미 회장이 지정된 적 있거나, 그 이메일이 다른 사람 것이면
파일을 실행해도 아무것도 바뀌지 않아요.

## 2. 비상: 기존 회원에게 회장 권한 주기

회원 번호(`M_`로 시작)는 모집 관리 화면이나 기록에서 확인해요. 로그인 이메일이 살아 있어야 해요. 그 학기 기록이 없는 사람은
활동 중으로 먼저 바뀌고, 그 학기에 '비활동'으로 표시된 사람은 안 돼요.

```sh
node d1/members_runbook.mjs grant-h --season SP27 --member M_XXXXXXXXXXXXXXXX --out ~/kicks-runbook-2
npx wrangler d1 execute kicks-members --remote --file ~/kicks-runbook-2/grant-h.sql
```

첫 회장 등록 파일이 중간에 멈췄을 때도 이걸로 마무리해요(0번에서 `usable_presidents`가 0이면). 빠진 감사 로그와
'등록 끝남' 표시도 같이 채워요. 이메일이 들어가기 전에 멈췄다면 1번을 새 폴더로 다시 해요.

## 4. 예전 복구 표시 풀기

`recovery_flagged`가 1이면 운영진 화면이 막혀 있어요. **지금 학기**(`KICKS_CURRENT_SEASON` 값)에 쓸 수 있는 회장이
있을 때만 풀려요. 다른 학기 회장으로는 안 풀려요.

```sh
node d1/members_runbook.mjs clear-flag --current-season SP27 --out ~/kicks-runbook-4
npx wrangler d1 execute kicks-members --remote --file ~/kicks-runbook-4/clear-flag.sql
```

## 3. 학기 바꾸기 전 점검 (꼭)

`KICKS_CURRENT_SEASON`을 다음 학기로 바꾸는 순간, 그 학기 역할이 없는 사람은 회장 포함 모두 권한이 없어져요.
바꾸기 **전에** 다음 학기 회장이 있는지 봐요.

```sh
node d1/members_runbook.mjs check --season FA27
```

나온 SELECT를 실행해서 `usable_presidents`가 1 이상일 때만 바꿔요. 0이면 운영진 화면에서 다음 학기 회장
역할을 먼저 주거나(회장은 바로 다음 학기 역할을 미리 줄 수 있어요), 2번을 그 학기로 실행해요.

## 5. 구글 로그인 전부 끊기 (Ending every Google session)

**한 사람만 끊을 때(폰 분실 등)**는 이 명령이 아니라 모집 관리 화면을 쓰세요. 운영진 탭이나 회원 탭에서 그 사람의 "로그인 끊기"를 두 번 누르면 모든 기기에서 바로 로그아웃되고 역할은 그대로예요. 잃어버린 폰에 구글 계정이 로그인돼 있으면 다시 들어올 수 있으니, 본인이 구글 계정의 기기 목록에서도 그 폰을 로그아웃해야 해요. 그 전까지 막아야 하면 역할도 회수하세요.

아래는 **모두**를 끊는 방법이에요.

쿠키를 도둑맞았거나 이상한 로그인이 의심될 때 씁니다. 시크릿을 빼서 로그인을 끄기만 하면 세션 기록은 그대로 남아요. 그래서 시크릿을 다시 넣으면 만료되지 않은 예전 쿠키가 다시 통해요. 세션까지 끝내려면 아래를 실행하세요(운영 DB, 회장 컴퓨터에서).

```sh
npx wrangler d1 execute kicks-members --remote --command "UPDATE login_sessions SET ended_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE ended_at IS NULL"
```

- 모두 다음 요청부터 로그아웃돼요. 각자 구글로 다시 로그인하면 돼요(연결 기록은 그대로).
- 시크릿이 샜다고 의심되면, 구글 콘솔에서 새 시크릿을 만들어 Worker에 넣고 옛 시크릿은 지워 주세요. 그 다음 이 명령을 실행해 주세요.

## 주의

- 같은 파일을 두 번 실행하면 첫 줄에서 멈춰요(아무것도 안 바뀜). 다시 하려면 새 폴더로 새 파일을 만들어요.
- 기록(감사 로그)에는 회원 번호와 동작 이름만 남아요. 이메일·이름은 남지 않아요.
- 예전 복구 기록 표들은 지우지 않고 그대로 둬요.
- 파일이 중간에 멈췄다면 **다른 변경을 하기 전에** 바로 0번 → 2번으로 마무리해요. 그 사이에 운영진 화면에서
  같은 사람의 역할을 바꾸면 빠진 감사 로그를 나중에 찾지 못할 수 있어요.
