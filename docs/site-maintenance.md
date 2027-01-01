# KICKS 웹사이트 수정 안내

파일을 수정한 뒤 `npm run build`로 확인하고 작업 브랜치에 커밋·푸시합니다. PR을 만들고 **Squash and merge**한 뒤 배포가 완료되면 사이트에 반영됩니다.

## 선수 모집을 열고 닫기

지원서를 실제로 받는 것은 **모집 관리 → 모집 상태**의 스위치입니다. 신규 선수와 기존 선수가 따로 있고, 회장만 바꿀 수 있습니다. 모집 중에는 그 양식의 질문을 고칠 수 없습니다.

가입 페이지(`/join/`)의 문구는 스위치를 따라 저절로 바뀌지 않으므로 함께 고칩니다.

**파일:** `src/data/recruitment.json`

- 신규 선수 `player_status`: `"upcoming"`(모집 예정), `"open"`(모집 중), `"waitlist"`(마감·대기명단), `"closed"`(마감)
- 기존 선수 `returning_player_status`: `"upcoming"`, `"open"`, `"closed"`
- 매니저 `manager_status`: `"upcoming"`(모집 예정), `"open"`(상시 모집)
- 다음 모집 시즌: `season` 변경 (예: `"SP27"`)

선수 카드의 큰 버튼은 항상 신규 선수용입니다. `player_status`가 `"upcoming"`이면 회색 "신규 선수 모집 예정"으로 나오고 누를 수 없습니다. 매니저 버튼은 `manager_status`만 따르며, `"open"`이면 언제든 지원할 수 있습니다. 기존 선수가 `"open"`이면 큰 버튼 아래 작은 링크로 기존 선수 지원서가 열립니다. 신규 선수가 `"open"`일 때만 홈에도 지원 시작 안내가 나옵니다. 파일 수정과 배포가 필요합니다.

가입 안내의 활동 시간·회비는 `src/pages/join.astro`에서 수정합니다. 한국어와 영어를 함께 확인해주세요.

## 사진 앨범 추가하기

1. `src/assets/gallery/<앨범-id>/` 폴더에 사진을 넣습니다. 예: `sp27-gm1/`.
2. `src/data/gallery-albums.json` 배열에 아래와 같은 항목을 추가합니다.

```json
{
  "id": "sp27-gm1",
  "title": "General Meeting #1",
  "title_ko": "GM 1 · 전체 모임",
  "date": "2027-01-20",
  "cover": "1.jpg"
}
```

날짜와 파일명은 실제 값으로 바꿔주세요. `cover`는 해당 폴더 안에 있는 파일명이며 생략하면 첫 사진을 사용합니다.

사진은 파일명 숫자순으로 정렬됩니다. 앨범은 날짜가 최신인 순서로 표시되고 홈에는 최신 3개가 나옵니다. 빈 앨범은 표시되지 않습니다. 사진·데이터를 추가한 뒤 빌드·배포해야 반영됩니다.

## 일정 추가·변경하기

**파일:** `src/data/schedule.json`

- `date`: `YYYY-MM-DD`. 날짜 자체가 미정이면 `null`.
- `title` / `title_ko`: 영어 / 한국어 행사명.
- `location`: 활동 장소.
- `time` / `time_ko`: 영어 / 한국어 시간 안내. 기존 항목의 형식을 따라 작성합니다.
- `show_time: true`: 일정 페이지에도 시간을 보여 줍니다. 시간이 확정된 일정에만 넣습니다.
- `type`: `league`, `event`, `friendly`, `ceremony` 중 하나.
- 리그 경기일은 `league`와 `week`도 지정합니다. 이 날짜는 데이터 파이프라인에서도 사용합니다.
- 날짜가 잠정 확정이면 `tbd: true`를 추가합니다. 확정되면 제거하거나 `false`로 바꿉니다.

실제 날짜가 확정되지 않았다면 추측해서 넣지 마세요. 기존 일정을 변경할 때 리그 ID와 주차는 그대로 유지하고 해당 항목의 날짜·장소 등을 수정합니다.

## 경기 기록과 업데이트 날짜

골·도움·출석·경기 결과는 **운영진 화면(`/admin/`)에서 입력하고 주마다 확정**합니다. 경기 종료를 누른 경기는 확정 전에도 사이트에 나오고(문제가 있는 경기는 고칠 때까지 빠짐), 확정은 그 주를 잠그는 마무리 점검입니다. Google Sheet는 예전 기록으로만 남아 있고, 거기에 적어도 사이트에 나오지 않습니다. `matches.json`, `league_table.json`, `player_profiles.json` 등 생성 데이터는 직접 수정하지 않습니다.

자동 갱신을 기다리거나 GitHub의 **Actions → Update League Data → Run workflow**로 갱신할 수 있습니다. 로컬에서는 검증 후 `python scripts/update_data.py`를 실행합니다.

`src/data/data-updates.json`도 자동 생성 파일입니다. 기록이 바뀔 때만 리그별 업데이트 시간이 바뀌며 사이트에는 미국 중부시간으로 표시됩니다. 첫 추적 갱신 전에는 최근 경기일을 표시합니다.

## 없는 페이지 안내

- 없는 페이지 안내 문구·이동 링크: `src/pages/404.astro`.

## 확인 순서

1. `npm run build`가 성공하는지 확인합니다.
2. 수정한 화면에서 **한국어·영어**를 모두 확인합니다.
3. 모바일 너비에서 문구와 버튼이 넘치지 않는지 확인합니다.
4. PR 병합 후 배포가 완료되면 실제 사이트에서도 확인합니다.

## 파트너 문의 이메일

파트너 문의는 `src/components/PartnerInquiryForm.astro`에서 Formspree의 `https://formspree.io/f/xvkkyerv`로 POST 전송합니다. 수신 주소는 Formspree 대시보드에서 `kicks.uiuc@gmail.com`으로 관리합니다. 폼 주소는 공개 연결 주소이며 비밀 API 키가 아닙니다.

문의자 이메일은 `email`, 담당자는 `name`, 문의 내용은 `message` 필드로 보냅니다. 메일에서 문의자에게 답장할 수 있습니다. 전송 중에는 버튼을 비활성화합니다. 성공 응답을 받으면 사이트 안에서 접수 안내를 표시하고 입력을 비웁니다. 실패·15초 시간 초과 시 입력 내용을 유지하며 재시도와 직접 이메일 문의를 안내합니다. 시간 초과는 실제 접수 여부가 불분명할 수 있으므로 운영자는 대시보드에서도 확인해주세요.

JavaScript가 꺼져 있으면 기본 HTML 폼으로 전송하고 Formspree 기본 안내 화면을 사용합니다. FormSubmit 전용 활성화 절차는 더 이상 사용하지 않습니다. 스팸 방지·허용 도메인·수신 주소는 Formspree 설정에서 관리합니다. 수신 주소 변경 시 직접 이메일 링크도 함께 수정해주세요.

배포 후 테스트 문의를 보내 Formspree의 **Submissions**와 Gmail(스팸함 포함)에서 실제 수신을 확인합니다. 무료 플랜 한도는 Formspree 대시보드에서 확인해주세요.

서비스 안내: https://help.formspree.io/articles/building-your-form/submit-forms-with-javascript-ajax/
