import { attempt, VERSION, nextSeed, MAX_TAPS } from './rules.js';
const $ = (id) => document.getElementById(id),
  canvas = document.querySelector('.arena canvas'),
  c = canvas.getContext('2d'),
  go = $('go'),
  key = 'kicks-final-attack-10-best';
c.scale(3, 3);
const clamp = (x, a, b) => Math.max(a, Math.min(x, b));
let tries = 0,
  seconds = 0,
  n = 0,
  A,
  R,
  K,
  h,
  b,
  f,
  time,
  age,
  grace,
  run,
  state,
  record = 0,
  trail = [],
  audio,
  on = false,
  stamp = 0,
  changed = 0,
  mirror = 1;
try {
  record = clamp(+localStorage.getItem(key) || 0, 0, 10);
} catch {}
const clips = new Map();
let bus,
  sequence = 0;
// Synthesize once at 32 kHz. Use an independent noise source so audio never changes gameplay.
function renderClip(kind) {
  const rate = 32000,
    pi = 2 * Math.PI,
    sin = Math.sin,
    exp = Math.exp;
  const data = new Float32Array(
    rate * ({ goal: 1.05, post: 0.42, whistle: 0.26, finish: 0.52 }[kind] || 0.24),
  );
  let seed = 781,
    low = 0,
    mid = 0,
    body = 0;
  for (let i = 0; i < data.length; i++) {
    const t = i / rate;
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const w = seed / 2147483648 - 1;
    low += 0.034 * (w - low);
    mid += 0.26 * (w - mid);
    body += 0.075 * (mid - body);
    let v = 0;
    if (kind === 'whistle' || kind === 'finish') {
      const u = kind === 'finish' && t > 0.19 ? t - 0.19 : t;
      const duration = kind === 'finish' ? (t > 0.19 ? 0.3 : 0.13) : 0.22;
      const env = Math.max(0, Math.min(1, u * 90, (duration - u) * 30));
      v =
        env *
        (0.075 * sin(pi * 3060 * u + 2 * sin(125 * u)) +
          0.047 * sin(pi * 3240 * u + sin(132 * u)) +
          0.04 * (w - mid));
    } else if (kind === 'goal') {
      const cheer = Math.max(0, t - 0.065);
      v =
        (w - mid) * 0.19 * exp(-15 * t) * (0.62 + 0.38 * sin(227 * t)) +
        (mid - low) * 0.4 * (1 - exp(-13 * cheer)) * exp(-3.4 * cheer);
      v += body * 0.52 * exp(-21 * t);
    } else if (kind === 'post') {
      v =
        0.18 * sin(pi * 710 * t) * exp(-14 * t) +
        0.12 * sin(pi * 1634 * t) * exp(-10 * t) +
        0.074 * sin(pi * 2670 * t) * exp(-21 * t) +
        0.44 * mid * exp(-100 * t);
    } else {
      const glove = kind === 'glove',
        trap = kind === 'trap',
        shot = kind === 'shot';
      const tone = shot ? 106 : trap ? 164 : glove ? 131 : 138;
      const phase = pi * (tone * t + 1.14 * (1 - exp(-112 * t)));
      const skin = (mid - low) * exp(-112 * t) + (w - mid) * 0.35 * exp(-230 * t);
      const thud =
        (0.54 * sin(phase) + 0.21 * sin(phase * 1.79) + 0.1 * sin(phase * 2.76)) * exp(-(shot ? 37 : 56) * t);
      v =
        (shot ? 0.92 : trap ? 0.32 : glove ? 0.64 : 0.67) *
        ((glove ? 0.32 : 0.66) * thud + (glove ? 1.2 : 0.68) * skin + body * 1.6 * exp(-34 * t));
      if (glove && t > 0.016) v += 0.58 * mid * exp(-79 * (t - 0.016));
      if (shot) v += 0.24 * (mid - body) * exp(-31 * t);
      if (i > 1248) v += data[i - 1249] * 0.084;
    }
    data[i] = Math.tanh(v) * Math.min(1, i / 15, (data.length - i) / 640);
  }
  return data;
}
const soundTrim = { pass: 0.85, whistle: 0.8, finish: 0.8 };
function sfx(kind, volume = 1, delay = 0) {
  if (!audio || !on) return;
  try {
    if (!clips.has(kind)) {
      const samples = renderClip(kind),
        clip = audio.createBuffer(1, samples.length, 32000);
      clip.getChannelData(0).set(samples);
      clips.set(kind, clip);
    }
    const src = audio.createBufferSource(),
      gain = audio.createGain();
    src.buffer = clips.get(kind);
    src.playbackRate.value = 1 + 0.038 * Math.sin(++sequence * 2.39);
    gain.gain.value = volume * (soundTrim[kind] ?? 1);
    src.connect(gain);
    gain.connect(bus);
    src.start(audio.currentTime + delay);
  } catch {}
}
$('sound').setAttribute('aria-label', '경기 효과음');
$('sound').setAttribute('aria-pressed', 'false');
$('sound').onclick = async () => {
  const btn = $('sound');
  try {
    if (!audio) audio = new (window.AudioContext || window.webkitAudioContext)();
    if (on) {
      bus.disconnect();
      on = false;
    } else {
      btn.disabled = true;
      await audio.resume();
      bus = audio.createGain();
      bus.gain.value = 0.66;
      bus.connect(audio.destination);
      on = true;
      sfx('pass', 0.85);
    }
    btn.textContent = on ? '♪ ON' : '♪ OFF';
    btn.setAttribute('aria-pressed', String(on));
  } catch {
    on = false;
    btn.textContent = tr('소리 사용 불가', 'Audio unavailable');
    btn.setAttribute('aria-pressed', 'false');
  } finally {
    btn.disabled = false;
  }
};
document.addEventListener(
  'pointerdown',
  () => {
    if (on && audio.state !== 'running') audio.resume().catch(() => {});
  },
  { passive: true },
);
function hud() {
  $('stage').textContent = String(n + 1).padStart(2, '0');
  $('best').textContent = tries;
  $('label').textContent = translate(game.view().label);
  document.querySelector('.arena nav').innerHTML = Array.from(
    { length: 10 },
    (_, j) =>
      '<i style="background:' +
      (j < n || (j === n && state === 'win') ? '#3f5128' : j === n ? '#94af54' : '#dce2d3') +
      '"></i>',
  ).join('');
}
const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
let playerName = '';
const nick = $('nick'),
  main = document.querySelector('.arena');
