// The four SP27 application forms: every question, its Korean and English text,
// choices, required/optional, when it shows, how long it may be and who may read the
// answer. Plain data with no DOM or Node APIs, so the preview page and (later) the
// server read the same file; the rules that use it are in validate.js.
//
// Source: the approved form spec (18+1 / 14+1 / 12 / 14 questions, common 7 first)
// and the operator's decisions D1–D8. Wording confirmed for SP27 (with the V01 privacy
// notice below): change text here only, never a question's meaning, required flag or
// choices, and bump DEFINITION_VERSION when anything changes so each answer keeps the
// version it was given under.
//
// LOCAL PREVIEW ONLY for now (src/pages/apply-preview): nothing here is on the live
// site, and no answer is sent or stored anywhere.

export const DEFINITION_VERSION = "SP27-1";

/** The club's official email: where applicants send questions and deletion requests. */
export const CLUB_EMAIL = "kicks.uiuc@gmail.com";

/** Longest answers, counted in Unicode code points (countChars in validate.js). */
export const LIMITS = Object.freeze({
	korean_name: 50,
	english_name: 50,
	email: 254,
	kakao_id: 50,
	major: 100,
	favorite_team_player: 100,
	other: 200, // the optional "Other" description
	reason: 500, // Open Field absence reason
	long: 1000, // motivation, introduction, feedback
});

/** Who may read an answer later (the server enforces this; see 15 Permission Matrix). */
export const ACCESS = Object.freeze({
	GENERAL: "general", // STAFF: general application answers
	CONTACT: "contact", // EB and the designated contact person
	ACADEMIC: "academic", // EB only
	RETURNING_OPINION: "returning_opinion", // EB only, through its own API, never in general screens or exports
});

const o = (code, en, ko, extra = {}) => Object.freeze({ code, en, ko, ...extra });

/** The shared choice lists (form spec §3). `other: true` takes an optional description. */
export const OPTIONS = Object.freeze({
	academic_level: [
		o("freshman", "Freshman", "1학년"),
		o("sophomore", "Sophomore", "2학년"),
		o("junior", "Junior", "3학년"),
		o("senior", "Senior", "4학년"),
		o("graduate", "Graduate Student", "대학원생"),
		o("exchange", "Exchange Student", "교환학생"),
		o("other", "Other", "기타", { other: true }),
	],
	term: [o("spring", "Spring", "봄"), o("summer", "Summer", "여름"), o("fall", "Fall", "가을"), o("undecided", "Undecided", "미정")],
	position: [o("fw", "Forward", "공격수"), o("mf", "Midfielder", "미드필더"), o("df", "Defender", "수비수"), o("gk", "Goalkeeper", "골키퍼")],
	frequency: [
		o("four", "4 times per month", "월 4회"),
		o("three", "3 times per month", "월 3회"),
		o("one_two", "1–2 times per month", "월 1~2회"),
		o("unsure", "Not sure yet", "미정"),
	],
	availability: [o("yes", "Yes", "가능"), o("no", "No", "불가"), o("depends", "Depends on my schedule", "상황에 따라")],
	attended: [o("yes", "Yes", "예"), o("no", "No", "아니요")],
	yes_no: [o("yes", "Yes", "예"), o("no", "No", "아니요")],
	discovery: [
		o("friends", "Friends", "친구"),
		o("instagram", "Instagram", "인스타그램"),
		o("website", "Website", "웹사이트"),
		o("k_quad_day", "K-Quad Day", "K-Quad Day"),
		o("kakao_open_chat", "KakaoTalk Open Chat", "카카오 오픈채팅"),
		o("other", "Other", "기타", { other: true }),
	],
	team: [
		o("pr", "PR Team", "PR Team", {
			descEn: "Photography, video, social media, content, design and branding",
			descKo: "사진·영상·SNS·콘텐츠·디자인·브랜딩",
		}),
		o("club", "Club Operations Team", "Club Operations Team", {
			descEn: "Dinners, events, sponsors, fundraising and member benefits",
			descKo: "회식·행사·스폰서·펀드레이징·Benefits",
		}),
		o("match", "Match Operations Team", "Match Operations Team", {
			descEn: "League and match operations, player records, attendance, equipment and field coordination",
			descKo: "리그·경기·선수 기록·출결·장비·경기장",
		}),
	],
	role: [
		o("manager_only", "Manager only", "매니저만"),
		o("dual", "Both manager and player", "매니저와 선수 겸직"),
		o("undecided", "Undecided", "미정"),
	],
	satisfaction: [
		o("1", "1 Very dissatisfied", "1 매우 불만족"),
		o("2", "2 Dissatisfied", "2 불만족"),
		o("3", "3 Neutral", "3 보통"),
		o("4", "4 Satisfied", "4 만족"),
		o("5", "5 Very satisfied", "5 매우 만족"),
	],
	experience: [
		o("none", "Little to no experience", "거의 없음", { exclusive: true }),
		o("casual", "Occasionally with friends", "친구와 가끔"),
		o("regular", "Regularly", "정기적으로"),
		o("club", "Club or amateur team", "클럽·아마추어"),
		o("competitive", "School representative team or professional experience", "학교 대표·프로"),
	],
	skill: [
		o("1", "1 Beginner", "1 입문"),
		o("2", "2 Novice", "2 초급"),
		o("3", "3 Intermediate", "3 중급"),
		o("4", "4 Advanced", "4 상급"),
		o("5", "5 Highly skilled", "5 매우 숙련"),
	],
	expectations: [
		o("skills", "Improve soccer skills", "실력 향상"),
		o("fitness", "Health and fitness", "건강·체력"),
		o("friends", "Make friends", "친목"),
		o("competition", "Competition", "경쟁"),
		o("events", "Social events", "행사"),
		o("other", "Other", "기타", { other: true }),
	],
});

