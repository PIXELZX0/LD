// 홈 화면에 추가한 앱으로 열었는지 — <html class="pwa"> 로 바닥글을 빼고 아래 탭 막대 등 앱 화면으로 바꾼다 (top.css·style.css)
// app.js 는 모든 페이지 <head> 에서 바로 읽히므로 그리기 전에 붙어 깜빡이지 않는다.
function standalone() { return matchMedia('(display-mode: standalone)').matches || navigator.standalone === true; }
function isIOS() { return /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1); }
if (standalone()) {
  document.documentElement.classList.add('pwa');
  // 노치·홈 막대 영역까지 화면을 쓰고, 가려지는 곳은 CSS 의 env(safe-area-inset-*) 로 비운다
  const vp = document.querySelector('meta[name="viewport"]');
  if (vp && !/viewport-fit/.test(vp.content)) vp.content += ', viewport-fit=cover';
}

// 페이지 전환 (top.css 의 View Transitions): 전환하는 동안만 <html class="vt"> 로 상단바·탭 막대에 이름을 붙여 제자리에 둔다
{
  const root = document.documentElement;
  if ('onpagereveal' in window) {
    addEventListener('pageswap', (e) => { if (e.viewTransition) root.classList.add('vt'); });
    addEventListener('pagereveal', (e) => {
      if (!e.viewTransition) { root.classList.remove('vt'); return; }
      root.classList.add('vt');
      e.viewTransition.finished.finally(() => root.classList.remove('vt'));
    });
  } else {
    // 지원하지 않는 브라우저: 이 사이트 안에서 넘어왔을 때만 새 화면 본문을 부드럽게 띄운다
    try { if (new URL(document.referrer).origin === location.origin) root.classList.add('vt-fallback'); } catch {}
  }
}

// 로그인 정보를 이 탭에만 잠깐 기억해, 다음 화면에서 응답을 기다리지 않고 상단바를 바로 그린다 (전환 중에 상단바가 비지 않게).
// 탭을 닫으면 사라지고, 로그인·로그아웃·계정 변경 요청을 보내면 지운다. 응답이 오면 그 값으로 다시 맞춘다.
const ME_KEY = 'ld-me';
function cachedMe() {
  if (/[?&](x|xerr)=/.test(location.search)) return undefined; // X 로그인에서 막 돌아왔으면 기억한 값은 낡았다
  try { const s = sessionStorage.getItem(ME_KEY); return s == null ? undefined : JSON.parse(s); } catch { return undefined; } }
function rememberMe(u) { try { sessionStorage.setItem(ME_KEY, JSON.stringify(u || null)); } catch {} }
function forgetMe() { try { sessionStorage.removeItem(ME_KEY); } catch {} }
const sameMe = (a, b) => JSON.stringify(a || null) === JSON.stringify(b || null);