try {
  nick.value = localStorage.getItem('seven-nick') || '';
} catch {}
const archiveKey = 'seven-runs-v1';
let rows = [],
  persisted = true;
try {
  rows = JSON.parse(localStorage.getItem(archiveKey) || '[]').filter(
    (r) => typeof r.name === 'string' && Array.isArray(r.loss),
  );
} catch {
  persisted = false;
}
const fresh = () => ({ passes: 0, ok: 0, shots: 0, longest: 0, far: 0, loss: Array(10).fill(0) });
let stats = fresh(),
  chain = [],
  received = -10,
  second = false,
  shotInfo = {},
  caption = '',
  clip = [],
  playing = null,
  scenario = '',
  lastSpecial = false;
function format(s) {
  return Math.floor(s / 60) + ':' + (s % 60).toFixed(2).padStart(5, '0');
}
function rank(a, b) {
  return b.clear - a.clear || a.tries - b.tries || a.seconds - b.seconds;
}
function styleOf(r) {
  if (!r.shots && !r.passes) return tr('기록 수집 중', 'Getting started');
  if (r.shots && r.far / r.shots >= 0.6) return 'Sniper';
  if (r.ok >= r.shots * 3 && r.ok >= 3) return 'Playmaker';
  return r.shots ? 'Finisher' : 'Passer';
}
function span(text) {
  let x = document.createElement('span');
  x.textContent = text;
  return x;
}
function breakdown(r) {
  const div = document.createElement('div');
  div.className = 'stats';
  for (let [key, value] of [
    [tr('도전', 'Attempts'), r.tries + tr('회', '')],
    [tr('실패', 'Failed'), r.loss.reduce((a, b) => a + b, 0) + tr('회', '')],
    [
      tr('패스 성공률', 'Pass accuracy'),
      r.passes ? Math.round((100 * r.ok) / r.passes) + '% (' + r.ok + '/' + r.passes + ')' : '—',
    ],
    [tr('총 슈팅', 'Shots'), r.shots + tr('회', '')],
    [
      tr('최장거리 골 (50m 구장 기준)', 'Longest goal (50 m pitch)'),
      r.longest ? tr('약 ', '~') + r.longest + 'm' : '—',
    ],
    [tr('플레이 시간', 'Play time'), format(r.seconds)],
  ]) {
    div.append(span(key), span(value));
  }
  const extra = span(
    r.loss
      .map((v, i) => (v ? i + 1 + tr('단계 ', ' · ') + v + tr('회', '') : ''))
      .filter(Boolean)
      .join(' · '),
  );
  if (extra.textContent) {
    extra.textContent = tr('단계별 실패　', 'Failed by stage: ') + extra.textContent;
    div.append(extra);
  }
  return div;
}
const tr = (ko, en) => (document.documentElement.lang === 'ko' ? ko : en);
const enLabels = {
  '골키퍼 캐치': 'Saved',
  '상대가 세컨드 볼 확보': 'Rebound lost',
  '시간 종료': 'Time up',
  태클: 'Tackled',
  '슈팅 차단': 'Shot blocked',
  '패스 차단': 'Pass intercepted',
  코너킥: 'Corner',
  역습: 'Counterattack',
  '골키퍼 빌드업': 'From the keeper',
  '상대 진영 가로채기': 'High turnover',
  '3대2 찬스': '3 on 2',
  '중앙 밀집': 'Compact midfield',
  '높은 수비 라인': 'High line',
  '측면 압박': 'Wide press',
  '두 줄 수비': 'Two defensive lines',
  '압박 탈출': 'Beat the press',
  '전진한 키퍼': 'Sweeper keeper',
  '전방 압박': 'High press',
  '페널티 박스 봉쇄': 'Defend the box',
  '결승 · 조직 수비': 'Final · Low block',
  '중앙 압축': 'Compact centre',
  '측면 유도': 'Forced wide',
  '전진 압박': 'Press',
  '커버 수비': 'Cover',
  '골대! 세컨드 볼': 'Off the post!',
  '펀칭! 세컨드 볼': 'Parried!',
  '세컨드 볼 확보 · 다시 슛 기회!': 'Rebound won!',
};
const translate = (s) => tr(s, enLabels[s] || s);
const hint = () =>
  tr('빈 공간이나 동료를 탭해 패스 · 위쪽 골대를 탭해 슛', 'Tap space to pass · Tap the top goal to shoot');
