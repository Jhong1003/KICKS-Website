// Same 100 Hz simulation on the phone and in the Worker. No wall clock or DOM.
export const VERSION = 1;
export const MAX_TAPS = 160;
export function nextSeed(seed) {
  return (Math.imul(seed, 1664525) + 1013904223) >>> 0;
}
export function attempt(seed, n, prior = -1, lastSpecial = false, sfx = () => {}) {
  let rng = seed;
  function random() {
    rng = nextSeed(rng);
    return rng / 4294967296;
  }
  let A,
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
    trail = [],
    mirror = 1,
    scenario = '',
    message = '',
    reason = '';
  let chain = [],
    received = -10,
    second = false,
    shotInfo = {},
    steps = 0;
  const stats = { ok: 0, passes: 0, shots: 0, far: 0 };
  function end(win, msg) {
    state = win ? 'win' : 'loss';
    reason = msg;
  }
  const clamp = (x, a, b) => Math.max(a, Math.min(x, b)),
    dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y),
    rand = () => random() * 2 - 1,
    pt = (x, y) => ({ x, y }),
    mix = (a, b, t) => pt(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t),
    nearest = (arr, p) => arr.reduce((a, b) => (dist(a, p) < dist(b, p) ? a : b));
  const setups = [
    [
      '7 v 7',
      [193, 365, 76, 241, 287, 151, 325, 276, 83, 415, 301, 414],
      [119, 315, 280, 328, 210, 265, 131, 180, 286, 193, 200, 99],
    ],
    [
      '중앙 밀집',
      [163, 351, 53, 185, 212, 145, 342, 210, 86, 403, 309, 392],
      [155, 260, 237, 266, 195, 208, 137, 154, 256, 150, 199, 92],
    ],
    [
      '높은 수비 라인',
      [247, 397, 82, 228, 195, 215, 331, 245, 65, 353, 335, 423],
      [122, 315, 262, 315, 61, 181, 149, 175, 246, 179, 338, 181],
    ],
    [
      '측면 압박',
      [62, 296, 52, 137, 153, 163, 339, 187, 122, 395, 240, 362],
      [95, 231, 148, 287, 98, 111, 197, 199, 243, 107, 178, 90],
    ],
    [
      '두 줄 수비',
      [209, 303, 64, 193, 171, 150, 328, 167, 81, 340, 331, 383],
      [116, 223, 205, 222, 287, 223, 97, 107, 202, 108, 304, 105],
    ],
    [
      '압박 탈출',
      [141, 265, 54, 151, 225, 115, 337, 242, 92, 381, 288, 361],
      [83, 253, 144, 204, 202, 270, 129, 106, 270, 149, 194, 165],
    ],
    [
      '전진한 키퍼',
      [315, 327, 60, 201, 157, 148, 336, 131, 125, 337, 266, 419],
      [83, 268, 191, 263, 287, 238, 107, 124, 216, 174, 287, 102],
    ],
    [
      '전방 압박',
      [192, 427, 52, 263, 240, 171, 345, 271, 65, 393, 321, 422],
      [127, 350, 248, 350, 65, 314, 332, 331, 159, 177, 208, 96],
    ],
    [
      '페널티 박스 봉쇄',
      [79, 294, 47, 161, 215, 166, 343, 169, 149, 334, 295, 286],
      [102, 181, 186, 228, 282, 187, 133, 100, 201, 99, 268, 99],
    ],
    [
      '결승 · 조직 수비',
      [284, 365, 64, 209, 175, 162, 339, 195, 109, 390, 223, 295],
      [211, 204, 272, 274, 107, 264, 116, 115, 200, 100, 286, 119],
    ],
  ];
  const plans = [
    [0, 1, 2],
    [1, 0, 3],
    [0, 2, 4],
    [2, 3, 0],
    [1, 4, 0],
    [3, 0, 2],
    [0, 1, 4],
    [3, 2, 0],
    [1, 4, 2],
    [4, 3, 1, 2],
  ];
  const previous = Array(10).fill(-1);
  previous[n] = prior;
  let plan = 0,
    postAt = -1000,
    postX = 0;
  function arrange() {
    const available = plans[n].filter((x) => x !== previous[n]);
    plan = previous[n] < 0 ? plans[n][0] : available[Math.floor(random() * available.length)];
    previous[n] = plan;
    postAt = -1000;
    // Reject individual placements that close down kickoff or overlap another player.
    function reposition(p, x, y) {
      const q = pt(clamp(x, 42, 358), clamp(y, 72, 445));
      if ([...A, ...R, K].some((v) => p !== v && dist(q, v) < (v === A[0] || p === A[0] ? 60 : 32))) return;
      Object.assign(p, q);
      p.base = { ...q };
    }
    if (!plan) return;
    const factor = n === 0 ? 0.58 : 1;
    const sign = mirror * (plan === 2 ? -1 : 1);
    for (let i = 0; i < 6; i++) {
      const p = R[i],
        deep = p.y < 175;
      const dx = [
        0,
        (200 - p.x) * 0.32,
        sign * (deep ? 30 : 54),
        Math.sign(p.x - 200) * 34,
        (200 - p.x) * 0.13,
      ][plan];
      const dy = [0, deep ? -14 : 8, deep ? 14 : -12, deep ? 26 : 18, deep ? -24 : 30][plan];
      reposition(p, p.x + factor * dx, p.y + factor * dy);
    }
    for (let i of [1, 2, 3, 0]) {
      const p = A[i],
        x =
          p.x +
          (i === 0 ? sign * 48 : i === 2 ? -sign * 50 : Math.sign(200 - p.x) * (plan === 3 ? 45 : -24)) *
            factor;
      const y = p.y + (i === 0 ? 10 : (i % 2 ? 1 : -1) * sign * 33) * factor;
      // Start behind the box and let runners break the line during play.
      reposition(p, x, n === 8 ? Math.max(y, Math.abs(x - 200) < 100 ? 158 : 148) : y);
    }
  }
  function setup() {
    let [, a, r] = setups[n];
    mirror = rand() > 0 ? 1 : -1;
    function form(arr, team) {
      return Array.from({ length: 6 }, (_, i) => {
        let x = 200 + mirror * (arr[2 * i] - 200) + rand() * (team ? 5 : 9),
          y = arr[2 * i + 1] + rand() * 7;
        return { x, y, base: pt(x, y), num: [7, 10, 9, 8, 5, 6][i], phase: rand() * 3.14 };
      });
    }
    A = form(a, true);
    A.push({ x: 200, y: 466, num: 1 });
    R = form(r, false);
    K = { x: 200, y: n === 6 ? 96 : 55, vx: 0, rest: 0, dive: 0 };
    link = null;
    flash = 0;
    arrange();
    h = opening();
    if (scenario) K.y = 55;
    b = pt(h.x, h.y - 13);
    age = 0;
    time = 20;
    grace = 0.3;
    f = run = null;
    trail = [];
    state = 'ready';
  }
  function move(p, q, s) {
    let t = Math.min(1, s / (dist(p, q) || 1));
    Object.assign(p, mix(p, q, t));
  }
  function kick(x, y) {
    if (state !== 'play' || f) return;
    let shot = y < 62 && x >= 125 && x <= 275;
    if (!shot && (x < 22 || x > 378 || y < 28 || y > 495)) return;
    let dest = shot ? pt(clamp(x, 142, 258), 28) : pt(clamp(x, 38, 362), 54 + clamp(y - 54, 0, 424));
    if (!shot && dist(h, dest) < 16) return;
    let rec = shot
        ? null
        : nearest(
            A.filter((p) => p !== h),
            dest,
          ),
      len = dist(b, dest);
    if (shot) {
      stats.shots++;
      const m = Math.round((len * 50) / 464);
      if (m >= 20) stats.far++;
      shotInfo = {
        m,
        rebound: second,
        combo: chain.length >= 3 && chain.at(-3) === h.num && age - received < 1.6,
        first: age - received < 0.45,
      };
    } else stats.passes++;
    f = {
      dest,
      rec,
      shot,
      t: 0,
      v: shot ? 443 : clamp(len / Math.max(len / 340, (dist(rec, dest) / 126) * 0.88, 0.16), 115, 345),
    };
    link = null;
    if (!shot && h.num !== 1) {
      const side = dest.x < 200 ? -1 : 1;
      const wide = Math.abs(dest.x - 200) > 70 && Math.abs(dest.x - h.x) < 110;
      const routes = [-70, 70, -28, 28].map((dx) =>
        pt(clamp(h.x + dx, 43, 357), clamp(Math.min(h.y - 88, dest.y - 36), 72, 406)),
      );
      if (wide) routes.push(pt(200 + side * 155, Math.max(70, dest.y - 68)));
      function rating(q) {
        const clearance = Math.min(80, dist(nearest(R, q), q));
        const gap = Math.min(
          60,
          dist(
            nearest(
              A.filter((a) => a !== h),
              q,
            ),
            q,
          ),
        );
        const blocked = R.some((r) => hit(dest, q, r, 19) <= 1);
        return (
          clearance +
          gap * 0.65 -
          (blocked ? 30 : 0) -
          dist(q, dest) * 0.16 +
          (wide && Math.abs(q.x - 200) > 150 ? 25 : 0)
        );
      }
      link = { p: h, to: routes.sort((a, b) => rating(b) - rating(a))[0], until: age + 2.25 };
    }
    run = null;
    sfx(shot ? 'shot' : 'pass', shot ? 1 : clamp(0.52 + len / 410, 0.55, 1.17));
  }
  let link = null,
    flash = 0;
  // Earliest crossing of the contact circle along a ball segment.
  function hit(a, z, p, r) {
    const x = a.x - p.x,
      y = a.y - p.y,
      dx = z.x - a.x,
      dy = z.y - a.y;
    const m = x * x + y * y - r * r,
      l = dx * dx + dy * dy,
      k = x * dx + y * dy;
    if (m <= 0) return 0;
    if (!l || k >= 0 || k * k < l * m) return 2;
    const t = (-k - Math.sqrt(k * k - l * m)) / l;
    return t <= 1 ? t : 2;
  }
  function keeper(dt, u) {
    K.rest = Math.max(0, K.rest - dt);
    K.dive = Math.max(0, K.dive - dt * 3);
    if (K.rest > 0) return;
    const shot = f?.shot,
      reach = shot && f.t > 0.25 - 0.085 * u - (n === 9 ? 0.055 : n === 5 ? 0.015 : 0);
    const isolated = b.y < 158 && !R.some((r) => r.y < b.y && dist(r, b) < 55);
    const depth = n === 6 ? clamp(b.y * 0.32, 49, 96) : isolated ? clamp(b.y - 42, 43, 81) : 52;
    let aim = 200 + clamp((b.x - 200) * 0.38, -44, 44) + Math.sin(age * 2.15 + n) * (1 - u) * 14;
    if (reach) {
      aim = b.x + (f.dest.x - b.x) * clamp((b.y - K.y) / Math.max(1, b.y - 28), 0, 1);
      if (!f.dived && Math.abs(aim - K.x) > 8) {
        K.dive = 1;
        f.dived = true;
      }
    }
    const speed = reach ? 84 + 48 * u + (n === 9 ? 24 : 0) : 74 + 24 * u;
    const desired = clamp((clamp(aim, 144, 256) - K.x) * 10, -speed, speed);
    const accel = reach ? (n === 9 ? 1020 : 830) : 410;
    K.vx += clamp(desired - K.vx, -accel * dt, accel * dt);
    K.x = clamp(K.x + K.vx * dt, 141, 259);
    if (!shot) K.y += clamp(depth - K.y, -54 * dt, 54 * dt);
  }
  function rebound(post, side) {
    if (post) {
      postAt = age;
      postX = b.x < 200 ? 139 : 261;
      sfx('post');
    }
    const dest = pt(clamp(b.x + side * (post ? 52 : 70), 44, 356), b.y + (post ? 104 : 76));
    f = { loose: true, dest, t: 0, v: post ? 275 : 238 };
    if (!post) {
      K.rest = 0.52;
      K.vx *= 0.25;
      K.dive = 1;
    }
    link = run = null;
    trail = [];
    flash = age + 0.55;
    message = post ? '골대! 세컨드 볼' : '펀칭! 세컨드 볼';
    if (!post) sfx('glove');
  }
  function possess(p) {
    const loose = f.loose;
    if (loose) {
      chain = [p.num];
      second = true;
    } else {
      stats.ok++;
      chain.push(p.num);
      second = false;
    }
    received = age;
    h = p;
    h.base = pt(h.x, h.y);
    f = run = null;
    grace = 0.3;
    trail = [];
    b = pt(h.x, h.y - 13);
    if (loose) {
      message = '세컨드 볼 확보 · 다시 슛 기회!';
      flash = age + 0.8;
    }
    sfx('trap');
  }
  function scramble(dt, u) {
    const a = { ...b };
    f.t += dt;
    f.v = Math.max(36, f.v - 235 * dt);
    move(b, f.dest, f.v * dt);
    trail.push(a);
    if (trail.length > 9) trail.shift();
    let first = 2,
      winner;
    for (const team of [A.slice(0, 6), R, [K]]) {
      if (team[0] === K && K.rest > 0 && f.t < 0.18) continue;
      const speed = team === R ? 93 + 36 * u : team[0] === K ? 65 : 124;
      const racers = team
        .slice()
        .sort((p, q) => dist(p, f.dest) - dist(q, f.dest))
        .slice(0, 2);
      for (const p of team) {
        if (racers.includes(p)) {
          if (p === K) {
            if (!K.rest && b.y < 95) move(p, b, speed * dt);
          } else move(p, mix(b, f.dest, clamp((dist(p, b) - 18) / 95, 0, 0.45)), speed * dt);
        }
        const t = hit(a, b, p, 16);
        if (t < first) {
          first = t;
          winner = p;
        }
      }
    }
    if (!winner) return;
    b = mix(a, b, first);
    if (A.includes(winner)) return possess(winner);
    end(false, winner === K ? '골키퍼 캐치' : '상대가 세컨드 볼 확보');
  }
  function tick(dt) {
    if (state !== 'play') return;
    age += dt;
    time = Math.max(0, 20 - age / 0.9);
    grace -= dt;
    if (time < 1e-8) {
      time = 0;
      return end(false, '시간 종료');
    }
    if (flash && age > flash) {
      flash = 0;
      message = '빈 공간이나 동료를 탭해 패스 · 위쪽 골대를 탭해 슛';
    }
    if (f?.loose) {
      K.rest = Math.max(0, K.rest - dt);
      K.dive = Math.max(0, K.dive - 2 * dt);
      return scramble(dt, n / 9);
    }
    if (link && age > link.until) link = null;
    let near = nearest(R, h);
    if (!f) {
      if (grace <= 0 && dist(near, h) < 18) return end(false, '태클');
      h.x = clamp(
        h.x + dt * (Math.sin(age * 3) * 7 + (dist(near, h) < 58 ? Math.sign(h.x - near.x) * 15 : 0)),
        39,
        361,
      );
      h.y = Math.max(
        h.num === 1
          ? Math.min(h.y, 449)
          : scenario === '코너킥' && h === A[0] && chain.length === 1 && !second
            ? 46
            : 65,
        h.y - dt * (h.num === 1 ? 10 : 22),
      );
      b = pt(h.x, h.y - 13);
    }
    if (!link && (!run || age > run.until)) {
      let options = A.slice(1, 4).filter((p) => p !== h && p.y > 84 && p !== f?.rec);
      if (options.length) {
        let p = options[Math.floor(random() * options.length)],
          q = [-52, 52, -17, 17].map((dx) =>
            pt(clamp(p.x + dx, 42, 358), Math.max(69, p.y - (Math.abs(dx) > 20 ? 62 : 92))),
          );
        let space = (v) => dist(nearest(R, v), v);
        run = { p, to: q.sort((a, b) => space(b) - space(a))[0], until: age + 1.65 + random() * 0.65 };
      }
    }
    const focus = f?.rec ? f.dest : h;
    const helper = nearest(
      A.slice(0, 6).filter((p) => p !== h && p !== link?.p && p !== run?.p && p !== f?.rec),
      focus,
    );
    A.forEach((p, i) => {
      if (link?.p === p) return move(p, link.to, 87 * dt);
      if (p === h) return;
      if (p === f?.rec) return move(p, pt(f.dest.x, Math.min(479, f.dest.y + 9)), 132 * dt);
      if (i === 6) return move(p, pt(200, 466), 70 * dt);
      if (run?.p === p) return move(p, run.to, 78 * dt);
      if (p === helper && dist(p, focus) > 96) {
        const side = p.x < focus.x ? -1 : 1;
        return move(
          p,
          pt(clamp(focus.x + side * 75, 42, 358), clamp(focus.y + (p.y > focus.y ? 36 : -48), 72, 442)),
          52 * dt,
        );
      }
      let fw = i < 4,
        x = p.base.x + Math.sin(age * 1.4 + p.phase) * (fw ? 39 : 20),
        y = p.base.y + Math.cos(age * 1.6 + p.phase) * (fw ? 22 : 13) - Math.min(50, age * 2.7);
      move(p, pt(clamp(x, 42, 358), clamp(y, 72, 455)), dt * (fw ? 48 : 34));
    });
    let order = R.slice().sort((a, d) => dist(a, b) - dist(d, b)),
      u = n / 9;
    R.forEach((p, i) => {
      let boost = [0, 0, 0, 2, 4, 6, 8, 10, 11, 14][n];
      let target = b,
        v = boost + [39, 43, 47, 52, 57, 63, 69, 76, 83, 91][n] + (f ? 8 - 13 * u : 0);
      if (p !== order[0]) {
        let mark = nearest(
          A.slice(0, 6).filter((x) => x !== h),
          p.base,
        );
        let lane = mix(h, mark, 0.65),
          shift = (b.x - 200) * (0.12 + 0.24 * u);
        target = pt(
          p.base.x + shift + Math.sin(age * 1.6 + p.phase) * 9,
          p.base.y + Math.sin(age + p.phase) * 8,
        );
        target = mix(target, lane, 0.14 + 0.21 * u);
        if (n === 2 && b.y < 225) target.y -= i < 2 ? 35 : 82;
        if (n === 7 && i === 5) target = pt(200 + (b.x - 200) * 0.4, 94);

        if (n >= 4 && p === order[1])
          target = mix(target, f?.rec ? mix(b, f.dest, 0.65) : mix(h, pt(200, 28), 0.29), 0.23 + 0.38 * u);
        if (n === 7 && p === order[1] && !f) target = mix(target, h, 0.5);
        v = 32 + n * 4.6 + boost * 0.65;
        if (n === 9 && p === order[2]) target = mix(target, pt(clamp(b.x, 140, 260), 90), 0.44);
        if (n === 9 && i >= 3) {
          const x = [120, 200, 280][i - 3] + (b.x - 200) * 0.22;
          target = mix(target, pt(x, clamp(b.y * 0.52, 81, 145)), 0.65);
        }
        if (n === 5 && i === 3) target = mix(target, pt(clamp(200 + (b.x - 200) * 0.4, 135, 265), 98), 0.6);
      }
      if (p !== order[0] && plan) {
        let cover = { ...target };
        if (plan === 1) cover = pt(200 + (p.base.x - 200) * 0.76 + (b.x - 200) * 0.23, p.base.y);
        if (plan === 2) cover = pt(p.base.x + (b.x - 200) * 0.58, p.base.y + (b.y - p.base.y) * 0.13);
        if (plan === 3)
          cover =
            p === order[1]
              ? mix(b, f?.rec ? f.dest : pt(200, 35), 0.32)
              : pt(p.base.x + (b.x - 200) * 0.2, p.base.y + clamp((b.y - 200) * 0.45, -58, 48));
        if (plan === 4)
          cover = pt(
            p.base.x + (b.x - 200) * 0.32,
            p.base.y < 175 ? clamp(b.y * 0.55, 78, 145) : p.base.y + (b.y - p.base.y) * 0.25,
          );
        target = mix(target, cover, n === 0 ? 0.18 : 0.46);
      }
      move(p, target, v * dt);
      p.x = clamp(p.x, 37, 363);
      p.y = clamp(p.y, 50, 480);
    });
    for (let team of [A, R])
      for (let p of team)
        for (let q of team)
          if (p !== q && p !== h && dist(p, q) < 24) Object.assign(p, mix(q, p, 24 / (dist(p, q) || 1)));
    for (let p of [...A, ...R]) {
      p.x = clamp(p.x, 38, 362);
      p.y = clamp(p.y, 46, 479);
    }
    keeper(dt, u);
    if (!f && dist(b, K) < 15) return end(false, '골키퍼 캐치');
    if (!f) return;
    trail.push({ ...b });
    if (trail.length > 10) trail.shift();
    let prev = { ...b };
    f.t += dt;
    move(b, f.dest, f.v * dt);
    let stop = 2,
      block;
    for (let p of [...R, K]) {
      let t = hit(prev, b, p, p === K ? 15 : 14.5);
      if (t < stop) {
        stop = t;
        block = p;
      }
    }
    if (K.dive > 0)
      for (const side of [-1, 1]) {
        const glove = pt(K.x + side * (9 + 5 * K.dive), K.y);
        const t = hit(prev, b, glove, 9);
        if (t < stop) {
          stop = t;
          block = K;
        }
      }
    let receive = f.rec ? hit(prev, b, f.rec, 17) : 2;
    if (f.shot)
      for (const post of [pt(139, 28), pt(261, 28)]) {
        const t = hit(prev, b, post, 7.8);
        if (t < stop) {
          stop = t;
          block = post;
        }
      }
    if (stop <= 1 && stop <= receive) {
      b = mix(prev, b, stop);
      if (block === K) {
        if (f.shot && Math.abs(b.x - K.x) > 6) return rebound(false, Math.sign(b.x - K.x));
        return end(false, '골키퍼 캐치');
      }
      if (!R.includes(block)) return rebound(true, block.x < 200 ? 1 : -1);
      return end(false, f.shot ? '슈팅 차단' : '패스 차단');
    }
    if (receive <= 1) return possess(f.rec);
    if (f.shot && dist(b, f.dest) < 0.01) {
      b.y = 19;
      end(true, n === 9 ? 'KICKS CHAMPION' : 'GOAL!');
    }
  }
  function opening() {
    scenario = '';
    if (n === 0 || lastSpecial || random() > 0.28) {
      lastSpecial = false;
      return A[0];
    }
    lastSpecial = true;
    // In the last two stages keep the start deep and the box defended.
    const mode = n >= 8 ? [1, 2, 4][Math.floor(random() * 3)] : (n + Math.floor(random() * 5)) % 5;
    scenario = ['코너킥', '역습', '골키퍼 빌드업', '상대 진영 가로채기', '3대2 찬스'][mode];
    let formations = [
      [
        [39, 46, 103, 105, 209, 91, 310, 138, 126, 227, 266, 305],
        [88, 69, 152, 129, 234, 138, 277, 92, 194, 201, 313, 249],
      ],
      [
        [206, 316, 69, 197, 263, 161, 339, 247, 82, 375, 330, 404],
        [134, 147, 277, 211, 106, 300, 264, 380, 158, 364, 302, 304],
      ],
      [
        [187, 327, 65, 216, 283, 154, 338, 281, 79, 385, 313, 401],
        [137, 271, 235, 252, 102, 150, 250, 96, 264, 349, 174, 370],
      ],
      [
        [123, 190, 59, 103, 219, 138, 325, 168, 82, 318, 292, 340],
        [182, 189, 127, 108, 272, 121, 237, 269, 74, 260, 324, 312],
      ],
      [
        [202, 265, 69, 157, 313, 153, 333, 361, 85, 379, 236, 426],
        [131, 126, 256, 149, 101, 316, 269, 323, 179, 361, 311, 388],
      ],
    ][mode];
    if (n >= 8 && mode === 1) formations[0][5] = 191;
    if (n >= 8 && mode === 4) formations[0] = [202, 300, 69, 201, 313, 209, 333, 361, 85, 379, 236, 426];
    [A, R].forEach((team, j) =>
      formations[j].forEach((v, i) => {
        let p = team[Math.floor(i / 2)];
        if (i % 2) p.y = p.base.y = v;
        else p.x = p.base.x = mirror === 1 ? v : 400 - v;
      }),
    );
    return mode === 2 ? A[6] : A[0];
  }

  setup();
  chain = [h.num];
  state = 'play';
  return {
    kick,
    step() {
      if (state === 'play') {
        steps++;
        tick(0.009);
      }
    },
    get steps() {
      return steps;
    },
    get state() {
      return state;
    },
    view() {
      return {
        A,
        R,
        K,
        h,
        b,
        f,
        time,
        age,
        run,
        trail,
        link,
        plan,
        scenario,
        postAt,
        postX,
        chain,
        received,
        shotInfo,
        message,
        reason,
        stats,
        label:
          scenario || (!plan ? setups[n][0] : ['', '중앙 압축', '측면 유도', '전진 압박', '커버 수비'][plan]),
      };
    },
  };
}

export function replay(seed, level, prior, special, inputs) {
  if (!Array.isArray(inputs) || inputs.length > MAX_TAPS) return null;
  const game = attempt(seed, level, prior, special);
  let last = -1;
  for (const tap of inputs) {
    if (!Array.isArray(tap) || tap.length !== 3 || !tap.every(Number.isInteger)) return null;
    const [step, x, y] = tap;
    if (step <= last || step >= 2000 || x < 0 || x > 400 || y < 0 || y > 520) return null;
    while (game.steps < step && game.state === 'play') game.step();
    if (game.state !== 'play') return null;
    game.kick(x, y);
    last = step;
  }
  while (game.state === 'play' && game.steps < 2000) game.step();
  if (game.state === 'play') return null;
  const { plan, scenario } = game.view();
  return { steps: game.steps, won: game.state === 'win', plan, special: Number(Boolean(scenario)) };
}
