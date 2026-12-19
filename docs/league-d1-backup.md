# D1·R2 백업과 복구

사이트 데이터베이스 세 개(`kicks-league`, `kicks-finance`, `kicks-visits`)와 영수증 사진(R2 `kicks-receipts`)을
지키는 방법, 그리고 문제가 생겼을 때 되돌리는 순서입니다. 명령은 모두 저장소 폴더에서, Cloudflare에 로그인된
상태로 칩니다.

누가 백업을 맡는지, 암호화 사본을 어디에 몇 개 두는지, 복구 비밀번호를 어떻게 보관하는지는 운영 문서에서 정합니다.
이 문서에는 절차와 안전 규칙만 적습니다.

## 먼저 지킬 것

- **평문 파일을 그냥 두지 않습니다.** 내보낸 SQL에는 운영진 이메일, 회원 이름, 금액, 비공개 평가가 들어 있습니다.
  내보내기·확인·압축은 모두 암호화된 작업 공간 안에서만 하고, 밖에 남기는 것은 암호화된 파일뿐입니다.
  저장소(GitHub)에는 어떤 형태로도 올리지 않습니다.
- **화면 출력을 채팅이나 AI에 붙여 넣지 않습니다.** `wrangler d1 export`는 내보낸 파일을 1시간 동안 받을 수 있는
  다운로드 주소를 화면과 Wrangler 로그에 찍고, `r2 object get`은 영수증 파일 이름(키)을 남깁니다.
  도움을 받을 때는 PASS/FAIL, 개수, 해시 같은 결과 줄만 옮깁니다.
- **운영 데이터베이스를 바꾸는 명령**(Time Travel 되돌리기, `d1 execute --remote`의 쓰기, 데이터베이스 생성·삭제)은
  회장의 별도 승인 없이 실행하지 않습니다.

## 지켜 주는 것 두 가지

1. **Cloudflare Time Travel (자동)**
   D1이 스스로 남기는 기록입니다. 따로 켤 필요가 없고, 정해진 기간 안의 원하는 시점으로 되돌릴 수 있습니다.
   무료(Workers Free) 플랜은 **최근 7일**입니다(유료는 30일). 되돌리기 전에 실제로 가능한 시점을
   `wrangler d1 time-travel info`로 다시 확인합니다.
2. **암호화한 보호 백업 (손으로)**
   Cloudflare 쪽에 문제가 생겨도 남는 사본입니다. 아래 절차로 만들고, 만든 뒤에는 반드시 복구 확인까지 합니다.

## 보호 백업 만들기

준비물: `age`(파일 암호화), macOS의 `hdiutil`, `python3`, `sqlite3`. 비밀번호는 두 가지를 씁니다.
작업 공간 비밀번호와 백업 복구 비밀번호입니다. 둘 다 채팅·문서·저장소에 적지 않습니다.

1. **작업 공간 열기.** 암호화된 디스크 이미지(APFS, AES-256)를 만들거나 열고, Spotlight 색인이 꺼져 있는지 확인합니다.

   ```sh
   hdiutil attach <작업공간.dmg>
   mdutil -s /Volumes/<작업공간이름>
   ```

   `Indexing disabled.`가 나와야 시작합니다. `transitioning`이 나오면 몇 초 뒤 다시 확인하고,
   꺼진 것을 본 뒤에만 다음으로 갑니다. 임시 파일도 작업 공간 안에 생기게 합니다.

   ```sh
   export TMPDIR=<작업공간>/<백업ID>/tmp
   ```

2. **내보내기 전 행 수 기록 → 내보내기 → 내보낸 뒤 행 수 기록.** 세 데이터베이스를
   `npx wrangler d1 export <이름> --remote --output <작업공간>/<백업ID>/db/<이름>.sql`로 받습니다.
   내보내는 동안 그 데이터베이스는 다른 요청을 받지 못하니, 운영진에게 입력을 잠시 멈춰 달라고 공지합니다.
   전후 행 수는 읽기 쿼리(`d1 execute --remote --json`, `SELECT COUNT(*)`)로 기록합니다.
   - `kicks-finance`, `kicks-league`: 전후가 같아야 합니다. 회계는 `books.revision`, 리그는 `change_log`의
     가장 큰 `change_id`도 같이 비교합니다. 다르면 처음부터 다시 받습니다.
   - `kicks-visits`: 방문·반응·게임 기록이 계속 들어오므로 전후 값은 참고만 합니다. 이 값은 내보낸 파일에서
     센 것이 아니라 그 순간의 원격 조회 값입니다.
3. **영수증 받기.** 회계 데이터베이스에서 장부가 쓰는 영수증 목록을 읽고, 하나씩
   `npx wrangler r2 object get kicks-receipts/<키> --remote --file <작업공간>/<백업ID>/r2/<순번>.bin`으로 받습니다.
   파일 이름은 순번(`0001.bin` …)으로만 짓고, 키와 순번의 대응·크기·SHA-256은 manifest에만 적습니다.
