# 회계 (/admin/finance)

회장·회계 담당이 학기별 장부 하나를 함께 쓰고, 다른 운영진은 자기 정산 요청만 올리는 화면입니다.

- 화면: `src/pages/admin/finance.astro` (`/admin/finance/`)
- 서버: `functions/api/finance.js` (`/api/finance/*`)
- 데이터베이스: `kicks-finance` D1 (바인딩 `FINANCE_DB`, 마이그레이션 `migrations-finance/`). 리그 DB와 따로 둡니다.
- 영수증: 비공개 R2 버킷 `kicks-receipts` (바인딩 `RECEIPTS`). 공개 주소는 켜지 않습니다.
- 테스트: `node --test tests/finance-api.test.mjs`

## 화면

| 탭 | 하는 일 |
|---|---|
| 요약 | 전체·계좌별 잔액, 처리할 일, 분류별 수입·지출, 처음 쓰는 사람용 순서, 변경 기록("금액 $250.00 → $240.00"처럼 글로) |
| 장부 | 수입·지출 기록: 날짜·수입/지출·금액·거래처·내용·분류·영수증만 보이고 계좌·SORF·행사·결제 방법·메모는 '더 적기' 안. 거래처 자동 완성, 중복 경고, 계좌 이동, 검색·필터. 줄마다 '고치기' 하나(고치기 창 안에 복사·취소) |
| 회비 | 명단(선수 명단에서 고르기), 납부 확인(결제 방법·메모, 여러 명 한 번에)·취소, 미확인 명단 복사, 금액 바꾸기, 면제 |
| 정산 | 운영진 요청 → 승인(행사·SORF 지정) → 송금 완료, 송금 전 고치기(이유 기록), 반려, 송금 완료 취소 |
| SORF | 신청마다 물품 체크리스트: 결과(승인·거절) → 동아리 돈으로 구매(영수증) → 환급 신청 → 환급 받음(여러 물품 묶어서 가능, 구매액과 다르면 차이 표시), 환급 기다리는 돈 |
| 월말 정리 | ① 잔액 대조 → ② 은행 명세서 보관 → ③ 그 달 마감 |
| 학기 정리 | 행사(행사별 들어온 돈·나간 돈·순수익), 예산(분류별 계획과 실제, 잔액에는 영향 없음), 보고서(학기 회계 한 장 요약, 인쇄·PDF 저장) |
| 설정 | 학기 장부, 기본 회비, 계좌·시작 잔액, CSV, 회계 화면을 쓰는 사람(추가·역할·빼기는 회장만) |

탭 옆 숫자는 처리할 일(미확인 회비, 검토·송금할 정산, 진행 중인 SORF 물품)입니다. 모든 탭 위에 한 줄 사용법과 "사용법 자세히"가 있습니다. 컴퓨터에서 쓰는 것을 기준으로 만들었고, 휴대폰에서도 정산 요청·회비 확인 같은 간단한 일은 할 수 있습니다.

## 은행 기록 보관

장부가 맞는지 증명하는 원본은 은행 거래내역입니다. 매달 잔액 대조를 할 때 그달 명세서를 PDF로 내려받아 회장·회계만 보는 동아리 폴더에 보관하고, 학기말에는 보고서 PDF와 CSV 두 개를 같은 폴더에 둡니다. 개인 계좌 명세서는 동아리와 관계없는 거래와 계좌번호를 가린 사본이면 됩니다.

## 원칙

- 금액은 정수 센트로 저장합니다. 잔액·수입·지출·SORF 수령액·정산 송금액은 모두 유효한 장부 거래에서 계산합니다.
- 거래는 지우지 않고 취소합니다. 누가, 언제, 왜 취소했는지 남고 합계에서만 빠집니다.
- 금액을 고치면 원래 금액, 새 금액, 이유가 변경 기록에 남습니다.
- 회비 납부 확인과 정산 송금 완료는 한 사람당·한 요청당 유효 거래가 하나뿐입니다. 두 번 눌러도 한 번만 기록됩니다.
- SORF는 물품별로 진행합니다. 신청·승인만으로는 잔액이 바뀌지 않고, 물품을 산 돈(지출)과 실제로 들어온 환급(수입)만 장부에 들어갑니다.
- 계좌는 나눠서 기록합니다(개인 계좌 / RSO 계좌). 계좌 간 이동은 수입·지출이 아니라 두 계좌 잔액만 바꿉니다.
- 예산은 계획일 뿐 잔액에 들어가지 않습니다. 행사는 거래와 정산에 붙이는 꼬리표입니다.
- 잔액 대조를 끝낸 달은 마감합니다. 마감한 달 날짜의 거래는 추가·고치기·취소가 막히고(다른 달로 옮기는 것도), 회장만 이유를 적고 마감을 풀 수 있습니다.
- SORF 물품을 산 거래는 그 신청에서 다른 신청으로 옮길 수 없습니다.
- 계좌번호, 카드번호, 비밀번호, 인증 코드는 받지 않습니다.