const q = (id, type, en, ko, rest = {}) => Object.freeze({ id, type, en, ko, required: true, access: ACCESS.GENERAL, ...rest });

/**
 * Types: text, email, longtext (string); korean_name ({ notApplicable } or { text });
 * single ({ choice, otherText? }); multi ({ choices, otherText? }); graduation
 * ({ undecided: true } or { term, year }). `conditional` marks the one counted as
 * "+1"; `showIf` names a rule in validate.js; `noScore` = never part of a selection score.
 */
const COMMON = [
	q("korean_name", "korean_name", "Korean name", "한국어 이름", {
		maxChars: LIMITS.korean_name,
		helpEn: "Required if you have one. Otherwise tick “Not applicable”.",
		helpKo: "한국어 이름이 있다면 필수입니다. 없다면 ‘해당 없음’을 선택해 주세요.",
	}),
	q("english_name", "text", "English name", "영어 이름", { maxChars: LIMITS.english_name }),
	q("email", "email", "Email address you check regularly (personal or school email)", "자주 사용하는 이메일 주소 (개인 또는 학교 이메일)", {
		maxChars: LIMITS.email,
		access: ACCESS.CONTACT,
	}),
	q("kakao_id", "text", "KakaoTalk ID", "카카오톡 ID", { maxChars: LIMITS.kakao_id, access: ACCESS.CONTACT }),
	q("major", "text", "Major", "전공", { maxChars: LIMITS.major, access: ACCESS.ACADEMIC }),
	q("academic_level", "single", "Year of study or academic program", "학년 또는 과정", {
		options: "academic_level",
		access: ACCESS.ACADEMIC,
	}),
	q("graduation_term", "graduation", "Expected graduation term", "졸업 예정 학기", {
		access: ACCESS.ACADEMIC,
		noteIf: "exchange",
		noteEn: "If you are an exchange student, please select the term your exchange program at UIUC ends.",
		noteKo: "교환학생의 경우, UIUC 교환 기간이 끝나는 학기를 선택해 주세요.",
	}),
];