// 화면 테마: 고른 게 없으면 기기 설정을 따른다(top.css 의 prefers-color-scheme).
const THEMES = ['system', 'light', 'dark'];
const darkQuery = matchMedia('(prefers-color-scheme: dark)');
function getTheme() {
  try { const t = localStorage.getItem('theme'); return THEMES.includes(t) ? t : 'system'; } catch { return 'system'; }
}
const isDark = (t = getTheme()) => t === 'dark' || (t === 'system' && darkQuery.matches);
function applyTheme(t) {
  const root = document.documentElement;
  if (t === 'light' || t === 'dark') root.dataset.theme = t; else delete root.dataset.theme;
  document.querySelectorAll('.theme-btn').forEach((b) => paintThemeButton(b, t));
  document.querySelectorAll('.sky-scene').forEach((s) => paintSky(s, isDark(t)));
  paintStatusBar();
}
// 앱으로 열었을 땐 휴대폰 상태 표시줄 색을 상단바(화면 바탕)와 맞춘다 — 브라우저에선 원래 브랜드 색 그대로
function paintStatusBar() {
  if (!standalone()) return;
  let m = document.querySelector('meta[name="theme-color"]');
  if (!m) { m = document.createElement('meta'); m.name = 'theme-color'; document.head.append(m); }
  m.content = isDark() ? '#141211' : '#ffffff';
}
darkQuery.addEventListener?.('change', () => applyTheme(getTheme())); // 시스템 테마일 때 기기 설정이 바뀌면 해·달도 따라 돈다
// 낮↔밤이 바뀌면 화면 전체가 버튼 위쪽을 축으로 시계 방향으로 돌며 새 색으로 덮인다 (top.css 의 theme-sweep).
// View Transitions 를 못 쓰거나 움직임 줄이기를 켰으면 바로 바꾼다 (버튼의 해·달은 그래도 돈다).
function setTheme(t, btn) {
  const flip = isDark(t) !== isDark();
  try { if (t === 'system') localStorage.removeItem('theme'); else localStorage.setItem('theme', t); } catch {}
  if (!flip || !btn || !document.startViewTransition || matchMedia('(prefers-reduced-motion: reduce)').matches) return applyTheme(t);
  const root = document.documentElement, r = btn.getBoundingClientRect();
  root.style.setProperty('--sweep-x', `${Math.round(r.left + r.width / 2)}px`);
  root.classList.add('theme-vt');
  btn.style.viewTransitionName = 'theme-btn'; // 버튼은 덮이지 않고 해·달이 도는 모습 그대로 보이게
  document.startViewTransition(() => applyTheme(t)).finished.finally(() => {
    root.classList.remove('theme-vt'); btn.style.viewTransitionName = '';
  });
}
applyTheme(getTheme());
// 다른 탭에서 바꾸면 이 탭도 따라간다
window.addEventListener('storage', (e) => { if (e.key === 'theme' || e.key === null) applyTheme(getTheme()); });
// 상단바 테마 버튼: 누를 때마다 시스템 → 라이트 → 다크. 작은 하늘 창 안에서 낮엔 해가, 밤엔 달이 떠 있고
// 낮↔밤이 바뀔 때마다 해·달을 단 바퀴가 같은 방향으로 반 바퀴씩 돈다 (해는 언덕 너머로 지고 달이 떠오름).
// 시스템을 따를 땐 모서리에 'A' 표시.
const svgIcon = (d) => `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const THEME_NAME = { system: '시스템', light: '라이트', dark: '다크' };
const THEME_ART = // 고정된 문자열만 innerHTML 로 넣는다
  '<span class="sky" aria-hidden="true"><span class="stars"></span>'
  + '<span class="orbit"><span class="sun"></span><span class="moon"></span></span>'
  + '<span class="cloud"></span><span class="hill"></span></span><span class="auto" aria-hidden="true">A</span>';
const nextTheme = (t) => THEMES[(THEMES.indexOf(t) + 1) % THEMES.length];
// 하늘 그림(테마 버튼, 배경 .sky-scene)의 낮·밤: data-sky 와 (테마 버튼의) 해·달 바퀴 각도 --turn.
// 처음엔 바로 그 자리, 그 뒤로는 바뀔 때마다 같은 방향으로 반 바퀴씩 더 돈다.
function paintSky(e, night = isDark()) {
  let turn = Number(e.dataset.turn) || 0;
  if (!e.dataset.sky) turn = night ? 180 : 0;
  else if ((e.dataset.sky === 'night') !== night) turn += 180;
  e.dataset.turn = turn; e.style.setProperty('--turn', `${turn}deg`);
  e.dataset.sky = night ? 'night' : 'day';
  if (night) e.drawStars?.();
}
// 하늘 배경 (top.css .scene): 'land' 는 랜딩, 'page' 는 나머지 페이지. 고정된 문자열만 innerHTML 로 넣는다.
// 구름(낮에만)은 실제 뭉게구름처럼: 밑면은 평평하고 위로 갈수록 솟는 종 모양 안에 크기가 다른 둥근 덩어리를 수십 개 쌓고
// (아래·앞쪽 덩어리를 나중에 그려 밝은 윗면이 뒤 덩어리의 그늘진 아랫면에 겹친다), 큰 덩어리 위엔 작은 덩어리를 붙여
// 꽃양배추 같은 결을 낸다. 덩어리마다 왼쪽 위에서 빛을 받아 가장자리로 갈수록 푸르스름한 회색이 되고, 전체는 밑으로 갈수록
// 그늘진다(곱하기 섞기). 필터로 가장자리를 잘게 일그러뜨리고, 흐리게 번진 바깥 김을 깔아 솜처럼 부드럽게, 밑면은 살짝 옅어진다.
const seeded = (seed) => () => { seed = (seed + 0x6D2B79F5) | 0; let x = Math.imul(seed ^ (seed >>> 15), 1 | seed); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) / 4294967296; };
const CL_W = 400, CL_H = 220, CL_BASE = 176; // 구름 viewBox 와 밑면 높이
function cumulusPuffs(seed, n) {
  const r = seeded(seed), cx = CL_W / 2, half = CL_W * .4, tall = CL_H * .5;
  const prof = (x) => Math.max(0, 1 - ((x - cx) / half) ** 2); // 가운데가 높은 종 모양
  const base = [], body = [];
  for (let x = cx - half * .8; x <= cx + half * .8; x += 12 + r() * 10) { // 밑면 줄 (맨 뒤에 그린다)
    const rad = (9 + prof(x) * 20) * (.75 + r() * .5);
    base.push([x, CL_BASE - rad * (.45 + r() * .2), rad]);
  }
  for (let i = 0; i < n; i++) {
    const x = cx + (r() + r() - 1) * half * .85, p = prof(x), rad = (9 + p * 24) * (.6 + r() * .6);
    body.push([x, CL_BASE - rad * .6 - tall * p * p * r() ** .7, rad]);
  }
  const big = body.filter((q) => q[2] > 14);
  for (let i = 0; i < n * .8; i++) { // 큰 덩어리 위쪽에 붙는 작은 덩어리
    const [x, y, rad] = big[Math.floor(r() * big.length)], a = Math.PI * (1.1 + r() * .8), d = rad * (.7 + r() * .2);
    body.push([x + Math.cos(a) * d, y + Math.sin(a) * d, rad * (.28 + r() * .22)]);
  }
  body.sort((p, q) => (p[1] - p[2] * .5) - (q[1] - q[2] * .5)); // 위쪽(뒤)부터
  return base.concat(body).map(([x, y, rad]) => `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${rad.toFixed(1)}"/>`).join('');
}
const CLOUD_DEFS = '<radialGradient id="sky-cl-puff" cx=".4" cy=".3" r=".75"><stop offset="0" stop-color="#fff"/><stop offset=".5" stop-color="#fbfcfe"/>'
  + '<stop offset=".8" stop-color="#e3eaf3"/><stop offset="1" stop-color="#c9d5e4"/></radialGradient>'
  + `<linearGradient id="sky-cl-shade" gradientUnits="userSpaceOnUse" x1="0" y1="${CL_BASE - 55}" x2="0" y2="${CL_BASE}">`
  + '<stop offset="0" stop-color="#fff"/><stop offset=".5" stop-color="#f0f4f8"/><stop offset="1" stop-color="#c3cfdf"/></linearGradient>'
  + `<linearGradient id="sky-cl-fade" gradientUnits="userSpaceOnUse" x1="0" y1="${CL_BASE - 16}" x2="0" y2="${CL_BASE + 4}"><stop offset="0" stop-color="#fff"/><stop offset="1" stop-color="#000"/></linearGradient>`
  + `<mask id="sky-cl-base" maskUnits="userSpaceOnUse" x="0" y="0" width="${CL_W}" height="${CL_H}"><rect width="${CL_W}" height="${CL_H}" fill="url(#sky-cl-fade)"/></mask>`;
const CLOUD_FILTER = (id, seed) => `<filter id="${id}" x="-20%" y="-30%" width="140%" height="160%" color-interpolation-filters="sRGB">`
  + `<feTurbulence type="fractalNoise" baseFrequency=".045" numOctaves="4" seed="${seed}" result="n"/>`
  + '<feDisplacementMap in="SourceGraphic" in2="n" scale="12" xChannelSelector="R" yChannelSelector="G" result="d"/>'
  + '<feGaussianBlur in="d" stdDeviation=".9" result="s"/>' // 잘게 일그러진 몸통
  + `<feTurbulence type="fractalNoise" baseFrequency=".02" numOctaves="3" seed="${seed + 7}" result="n2"/>`
  + '<feGaussianBlur in="SourceGraphic" stdDeviation="7" result="b"/>'
  + '<feDisplacementMap in="b" in2="n2" scale="40" xChannelSelector="R" yChannelSelector="G" result="w"/>'
  + '<feComponentTransfer in="w" result="h"><feFuncA type="linear" slope=".55"/></feComponentTransfer>' // 둘레의 옅은 김
  + '<feMerge><feMergeNode in="h"/><feMergeNode in="s"/></feMerge></filter>';