let game,
  seed = 0,
  prior = -1,
  inputs = [],
  pending = 0,
  session,
  loading = false,
  globalTab = true,
  leaders = undefined,
  latest,
  requestId = 0;
const stageName = (r) => (r.clear === 10 ? 'CLEAR' : tr(r.clear + 1 + '단계', 'Stage ' + (r.clear + 1)));
function recentRun(r) {
  latest = r;
  if (r)
    $('recent').textContent =
      tr('최근 · ', 'Latest · ') +
      r.name +
      ' · ' +
      stageName(r) +
      ' · ' +
      tr(r.tries + '회 도전', 'Tries: ' + r.tries) +
      ' · ' +
      format(r.seconds);
}
function board() {
  const list = $('rows');
  list.replaceChildren();
  $('global').setAttribute('aria-pressed', String(globalTab));
  $('local').setAttribute('aria-pressed', String(!globalTab));
  $('scope').textContent =
    (globalTab ? tr('전체 상위 20명', 'Global top 20') : tr('이 기기', 'On this device')) +
    tr(
      ' · 닉네임별 최고 기록 · 도달 단계 → 적은 도전 → 짧은 시간',
      ' · Best per nickname · Stage → fewest tries → fastest time',
    );
  if (!globalTab && !persisted)
    $('scope').textContent = tr('브라우저 저장이 제한되어 있어요.', 'Storage unavailable.');
  const data = globalTab ? leaders : rows;
  if (data === undefined) {
    list.textContent = tr('랭킹 불러오는 중…', 'Loading…');
    return;
  }
  if (!data) {
    list.textContent = tr(
      '전체 랭킹을 불러올 수 없어요. 이 기기 기록은 볼 수 있어요.',
      'Global board unavailable. Device records are still available.',
    );
    return;
  }
  if (!data.length) list.textContent = tr('첫 도전이 끝나면 여기에 기록이 남아요.', 'No records yet.');
  data.forEach((r, i) => {
    const s = document.createElement(globalTab ? 'div' : 'summary');
    s.append(span(i + 1), span(r.name), span(stageName(r)), span(r.tries), span(format(r.seconds)));
    if (globalTab) {
      s.className = 'entry';
      list.append(s);
      return;
    }
    const d = document.createElement('details'),
      label = span(styleOf(r));
    label.className = 'type';
    d.append(s, label, breakdown(r));
    list.append(d);
  });
}
async function api(body) {
  const res = await fetch('/api/seven', {
    cache: 'no-store',
    signal: AbortSignal.timeout(6000),
    ...(body
      ? {
          method: 'POST',
          keepalive: true,
          headers: { 'Content-Type': 'application/json', 'X-Kicks-Seven': '1' },
          body: JSON.stringify({ ...body, version: VERSION }),
        }
      : {}),
  });
  if (!res.ok) throw Error(String(res.status));
  return res.json();
}
async function refresh() {
  const id = ++requestId;
  let entries = null;
  try {
    const data = await api();
    if (data.version === VERSION) entries = data.entries;
  } catch {}
  if (id !== requestId) return;
  leaders = entries;
  if (globalTab) board();
}
$('global').onclick = () => {
  globalTab = true;
  board();
  refresh();
};
$('local').onclick = () => {
  globalTab = false;
  board();
};
function syncStatus() {
  const label = $('sync');
  if (!session) {
    label.textContent = '';
    return;
  }
  if (!session.id) {
    label.textContent = tr(
      '온라인 랭킹 연결 실패 · 이 기기에만 기록됩니다.',
      'Offline · Results stay on this device.',
    );
    return;
  }
  const best = session.best;
  label.textContent = session.saving
    ? tr('기록 확인 중…', 'Checking result…')
    : best
      ? tr('전체 ' + best.place + '위', 'Global #' + best.place) +
        ' · ' +
        session.name +
        ' · ' +
        stageName(best) +
        ' · ' +
        tr(best.tries + tr('회', ''), best.tries + ' tries') +
        ' · ' +
        format(best.seconds)
      : '';
}
function submit(clear) {
  const current = session;
  if (!current?.id) return;
  const body = { action: 'attempt', id: current.id, try: tries, clear, steps: game.steps, inputs };
  current.saving++;
  syncStatus();
  // Serialize attempts without holding up play on a slow connection.
  current.queue = current.queue.then(async () => {
    if (!current.id) return;
    try {
      const response = await api(body);
      current.best = response.best;
      refresh();
    } catch {
      current.id = null;
    } finally {
      current.saving--;
      if (session === current) syncStatus();
    }
  });
}
function syncGame() {
  const v = game.view();
  ({ A, R, K, h, b, f, time, age, run, trail, link, chain, received, shotInfo, postX } = v);
  if (v.postAt >= 0 && v.postAt !== lastPost) {
    lastPost = v.postAt;
    postAt = performance.now();
    if (!reduced && on)
      try {
        navigator.vibrate?.(25);
      } catch {}
  }
}
let link, postX, postAt, lastPost;
function setup() {
  lastPaint = '';
  playing = null;
  clip = [];
  caption = '';
  $('watch').hidden = true;
  $('watch').textContent = '↻ Replay';
  $('result').hidden = true;
  inputs = [];
  postAt = lastPost = -1000;
  pending = 0;
  game = attempt(seed, n, prior, lastSpecial, sfx);
  syncGame();
  state = 'ready';
  hud();
  go.disabled = false;
  go.textContent = tr('킥오프 →', 'Kick off →');
}
function kick(x, y) {
  if (state !== 'play' || f || inputs.length >= MAX_TAPS) return;
  x = clamp(Math.round(x), 0, 400);
  y = clamp(Math.round(y), 0, 520);
  game.kick(x, y);
  syncGame();
  if (f) inputs.push([game.steps, x, y]);
}
function tick() {
  game.step();
  syncGame();
  const v = game.view();
  go.textContent = v.message && enLabels[v.message] ? translate(v.message) : hint();
  if (game.state === 'play') return;
  for (const key of Object.keys(v.stats)) stats[key] += v.stats[key];
  const win = game.state === 'win';
  prior = win ? -1 : v.plan;
  lastSpecial = !!v.scenario;
  seed = nextSeed(seed);
  submit(n + Number(win));
  end(win, v.reason);
}
$('intro').onsubmit = async (e) => {
  e.preventDefault();
  if (loading || !main.classList.contains('welcome')) return;
  playerName = nick.value.normalize('NFKC').trim().replace(/\s+/gu, ' ');
  if (!/^[\p{L}\p{N} ._-]{1,12}$/u.test(playerName)) {
    nick.setCustomValidity(
      tr(
        '문자, 숫자, 공백, 마침표, 밑줄, 하이픈으로 1~12자 입력해 주세요.',
        'Use 1–12 letters, numbers, spaces, dots, underscores or hyphens.',
      ),
    );
    nick.reportValidity();
    return;
  }
  loading = true;
  nick.blur();
  nick.disabled = true;
  const btn = $('intro').querySelector('button');
  btn.disabled = true;
  btn.textContent = tr('준비 중…', 'Starting…');
  try {
    localStorage.setItem('seven-nick', playerName);
  } catch {}
  let startData;
  try {
    startData = await api({ action: 'start', name: playerName });
  } catch {}
  session = {
    name: playerName,
    id: startData?.version === VERSION ? startData.id : null,
    queue: Promise.resolve(),
    saving: 0,
  };
  seed = startData?.seed ?? Math.floor(Math.random() * 4294967296);
  prior = -1;
  lastSpecial = false;
  btn.disabled = nick.disabled = loading = false;
  btn.textContent = tr('시작', 'Start');
  main.classList.remove('welcome');
  syncStatus();
  setup();
  start();
};
nick.oninput = () => nick.setCustomValidity('');
function actionText() {
  if (state === 'play') return hint();
  if (state === 'ready') return tr('킥오프 →', 'Kick off →');
  if (state === 'loss') return tr(n + 1 + '단계 다시 도전 ↻', 'Retry stage ' + (n + 1) + ' ↻');
  return n === 9 ? tr('처음부터 다시 도전 ↻', 'New run ↻') : tr('다음 단계 →', 'Next stage →');
}
function language() {
  nick.placeholder = tr('닉네임', 'Nickname');
  $('sound').setAttribute('aria-label', tr('경기 효과음', 'Sound effects'));
  canvas.setAttribute(
    'aria-label',
    tr('7대7 축구 경기장. 위쪽 골대를 터치해 슈팅하세요.', '7v7 pitch. Tap the top goal to shoot.'),
  );
  if (!loading) $('intro').querySelector('button').textContent = tr('시작', 'Start');
  go.textContent = actionText();
  lastPaint = '';
  hud();
  recentRun(latest);
  syncStatus();
  board();
}
document.addEventListener('kicks:langchange', language);
setInterval(() => {
  if (globalTab && !document.hidden) refresh();
}, 20000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && globalTab) refresh();
});
function start() {
  if (typeof main.scrollIntoView === 'function') main.scrollIntoView({ block: 'start' });
  chain = [h.num];
  received = -10;
  second = false;
  shotInfo = {};
  snapshot(true);
  tries++;
  hud();
  state = 'play';
  go.disabled = true;
  go.textContent = hint();
  stamp = performance.now();
  sfx('whistle', 0.72);
}
go.onclick = () => {
  if (state !== 'ready') {
    if (state === 'win') {
      if (n === 9) {
        stats = fresh();
        tries = seconds = n = 0;
        session = null;
        syncStatus();
        main.classList.add('welcome');
      } else n++;
    }
    setup();
    return;
  }
  start();
};
function end(win, msg) {
  state = win ? 'win' : 'loss';
  changed = performance.now();
  if (win) sfx('goal');
  else if (msg === '시간 종료') sfx('finish', 0.8);
  else sfx(msg === '골키퍼 캐치' ? 'glove' : 'trap', 1.1);
  if (win) {
    if (n + 1 > record) {
      try {
        localStorage.setItem('seven-stage-name', playerName);
      } catch {}
    }
    record = Math.max(record, n + 1);
    try {
      localStorage.setItem(key, record);
    } catch {}
  }
  seconds += game.steps / 100;
  recordEnd(win);
  if (win) snapshot(true);
  if (win && n === 9) {
    try {
      if (tries < (Number(localStorage.getItem('fa-min')) || Infinity))
        localStorage.setItem('seven-best-name', playerName);
      localStorage.setItem('fa-min', Math.min(tries, Number(localStorage.getItem('fa-min')) || Infinity));
    } catch {}
  }
  reason = msg;
  hud();
  go.textContent = translate(msg);
  setTimeout(() => {
    if (win) {
      $('watch').hidden = false;
      if (n === 9) $('result').hidden = false;
    }
    go.disabled = false;
    go.textContent = actionText();
  }, 720);
}
canvas.onpointerdown = (e) => {
  if (e.isPrimary === false || e.button > 0) return;
  let r = canvas.getBoundingClientRect();
  kick(((e.clientX - r.left) * 400) / r.width, ((e.clientY - r.top) * 520) / r.height);
};
// Handle consecutive kicks on pointerdown. Cancel the browser's follow-up
// gesture on the pitch only, without delaying or swallowing the second kick.
canvas.ondblclick = (e) => e.preventDefault();
if (window.PointerEvent) {
  canvas.ontouchend = (e) => {
    if (e.cancelable) e.preventDefault();
  };
} else {
  canvas.ontouchstart = (e) => {
    e.preventDefault();
    canvas.onpointerdown(e.touches[0]);
  };
  canvas.onmousedown = canvas.onpointerdown;
}
const circle = (x, y, r, color) => {
  c.beginPath();
  c.arc(x, y, r, 0, Math.PI * 2);
  if (color) {
    c.fillStyle = color;
    c.fill();
  } else c.stroke();
};
function line(x, y, X, Y) {
  c.beginPath();
  c.moveTo(x, y);
  c.lineTo(X, Y);
  c.stroke();
}
function txt(s, x, y, size, color) {
  c.fillStyle = color;
  c.font = 'bold ' + size + 'px Arial';
  c.textAlign = 'center';
  c.textBaseline = 'middle';
  c.fillText(s, x, y);
}
function pitch() {
  c.fillStyle = '#34583f';
  c.fillRect(0, 0, 400, 520);
  for (let j = 0; j < 12; j++) {
    c.fillStyle = j % 2 ? '#709761' : '#789f67';
    c.fillRect(13, 18 + j * 40.34, 374, 40.5);
  }
  for (let i = 0; i < 19000; i++) {
    c.fillStyle = i % 2 ? '#ffffff0d' : '#14381812';
    c.fillRect(14 + Math.random() * 372, 19 + Math.random() * 482, 1, 1.8);
  }
  c.strokeStyle = '#f5ffedd0';
  c.lineWidth = 1.35;
  c.strokeRect(26, 28, 348, 464);
  line(26, 260, 374, 260);
  circle(200, 260, 49);
  circle(200, 260, 2, 'white');
  for (let j of [1, -1]) {
    c.save();
    if (j < 0) {
      c.translate(400, 520);
      c.rotate(Math.PI);
    }
    c.strokeRect(85, 28, 230, 85);
    c.strokeRect(139, 28, 122, 32);
    c.beginPath();
    c.arc(200, 87, 42, 0.67, Math.PI - 0.67);
    c.stroke();
    circle(200, 87, 2, 'white');
    c.fillStyle = '#162a255c';
    c.fillRect(139, 9, 122, 19);
    c.strokeStyle = '#ffffff80';
    c.lineWidth = 0.75;
    for (let x = 139; x <= 261; x += 6) line(x, 9, x, 28);
    for (let y = 9; y < 28; y += 5) line(139, y, 261, y);
    c.strokeStyle = 'white';
    c.lineWidth = 2.6;
    line(139, 28, 139, 9);
    line(139, 9, 261, 9);
    line(261, 9, 261, 28);
    c.restore();
  }
  c.save();
  c.rotate(-Math.PI / 2);
  txt('KICKS    •    UIUC', -260, 7, 8, '#e6f2dc');
  c.restore();
}
pitch();
let field = document.createElement('canvas');
field.width = 1200;
field.height = 1560;
field.getContext('2d').drawImage(canvas, 0, 0);
function player(p, color, num) {
  let { x, y } = p;
  c.save();
  c.translate(x, y);
  c.scale(1, 0.67);
  circle(2, 7, 13, '#16281050');
  c.scale(1, 1 / 0.67);
  if (playing === null && p === h && !f) {
    c.strokeStyle = '#efff86';
    c.lineWidth = 2;
    circle(0, 0, 17 + Math.sin(age * 6));
    txt('▼', 0, -26, 11, '#faffae');
  }
  circle(0, 0, 12, '#fffef3');
  circle(0, 0, 10.6, color);
  if (num) txt(num, 0, 1, 12, 'white');
  else {
    c.strokeStyle = '#ffffffab';
    c.lineWidth = 2;
    line(-6, -5, -4, -7);
    line(4, -7, 6, -5);
  }
  c.restore();
}
function net(t) {
  const ripple = t < 0 ? 0 : Math.sin(t * 27) * Math.exp(-6 * t);
  c.save();
  c.fillStyle = '#294839';
  c.fillRect(137, 1, 126, 26);
  c.lineWidth = 0.8;
  c.strokeStyle = '#efffeeaa';
  function bend(x) {
    return ripple * 9 * Math.exp(-(((b.x - x) / 28) ** 2));
  }
  for (let x = 139; x <= 261; x += 6) line(x, 28, x, 9 - bend(x));
  for (let y = 9; y < 28; y += 5) {
    c.beginPath();
    for (let x = 139; x <= 261; x += 2) c.lineTo(x, y - (bend(x) * (28 - y)) / 19);
    c.stroke();
  }
  c.strokeStyle = 'white';
  c.lineWidth = 2.6;
  line(139, 9, 261, 9);
  line(139, 9, 139, 28);
  line(261, 9, 261, 28);
  c.restore();
}
function drawHands(k) {
  const dx = 9 + k.dive * 5;
  c.strokeStyle = '#eab12a';
  c.lineWidth = 6;
  line(k.x - dx, k.y, k.x + dx, k.y);
  circle(k.x - dx, k.y, 3.5, 'white');
  circle(k.x + dx, k.y, 3.5, 'white');
}
function paint(now) {
  c.drawImage(field, 0, 0, 400, 520);
  let t = Math.max(0, (now - changed) / 1000);
  const won = state === 'win',
    impact = (now - postAt) / 1000;
  if (!reduced && won && t < 0.65) net(t - 0.1);
  if (!reduced && impact >= 0 && impact < 0.26) {
    c.save();
    c.strokeStyle = 'white';
    c.lineWidth = 3;
    line(postX, 9, postX + 3 * Math.sin(impact * 100) * (1 - impact / 0.26), 28);
    c.globalAlpha = 1 - impact / 0.26;
    circle(postX, 28, 7 + impact * 55);
    c.restore();
  }
  if (!reduced && f?.shot && (state === 'play' || (won && t < 0.17))) {
    c.save();
    c.lineCap = 'round';
    trail.forEach((p, i) => {
      let q = trail[i + 1] || b;
      c.lineWidth = 1 + i * 0.65;
      c.strokeStyle = 'rgba(255,255,220,' + 0.065 * i * (won ? 1 - t / 0.17 : 1) + ')';
      line(p.x, p.y, q.x, q.y);
    });
    c.restore();
  }
  if (state === 'ready') {
    txt('▲', 200, 19, 12, '#ffffae');
  }
  if (link && state === 'play') {
    let p = link.p,
      q = link.to;
    c.strokeStyle = '#fbffbaad';
    c.lineWidth = 1.6;
    c.setLineDash([4, 5]);
    line(p.x, p.y, q.x, q.y);
    c.setLineDash([]);
  }
  if (run && state === 'play' && run.p !== h) {
    let p = run.p,
      q = run.to;
    c.strokeStyle = '#f3ffba99';
    c.lineWidth = 1.5;
    c.setLineDash([3, 5]);
    line(p.x, p.y, q.x, q.y);
    c.setLineDash([]);
  }
  if (f && state === 'play') {
    c.strokeStyle = '#ffffc9';
    c.lineWidth = 1.5;
    if (!f.loose) circle(f.dest.x, f.dest.y, 8);
    trail.forEach((p, i) => circle(p.x, p.y, 1 + i * 0.27, '#ffffff50'));
  }
  R.forEach((p) => player(p, '#bd4837'));
  A.forEach((p) => player(p, p.num === 1 ? '#39585b' : '#293e18', p.num));
  if (K.dive > 0) {
    c.strokeStyle = '#eab12a';
    c.lineWidth = 6;
    drawHands(K);
  }
  player(K, '#eab12a');
  if (f?.loose) {
    c.strokeStyle = '#faffae';
    c.lineWidth = 2;
    circle(b.x, b.y, 11);
  }
  c.save();
  if (won && !reduced && t < 0.42) {
    // Slow the ball inside the net only, once the goal has been awarded.
    const u = Math.min(1, t / 0.16);
    c.translate(
      0,
      t < 0.16 ? 9 - 15 * u * (2 - u) : -6 * Math.exp(-13 * (t - 0.16)) * Math.cos((t - 0.16) * 22),
    );
  }
  circle(b.x + 1, b.y + 3, 6, '#0004');
  circle(b.x, b.y, 6.6, '#22331f');
  circle(b.x, b.y, 5.8, 'white');
  circle(b.x, b.y, 2.4, '#192713');
  for (let i = 0; i < 5; i++)
    circle(b.x + 5 * Math.cos(i * 1.257), b.y + 5 * Math.sin(i * 1.257), 1.2, '#192713');
  c.restore();
  if (state === 'win' || state === 'loss') {
    if (!reduced && state === 'win' && t < 0.72)
      for (let i = 0; i < 40; i++)
        circle(
          b.x + Math.sin(i * 13) * 220 * t,
          16 + (90 + 140 * Math.cos(i)) * t + 350 * t * t,
          2,
          i % 2 ? '#ffe567' : 'white',
        );
    if (t > 0.26) {
      c.save();
      const u = reduced ? 1 : clamp((t - 0.26) / 0.14, 0, 1);
      c.globalAlpha = u;
      c.translate(0, 10 * (1 - u));
      c.fillStyle = '#152d21ed';
      c.fillRect(0, 218, 400, 84);
      if (won) {
        txt('STAGE ' + String(n + 1).padStart(2, '0') + '  CLEARED', 200, 241, 13, '#dcf7a8');
        txt(caption, 200, 272, 28, 'white');
      } else txt(translate(reason), 200, 260, 25, 'white');
      c.restore();
    }
  }
  $('clock').textContent = time.toFixed(1);
  $('clock').style.color = time < 5 ? '#ae3e26' : '';
}
document.addEventListener('visibilitychange', () => {
  stamp = performance.now();
});
let lastPaint = '',
  reason = '';