const discovery = q("discovery_source", "single", "How did you hear about KICKS?", "KICKS를 어떻게 알게 되셨나요?", { options: "discovery" });
const matchAvailability = q("match_availability", "single", "How many regular match sessions can you attend per month?", "한 달에 정기 경기에 몇 회 참여할 수 있나요?", { options: "frequency" });
const activityAvailability = q("activity_availability", "single", "How many regular activity sessions can you attend per month?", "한 달에 정기 활동에 몇 회 참여할 수 있나요?", { options: "frequency" });
const offMatch = q("off_match_availability", "single", "Are you available for duties and meetings outside regular matches?", "경기 외 업무와 회의에도 참여할 수 있나요?", { options: "availability" });
const activityType = q("desired_activity_type", "single", "How would you like to participate in KICKS?", "어떤 형태로 활동하고 싶으신가요?", { options: "role" });
const preferredTeams = q("preferred_teams", "multi", "Which teams would you like to join? (Select all that apply.)", "활동하고 싶은 팀을 선택해 주세요. (복수 선택 가능)", { options: "team", teamChoice: true });
const satisfaction = (en, ko) => q("previous_satisfaction", "single", en, ko, { options: "satisfaction", required: false, access: ACCESS.RETURNING_OPINION, noScore: true });
const improvement = (en, ko) => q("improvement_feedback", "longtext", en, ko, { maxChars: LIMITS.long, required: false, access: ACCESS.RETURNING_OPINION });
const additional = (en, ko) => q("additional_info", "longtext", en, ko, { maxChars: LIMITS.long, required: false });

/**
 * Open Field wording before and after the event (operator switches it by hand; D5).
 * The question id stays the same; the choices change with the phase.
 */
export const OPEN_FIELD = Object.freeze({
	new_player: {
		before: { en: "Are you available to attend Open Field?", ko: "Open Field에 참여할 수 있나요?", options: "availability", reasonWhen: ["no", "depends"] },
		after: { en: "Did you attend Open Field?", ko: "Open Field에 참여하셨나요?", options: "attended", reasonWhen: ["no"] },
		reason: {
			before: { en: "Please tell us why you may be unable to attend Open Field.", ko: "Open Field에 참여하기 어려운 이유를 알려주세요." },
			after: { en: "Please tell us why you were unable to attend Open Field.", ko: "Open Field에 참여하지 못한 이유를 알려주세요." },
		},
		noteBefore: {
			en: "New player applicants are generally expected to attend Open Field. If you cannot attend, the staff will review your circumstances.",
			ko: "신규 선수 지원자는 원칙적으로 Open Field에 참여해야 합니다. 부득이하게 참여가 어려운 경우 운영진이 사유를 검토합니다.",
		},
	},
	returning_player: {
		before: { en: "Are you available to attend Open Field? (Attendance is optional.)", ko: "Open Field에 참여할 수 있나요? (참여는 선택입니다.)", options: "availability", reasonWhen: [] },
		after: { en: "Did you attend Open Field? (Attendance was optional.)", ko: "Open Field에 참여하셨나요? (참여는 선택이었습니다.)", options: "attended", reasonWhen: [] },
	},
});

const openField = (form) => q("open_field_availability", "single", OPEN_FIELD[form].before.en, OPEN_FIELD[form].before.ko, { openField: form });