const cloudSvg = (cls, seed, n) => {
  const c = cumulusPuffs(seed, n);
  return `<svg class="cloud ${cls}" viewBox="0 0 ${CL_W} ${CL_H}"><g filter="url(#sky-${cls})" mask="url(#sky-cl-base)">`
    + `<g fill="url(#sky-cl-puff)">${c}</g><g fill="url(#sky-cl-shade)" style="mix-blend-mode:multiply">${c}</g></g></svg>`;
};
function skyScene(kind) {
  const s = el('div', { class: `scene sky-scene ${kind}`, 'aria-hidden': 'true' });
  s.innerHTML = '<canvas class="stars"></canvas><div class="twinkle"></div><div class="shoot"></div>'
    + '<svg class="sky-defs" width="0" height="0"><defs>' + CLOUD_DEFS
    + CLOUD_FILTER('sky-c1', 3) + CLOUD_FILTER('sky-c2', 17) + CLOUD_FILTER('sky-c3', 41) + '</defs></svg>'
    + cloudSvg('c1', 3, 40) + cloudSvg('c2', 17, 28) + cloudSvg('c3', 41, 22)
    + '<svg class="hills" viewBox="0 0 1440 180" preserveAspectRatio="none">'
    + '<path class="back" d="M0 70C180 20 360 30 560 78S940 128 1110 70 1360 20 1440 40V180H0Z"/>'
    + '<path class="front" d="M0 120C200 80 380 92 600 128S1000 150 1180 112 1380 82 1440 96V180H0Z"/></svg>';
  s.drawStars = () => { // 밤이 처음 될 때 한 번 그리고, 창 크기가 바뀌면 다시 그린다
    if (s.dataset.stars) return;
    s.dataset.stars = '1';
    starfield(s, kind);
    let t; addEventListener('resize', () => { clearTimeout(t); t = setTimeout(() => starfield(s, kind), 200); });
  };
  paintSky(s);
  return s;
}
// 밤하늘: 어두운 별이 대부분이고 밝은 별은 드문 실제 하늘처럼, 색도 푸른빛·흰빛·노란빛·주황빛을 섞고,
// 비스듬한 은하수(옅은 빛 구름 + 촘촘한 잔별 + 어두운 먼지 띠)를 캔버스에 한 번 그린다. 시드를 고정해 늘 같은 하늘.
// 밝은 별 몇 개는 따로 떠서 저마다 다른 박자로 반짝인다 (.twinkle).
function starfield(s, kind) {
  const c = s.querySelector('canvas.stars'), tw = s.querySelector('.twinkle');
  const w = innerWidth, h = innerHeight, dpr = Math.min(devicePixelRatio || 1, 2);
  const H = h * (kind === 'land' ? .8 : .55); // 별이 보이는 높이 (그 아래는 top.css 마스크로 옅어진다)
  c.width = Math.round(w * dpr); c.height = Math.round(H * dpr);
  const g = c.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  const rnd = seeded(20261130);
  const gauss = () => (rnd() + rnd() + rnd() - 1.5) / 1.5;
  const tint = () => { const r = rnd(); return r < .5 ? '255,255,255' : r < .72 ? '206,220,255' : r < .9 ? '255,242,214' : '255,212,170'; };
  // 은하수 띠: 왼쪽 아래에서 오른쪽 위로
  const ax = -.1 * w, ay = .95 * H, bx = 1.1 * w, by = .02 * H;
  const len = Math.hypot(bx - ax, by - ay), ux = (bx - ax) / len, uy = (by - ay) / len, nx = -uy, ny = ux;
  const band = Math.max(70, Math.min(w, H) * .17);
  const along = (t, off) => [ax + ux * len * t + nx * off, ay + uy * len * t + ny * off];
  g.globalCompositeOperation = 'lighter';
  for (let i = 0; i < 70; i++) {
    const [x, y] = along(rnd(), gauss() * band * .7), r = band * (.5 + rnd() * 1.1);
    const core = rnd() < .35;
    const gr = g.createRadialGradient(x, y, 0, x, y, r);
    gr.addColorStop(0, core ? 'rgba(255,232,205,.05)' : 'rgba(150,170,255,.04)'); gr.addColorStop(1, 'rgba(150,170,255,0)');
    g.fillStyle = gr; g.fillRect(x - r, y - r, r * 2, r * 2);
  }
  g.globalCompositeOperation = 'destination-out'; // 먼지 띠
  for (let i = 0; i < 26; i++) {
    const [x, y] = along(rnd(), gauss() * band * .25), r = band * (.2 + rnd() * .45);
    const gr = g.createRadialGradient(x, y, 0, x, y, r);
    gr.addColorStop(0, 'rgba(0,0,0,.5)'); gr.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = gr; g.fillRect(x - r, y - r, r * 2, r * 2);
  }
  g.globalCompositeOperation = 'source-over';
  const dot = (x, y, r, a, col) => {
    if (r < .7) { g.fillStyle = `rgba(${col},${a})`; g.fillRect(x, y, r * 1.4, r * 1.4); return; }
    g.fillStyle = `rgba(${col},${a})`; g.beginPath(); g.arc(x, y, r, 0, 7); g.fill();
    if (r > 1.3) { // 밝은 별은 둘레가 번져 보인다
      const gr = g.createRadialGradient(x, y, 0, x, y, r * 4);
      gr.addColorStop(0, `rgba(${col},${a * .25})`); gr.addColorStop(1, `rgba(${col},0)`);
      g.fillStyle = gr; g.fillRect(x - r * 4, y - r * 4, r * 8, r * 8);
    }
  };
  const n = Math.round(w * H / 650);
  for (let i = 0; i < n; i++) {
    const m = rnd() ** 12; // 대부분 아주 흐리고 드물게 밝다
    dot(rnd() * w, rnd() * H, .3 + m * 1.5, .18 + m * .72 + rnd() ** 2 * .3, tint());
  }
  for (let i = 0; i < n * .9; i++) { // 은하수의 잔별
    const [x, y] = along(rnd(), gauss() * band * .8);
    dot(x, y, .3 + rnd() ** 4 * .5, .15 + rnd() * .35, rnd() < .6 ? '255,255,255' : '255,238,215');
  }
  tw.replaceChildren();
  const m = Math.max(5, Math.round(w * H / 120000));
  for (let i = 0; i < m; i++) {
    const t = el('i');
    t.style.setProperty('left', `${(rnd() * 100).toFixed(2)}%`);
    t.style.setProperty('top', `${(rnd() * H).toFixed(1)}px`);
    t.style.setProperty('--sz', `${(1.1 + rnd() ** 2 * 1.3).toFixed(2)}px`);
    t.style.setProperty('--col', `rgb(${tint()})`);
    t.style.setProperty('--dur', `${(2.2 + rnd() * 3.5).toFixed(2)}s`);
    t.style.setProperty('--delay', `${(-rnd() * 6).toFixed(2)}s`);
    tw.append(t);
  }
}
function paintThemeButton(b, t) {
  if (!b.firstChild) b.innerHTML = THEME_ART;
  paintSky(b, isDark(t)); b.dataset.mode = t;
  const label = `화면 테마: ${THEME_NAME[t]} (누르면 ${THEME_NAME[nextTheme(t)]})`;
  b.setAttribute('aria-label', label); b.title = label;
}
function themeButton() {
  const b = el('button', { type: 'button', class: 'theme-btn', onclick: (e) => setTheme(nextTheme(getTheme()), e.currentTarget) });
  paintThemeButton(b, getTheme());
  return b;
}