function loop(now) {
  let dt = Math.min(0.25, Math.max(0, (now - stamp) / 1000)) * 0.9;
  stamp = now;
  if (!document.hidden && state === 'play') {
    pending += dt;
    while (pending >= 0.009 && state === 'play') {
      tick();
      pending -= 0.009;
      if (state === 'play') snapshot();
    }
  }
  if (playing !== null) {
    replay(now);
    if (playing === null) paint(now);
  } else if (
    state === 'play' ||
    lastPaint !== state ||
    ((state === 'loss' || state === 'win') && now - changed < 1200)
  )
    paint(now);
  lastPaint =
    playing !== null
      ? 'replay'
      : (state === 'win' || state === 'loss') && now - changed < 1200
        ? 'animating'
        : state;
  requestAnimationFrame(loop);
}
function saveRun(clear, elapsed, abandoned = false) {
  const r = {
    ...stats,
    loss: [...stats.loss],
    name: playerName,
    clear,
    tries,
    seconds: Math.round(elapsed * 100) / 100,
  };
  try {
    localStorage.setItem('seven-last', JSON.stringify(r));
  } catch {}
  recentRun(r);
  const old = rows.find((x) => x.name === r.name);
  const best = !abandoned && (!old || rank(r, old) < 0);
  if (best) {
    rows = rows.filter((x) => x.name !== r.name);
    rows.push(r);
    rows.sort(rank);
    try {
      localStorage.setItem(archiveKey, JSON.stringify(rows));
    } catch {
      persisted = false;
    }
    board();
  }
  return { r, best };
}
function recordEnd(win) {
  if (!win) stats.loss[n]++;
  else {
    stats.longest = Math.max(stats.longest, shotInfo.m || 0);
    caption =
      time <= 1
        ? 'LAST SECOND'
        : shotInfo.rebound
          ? 'REBOUND'
          : shotInfo.combo
            ? 'ONE-TWO'
            : shotInfo.first
              ? 'FIRST TOUCH'
              : shotInfo.m >= 20
                ? 'LONG SHOT'
                : new Set(chain).size >= 3
                  ? 'TEAM GOAL'
                  : 'GOAL!';
  }
  const { r, best } = saveRun(n + Number(win), seconds);
  if (win && n === 9) {
    let box = $('result'),
      title = document.createElement('h2');
    title.textContent = 'ALL STAGES CLEARED';
    box.replaceChildren(
      title,
      span(playerName + ' · ' + styleOf(r)),
      breakdown(r),
      span(best ? tr('개인 최고 기록!', 'Device best!') : tr('10단계 완료', '10 stages cleared')),
    );
  }
}
window.addEventListener('pagehide', () => {
  if (state === 'play' && tries && age > 0) saveRun(n, seconds + age / 0.9, true);
});
// Only numeric player and ball positions are retained in memory for the last four seconds.
function snapshot(force = false) {
  if (!force && clip.length && age - clip.at(-1).at < 0.026) return;
  clip.push({
    at: age,
    a: A.map(({ x, y, num }) => ({ x, y, num })),
    r: R.map(({ x, y }) => ({ x, y })),
    k: { ...K },
    ball: { ...b },
    owner: A.indexOf(h),
    flight: !!f,
  });
  while (clip.length > 1 && age - clip[0].at > 3.6) clip.shift();
}
function stopReplay() {
  playing = null;
  $('watch').textContent = '↻ Replay';
  $('result').hidden = !(state === 'win' && n === 9);
}
$('watch').onclick = () => {
  if (playing !== null) return stopReplay();
  if (state !== 'win' || !clip.length) return;
  playing = performance.now();
  $('watch').textContent = tr('리플레이 종료', 'Stop replay');
  $('result').hidden = true;
};
function replay(now) {
  const at = clip[0].at + (now - playing) * 0.0009;
  const frame = clip.find((p) => p.at >= at) || clip.at(-1);
  if (at > clip.at(-1).at + 0.32) {
    stopReplay();
    return;
  }
  c.drawImage(field, 0, 0, 400, 520);
  frame.r.forEach((p) => player(p, '#bd4837'));
  frame.a.forEach((p, i) => {
    if (i === frame.owner && !frame.flight) {
      c.strokeStyle = '#efff86';
      c.lineWidth = 2;
      circle(p.x, p.y, 17);
    }
    player(p, p.num === 1 ? '#39585b' : '#293e18', p.num);
  });
  if (frame.k.dive > 0) drawHands(frame.k);
  player(frame.k, '#eab12a');
  $('clock').textContent = Math.max(0, 20 - frame.at / 0.9).toFixed(1);
  const { x, y } = frame.ball;
  circle(x, y, 6.7, '#22331f');
  circle(x, y, 5.8, 'white');
  circle(x, y, 2.5, '#192713');
  c.fillStyle = '#152d21ed';
  c.fillRect(31, 449, 88, 29);
  txt('▶ REPLAY', 75, 464, 13, 'white');
}
try {
  recentRun(JSON.parse(localStorage.getItem('seven-last')));
} catch {}
setup();
language();
refresh();
requestAnimationFrame(loop);