const FORMS_LIST = [
	{
		code: "new_player",
		slug: "new-player",
		track: "player",
		en: "New Player Application",
		ko: "신규 선수 지원",
		base: 18,
		conditional: 1,
		questions: [
			...COMMON,
			q("primary_position", "single", "What is your primary position?", "주 포지션은 무엇인가요?", { options: "position" }),
			q("secondary_positions", "multi", "Which other positions can you play?", "그 외에 뛸 수 있는 포지션을 선택해 주세요.", { options: "position", required: false, notSameAs: "primary_position" }),
			q("soccer_experience", "multi", "What soccer experience do you have?", "축구 경험을 선택해 주세요.", { options: "experience" }),
			q("self_rated_skill", "single", "How would you rate your soccer skills?", "본인의 축구 실력을 어떻게 평가하시나요?", { options: "skill", noScore: true }),
			q("favorite_team_player", "text", "Do you have a favorite soccer team or player?", "좋아하는 축구팀이나 선수가 있나요?", { maxChars: LIMITS.favorite_team_player, required: false }),
			matchAvailability,
			openField("new_player"),
			q("open_field_absence_reason", "longtext", OPEN_FIELD.new_player.reason.before.en, OPEN_FIELD.new_player.reason.before.ko, {
				maxChars: LIMITS.reason,
				conditional: true,
				showIf: "openFieldReason",
			}),
			q("motivation", "longtext", "Why would you like to join KICKS?", "KICKS에 지원하는 이유를 알려주세요.", { maxChars: LIMITS.long }),
			discovery,
			q("expectations", "multi", "What do you hope to get out of KICKS?", "KICKS에서 어떤 활동이나 경험을 기대하시나요?", { options: "expectations" }),
			additional(
				"Feel free to introduce yourself or share anything else you would like us to know, including scheduling commitments.",
				"자기소개 또는 추가로 알려주고 싶은 사항이 있다면 자유롭게 작성해 주세요. (개인 일정 포함)",
			),
		],
	},
	{
		code: "new_manager",
		slug: "new-manager",
		track: "manager",
		en: "New Manager Application",
		ko: "신규 매니저 지원",
		base: 14,
		conditional: 1,
		intro: {
			title: "KICKS Manager Recruitment",
			en: [
				"No prior experience is required to apply!",
				"At KICKS, we value responsibility, consistent participation, and proactive communication.",
				"We look forward to welcoming people who want to share ideas and help build KICKS together :)",
				"We encourage you to join our regular matches whenever possible! If you cannot attend due to personal commitments, please let us know in advance.",
			],
			ko: [
				"관련 경험이 없어도 누구나 지원 가능합니다!",
				"KICKS는 책임감, 꾸준한 참여, 적극적인 소통을 중요하게 생각합니다.",
				"함께 의견을 나누고 즐겁게 KICKS를 만들어 나갈 분들을 기다립니다 :)",
				"정기 경기에는 최대한 함께 참여해 주시면 좋겠습니다! 개인 일정으로 참석이 어려운 경우에는 미리 공유해 주시면 됩니다.",
			],
		},
		questions: [
			...COMMON,
			discovery,
			preferredTeams,
			q("has_camera", "single", "Do you own a camera?", "개인 카메라를 보유하고 계신가요?", {
				options: "yes_no",
				required: false,
				conditional: true,
				showIf: "prChosen",
				noScore: true,
				helpEn: "Camera ownership is for reference only and will not affect selection.",
				helpKo: "카메라 보유 여부는 참고용이며 선발에 영향을 주지 않습니다.",
			}),
			q("motivation", "longtext", "Why would you like to become a KICKS manager?", "KICKS 매니저에 지원하는 이유를 알려주세요.", { maxChars: LIMITS.long }),
			activityAvailability,
			offMatch,
			activityType,
			additional(
				"Feel free to share activities you would like to try, ideas, or anything else, including scheduling commitments.",
				"해보고 싶은 활동, 아이디어 또는 추가 사항을 자유롭게 작성해 주세요. (개인 일정 포함)",
			),
		],
	},
	{
		code: "returning_player",
		slug: "returning-player",
		track: "player",
		en: "Returning Player Application",
		ko: "기존 선수 재지원",
		base: 12,
		conditional: 0,
		questions: [
			...COMMON,
			matchAvailability,
			openField("returning_player"),
			satisfaction("How satisfied were you with your KICKS experience last semester?", "지난 학기 KICKS 활동에 얼마나 만족하셨나요?"),
			improvement("What would you like KICKS to improve?", "KICKS에서 개선되었으면 하는 점이 있나요?"),
			additional("Is there anything else you would like us to know, including scheduling commitments?", "추가로 알려주고 싶은 사항이 있다면 작성해 주세요. (개인 일정 포함)"),
		],
	},
	{
		code: "returning_manager",
		slug: "returning-manager",
		track: "manager",
		en: "Returning Manager Application",
		ko: "기존 매니저 재지원",
		base: 14,
		conditional: 0,
		questions: [
			...COMMON,
			preferredTeams,
			activityAvailability,
			offMatch,
			activityType,
			satisfaction("How satisfied were you with your experience as a KICKS manager last semester?", "지난 학기 KICKS 매니저 활동에 얼마나 만족하셨나요?"),
			improvement(
				"What would you like us to improve? (For example, task distribution, team communication, or how activities are organized.)",
				"개선되었으면 하는 점이 있나요? (업무 분담, 팀 내 소통, 활동 방식 등)",
			),
			additional("Is there anything else you would like us to know, including scheduling commitments?", "추가로 알려주고 싶은 사항이 있다면 작성해 주세요. (개인 일정 포함)"),
		],
	},
];