// 공통 헬퍼
async function api(path, body) {
  if (body !== undefined && /^\/api\/(login|logout|signup|anon|passkey\/login|account)/.test(path)) forgetMe();
  const r = await fetch(path, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(data.error || '오류가 났어요.'), { status: r.status });
  return data;
}

function el(tag, attrs, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) e.setAttribute(k, v);
  }
  for (const k of kids.flat()) if (k != null) e.append(k); // 문자열은 텍스트 노드로 → XSS 안전
  return e;
}

const STATUS = { waiting: '대기중', active: '상담중', closed: '종료' };
const ROLE = { user: '일반', counselor: '상담사', admin: '관리자' };
const statusTag = (s) => el('span', { class: 'tag ' + s }, STATUS[s]);
// 별점 표시 (읽기 전용)
const stars = (n) => el('span', { class: 'rate', 'aria-label': `별점 ${n}점` }, '★'.repeat(n), el('i', {}, '★'.repeat(5 - n)));

// 프로필 사진 (없거나 못 불러오면 닉네임 첫 글자)
function avatar(u, size = 28) {
  const initial = () => el('span', { class: 'avatar', style: `--size:${size}px`, 'aria-hidden': 'true' }, [...(u.nickname || '?')][0]);
  if (!u.avatar) return initial();
  const img = el('img', { class: 'avatar', style: `--size:${size}px`, src: u.avatar, alt: '', width: size, height: size, decoding: 'async' });
  img.addEventListener('error', () => img.replaceWith(initial()), { once: true });
  return img;
}
const whoName = (u) => u.nickname + (u.is_anonymous && !u.nickname.startsWith('익명') ? ' (익명)' : '') + '님';
const isStaffRole = (u) => u.role === 'counselor' || u.role === 'admin';
// 로그아웃하면 이 기기의 푸시 구독도 끊는다 (같은 기기를 쓰는 다른 사람에게 알림이 가지 않게)
async function logout(e) { e?.preventDefault(); await disablePush(); await api('/api/logout', {}); location.href = '/'; }

// 상단바 프로필 메뉴: 마우스를 올리면 열리고, 터치·키보드는 눌러서 연다
function meMenu(user) {
  const item = (href, text) => el('a', { class: 'item', href, role: 'menuitem' }, text);
  const btn = el('button', { type: 'button', class: 'who-chip', 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-label': `${whoName(user)} 메뉴` },
    avatar(user, 28), el('span', { class: 'who-name' }, whoName(user)), el('span', { class: 'caret', 'aria-hidden': 'true' }));
  const pop = el('div', { class: 'me-pop', role: 'menu' },
    el('div', { class: 'me-head' }, el('b', {}, user.nickname),
      el('span', {}, user.is_anonymous ? '익명으로 이용 중' : (user.email || ROLE[user.role]))),
    item('/account', '내 정보'), item('/my', '내 상담'),
    user.is_anonymous ? item('/signup', '회원가입') : null,
    // 앱 화면엔 바닥글이 없으니 약관·위기 상담 번호를 여기에 둔다
    standalone() ? [item('/terms', '이용약관'), item('/privacy', '개인정보처리방침'), item('mailto:contact@yourloveour.design', '문의하기')] : null,
    el('button', { type: 'button', class: 'item out', role: 'menuitem', onclick: logout }, '로그아웃'),
    standalone() ? crisisLine('me-help') : null);
  const box = el('div', { class: 'me-menu' }, btn, pop);
  let byHover = false, timer = 0;
  const set = (open) => { clearTimeout(timer); box.classList.toggle('open', open); btn.setAttribute('aria-expanded', String(open)); if (!open) byHover = false; };
  box.addEventListener('pointerenter', (e) => { if (e.pointerType === 'mouse' && !box.classList.contains('open')) { byHover = true; set(true); } else clearTimeout(timer); });
  box.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse' && byHover) timer = setTimeout(() => set(false), 180); });
  // 마우스로 이미 열린 상태에서 누르면 닫지 않고 고정한다
  btn.addEventListener('click', () => { if (byHover) { byHover = false; return; } set(!box.classList.contains('open')); });
  document.addEventListener('click', (e) => { if (box.isConnected && !box.contains(e.target)) set(false); });
  box.addEventListener('keydown', (e) => {
    const items = [...pop.querySelectorAll('.item')];
    if (e.key === 'Escape') { set(false); btn.focus(); }
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault(); set(true);
      const i = items.indexOf(document.activeElement);
      items[e.key === 'ArrowDown' ? (i + 1) % items.length : (i <= 0 ? items.length : i) - 1]?.focus();
    }
  });
  box.addEventListener('focusout', (e) => { if (!box.contains(e.relatedTarget)) set(false); });
  return box;
}
// ── 실시간 연결: 한 페이지에 소켓 하나 (알림·채팅·대기열이 함께 쓴다) ──
let sockP;
function liveSocket() {
  return (sockP ||= new Promise((ok, no) => {
    if (window.io) return ok(window.io());
    const s = document.createElement('script');
    s.src = '/socket.io/socket.io.js';
    s.onload = () => ok(window.io());
    s.onerror = () => { sockP = null; no(new Error('socket')); };
    document.head.append(s);
  }));
}

// ── 알림 (상단바 종) ──
const BELL_ICON = svgIcon('<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/>');
const SHARE_ICON = svgIcon('<path d="M12 3v12M8 7l4-4 4 4"/><path d="M6 11H5a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-8a1 1 0 0 0-1-1h-1"/>');
const notes = { items: [], unread: 0, at: 0, started: false, push: null, pushOn: false, guest: false };

// 기기 알림이 될 수 있는 환경
const canPush = () => !!notes.push && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
// 아이폰·아이패드는 홈 화면에 추가한 앱에서만 웹 푸시가 된다 (iOS 16.4+)
const needsInstall = () => isIOS() && !standalone();
const osOn = () => { try { return localStorage.getItem('osNotify') !== 'off'; } catch { return true; } };

// 웹 푸시를 못 쓰는 브라우저: 페이지가 열려 있는 동안만, 다른 탭을 볼 때 브라우저 알림
function osNotify(item) {
  if (notes.pushOn || !('Notification' in window) || Notification.permission !== 'granted' || !osOn() || !document.hidden) return;
  try {
    const n = new Notification('Love Design', { body: item.brief || '새 알림이 있어요.', tag: 'ld-' + item.id, icon: '/icon-192.png' });
    n.onclick = () => { window.focus(); n.close(); location.href = item.link; };
  } catch {} // 모바일 크롬 등은 페이지에서 바로 띄우는 알림을 막는다
}