## 권한

| 역할 | 할 수 있는 일 |
|---|---|
| `president` (회장) | 회계 담당과 같습니다. 장부 전체를 보고 처리합니다. |
| `treasurer` (회계 담당) | 장부, 회비, 정산 승인·송금, SORF, 잔액 대조, CSV, 모든 영수증 |
| `staff` (운영진) | 자기 정산 요청 올리기·철회, 자기 요청과 자기가 올린 영수증만 보기 |

로그인은 Cloudflare Access(/admin과 같은 앱)로 하지만, 권한은 회계 DB의 `people` 명단에서만 정합니다. 리그 기록 권한이 있다고 회계를 볼 수 있는 것은 아닙니다.

## 처음 한 번 설정

1. D1 데이터베이스 만들기: `npx wrangler d1 create kicks-finance` → 나온 `database_id`를 `wrangler.jsonc`의 `FINANCE_DB`에 넣습니다.
2. R2 버킷 만들기: `npx wrangler r2 bucket create kicks-receipts` (공개 접근은 켜지 않습니다).
3. 마이그레이션: `npx wrangler d1 migrations apply kicks-finance --remote`
4. Cloudflare Access에 회계 전용 앱을 새로 만듭니다 (리그 앱과 따로).
   - 이름 "KICKS finance", 경로 두 개: `kicksuiuc.com/admin/finance`, `kicksuiuc.com/api/finance`
   - 정책: Allow, Include **Everyone** (로그인 방법은 이메일 인증 코드). 누구든 자기 이메일을 인증해야 들어오고, 무엇을 볼 수 있는지는 아래 명단(`people`)이 정합니다. 명단에 없는 사람은 돈 정보·영수증을 하나도 받지 못합니다.
   - 앱의 Application Audience (AUD) Tag를 `wrangler.jsonc`의 `vars`에 `FINANCE_ACCESS_AUD`로 넣습니다. 리그 앱의 `ACCESS_AUD`와 다른 값이라, 한쪽 로그인으로 다른 쪽이 열리지 않습니다.
5. 명단 등록 (아래).

## 사람 추가·변경·권한 회수

평소에는 설정 탭의 "회계 화면을 쓰는 사람"에서 회장이 추가·역할 변경·빼기를 합니다(회장이 최소 한 명은 남아야 합니다). 처음 회장 한 명을 넣을 때나 화면을 쓸 수 없을 때만 아래 명령을 씁니다. 이메일은 소문자로 적습니다.

```sh
# 추가
npx wrangler d1 execute kicks-finance --remote --command "INSERT INTO people (email, name, role, added_at) VALUES ('name@example.com', '이름', 'treasurer', datetime('now'))"
# 역할 변경
npx wrangler d1 execute kicks-finance --remote --command "UPDATE people SET role = 'staff' WHERE email = 'name@example.com'"
# 운영진 교체: 바로 접근이 막힙니다. 기록에 남은 이름은 그대로입니다.
npx wrangler d1 execute kicks-finance --remote --command "UPDATE people SET disabled_at = datetime('now') WHERE email = 'name@example.com'"
```

운영진이 바뀌면 Access 정책에서도 그 이메일을 빼 주세요.

## 백업

리그 DB와 같은 방법입니다(`docs/league-d1-backup.md`). 내보낸 파일에는 회원 이름과 금액이 들어 있으니 저장소에 올리지 않습니다. 영수증 사진은 R2에 따로 있습니다.