/** Shown right above the two optional returning-member questions. */
export const RETURNING_OPINION_NOTE = Object.freeze({
	en: "The following two optional questions help us improve KICKS. Responses are visible only to the Executive Board and are excluded from general selection screens and evaluation scores.",
	ko: "아래 두 문항은 KICKS 운영 개선을 위한 선택 문항입니다. 임원진(Executive Board)만 열람하며 일반 선발 화면과 평가 점수에 반영하지 않습니다.",
});

/** Closed manager team, still selectable (F07). */
export const TEAM_CLOSED_NOTE = Object.freeze({
	en: "Recruitment closed — you may indicate this preference, but placement is not guaranteed.",
	ko: "모집 마감 — 희망 팀으로 선택할 수 있으나 배정은 보장되지 않습니다.",
});

export const FORMS = Object.freeze(Object.fromEntries(FORMS_LIST.map((f) => [f.code, Object.freeze({ ...f, questions: Object.freeze(f.questions) })])));
export const FORM_CODES = Object.freeze(FORMS_LIST.map((f) => f.code));
export const COMMON_IDS = Object.freeze(COMMON.map((x) => x.id));
export const formBySlug = (slug) => FORMS_LIST.find((f) => f.slug === slug) && FORMS[FORMS_LIST.find((f) => f.slug === slug).code];