// ── 웹 푸시 (사이트를 닫아 둬도 이 기기로) ──
let swReg = null;
const b64bytes = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - s.length % 4) % 4)), (c) => c.charCodeAt(0));
async function pushReg() {
  if (!swReg) { await navigator.serviceWorker.register('/sw.js'); swReg = await navigator.serviceWorker.ready; }
  return swReg;
}
// 페이지를 열 때마다: 이 기기가 구독 중이면 서버에 다시 알려 둔다 (다시 로그인·다른 회원 로그인 뒤에도 지금 회원으로 맞춘다)
async function syncPush() {
  if (!canPush()) { notes.synced = true; paintNotes(); return; }
  try {
    const sub = await (await pushReg()).pushManager.getSubscription();
    notes.pushOn = !!sub && Notification.permission === 'granted';
    if (notes.pushOn) await api('/api/push/subscribe', sub.toJSON());
  } catch { notes.pushOn = false; }
  notes.synced = true;
  paintNotes();
}
// 버튼을 누른 그 자리에서 subscribe 를 불러야 한다 (사파리는 사용자 동작 없이는 권한을 묻지 않는다)
async function enablePush() {
  try {
    const reg = swReg || await pushReg();
    const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64bytes(notes.push) });
    await api('/api/push/subscribe', sub.toJSON());
    notes.pushOn = true;
  } catch (x) {
    if (Notification.permission !== 'denied') alert(x.status ? x.message : '알림을 켜지 못했어요. 잠시 후 다시 해주세요.');
  }
  paintNotes();
}
async function disablePush() {
  try {
    const reg = swReg || ('serviceWorker' in navigator ? await navigator.serviceWorker.getRegistration() : null);
    const sub = reg && await reg.pushManager.getSubscription();
    if (sub) { await api('/api/push/unsubscribe', { endpoint: sub.endpoint }).catch(() => {}); await sub.unsubscribe(); }
  } catch {}
  notes.pushOn = false;
  paintNotes();
}

function ago(sec) {
  if (sec < 60) return '방금';
  if (sec < 3600) return Math.floor(sec / 60) + '분 전';
  if (sec < 86400) return Math.floor(sec / 3600) + '시간 전';
  if (sec < 86400 * 7) return Math.floor(sec / 86400) + '일 전';
  return '';
}
async function loadNotes() {
  try {
    const r = await api('/api/notifications');
    Object.assign(notes, { items: r.items, unread: r.unread, push: r.push, at: Date.now() });
  } catch { return; }
  paintNotes();
}
async function readNote(body) {
  await api('/api/notifications/read', body).catch(() => {});
}
function paintNotes() {
  const t = document.title.replace(/^\(\d+\+?\) /, '');
  document.title = notes.unread ? `(${notes.unread > 99 ? '99+' : notes.unread}) ${t}` : t;
  document.querySelectorAll('.noti').forEach((box) => {
    const btn = box.querySelector('.bell-btn'), badge = box.querySelector('.badge');
    badge.textContent = notes.unread > 99 ? '99+' : String(notes.unread);
    badge.hidden = !notes.unread;
    const label = notes.unread ? `알림 (안 읽은 알림 ${notes.unread}개)` : '알림';
    btn.setAttribute('aria-label', label); btn.title = label;
    if (box.classList.contains('open')) box.querySelector('.noti-pop').replaceChildren(...notePanel());
  });
  document.dispatchEvent(new Event('notes'));
}
function notePanel() {
  const passed = Math.floor((Date.now() - notes.at) / 1000);
  const item = (x) => el('a', { class: 'noti-item' + (x.read ? '' : ' unread'), href: x.link, onclick: async (e) => {
    e.preventDefault();
    if (!x.read) await readNote({ id: x.id });
    location.href = x.link;
  } }, el('span', { class: 'dot', 'aria-hidden': 'true' }), el('span', { class: 'txt' }, x.text,
    el('span', { class: 'when' }, ago(x.age + passed) || fmt(x.at), x.read ? null : el('span', { class: 'sr' }, ' · 안 읽음'))));
  return [
    el('div', { class: 'noti-head' }, el('b', {}, '알림'),
      el('button', { type: 'button', class: 'linkish', disabled: !notes.unread, onclick: () => readNote({ all: true }).then(loadNotes) }, '모두 읽음')),
    notes.items.length ? el('div', { class: 'noti-list' }, notes.items.map(item)) : el('p', { class: 'noti-empty' }, '아직 알림이 없어요.'),
    osControl(),
  ];
}
// 이 기기 알림 상태 — 종 창과 내 정보가 같이 쓴다
//  on/off: 웹 푸시 · install: 아이폰 브라우저(홈 화면에 추가해야 함) · old-ios: iOS 16.4 미만
//  page-on/page-off: 웹 푸시를 못 쓸 때 페이지가 열려 있는 동안만 · denied: 차단 · none: 지원 안 함 · loading
function deviceNotes() {
  if (!notes.synced) return 'loading';
  if (notes.push) {
    if (canPush()) return Notification.permission === 'denied' ? 'denied' : notes.pushOn ? 'on' : 'off';
    if (needsInstall()) return 'install';
    if (isIOS()) return 'old-ios';
  }
  if (!('Notification' in window)) return 'none';
  if (Notification.permission === 'denied') return 'denied';
  return Notification.permission === 'granted' && osOn() ? 'page-on' : 'page-off';
}
// 켜져 있으면 '알림 켜기' 안내를 다시 보여 주지 않는다
const deviceNotesOn = () => ['on', 'page-on', 'loading'].includes(deviceNotes());
async function pageNotesOn() {
  try { localStorage.removeItem('osNotify'); } catch {}
  if (Notification.permission === 'default') await Notification.requestPermission().catch(() => {});
  paintNotes();
}
function pageNotesOff() { try { localStorage.setItem('osNotify', 'off'); } catch {} paintNotes(); }
const deniedText = () => '이 기기에서 알림이 차단돼 있어요. ' + (isIOS() ? '설정 앱 > 알림 > Love Design 에서 허용할 수 있어요.' : '주소창 옆 사이트 설정에서 허용할 수 있어요.');
const pushInfo = () => ['켜면 이 기기의 알림 수신 주소를 저장하고, 알림은 브라우저의 푸시 서비스(구글·애플 등, 미국)를 거쳐 암호화돼 전달돼요. ',
  el('a', { href: '/privacy#push' }, '자세히')];