4. **manifest 만들기.** `<백업ID>/manifest.json`에 다음을 적습니다.
   - `db.<이름>`: `file`, `bytes`, `sha256`, `pre`·`post` 행 수, `consistency`(`MATCH` 또는 비교 생략 사유)
   - `r2`: 항목마다 `key`, `file`, `bytes_expected`, `bytes`, `sha256`, `type`, `ok`
5. **바깥에 남은 흔적 확인.** 작업 공간 밖(저장소 폴더, `/tmp`, 원래 TMPDIR, `~/Library/Preferences/.wrangler/logs`)에
   이번 실행 뒤로 생긴 `.sql`·`.db`·`.bin`·`.json`·`.log` 파일이 있는지 찾습니다. Wrangler 로그에는 다운로드 주소와
   영수증 키가 남으니, 주소가 만료된 뒤 이번 실행분만 지우거나 회장이 판단해 정리합니다.
6. **묶고 암호화하기.**

   ```sh
   cd <작업공간> && COPYFILE_DISABLE=1 tar -cf <백업ID>.tar --exclude <백업ID>/tmp <백업ID>
   age -p -o <보관폴더>/KICKS-<백업ID>.tar.age <백업ID>.tar
   cd <보관폴더> && shasum -a 256 KICKS-<백업ID>.tar.age > KICKS-<백업ID>.sha256
   ```

7. **두 곳에 보관하고 확인.** 암호화 파일과 `.sha256`을 운영 문서에서 정한 두 곳에 둡니다. 두 번째 사본은 다시
   내려받아 `shasum -a 256 -c`가 `OK`인지 보고, 내려받은 것은 지웁니다.
8. **정리.** 작업 공간 안의 평문 폴더와 `.tar`를 지우고, TMPDIR을 되돌리고, 작업 공간을 분리합니다
   (`hdiutil detach`). 그다음 **복구 확인**을 합니다. 확인하기 전까지는 이전 백업을 지우지 않습니다.

### 다음 백업에서 처음 적용하고 확인할 것

아래는 첫 보호 백업 때는 쓰지 않았거나 효과를 확인하지 못한 개선입니다. 다음 백업에서 적용하고 결과를 기록합니다.

- `WRANGLER_LOG_PATH`를 작업 공간 안으로 지정해 Wrangler 로그를 작업 공간에 두기. 지정한 뒤에도 기본 로그 폴더에
  새 파일이 생기지 않는지 직접 확인합니다(환경 변수만으로 모든 출력이 통제된다고 보지 않습니다).
- `COPYFILE_DISABLE=1`로 macOS의 `._` 파일이 tar에 들어가지 않는지 확인하기(첫 백업에는 들어갔고, 복구 확인에서는
  개수만 세고 제외했습니다).
- `meta/` 폴더 파일들의 SHA-256도 manifest에 넣기(지금은 존재만 확인합니다).
- `kicks-visits`의 행 수를 원격 조회가 아니라 내보낸 파일 자체에서 세어 manifest에 넣기.

## 복구 확인 (백업을 만든 뒤 매번, 내 컴퓨터에서만)

암호화 파일을 실제로 풀어 읽을 수 있는지 확인합니다. Cloudflare에는 접속하지 않고, 원본 암호화 파일은 읽기만 합니다.
스크립트 두 개는 저장소의 `scripts/backup/`에 있고 결과는 개수와 PASS/FAIL만 출력합니다.

1. 보관본 해시 확인: `shasum -a 256 -c KICKS-<백업ID>.sha256` → `OK`
2. 작업 공간을 열고 Spotlight 꺼짐을 다시 확인, TMPDIR을 작업 공간 안의 복구 폴더로 지정
3. 복호화: `age -d -o <복구폴더>/KICKS.tar <보관폴더>/KICKS-<백업ID>.tar.age`
4. 풀기 전에 검사하고, 통과하면 풉니다.

   ```sh
   python3 -I scripts/backup/check_tar.py <복구폴더>/KICKS.tar <백업ID> <복구폴더>/x
   python3 -I scripts/backup/check_tar.py <복구폴더>/KICKS.tar <백업ID> <복구폴더>/x --extract
   ```

   일반 파일과 폴더만 허용합니다. 링크·특수 파일·`..`·절대경로·중복 경로·다른 최상위 폴더·풀 위치 밖을 가리키는
   경로가 하나라도 있으면 아무것도 풀지 않고 멈춥니다.
5. 대조와 복원 확인:

   ```sh
   python3 -I scripts/backup/verify_restore.py <복구폴더>/x/<백업ID> <복구폴더>/db
   ```

   manifest 경로 안전성 → 파일 목록이 manifest와 정확히 같은지 → 크기·SHA-256 → `sqlite3 -bail`로 불러오기
   (첫 오류에서 멈추고, 반쯤 불러온 파일은 지우고, 오류 종류만 출력) → `integrity_check`·`foreign_key_check`·
   마이그레이션이 만드는 표가 모두 있는지 → 행 수 대조(`MATCH`인 데이터베이스만 엄격하게, visits는 참고) →
   영수증 키·크기와 장부 참조 순서로 봅니다. 마지막 줄이 `RESULT PASS`여야 합니다.