/** Screen text (form spec §8, plus the preview-only lines marked so). */
export const UI = Object.freeze({
	start: { en: "Start application", ko: "지원서 작성" },
	required: { en: "Required", ko: "필수" },
	optional: { en: "Optional", ko: "선택" },
	requiredError: { en: "This field is required.", ko: "필수 문항입니다." },
	review: { en: "Please review your answers before submitting.", ko: "제출 전 작성한 내용을 확인해 주세요." },
	edit: { en: "Edit answers", ko: "수정하기" },
	submit: { en: "Submit application", ko: "지원서 제출" },
	submitting: { en: "Submitting your application…", ko: "지원서를 제출하고 있습니다." },
	received: { en: "Your application has been received.", ko: "지원서가 정상적으로 접수되었습니다." },
	reference: { en: "Application reference number", ko: "접수 번호" },
	after: { en: "We will contact you individually via KakaoTalk or email with further information.", ko: "추후 안내는 카카오톡 또는 이메일을 통해 개별적으로 전달드리겠습니다." },
	closed: {
		en: "Applications for this role are currently closed. Please check KICKS Instagram or our existing contact channel for updates.",
		ko: "현재 해당 모집이 마감되었습니다. KICKS 인스타그램 또는 기존 문의 경로를 통해 모집 소식을 확인해 주세요.",
	},
	paused: {
		en: "Applications are temporarily paused. Please check our official Instagram and KakaoTalk announcements.",
		ko: "현재 지원서 접수가 일시 중단되었습니다. 공식 인스타그램 및 카카오톡 안내를 확인해 주세요.",
	},
	// The "not open yet" screen.
	scheduled: {
		en: "Applications for this role haven't opened yet. Please check KICKS Instagram or KakaoTalk for the opening announcement.",
		ko: "해당 모집은 아직 시작 전입니다. 모집 시작 안내는 KICKS 인스타그램 또는 카카오톡을 확인해 주세요.",
	},
	stepBasic: { en: "Basic information", ko: "기본 정보" },
	stepQuestions: { en: "Application questions", ko: "지원 문항" },
	stepReview: { en: "Review", ko: "답변 검토" },
	next: { en: "Next", ko: "다음" },
	back: { en: "Back", ko: "이전" },
	notApplicable: { en: "Not applicable", ko: "해당 없음" },
	otherDetail: { en: "Please describe (optional)", ko: "설명 (선택)" },
	year: { en: "Year", ko: "연도" },
	term: { en: "Term", ko: "학기" },
	choose: { en: "Choose", ko: "선택" },
	errorsTitle: { en: "Please check the following:", ko: "아래 항목을 확인해 주세요:" },
	noAnswer: { en: "(No answer)", ko: "(답변 없음)" },
	// Preview-only lines: say plainly that nothing is real.
	previewBanner: {
		en: "Local preview — made-up data only. Nothing is sent or saved.",
		ko: "로컬 미리보기 — 가상 데이터만 입력하세요. 아무것도 전송·저장되지 않습니다.",
	},
	// Under every free-text box (long answers and "Other" descriptions), V01.
	sensitiveHelp: {
		en: "Please do not include sensitive information such as health or injury details, student ID, UIN or NetID, ID numbers, or financial information.",
		ko: "건강·부상 정보, 학번·UIN·NetID, 신분증 번호, 금융 정보 같은 민감한 정보는 적지 말아 주세요.",
	},
	localReceipt: {
		en: "This is a local preview. Nothing was submitted, sent or saved.",
		ko: "로컬 미리보기입니다. 실제로 접수·전송·저장되지 않았습니다.",
	},
	again: { en: "Start over", ko: "처음부터 다시" },
	needsJs: { en: "This form needs JavaScript.", ko: "이 지원서는 JavaScript가 필요합니다." },
	// Sending (Application B-2). Drafts: final wording with the rest of the screen text.
	loading: { en: "Loading the application…", ko: "지원서를 불러오고 있습니다." },
	loadFailed: { en: "We couldn't load the application. Please try again in a moment.", ko: "지원서를 불러오지 못했습니다. 잠시 후 다시 시도해 주세요." },
	notAvailable: { en: "This application isn't available right now.", ko: "현재 이 지원서는 열려 있지 않습니다." },
	tryAgain: { en: "Try again", ko: "다시 시도" },
	verifyTitle: { en: "Security check", ko: "보안 확인" },
	verifyNeeded: { en: "Please complete the security check above the submit button.", ko: "제출 버튼 위의 보안 확인을 완료해 주세요." },
	verifyFailed: { en: "The security check expired or didn't pass. Please complete it again and submit.", ko: "보안 확인이 만료되었거나 통과하지 못했습니다. 다시 확인한 뒤 제출해 주세요." },
	verifyUnavailable: { en: "The security check couldn't load. Please check your connection.", ko: "보안 확인을 불러오지 못했습니다. 인터넷 연결을 확인해 주세요." },
	sendFailed: {
		en: "We couldn't confirm that your application was received (connection problem). Please press “Submit application” again: the same application is sent again and won't be counted twice.",
		ko: "연결 문제로 접수 여부를 확인하지 못했습니다. ‘지원서 제출’을 다시 눌러 주세요. 같은 지원서로 다시 전송되며 중복 접수되지 않습니다.",
	},
	settingsChanged: {
		en: "Recruitment details were updated while you were filling this in. Please check your answers and submit again.",
		ko: "작성하는 동안 모집 정보가 변경되었습니다. 작성한 내용을 확인한 뒤 다시 제출해 주세요.",
	},
	answersDropped: {
		en: "Some questions changed, so a few answers were cleared. Please check them before submitting.",
		ko: "일부 문항이 변경되어 몇몇 답변이 지워졌습니다. 제출 전에 확인해 주세요.",
	},
	sendAgain: { en: "This application couldn't be accepted as it was sent. Please submit it again.", ko: "보낸 그대로는 접수할 수 없었습니다. 다시 제출해 주세요." },
	sendRejected: { en: "Something went wrong. Please reload the page and try again.", ko: "문제가 발생했습니다. 페이지를 새로고침한 뒤 다시 시도해 주세요." },
	localServerBanner: {
		en: "Local test — made-up data only. Saved only in this computer's test database.",
		ko: "로컬 시험 — 가상 데이터만 입력하세요. 이 컴퓨터의 시험용 데이터베이스에만 저장됩니다.",
	},
	// The members test environment (its own test host): the only banner there.
	testEnvBanner: {
		en: "Test environment — made-up data only. Saved only in the club's test database, and deleted when testing ends.",
		ko: "시험 환경 — 가상 데이터만 입력하세요. 동아리 시험용 데이터베이스에만 저장되며, 시험이 끝나면 모두 삭제됩니다.",
	},
});