// 종 창 아래: 이 기기로 알림 받기
function osControl() {
  const foot = (...k) => el('div', { class: 'noti-foot' }, ...k);
  const link = (text, onclick) => el('button', { type: 'button', class: 'linkish', onclick }, text);
  const big = (text, onclick) => el('button', { type: 'button', class: 'btn-push', onclick }, text);
  switch (deviceNotes()) {
    case 'on': return foot('이 기기로 알림을 받고 있어요 · ', link('끄기', disablePush));
    case 'off': return foot(big('이 기기로 알림 받기', enablePush), el('span', {}, '사이트를 닫아 둬도 상담사 배정·새 메시지를 알려 드려요. ', ...pushInfo()));
    case 'install': return foot(big('홈 화면에 추가하고 알림 받기', installGuide), el('span', {}, '아이폰·아이패드는 홈 화면에 추가한 뒤에 알림을 받을 수 있어요.'));
    case 'old-ios': return foot('알림을 받으려면 iOS 16.4 이상으로 업데이트해 주세요.');
    case 'denied': return foot(deniedText());
    case 'page-on': return foot('다른 화면을 볼 때도 브라우저 알림을 보내요 · ', link('끄기', pageNotesOff));
    case 'page-off': return foot(link('다른 화면을 볼 때도 브라우저로 알림 받기', pageNotesOn));
    default: return null;
  }
}

// 내 정보 > 알림: 같은 상태를 카드로 (켜고 끄기)
function deviceNotesCard() {
  const card = el('div', { class: 'card row noti-card' });
  const paint = () => {
    const row = (text, btn) => card.replaceChildren(el('p', { class: 'muted' }, ...[text].flat()), btn || '');
    const btn = (text, onclick, primary) => el('button', { type: 'button', class: 'btn' + (primary ? ' primary' : ''), onclick: async (e) => {
      e.currentTarget.disabled = true; await onclick();
    } }, text);
    switch (deviceNotes()) {
      case 'loading': return row('확인하고 있어요…');
      case 'on': return row([el('b', {}, '켜짐'), ' · 사이트를 닫아 둬도 상담사 배정·새 메시지를 이 기기로 알려 드려요.'], btn('끄기', disablePush));
      case 'off': return row(['꺼짐 · 켜면 사이트를 닫아 둬도 상담사 배정·새 메시지를 이 기기로 알려 드려요. ', ...pushInfo()], btn('켜기', enablePush, true));
      case 'install': return row('아이폰·아이패드는 Love Design 을 홈 화면에 추가한 뒤에 알림을 받을 수 있어요.', btn('방법 보기', installGuide, true));
      case 'old-ios': return row('알림을 받으려면 iOS 16.4 이상으로 업데이트해 주세요.');
      case 'denied': return row(deniedText());
      case 'page-on': return row([el('b', {}, '켜짐'), ' · 사이트를 열어 둔 동안 다른 화면을 보고 있으면 브라우저 알림을 보내요.'], btn('끄기', pageNotesOff));
      case 'page-off': return row('꺼짐 · 켜면 사이트를 열어 둔 동안 다른 화면을 보고 있을 때 브라우저 알림을 보내요.', btn('켜기', pageNotesOn, true));
      default: return row('이 브라우저는 기기 알림을 지원하지 않아요.');
    }
  };
  paint();
  document.addEventListener('notes', paint);
  return card;
}

// 위급할 때 바로 거는 번호 (바닥글, 앱 화면에선 프로필 메뉴)
function crisisLine(cls) {
  const tel = (n, what) => [el('a', { href: 'tel:' + n.replace(/\D/g, '') }, el('b', {}, n)), what ? ' ' + what : ''];
  return el('span', { class: cls }, '위급할 땐 ', tel('109', '자살예방상담'), ' · ', tel('1388', '청소년상담'), ' · ',
    tel('1577-0199', '정신건강위기상담'), ' · ', tel('112'), '·', tel('119'));
}

// ── 홈 화면에 추가 ──
// 안드로이드 크롬·삼성 인터넷: 설치 창을 띄울 수 있으면 그 이벤트를 받아 뒀다가 '앱 설치' 버튼에서 연다
const MENU_ICON = svgIcon('<circle cx="12" cy="5" r="1.4" fill="currentColor"/><circle cx="12" cy="12" r="1.4" fill="currentColor"/><circle cx="12" cy="19" r="1.4" fill="currentColor"/>');
const a2hsAsked = () => { try { return !!localStorage.getItem('a2hsAsked'); } catch { return true; } };
const markA2hsAsked = () => { try { localStorage.setItem('a2hsAsked', String(Date.now())); } catch {} };
let installEvt = null;
addEventListener('beforeinstallprompt', (e) => {
  installEvt = e;
  if (!a2hsAsked()) e.preventDefault(); // 처음엔 브라우저 기본 배너 대신 우리 안내로 (이미 안내했으면 브라우저에 맡긴다)
});
addEventListener('appinstalled', () => { installEvt = null; markA2hsAsked(); document.querySelector('dialog.a2hs')?.close(); });
// 카카오톡·인스타그램 등 앱 안의 브라우저와 웹뷰는 홈 화면에 추가할 수 없다
const inAppBrowser = () => /KAKAOTALK|NAVER\(inapp|Instagram|FBAN|FBAV|FB_IAB|\bLine\/|DaumApps|everytimeApp|; wv\)/i.test(navigator.userAgent);
const isMobile = () => isIOS() || /Android/i.test(navigator.userAgent);
const canInstall = () => isMobile() && !standalone() && !inAppBrowser();