6. 정리: 작업 공간 밖에 평문 흔적이 없는지 확인하고, 복구 폴더를 지우고, TMPDIR을 시스템 기본값
   (`getconf DARWIN_USER_TEMP_DIR`)으로 되돌리고, 보관본 해시를 한 번 더 확인한 뒤 작업 공간을 분리합니다.

알아 둘 한계:
- 여기서 PASS는 **백업을 읽어서 되살릴 수 있다**는 뜻입니다. Cloudflare D1에 다시 넣는 운영 복구는 따로 확인한 적이
  없습니다.
- 행 수가 같다고 모든 행의 내용이 같다는 증명은 아닙니다. `foreign_key_check`는 스키마에 선언된 외래 키만 봅니다.
- 지운 평문은 SSD 특성상 물리적으로 완전히 지워졌다고 보장할 수 없습니다. 그래서 처음부터 암호화된 작업 공간
  안에서만 다룹니다.

## 잘못 들어간 기록 하나는 되돌리지 않고 고칩니다

골을 잘못 넣었거나 출석을 잘못 눌렀다면, 확정 전이면 관리자 화면에서 고치면 됩니다.
지운 골도 기록에는 남고, 누가 언제 무엇을 바꿨는지는 change_log에 남습니다.
**데이터베이스 전체를 되돌리는 건 아래처럼 큰 사고가 났을 때만** 합니다.
되돌리면 그 시점 뒤에 들어온 기록이 모두 사라지기 때문입니다.

## 큰 사고가 났을 때: 시점으로 되돌리기 (회장 승인 후)

1. 사이트 기록 입력을 잠시 멈춥니다(운영진 단톡방에 공지).
2. 지금 상태를 먼저 위의 **보호 백업 절차**로 받아 둡니다. 되돌리기가 틀렸을 때 필요합니다.
3. 되돌릴 시점의 책갈피(bookmark)를 확인합니다. 시간은 미국 중부 시간이면 `-06:00`을 붙입니다.
   책갈피 값은 채팅이나 문서에 옮기지 않습니다.

   ```
   npx wrangler d1 time-travel info kicks-league --timestamp="2027-02-06T18:30:00-06:00"
   ```

4. 되돌립니다. 결과에 나오는 **이전 책갈피(previous bookmark)를 따로 적어 두세요.** 이걸로 되돌리기를 취소할 수 있습니다.

   ```
   npx wrangler d1 time-travel restore kicks-league --timestamp="2027-02-06T18:30:00-06:00"
   ```

5. 확인합니다.

   ```
   python3 d1/build_from_d1.py
   ```

   "Shadow run" 결과에서 바뀌는 파일이 예상한 것뿐인지 봅니다.

## D1에 다시 넣는 복구 연습

실제 데이터베이스는 건드리지 않고, 리그 SQL을 새 연습용 데이터베이스에 넣어서 사이트가 똑같이 나오는지 확인합니다.
평문 SQL은 `/tmp`가 아니라 암호화 작업 공간(또는 메모리 디스크) 안에서만 다룹니다. `wrangler d1 export` 파일은
표 순서 때문에 D1에 그대로 들어가지 않으니(`no such table: main.players`) **먼저 순서를 바로잡습니다.**

```
python3 -I scripts/backup/restore_order.py <작업공간>/kicks-league.sql <작업공간>/ordered.sql
npx wrangler d1 create kicks-league-restore-drill
npx wrangler d1 execute kicks-league-restore-drill --remote --file <작업공간>/ordered.sql
grep -v '^\s*--' d1/public_snapshot.sql > <작업공간>/snapshot.sql
npx wrangler d1 execute kicks-league-restore-drill --remote --json --command "$(cat <작업공간>/snapshot.sql)" > <작업공간>/drill_snapshot.json
python3 d1/build_from_d1.py --snapshot <작업공간>/drill_snapshot.json
```

마지막 줄이 "Shadow run: D1 gives exactly the site's data as it is now"이면 성공입니다.
끝나면 연습용 데이터베이스를 지웁니다. 이름을 꼭 확인하세요(`kicks-league`가 아니라 `kicks-league-restore-drill`).

```
npx wrangler d1 delete kicks-league-restore-drill
```

**2026-12-19 연습 결과: 성공.** 백업 → 새 데이터베이스 → 사이트 파일 8개 모두 같음 → 일부러 기록을 망가뜨림(6개가 달라짐)
→ Time Travel로 되돌림 → 다시 모두 같음. 26초 걸렸습니다. 실제 `kicks-league`의 되돌리기는 실행하지 않았고, 하루 전
시점을 찾을 수 있는 것만 확인했습니다.