/** Error messages, by the code validate.js returns. */
export const ERRORS = Object.freeze({
	required: UI.requiredError,
	too_long: { en: "Too long: at most {max} characters.", ko: "최대 {max}자까지 입력할 수 있습니다." },
	invalid_email: { en: "Please enter a valid email address.", ko: "올바른 이메일 주소를 입력해 주세요." },
	invalid_choice: { en: "Please choose one of the options.", ko: "선택지 중에서 골라 주세요." },
	duplicate_position: { en: "Your primary position can't also be another position.", ko: "주 포지션은 다른 포지션으로 중복 선택할 수 없습니다." },
	exclusive_choice: { en: "“Little to no experience” can't be chosen with other answers.", ko: "‘거의 없음’은 다른 경험과 함께 선택할 수 없습니다." },
	out_of_range: { en: "Please choose a term from the list.", ko: "목록에 있는 학기를 선택해 주세요." },
	unknown_field: { en: "Unknown question.", ko: "알 수 없는 문항입니다." },
	invalid_value: { en: "This answer isn't in the expected form.", ko: "답변 형식이 올바르지 않습니다." },
	form_closed: { en: "This form is not open.", ko: "현재 접수 중인 양식이 아닙니다." },
});

/**
 * The V01 privacy notice, at the top of the first step: one small line always on
 * screen, the rest behind "Details". Every line states what the code does
 * today (who reads what: authz.js and admin.js; what a deletion removes:
 * deletionStatements in submit.js; audit rows hold ids only) or a decided club rule
 * (retention, backups at most 90 days, deletion requests by email). Change a line only
 * together with what it describes.
 */