// 홈 화면에 추가하는 방법. why = 'app'(처음 방문·바닥글 링크) 또는 알림 받기(종 창·내 정보, 아이폰만)
function installGuide(why) {
  const app = why === 'app', ios = isIOS();
  document.querySelector('dialog.a2hs')?.remove();
  const close = () => dlg.close();
  const step = (...k) => el('li', {}, ...k);
  const ico = (svg, label) => { const s = el('span', { class: 'ico', 'aria-label': label }); s.innerHTML = svg; return s; }; // 고정된 아이콘 문자열만
  const install = async () => { // 안드로이드: 브라우저의 설치 창
    const e = installEvt; installEvt = null; close();
    try { await e.prompt(); await e.userChoice; } catch {}
  };
  const steps = ios ? [
    step(el('b', {}, '공유 버튼'), ico(SHARE_ICON, '공유 버튼'), '을 눌러요. ', el('span', { class: 'muted' }, '사파리는 화면 아래(아이패드는 위)에 있고, 안 보이면 주소창 옆 ', el('b', {}, '⋯'), ' 을 먼저 눌러요. 크롬은 주소창 오른쪽에 있어요.')),
    step('목록을 내려 ', el('b', {}, '홈 화면에 추가'), '를 누르고, ', el('b', {}, '추가'), '를 눌러요.'),
    step('홈 화면에 생긴 ', el('b', {}, 'Love Design'), ' 아이콘으로 열고 로그인해요. ', el('span', { class: 'muted' }, '홈 화면 앱은 브라우저와 로그인이 따로라서 한 번 더 로그인해야 해요.')),
    app ? null : step('오른쪽 위 ', el('b', {}, '종 버튼'), '에서 ', el('b', {}, '이 기기로 알림 받기'), '를 누르고 ', el('b', {}, '허용'), '을 눌러요.'),
  ] : [
    step('주소창 오른쪽 ', el('b', {}, '메뉴'), ico(MENU_ICON, '메뉴 버튼'), '를 눌러요. ', el('span', { class: 'muted' }, '삼성 인터넷은 화면 아래 ', el('b', {}, '≡'), ' 메뉴예요.')),
    step(el('b', {}, '홈 화면에 추가'), ' 또는 ', el('b', {}, '앱 설치'), '를 누르고, ', el('b', {}, '설치'), '(추가)를 눌러요.'),
    step('홈 화면에 생긴 ', el('b', {}, 'Love Design'), ' 아이콘으로 열어요.'),
  ];
  const quick = !ios && installEvt; // 안드로이드에서 바로 설치할 수 있으면 단계 안내 없이 버튼 하나로
  const dlg = el('dialog', { class: 'a2hs', 'aria-labelledby': 'a2hsH', tabindex: '-1' },
    el('div', { class: 'a2hs-head' },
      app ? el('img', { class: 'a2hs-icon', src: '/icon-192.png', alt: '', width: 48, height: 48 }) : null,
      el('h2', { id: 'a2hsH' }, app ? '홈 화면에 추가하고 앱처럼 쓰기' : '홈 화면에 추가하고 알림 받기'),
      el('button', { type: 'button', class: 'a2hs-x', 'aria-label': '닫기', onclick: close }, '×')),
    el('p', { class: 'a2hs-sub' }, app
      ? '주소창 없이 휴대폰에 꼭 맞는 화면으로, 홈 화면에서 바로 열 수 있어요.' + (ios ? ' 홈 화면 앱에서는 상담사 배정·새 메시지 알림도 받을 수 있어요.' : '')
      : '아이폰·아이패드는 Love Design 을 홈 화면에 추가해야 사이트를 닫아 둬도 알림을 받을 수 있어요.'),
    quick ? null : el('ol', {}, steps),
    ios && notes.guest ? el('p', { class: 'a2hs-warn' }, app
      ? '지금은 가입 없이 익명으로 이용 중이라 홈 화면 앱에서는 지금 상담을 이어 볼 수 없어요. 앱으로 계속 보려면 '
      : '지금은 가입 없이 익명으로 이용 중이라 홈 화면 앱에서 다시 로그인할 수 없어요. 알림을 받으려면 ',
    el('a', { href: '/signup' }, '회원가입'), ' 후 이용해 주세요.') : null,
    el('div', { class: 'a2hs-btns' },
      app ? el('button', { type: 'button', class: 'a2hs-later', onclick: close }, '다음에') : null,
      quick ? el('button', { type: 'button', class: 'a2hs-ok', onclick: install }, '앱 설치')
        : el('button', { type: 'button', class: 'a2hs-ok', onclick: close }, '확인')));
  dlg.addEventListener('click', (e) => { if (e.target === dlg) close(); });
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
  dlg.focus(); // 열 때 닫기 버튼이 아니라 창 자체에 초점 (첫 버튼에 테두리가 생기지 않게)
  if (app) markA2hsAsked();
}

