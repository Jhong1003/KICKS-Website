# 리그 기록(D1) 백업과 복구

리그 기록 데이터베이스 `kicks-league`를 지키는 방법과, 문제가 생겼을 때 되돌리는 순서입니다.
명령은 모두 저장소 폴더(`~/kicks-project/kicks-league-analytics`)에서, Cloudflare에 로그인된 상태로 칩니다.

## 지켜 주는 것 두 가지

1. **Cloudflare Time Travel (자동)**
   D1이 스스로 남기는 기록입니다. 따로 켤 필요가 없고, 지난 기간 중 원하는 시점으로 되돌릴 수 있습니다.
   Cloudflare 문서에는 "최근 30일"로 나와 있지만 플랜에 따라 다를 수 있습니다(확인 필요).
2. **내 컴퓨터에 받아 두는 파일 (손으로, 매주 확정 뒤)**
   Cloudflare 쪽에 문제가 생겨도 남는 사본입니다.

   ```
   mkdir -p ~/kicks-backups
   npx wrangler d1 export kicks-league --remote --output ~/kicks-backups/kicks-league-$(date +%Y%m%d).sql
   ```

   이 파일에는 운영진 이메일(accounts 표)도 들어 있습니다. **저장소(GitHub)에는 절대 올리지 않습니다.**

## 잘못 들어간 기록 하나는 되돌리지 않고 고칩니다

골을 잘못 넣었거나 출석을 잘못 눌렀다면, 확정 전이면 관리자 화면에서 고치면 됩니다.
지운 골도 기록에는 남고, 누가 언제 무엇을 바꿨는지는 change_log에 남습니다.
**데이터베이스 전체를 되돌리는 건 아래처럼 큰 사고가 났을 때만** 합니다.
되돌리면 그 시점 뒤에 들어온 기록이 모두 사라지기 때문입니다.

## 큰 사고가 났을 때: 시점으로 되돌리기

1. 사이트 기록 입력을 잠시 멈춥니다(운영진 단톡방에 공지).
2. 지금 상태를 먼저 파일로 받아 둡니다(위의 export 명령). 되돌리기가 틀렸을 때 필요합니다.
3. 되돌릴 시점의 책갈피(bookmark)를 확인합니다. 시간은 미국 중부 시간이면 `-06:00`을 붙입니다.

   ```
   npx wrangler d1 time-travel info kicks-league --timestamp="2027-02-06T18:30:00-06:00"
   ```

4. 되돌립니다. 결과에 나오는 **이전 책갈피(previous bookmark)를 적어 두세요.** 이걸로 되돌리기를 취소할 수 있습니다.

   ```
   npx wrangler d1 time-travel restore kicks-league --timestamp="2027-02-06T18:30:00-06:00"
   ```

5. 확인합니다.

   ```
   python3 d1/build_from_d1.py
   ```

   "Shadow run" 결과에서 바뀌는 파일이 예상한 것뿐인지 봅니다.

## 복구 연습 (리그 시작 전 한 번)

실제 데이터베이스는 건드리지 않고, 사본을 새 데이터베이스에 넣어서 똑같이 나오는지 확인합니다.

```
npx wrangler d1 export kicks-league --remote --output /tmp/kicks-league-drill.sql
npx wrangler d1 create kicks-league-restore-drill
npx wrangler d1 execute kicks-league-restore-drill --remote --file /tmp/kicks-league-drill.sql
grep -v '^\s*--' d1/public_snapshot.sql > /tmp/snapshot.sql
npx wrangler d1 execute kicks-league-restore-drill --remote --json --file /tmp/snapshot.sql > /tmp/drill_snapshot.json
python3 d1/build_from_d1.py --snapshot /tmp/drill_snapshot.json
```

마지막 줄이 "Shadow run: D1 gives exactly the site the Sheet gives now"이면 성공입니다.
끝나면 연습용 데이터베이스를 지웁니다. 이름을 꼭 확인하세요(`kicks-league`가 아니라 `kicks-league-restore-drill`).

```
npx wrangler d1 delete kicks-league-restore-drill
```

연습한 날짜와 결과(걸린 시간, 문제 여부)를 적어 두면 포트폴리오의 "복구 절차 검증" 근거가 됩니다.