export const PRIVACY = Object.freeze({
	title: { en: "Privacy notice", ko: "개인정보 안내" },
	// One small line on screen (operator, 2026-12-18: "작게"); everything else under Details.
	summary: {
		en: `Only KICKS staff can see what you submit, and it is deleted after a set period. Questions or deletion requests: ${CLUB_EMAIL}`,
		ko: `제출한 정보는 KICKS 운영진만 보고, 정해진 기간이 지나면 삭제됩니다. 문의·삭제 요청: ${CLUB_EMAIL}`,
	},
	more: { en: "Details", ko: "자세히" },
	items: Object.freeze([
		{
			en: ["How we use it", "Only to select KICKS players and managers and to contact you about selection."],
			ko: ["쓰는 곳", "KICKS 선수·매니저 선발과 선발 관련 연락에만 씁니다."],
		},
		{
			en: ["What we collect", "What you enter in this application (your name, email, KakaoTalk ID, major, year of study, expected graduation term and your answers), plus submission details recorded automatically, such as the time and your reference number. We do not ask for your UIN, NetID or student ID."],
			ko: ["받는 정보", "이 지원서에 적는 내용(이름, 이메일, 카카오톡 ID, 전공, 학년, 졸업 예정 학기, 각 문항 답변)을 받고, 제출 시각과 접수 번호 같은 접수 정보는 자동으로 기록합니다. UIN, NetID, 학번은 따로 요구하지 않습니다."],
		},
		{
			en: ["Who can see it", "This semester's KICKS staff (the Executive Board and managers) can see your answers. Your email and KakaoTalk ID are visible only to the Executive Board and staff assigned to contact you. Academic details and returning members' opinions are visible to the Executive Board only."],
			ko: ["보는 사람", "답변은 이번 학기 KICKS 운영진(임원진과 매니저)이 볼 수 있습니다. 이메일과 카카오톡 ID는 임원진(Executive Board)과 연락을 맡은 운영진만, 학업 정보와 기존 회원 의견은 임원진만 봅니다."],
		},
		{
			en: ["How long we keep it", "Applications not selected or withdrawn are deleted 6 months after selection ends. Evaluation and contact records are deleted 6 months after selection ends, whether or not you were selected. Accepted applications are deleted 1 year after your activity ends. Withdrawing alone does not delete your application right away."],
			ko: ["보관 기간", "선발되지 않았거나 철회한 지원서는 선발이 끝나고 6개월 뒤 삭제합니다. 평가·연락 기록은 합격 여부와 상관없이 선발이 끝나고 6개월 뒤 삭제합니다. 합격한 지원서는 활동이 끝나고 1년 뒤 삭제합니다. 철회만으로는 바로 삭제되지 않습니다."],
		},
		{
			en: ["Asking for deletion", `You can ask for deletion before then by emailing ${CLUB_EMAIL}. We confirm it is you through the contact details in your application; we will not ask for ID or a student number. Deleting an application also deletes its evaluation, contact and selection records. If selection is still under way, we will first ask whether you want to withdraw.`],
			ko: ["삭제 요청", `기한 전에도 ${CLUB_EMAIL}로 삭제를 요청할 수 있습니다. 지원서에 적은 연락 수단으로 본인인지 확인한 뒤 처리하며, 신분증이나 학번은 요구하지 않습니다. 지원서를 삭제하면 그 지원서의 평가·연락·선발 기록도 함께 삭제됩니다. 선발 중이라면 삭제 전에 지원 철회 여부를 먼저 여쭙니다.`],
		},
		{
			en: ["What remains after deletion", "Deleted information may remain for up to 90 days in encrypted backups and up to 30 more days in our service provider's automatic recovery records. The fact that an application was deleted is kept as an ID number only."],
			ko: ["삭제 뒤에도 남는 것", "삭제한 정보는 암호화된 백업에 최대 90일, 서비스 제공자의 자동 복구 기록에 최대 30일 더 남을 수 있습니다. 지원서를 삭제했다는 사실은 식별 번호로만 남습니다."],
		},
		{
			en: ["Storage and security check", "Applications are stored with Cloudflare. We use Cloudflare Turnstile as a security check to stop automated submissions."],
			ko: ["저장과 보안 확인", "지원서는 Cloudflare에 저장됩니다. 자동 제출을 막기 위해 Cloudflare Turnstile 보안 확인을 씁니다."],
		},
		{
			// Receipt e-mail (Application C): sent only while staff have it switched on.
			en: ["Receipt email", `After you submit, we may send you one email with your reference number from the club Gmail (${CLUB_EMAIL}). Google delivers it, and staff delete its copy in our sent mail on the same schedule as your application.`],
			ko: ["접수 확인 메일", `제출하면 클럽 공식 Gmail(${CLUB_EMAIL})에서 접수 번호가 적힌 확인 메일을 한 통 보낼 수 있습니다. 이 메일은 Google을 통해 전송되며, 보낸 메일함에 남은 사본은 운영진이 지원서 보관 기간에 맞춰 지웁니다.`],
		},
		{
			en: ["Action records", "Records of actions taken on applications (who did what and when) are kept using identification numbers only, without names, contact details or answers."],
			ko: ["작업 기록", "지원서를 처리한 작업 기록(누가 언제 어떤 작업을 했는지)은 식별 번호로만 남으며, 이름·연락처·답변 내용은 포함하지 않습니다."],
		},
		{
			en: ["Staff sign-in", "Staff sign in through Cloudflare Access, and staff sign-in email addresses are kept in Cloudflare's access logs."],
			ko: ["운영진 로그인", "운영진 로그인에는 Cloudflare Access를 사용하며, 운영진의 로그인 이메일이 Cloudflare의 접속 기록에 남습니다."],
		},
		{
			en: ["Questions", `To check, correct, withdraw or delete your application, email ${CLUB_EMAIL}.`],
			ko: ["문의", `지원서 확인·수정·철회·삭제 문의는 ${CLUB_EMAIL}로 해 주세요.`],
		},
	].map((x) => Object.freeze(x))),
});