// 휴대폰 브라우저로 처음 들어오면 한 번 안내한다 (채팅 중엔 입력을 가리지 않게 다음 화면에서)
async function firstVisitInstall() {
  if (!canInstall() || a2hsAsked()) return;
  await new Promise((r) => setTimeout(r, 2000)); // 그동안 안드로이드는 설치 창 이벤트가 온다
  if (a2hsAsked() || document.querySelector('main.chat') || document.querySelector('dialog[open]')) return;
  // 안드로이드: 이미 설치했는데 브라우저로 열었다면 안내하지 않는다 (manifest 의 related_applications)
  if (!installEvt && !isIOS() && navigator.getInstalledRelatedApps) {
    const apps = await Promise.race([navigator.getInstalledRelatedApps().catch(() => []), new Promise((r) => setTimeout(r, 1000, []))]);
    if (apps.length) return markA2hsAsked();
  }
  installGuide('app');
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', firstVisitInstall); else firstVisitInstall();

// 이 화면을 지금 보고 있는지 서버에 알린다 → 보고 있지 않을 때만 기기로 푸시
function reportVisible(s) { s.emit('visible', document.visibilityState === 'visible'); }
function startNotes(user) {
  notes.guest = !!user.is_anonymous;
  if (notes.started) return;
  notes.started = true;
  loadNotes().then(syncPush);
  liveSocket().then((s) => {
    s.on('notify', (item) => { loadNotes(); if (item && !item.read) osNotify(item); });
    s.on('connect', () => { reportVisible(s); loadNotes(); }); // 끊겼다 다시 붙으면 그 사이 알림을 받아 온다
    if (s.connected) reportVisible(s);
    document.addEventListener('visibilitychange', () => reportVisible(s));
  }).catch(() => {});
  document.addEventListener('visibilitychange', () => { if (!document.hidden) loadNotes(); });
}
// 종 창을 연다 (다른 화면의 '알림 켜기' 안내에서)
function openNotes() {
  const box = document.querySelector('.noti');
  if (!box) return;
  scrollTo({ top: 0 });
  if (!box.classList.contains('open')) box.querySelector('.bell-btn').click();
}
function noteBell(user) {
  const btn = el('button', { type: 'button', class: 'bell-btn', 'aria-haspopup': 'true', 'aria-expanded': 'false' });
  btn.innerHTML = BELL_ICON; // 고정된 아이콘 문자열만
  btn.append(el('span', { class: 'badge', hidden: true }));
  const pop = el('div', { class: 'noti-pop', role: 'region', 'aria-label': '알림' });
  const box = el('div', { class: 'noti' }, btn, pop);
  const set = (open) => {
    box.classList.toggle('open', open); btn.setAttribute('aria-expanded', String(open));
    if (open) { pop.replaceChildren(...notePanel()); loadNotes(); }
  };
  btn.addEventListener('click', () => set(!box.classList.contains('open')));
  document.addEventListener('click', (e) => { if (box.isConnected && !box.contains(e.target) && !e.target.closest?.('dialog.a2hs')) set(false); });
  box.addEventListener('keydown', (e) => { if (e.key === 'Escape' && box.classList.contains('open')) { set(false); btn.focus(); } });
  startNotes(user);
  queueMicrotask(paintNotes);
  return box;
}

// 내 정보에서 닉네임·사진을 바꾸면 상단바도 바로 바꾼다
function refreshWho(u) { rememberMe(u); document.querySelectorAll('.me-menu').forEach((m) => m.replaceWith(meMenu(u))); }

// 모든 페이지(랜딩 포함)가 같은 상단바를 쓴다
// 앱 화면에선 메뉴가 화면 아래 탭 막대가 된다 — 탭마다 아이콘
const TAB_ICON = {
  '/my': '<path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/>',
  '/counselor': '<path d="M4 15v-3a8 8 0 0 1 16 0v3"/><rect x="3" y="14" width="4" height="6" rx="1.5"/><rect x="17" y="14" width="4" height="6" rx="1.5"/>',
  '/records': '<rect x="5" y="4" width="14" height="17" rx="2"/><path d="M9 4V3h6v1M9 10h6M9 14h6M9 18h3"/>',
  '/admin': '<path d="M12 3l7 3v5c0 4.5-3 8.3-7 10-4-1.7-7-5.5-7-10V6z"/><path d="m9 12 2 2 4-4"/>',
  '/guide': '<circle cx="12" cy="12" r="9"/><path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6v.6M12 17h.01"/>',
  '/about': '<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5h.01"/>',
  '/login': '<path d="M15 3h3a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-3M10 17l5-5-5-5M15 12H3"/>',
};
function topbar(user) {
  const here = location.pathname.replace(/\.html$/, '');
  const app = standalone();
  const link = (href, text) => {
    const a = el('a', { href, 'aria-current': here === href ? 'page' : false });
    if (app && TAB_ICON[href]) a.innerHTML = svgIcon(TAB_ICON[href]); // 고정된 아이콘 문자열만
    a.append(el('span', {}, text));
    return a;
  };
  const nav = el('nav', { class: 'nav', 'aria-label': '주요 메뉴' });
  if (user) {
    nav.append(link('/my', '내 상담'));
    if (isStaffRole(user)) nav.append(link('/counselor', '상담사'), link('/records', '상담 기록'));
    if (user.role === 'admin') nav.append(link('/admin', '관리자'));
    nav.append(link('/guide', '이용방법'));
  } else {
    nav.append(link('/guide', '이용방법'), link('/about', '소개'), link('/login', '로그인'));
  }
  return el('header', { class: 'top' }, el('div', { class: 'top-in' },
    // 앱은 '내 상담'에서 열리므로(manifest start_url) 로고도 그리로
    el('a', { class: 'logo', href: app && user ? '/my' : '/', 'aria-label': 'Love Design 처음으로' }, 'LD♡', el('small', {}, el('b', {}, 'L'), 'ove ', el('b', {}, 'D'), 'esign')),
    nav, themeButton(), user ? noteBell(user) : null, user ? meMenu(user) : null,
    user ? el('a', { class: 'cta', href: '/new' }, '새 상담') : el('a', { class: 'cta', href: '/signup' }, '회원가입')));
}

// 상단바를 그리고 로그인 정보를 돌려준다. need: true(로그인 필요) 또는 역할 배열
// 직전 화면에서 본 로그인 상태가 있으면 상단바를 먼저 그리고, 응답이 다르면 바꾼다
async function boot(need) {
  if (!document.querySelector('.sky-scene')) document.body.prepend(skyScene('page'));
  const known = cachedMe();
  let bar = known === undefined ? null : document.body.insertBefore(topbar(known), document.body.firstChild);
  // 바닥글: 채팅 화면과 홈 화면 앱에선 그리지 않는다 (앱에선 약관·위기 상담 번호가 프로필 메뉴에 있다)
  if (!document.querySelector('main.chat') && !standalone()) {
    document.body.append(el('footer', { class: 'foot' }, el('div', { class: 'foot-in' },
      el('nav', { 'aria-label': '사이트 안내' }, el('a', { href: '/guide' }, '이용방법안내'), el('a', { href: '/counsel' }, '고민 상담 안내'), el('a', { href: '/about' }, '사이트 소개'),
        el('a', { href: '/terms' }, '이용약관'), el('a', { href: '/privacy' }, el('b', {}, '개인정보처리방침')),
        el('a', { href: 'mailto:contact@yourloveour.design' }, '문의 contact@yourloveour.design'),
        canInstall() ? el('a', { href: '#', onclick: (e) => { e.preventDefault(); installGuide('app'); } }, '홈 화면에 추가') : null),
      crisisLine('help'),
      el('span', {}, '© Love Design'))));
  }
  const me = await api('/api/me');
  const { user } = me;
  rememberMe(user);
  if (!bar) document.body.prepend(topbar(user));
  else if (!sameMe(user, known)) bar.replaceWith(topbar(user));
  if (need && !user) { location.href = '/login?next=' + encodeURIComponent(location.pathname + location.search); throw new Error('login'); }
  if (Array.isArray(need) && !need.includes(user.role)) { document.querySelector('main').replaceChildren(el('p', {}, '권한이 없어요.')); throw new Error('role'); }
  return me; // { user, categories, social }
}

// ── X 로그인 ──
const X_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/></svg>';
const XERR = {
  off: 'X 로그인이 아직 준비되지 않았어요.',
  denied: 'X 로그인을 취소했어요.',
  expired: '시간이 지났거나 잘못된 요청이에요. 다시 시도해주세요.',
  fail: 'X와 연결하지 못했어요. 잠시 후 다시 시도해주세요.',
  banned: '이용이 정지된 계정이에요.',
  taken: '이 X 계정은 이미 다른 회원에게 연결돼 있어요. 그 계정으로 X 로그인해주세요.',
  already: '이미 다른 X 계정이 연결돼 있어요. 연결을 해제한 뒤 다시 시도해주세요.',
};
// X 에서 돌아온 결과(?xerr= / ?x=)를 읽고 주소창에서 지운다
function xResult() {
  const sp = new URLSearchParams(location.search);
  const r = { error: sp.has('xerr') ? (XERR[sp.get('xerr')] || XERR.fail) : '', ok: sp.get('x') };
  if (sp.has('xerr') || sp.has('x')) {
    sp.delete('xerr'); sp.delete('x');
    history.replaceState(null, '', location.pathname + (String(sp) ? '?' + sp : '') + location.hash);
  }
  return r;
}
// X 로 시작하는 링크 버튼 (서버가 X 동의 화면으로 넘긴다)
function xButton(text, href) {
  const a = el('a', { class: 'btn wide btn-x', href });
  a.insertAdjacentHTML('afterbegin', X_ICON); // 고정된 아이콘 문자열만 넣는다
  a.append(text);
  return a;
}

// 서버 시각(UTC)을 이 기기 시간대로 'YYYY-MM-DD HH:MM' — 한국이면 KST
function fmt(d) {
  const t = d ? new Date(d) : null;
  if (!t || isNaN(t)) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())} ${p(t.getHours())}:${p(t.getMinutes())}`;
}
