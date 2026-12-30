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
  if (/[?&](x|xerr|discord|discorderr)=/.test(location.search)) return undefined; // X·디스코드 로그인에서 막 돌아왔으면 기억한 값은 낡았다
  try { const s = sessionStorage.getItem(ME_KEY); return s == null ? undefined : JSON.parse(s); } catch { return undefined; } }
function rememberMe(u) { try { sessionStorage.setItem(ME_KEY, JSON.stringify(u || null)); } catch {} }
function forgetMe() { try { sessionStorage.removeItem(ME_KEY); } catch {} }
const sameMe = (a, b) => JSON.stringify(a || null) === JSON.stringify(b || null);

// ── 미리 받기 ──
// app.js 는 <head> 에서 읽히므로, 본문·CSS·글꼴을 받는 동안 이 화면에 필요한 API 응답을 먼저 요청해 둔다.
// 화면 스크립트가 같은 주소를 api() 로 부르면 새로 요청하지 않고 이 응답을 쓴다 (한 번만). 쓰지 않으면 그냥 버려진다.
const early = new Map();
function prefetch(...paths) {
  for (const p of paths) {
    if (early.has(p)) continue;
    const r = fetch(p);
    r.catch(() => {}); // 실패는 api() 가 받아서 처리한다
    early.set(p, r);
  }
}
prefetch('/api/me'); // 모든 화면이 맨 먼저 로그인 상태를 묻는다
// 로그인돼 있던 탭이면 알림·채팅에 쓰는 소켓 스크립트도 미리 받아 둔다 (상단바를 그린 뒤에야 요청하던 것)
if (cachedMe()) document.head.append(Object.assign(document.createElement('link'), { rel: 'preload', as: 'script', href: '/socket.io/socket.io.js' }));
// 다음 화면 미리 받기: 링크에 마우스를 올리거나(잠깐 머물면) 누르기 시작하면 그 페이지 HTML 을 미리 받아, 누르는 순간 바로 넘어가게 한다.
// 페이지 스크립트는 실행하지 않는다 (prefetch 만, prerender 아님). API·외부 링크·새 창·다운로드는 빼고.
{
  const skip = (a) => !a.href || a.target || a.hasAttribute('download') || a.origin !== location.origin
    || a.pathname.startsWith('/api/') || a.pathname.startsWith('/socket.io/') || (a.pathname === location.pathname && a.search === location.search);
  if (HTMLScriptElement.supports?.('speculationrules')) {
    const s = document.createElement('script');
    s.type = 'speculationrules';
    s.textContent = JSON.stringify({ prefetch: [{ where: { and: [{ href_matches: '/*' },
      { not: { href_matches: '/api/*' } }, { not: { href_matches: '/socket.io/*' } },
      { not: { selector_matches: '[target], [download]' } }] }, eagerness: 'moderate' }] });
    document.head.append(s);
  } else {
    const done = new Set();
    const warm = (e) => {
      const a = e.target.closest?.('a[href]');
      if (!a || skip(a) || done.has(a.href)) return;
      done.add(a.href);
      document.head.append(Object.assign(document.createElement('link'), { rel: 'prefetch', href: a.href }));
    };
    addEventListener('pointerover', warm, { passive: true });
    addEventListener('touchstart', warm, { passive: true });
    addEventListener('focusin', warm);
  }
}

// ── 스켈레톤 ──
// 내용이 올 자리에 회색 뼈대를 먼저 보여 준다. HTML 에서는 data-sk="종류:개수" 로 표시만 해 두면 여기서 채우고,
// 화면 스크립트가 진짜 내용을 넣는 순간 뼈대를 걷어내고 내용을 부드럽게 띄운다 (style.css .sk·.sk-done).
// 종류: card(목록 카드) · msg(채팅 말풍선) · line(글 한 줄) · dl(정보 표) · avatar(사진)
function skeleton(kind, n = 1) {
  const bar = (cls) => el('i', { class: 'sk ' + cls });
  const one = (i) => {
    switch (kind) {
      case 'msg': return el('div', { class: 'sk-item sk-msg' + (i % 3 === 1 ? ' me' : '') }, bar('sk-who'), bar('sk-bubble w' + [60, 40, 75][i % 3]));
      case 'line': return bar('sk-item sk-line w' + (i ? 40 : 70));
      case 'dl': return el('div', { class: 'sk-item sk-row' }, bar('sk-line w20'), bar('sk-line w50'));
      case 'avatar': return bar('sk-item sk-avatar');
      default: return el('div', { class: 'sk-item card sk-card', style: `--i:${i}` }, el('div', { class: 'row' }, bar('sk-line w' + [50, 35, 60][i % 3]), bar('sk-tag')), bar('sk-line w' + [70, 55, 65][i % 3]));
    }
  };
  return Array.from({ length: n }, (_, i) => one(i));
}
// 상자에 뼈대를 넣고, 다른 내용이 들어오면 뼈대를 걷고 그 내용을 한 번 띄운다
function skeletonize(box, kind, n) {
  box.setAttribute('aria-busy', 'true');
  box.classList.remove('sk-done');
  box.replaceChildren(...skeleton(kind, n));
  box.querySelectorAll('.sk-item').forEach((x) => x.setAttribute('aria-hidden', 'true'));
  box.skObs?.disconnect();
  const obs = box.skObs = new MutationObserver(() => {
    if (box.querySelector(':scope > :not(.sk-item)') || box.textContent.trim()) unskeleton(box);
  });
  obs.observe(box, { childList: true });
}
// 뼈대를 걷는다 — 보통은 내용이 들어오면 저절로 되고, 비어 있는 게 정상인 상자(메시지 없는 채팅 등)는 직접 부른다
function unskeleton(box) {
  if (!box.skObs) return;
  box.skObs.disconnect(); box.skObs = null;
  box.querySelectorAll(':scope > .sk-item').forEach((x) => x.remove());
  box.removeAttribute('aria-busy');
  box.classList.add('sk-done');
  setTimeout(() => box.classList.remove('sk-done'), 900); // 다음 새로고침 땐 다시 띄우지 않는다
}
function fillSkeletons() {
  document.querySelectorAll('[data-sk]').forEach((box) => {
    if (box.childNodes.length) return; // 내용이 벌써 왔다
    const [kind, n] = box.dataset.sk.split(':');
    skeletonize(box, kind, Number(n) || 1);
  });
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', fillSkeletons); else fillSkeletons();

// 계절 (이 기기의 날짜, 북반구): 봄 3~5월 · 여름 6~8월 · 가을 9~11월 · 겨울 12~2월. 하늘 배경(seasonFx)과
// 언덕 색(top.css :root[data-season])이 따라 바뀐다. 주소에 ?season=spring|summer|autumn|winter|off 를 붙이면 그 계절로 미리 본다.
const SEASON_OF_MONTH = ['winter', 'winter', 'spring', 'spring', 'spring', 'summer', 'summer', 'summer', 'autumn', 'autumn', 'autumn', 'winter'];
const season = (() => {
  let q = '';
  try { q = new URLSearchParams(location.search).get('season') || ''; } catch {}
  return q === 'off' || SEASON_OF_MONTH.includes(q) ? q : SEASON_OF_MONTH[new Date().getMonth()];
})();
document.documentElement.dataset.season = season;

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
  m.content = isDark() ? '#141211' : '#f4f8fc'; // top.css 의 --bg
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
  const was = e.dataset.sky;
  e.dataset.sky = night ? 'night' : 'day';
  if (night) e.drawStars?.();
  if (was !== e.dataset.sky) e.fx?.();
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
// 낮의 새털구름(권운): 가로로 길게 늘인 프랙탈 잡음에서 밝은 결만 남겨, 높은 하늘에 붓으로 쓸어 놓은 듯한 흰 줄무늬를 낸다.
const CIRRUS = '<svg class="cirrus" viewBox="0 0 1600 420" preserveAspectRatio="none">'
  + '<filter id="sky-ci" x="0" y="0" width="100%" height="100%" color-interpolation-filters="sRGB">'
  + '<feTurbulence type="fractalNoise" baseFrequency=".0014 .012" numOctaves="5" seed="11" result="n"/>'
  + '<feTurbulence type="fractalNoise" baseFrequency=".006 .02" numOctaves="2" seed="4" result="w"/>'
  + '<feDisplacementMap in="n" in2="w" scale="60" xChannelSelector="R" yChannelSelector="G" result="d"/>' // 결을 살짝 휘게
  + '<feColorMatrix in="d" type="matrix" values="0 0 0 0 1  0 0 0 0 1  0 0 0 0 1  3.4 0 0 0 -1.62"/></filter>'
  + '<rect width="1600" height="420" filter="url(#sky-ci)"/></svg>';
// 언덕: 멀리 있을수록 공기에 가려 푸르고 옅게(대기 원근), 가까울수록 초록이 짙고 능선 위쪽이 빛을 받는다.
const HILLS = '<svg class="hills" viewBox="0 0 1440 180" preserveAspectRatio="none"><defs>'
  + '<linearGradient id="sky-h-far" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#b9cddd"/><stop offset="1" stop-color="#d6e2e8"/></linearGradient>'
  + '<linearGradient id="sky-h-back" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#cfe0c3"/><stop offset=".6" stop-color="#dbe8d0"/><stop offset="1" stop-color="#e3eedb"/></linearGradient>'
  + '<linearGradient id="sky-h-front" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#c3ddae"/><stop offset=".35" stop-color="#cde3bb"/><stop offset="1" stop-color="#d8eacb"/></linearGradient>'
  // 겨울(top.css :root[data-season]): 눈 덮인 언덕 — 능선은 해를 받아 희고, 골짜기로 갈수록 하늘빛 그늘
  + '<linearGradient id="sky-h-far-w" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#b4c4d8"/><stop offset="1" stop-color="#d3dde9"/></linearGradient>'
  + '<linearGradient id="sky-h-back-w" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#eef3f9"/><stop offset=".5" stop-color="#dfe7f1"/><stop offset="1" stop-color="#e8eef6"/></linearGradient>'
  + '<linearGradient id="sky-h-front-w" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fbfdff"/><stop offset=".4" stop-color="#edf2f8"/><stop offset="1" stop-color="#e2e9f2"/></linearGradient>'
  // 가을: 단풍 든 언덕 — 뒤는 누렇게, 앞은 붉은 주황빛
  + '<linearGradient id="sky-h-back-a" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#e4d29e"/><stop offset=".6" stop-color="#ebdcb4"/><stop offset="1" stop-color="#efe4c6"/></linearGradient>'
  + '<linearGradient id="sky-h-front-a" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#e6b98c"/><stop offset=".35" stop-color="#eac6a0"/><stop offset="1" stop-color="#efd6ba"/></linearGradient>'
  + '</defs>'
  + '<path class="far" d="M0 50C55 50 55 34 110 34C170 34 170 44 230 44C280 44 280 22 330 22C390 22 390 40 450 40C505 40 505 28 560 28C605 28 605 42 650 42C705 42 705 18 760 18C820 18 820 38 880 38C930 38 930 30 980 30C1035 30 1035 44 1090 44C1145 44 1145 24 1200 24C1260 24 1260 40 1320 40C1380 40 1380 32 1440 32V180H0Z"/>'
  + '<path class="back" d="M0 70C180 20 360 30 560 78S940 128 1110 70 1360 20 1440 40V180H0Z"/>'
  + '<path class="front" d="M0 120C200 80 380 92 600 128S1000 150 1180 112 1380 82 1440 96V180H0Z"/></svg>';
function skyScene(kind) {
  const s = el('div', { class: `scene sky-scene ${kind}`, 'aria-hidden': 'true' });
  s.innerHTML = '<canvas class="stars"></canvas>' + CIRRUS
    + '<svg class="sky-defs" width="0" height="0"><defs>' + CLOUD_DEFS
    + CLOUD_FILTER('sky-c1', 3) + CLOUD_FILTER('sky-c2', 17) + CLOUD_FILTER('sky-c3', 41) + '</defs></svg>'
    + cloudSvg('c3', 41, 22) + cloudSvg('c2', 17, 28) + cloudSvg('c1', 3, 40)
    + '<canvas class="sky-fx"></canvas><div class="haze"></div>' + HILLS + '<canvas class="season-fx"></canvas>';
  s.drawStars = () => { // 밤이 처음 될 때 한 번 그리고, 창 크기가 바뀌면 다시 그린다
    if (s.dataset.stars) return;
    s.dataset.stars = '1';
    starfield(s, kind);
  };
  let t; addEventListener('resize', () => { clearTimeout(t); t = setTimeout(() => { if (s.dataset.stars) starfield(s, kind); s.fx(); s.sfx?.(); }, 200); });
  skyFx(s, kind);
  seasonFx(s, kind);
  paintSky(s);
  return s;
}
// 밤하늘: 어두운 별이 대부분이고 밝은 별은 드문 실제 하늘처럼, 색도 푸른빛·흰빛·노란빛·주황빛을 섞고,
// 비스듬한 은하수(옅은 빛 구름 + 촘촘한 잔별 + 어두운 먼지 띠)를 캔버스에 한 번 그린다. 시드를 고정해 늘 같은 하늘.
// 반짝이는 별(s.twinkles)은 따로 골라 두고 skyFx 가 매 순간 그린다.
function starfield(s, kind) {
  const c = s.querySelector('canvas.stars');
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
  // 반짝이는 별: 흐린 별 여럿 + 밝은 별 몇 개. 박자가 다른 사인파 셋을 겹쳐 불규칙하게 깜빡인다.
  const star = (bright) => {
    const f = () => 2 + rnd() * 9, p = () => rnd() * 7;
    return { x: rnd() * w, y: rnd() * H, r: bright ? 1 + rnd() ** 2 * 1.4 : .45 + rnd() * .5, a: bright ? .75 + rnd() * .25 : .25 + rnd() * .4,
      col: tint(), bright, f: [f(), f(), f() * .4], p: [p(), p(), p()] };
  };
  s.twinkles = [];
  for (let i = Math.round(w * H / 5500); i > 0; i--) s.twinkles.push(star(false));
  for (let i = Math.max(6, Math.round(w * H / 70000)); i > 0; i--) s.twinkles.push(star(true));
}
// 움직이는 하늘 (캔버스 .sky-fx, 별과 같은 높이).
// 밤: 별이 대기에 흔들려 반짝이고(지평선 쪽일수록 세게, 밝은 별은 빛살과 함께 색도 살짝 흔들림), 몇 초에 한 번 제각각
// 다른 자리·방향·빠르기로 별똥별이 긋고(드물게 초록빛 불덩이 유성), 가끔 인공위성이 천천히 지나간다.
// 낮: 가끔 멀리서 새 떼가 날갯짓하며 하늘을 가로지른다. 새가 없을 땐 그리기를 멈추고 다음 떼까지 기다린다.
// 움직임 줄이기를 켰으면 밤에 반짝이는 별만 한 번 그려 둔다.
function skyFx(s, kind) {
  const c = s.querySelector('canvas.sky-fx'), g = c.getContext('2d');
  const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
  const chat = () => !!document.querySelector('main.chat'); // 채팅 화면엔 새를 띄우지 않는다
  let W = 0, H = 0, raf = 0, timer = 0, lastDraw = 0, prev = 0;
  let meteors = [], sats = [], flocks = [];
  const at = { meteor: 0, sat: 0, flock: 0 };
  const rand = (a, b) => a + Math.random() * (b - a);
  const size = () => {
    const dpr = Math.min(devicePixelRatio || 1, 2);
    W = innerWidth; H = innerHeight * (kind === 'land' ? .8 : .55);
    c.width = Math.round(W * dpr); c.height = Math.round(H * dpr);
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
  };
  const night = () => s.dataset.sky === 'night';
  const twinkle = (t) => {
    for (const q of s.twinkles || []) {
      const low = q.y / H, k = .35 + low * .55; // 지평선에 가까울수록 공기를 많이 지나 세게 흔들린다
      const wob = t == null ? .5 : .5 + .5 * (Math.sin(t * q.f[0] + q.p[0]) * .5 + Math.sin(t * q.f[1] + q.p[1]) * .3 + Math.sin(t * q.f[2] + q.p[2]) * .2);
      const b = q.a * (1 - k * wob);
      if (!q.bright) { g.fillStyle = `rgba(${q.col},${b})`; g.fillRect(q.x, q.y, q.r * 1.6, q.r * 1.6); continue; }
      let col = q.col;
      if (t != null && low > .35) { const h = Math.sin(t * q.f[1] * 1.7 + q.p[2]); col = h > .55 ? '255,214,200' : h < -.55 ? '200,218,255' : col; }
      const r = q.r * (.8 + b * .35), gr = g.createRadialGradient(q.x, q.y, 0, q.x, q.y, r * 5);
      gr.addColorStop(0, `rgba(${col},${b * .45})`); gr.addColorStop(1, `rgba(${col},0)`);
      g.fillStyle = gr; g.fillRect(q.x - r * 5, q.y - r * 5, r * 10, r * 10);
      g.fillStyle = `rgba(${col},${Math.min(1, b + .1)})`; g.beginPath(); g.arc(q.x, q.y, r, 0, 7); g.fill();
      if (q.r > 1.5) { // 가장 밝은 별의 가는 빛살
        const L = r * 7 * b, sp = g.createLinearGradient(q.x - L, 0, q.x + L, 0);
        sp.addColorStop(0, `rgba(${col},0)`); sp.addColorStop(.5, `rgba(${col},${b * .4})`); sp.addColorStop(1, `rgba(${col},0)`);
        g.fillStyle = sp; g.fillRect(q.x - L, q.y - .3, L * 2, .6);
        const sv = g.createLinearGradient(0, q.y - L, 0, q.y + L);
        sv.addColorStop(0, `rgba(${col},0)`); sv.addColorStop(.5, `rgba(${col},${b * .4})`); sv.addColorStop(1, `rgba(${col},0)`);
        g.fillStyle = sv; g.fillRect(q.x - .3, q.y - L, .6, L * 2);
      }
    }
  };
  const meteor = () => {
    const fire = Math.random() < .12, dir = Math.random() < .5 ? -1 : 1, ang = rand(.3, .95);
    const v = fire ? rand(380, 600) : rand(600, 1200);
    return { x: rand(.1, .9) * W, y: rand(0, .45) * H, vx: Math.cos(ang) * v * dir, vy: Math.sin(ang) * v,
      age: 0, life: fire ? rand(1.1, 1.6) : rand(.35, .9), tail: fire ? rand(.22, .3) : rand(.1, .18), fire,
      w: fire ? rand(2.2, 3) : rand(1, 1.8), col: fire ? '190,255,215' : '235,240,255' };
  };
  const drawMeteor = (m) => {
    const u = m.age / m.life, a = Math.sin(Math.PI * Math.min(1, u)) ** .6 * (m.fire && u > .85 ? 1.6 : 1);
    const hx = m.x + m.vx * m.age, hy = m.y + m.vy * m.age, T = Math.min(m.age, m.tail), tx = hx - m.vx * T, ty = hy - m.vy * T;
    const len = Math.hypot(hx - tx, hy - ty) || 1, nx = -(hy - ty) / len * m.w / 2, ny = (hx - tx) / len * m.w / 2;
    const gr = g.createLinearGradient(hx, hy, tx, ty);
    gr.addColorStop(0, `rgba(255,255,255,${Math.min(1, a)})`); gr.addColorStop(.15, `rgba(${m.col},${a * .6})`); gr.addColorStop(1, `rgba(${m.col},0)`);
    g.fillStyle = gr; g.beginPath(); g.moveTo(hx + nx, hy + ny); g.lineTo(tx, ty); g.lineTo(hx - nx, hy - ny); g.closePath(); g.fill();
    const R = m.w * (m.fire ? 4 + (u > .85 ? 6 : 0) : 3), hg = g.createRadialGradient(hx, hy, 0, hx, hy, R); // 빛나는 머리 (불덩이는 끝에서 확 타오름)
    hg.addColorStop(0, `rgba(255,255,255,${Math.min(1, a)})`); hg.addColorStop(.3, `rgba(${m.col},${a * .35})`); hg.addColorStop(1, `rgba(${m.col},0)`);
    g.fillStyle = hg; g.fillRect(hx - R, hy - R, R * 2, R * 2);
  };
  const sat = () => {
    const ang = rand(-.5, .5) + (Math.random() < .5 ? 0 : Math.PI), v = rand(22, 40), y = rand(.08, .5) * H;
    const x = Math.cos(ang) > 0 ? -10 : W + 10;
    return { x, y, vx: Math.cos(ang) * v, vy: Math.sin(ang) * v * .4, age: 0, life: (W + 20) / Math.abs(Math.cos(ang) * v), a: rand(.45, .8), fade: rand(.55, .95) };
  };
  const drawSat = (q) => { // 해를 받아 빛나다가 지구 그림자에 들어가며 스르르 사라진다
    const u = q.age / q.life, a = q.a * Math.min(1, u * 12) * (u > q.fade ? Math.max(0, 1 - (u - q.fade) * 14) : 1);
    if (a <= 0) return;
    g.fillStyle = `rgba(240,244,255,${a})`; g.beginPath(); g.arc(q.x + q.vx * q.age, q.y + q.vy * q.age, .9, 0, 7); g.fill();
  };
  const flock = () => {
    const dir = Math.random() < .5 ? 1 : -1, n = 3 + Math.floor(Math.random() * 6), sz = rand(3.5, 6.5), y = rand(.1, .42) * H;
    const birds = Array.from({ length: n }, (_, i) => ({ // 느슨한 V 자로, 저마다 조금씩 흔들리며
      dx: -Math.ceil(i / 2) * rand(14, 22) * sz / 5 * dir, dy: (i % 2 ? -1 : 1) * Math.ceil(i / 2) * rand(6, 11) * sz / 5,
      s: sz * rand(.85, 1.15), f: rand(9, 12), p: rand(0, 7), b: rand(0, 7) }));
    return { x: dir > 0 ? -40 : W + 40, y, v: rand(55, 85) * dir, age: 0, birds, glide: rand(0, 7) };
  };
  const drawFlock = (F) => {
    g.strokeStyle = 'rgba(46,58,74,.6)'; g.lineCap = 'round'; g.lineJoin = 'round';
    for (const b of F.birds) {
      const glide = Math.sin(F.age * .7 + F.glide + b.p) > .55; // 이따금 날개를 펴고 미끄러진다
      const flap = glide ? .15 : Math.sin(F.age * b.f + b.p), x = F.x + F.v * F.age + b.dx, y = F.y + b.dy + Math.sin(F.age * 1.3 + b.b) * 3 + flap * .6;
      const s = b.s, tip = -flap * s * .7;
      g.lineWidth = Math.max(.9, s * .22);
      g.beginPath(); g.moveTo(x - s, y + tip);
      g.quadraticCurveTo(x - s * .45, y - s * .25 + tip * .3, x, y);
      g.quadraticCurveTo(x + s * .45, y - s * .25 + tip * .3, x + s, y + tip); g.stroke();
    }
  };
  const frame = (now) => {
    raf = 0;
    const t = now / 1000, dt = Math.min(.1, t - (prev || t));
    if (now - lastDraw < 38) { raf = requestAnimationFrame(frame); return; } // 초당 25장 정도면 충분하다
    prev = t; lastDraw = now;
    g.clearRect(0, 0, W, H);
    if (night()) {
      twinkle(t);
      if (now > at.meteor) { meteors.push(meteor()); at.meteor = now + rand(3500, 11000); }
      if (now > at.sat) { if (at.sat) sats.push(sat()); at.sat = now + rand(25000, 60000); }
      meteors = meteors.filter((m) => (m.age += dt) < m.life); meteors.forEach(drawMeteor);
      sats = sats.filter((q) => (q.age += dt) < q.life); sats.forEach(drawSat);
      raf = requestAnimationFrame(frame);
      return;
    }
    flocks = flocks.filter((F) => { F.age += dt; const x = F.x + F.v * F.age; return F.v > 0 ? x < W + 160 : x > -160; });
    flocks.forEach(drawFlock);
    if (flocks.length) raf = requestAnimationFrame(frame);
    else wait();
  };
  const wait = () => { // 낮에 새가 없을 땐 다음 떼가 올 때까지 쉰다
    clearTimeout(timer);
    if (!at.flock) at.flock = performance.now() + rand(4000, 12000);
    timer = setTimeout(() => {
      if (night() || still()) return;
      if (!chat()) flocks.push(flock());
      at.flock = performance.now() + rand(22000, 50000);
      prev = 0; raf = requestAnimationFrame(frame);
    }, Math.max(0, at.flock - performance.now()));
  };
  s.fx = () => { // 처음, 낮↔밤이 바뀔 때, 창 크기가 바뀔 때 다시 시작한다
    cancelAnimationFrame(raf); clearTimeout(timer); raf = 0;
    meteors = []; sats = []; flocks = []; at.meteor = performance.now() + rand(1500, 5000); at.sat = 0; prev = 0;
    size(); g.clearRect(0, 0, W, H);
    if (still()) { if (night()) twinkle(null); return; }
    if (night()) raf = requestAnimationFrame(frame); else wait();
  };
}
// 계절 따라 하늘에 흩날리는 것 (캔버스 .season-fx, 화면 전체 · 언덕 앞).
// 겨울: 눈. 멀리 작고 흐린 송이부터 가까이 크고 또렷한 송이까지 깊이가 저마다 달라, 가까울수록 빨리 떨어지고 바람을 더 탄다.
//   송이마다 좌우로 흔들리며, 천천히 바뀌는 바람과 가끔 부는 돌풍에 함께 쓸리고, 언덕에 닿으면 내려앉듯 스르르 사라진다.
//   아주 가까이 스치는 큰 송이 몇 개는 초점이 나간 듯 흐릿하게.
// 봄: 벚꽃잎이 뒤집히며 팔랑인다 (옆으로 설 때 빨리, 펼쳐질 때 천천히 떨어진다).
// 여름: 낮엔 민들레 홀씨가 바람에 떠다니고, 밤엔 언덕 위로 반딧불이가 저마다 다른 박자로 깜빡인다.
// 가을: 단풍잎·은행잎이 빙글 돌고 뒤집히며 떨어진다.
// 낮엔 흰 바탕에서도 보이게 둘레에 옅은 그늘을 두르고, 밤엔 눈은 빛나게, 꽃잎·잎은 어둑하게. 같은 계절이면 낮↔밤이 바뀌어도
// 내리던 자리 그대로 색만 바뀐다. 채팅·면접실 화면, 움직임 줄이기를 켠 기기에선 그리지 않는다.
function seasonFx(s, kind) {
  const c = s.querySelector('canvas.season-fx');
  if (!c || season === 'off') return;
  const g = c.getContext('2d');
  const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
  const chat = () => !!document.querySelector('main.chat');
  const night = () => s.dataset.sky === 'night';
  const rand = (a, b) => a + Math.random() * (b - a);
  const TAU = Math.PI * 2;
  let W = 0, H = 0, hill = 0, dpr = 1, raf = 0, prev = 0, last = 0, mode = '', parts = [], spr = {};
  // 바람: 느리게 오르내리는 바탕 바람 + 12~26초마다 1.5초에 걸쳐 일었다 3초에 걸쳐 잦아드는 돌풍 (px/s)
  let gustAt = performance.now() + rand(6000, 14000), gust0 = -99, gustAmp = 0;
  const wind = (t, now) => {
    if (now > gustAt) { gust0 = t; gustAmp = rand(22, 50) * (Math.random() < .75 ? 1 : -1); gustAt = now + rand(12000, 26000); }
    const u = t - gust0, env = u < 0 ? 0 : u < 1.5 ? u / 1.5 : Math.max(0, 1 - (u - 1.5) / 3);
    return 6 + 10 * Math.sin(t * .05) + 6 * Math.sin(t * .17 + 2) + gustAmp * env * env * (3 - 2 * env);
  };
  // 그림 조각(스프라이트)을 한 번 그려 두고 크기만 바꿔 찍는다. k = 조각 한 변 / 보이는 반지름
  const sprite = (px, k, draw) => { const o = document.createElement('canvas'); o.width = o.height = px; draw(o.getContext('2d'), px, px / 2); o.k = k; return o; };
  const halo = (x, dark, k = 1) => { if (dark) return; x.shadowColor = `rgba(52,78,118,${.42 * k})`; x.shadowBlur = 4 * k; }; // 낮: 흰 바탕에서도 보이게
  const flake = (dark, soft) => sprite(48, 48 / 14, (x, S, m) => {
    halo(x, dark || soft, 1.4);
    const gr = x.createRadialGradient(m, m, 0, m, m, 14);
    if (soft) { gr.addColorStop(0, 'rgba(255,255,255,.55)'); gr.addColorStop(1, 'rgba(255,255,255,0)'); }
    else if (dark) { gr.addColorStop(0, 'rgba(255,255,255,1)'); gr.addColorStop(.35, 'rgba(236,242,255,.85)'); gr.addColorStop(1, 'rgba(210,225,255,0)'); }
    else { gr.addColorStop(0, '#fff'); gr.addColorStop(.55, 'rgba(255,255,255,.95)'); gr.addColorStop(1, 'rgba(255,255,255,0)'); }
    x.fillStyle = gr; x.beginPath(); x.arc(m, m, 14, 0, TAU); x.fill();
  });
  const petal = (dark, base, tip) => sprite(56, 2, (x, S, m) => { // 끝이 살짝 갈라진 벚꽃잎
    halo(x, dark);
    const L = S * .4, w = S * .3;
    x.translate(m, m); x.beginPath(); x.moveTo(0, L);
    x.bezierCurveTo(-w * 1.1, L * .3, -w, -L * .7, -w * .3, -L); x.lineTo(0, -L * .74); x.lineTo(w * .3, -L);
    x.bezierCurveTo(w, -L * .7, w * 1.1, L * .3, 0, L); x.closePath();
    const gr = x.createLinearGradient(0, L, 0, -L); gr.addColorStop(0, base); gr.addColorStop(1, tip);
    x.fillStyle = gr; x.fill();
  });
  const leaf = (dark, kind2, c0, c1) => sprite(72, 2, (x, S, m) => {
    halo(x, dark);
    x.beginPath();
    if (kind2 === 'maple') { // 다섯 갈래 단풍잎: 위·양옆·아래 양쪽으로 뻗고, 가장자리는 톱니
      const R = S * .44;
      for (let i = 0; i <= 160; i++) {
        const f = (i / 160) * TAU - Math.PI;
        const r = R * (.36 + .64 * Math.abs(Math.cos(f * 2.5)) ** 2.2) * (1 - .26 * (f / Math.PI) ** 2) * (1 + .07 * Math.abs(Math.sin(f * 17)));
        x.lineTo(m + Math.sin(f) * r, m * 1.02 - Math.cos(f) * r);
      }
    } else { // 부채꼴 은행잎: 가운데가 살짝 갈라지고 가장자리는 잔물결
      const bx = m, by = S * .84, R = S * .6;
      x.moveTo(bx, by);
      for (let i = 0; i <= 80; i++) {
        const f = -.92 + (i / 80) * 1.84, r = R * (1 - .2 * Math.exp(-((f / .1) ** 2))) * (1 + .025 * Math.sin(f * 40));
        x.lineTo(bx + Math.sin(f) * r, by - Math.cos(f) * r);
      }
    }
    x.closePath();
    const gr = x.createLinearGradient(0, S, S * .3, 0); gr.addColorStop(0, c0); gr.addColorStop(1, c1);
    x.fillStyle = gr; x.fill();
    x.shadowColor = 'transparent'; x.strokeStyle = 'rgba(110,40,10,.35)'; x.lineWidth = 1.4; x.lineCap = 'round';
    x.beginPath(); // 잎자루와 잎맥
    if (kind2 === 'maple') {
      x.moveTo(m, m * 1.02 + S * .12); x.lineTo(m + 2, S * .97);
      for (const f of [0, 1.26, -1.26, 2.51, -2.51]) { x.moveTo(m, m * 1.02); x.lineTo(m + Math.sin(f) * S * .3, m * 1.02 - Math.cos(f) * S * .3); }
    } else { x.moveTo(m, S * .84); x.lineTo(m - 1, S * .99); }
    x.stroke();
  });
  const seed = (dark) => sprite(56, 2, (x, S, m) => { // 민들레 홀씨: 위에 가는 털이 퍼지고 가는 대 끝에 씨앗
    halo(x, dark);
    const cx = m, cy = S * .34, R = S * .26;
    x.strokeStyle = 'rgba(255,255,255,.95)'; x.lineWidth = 1.1; x.lineCap = 'round';
    x.beginPath();
    for (let i = 0; i < 22; i++) { const a = -Math.PI * (.08 + .84 * i / 21), r = R * (.8 + .2 * Math.sin(i * 2.3)); x.moveTo(cx, cy); x.lineTo(cx + Math.cos(a) * r * 1.15, cy + Math.sin(a) * r); }
    x.moveTo(cx, cy); x.lineTo(cx, S * .8); x.stroke();
    x.fillStyle = '#fff'; x.beginPath(); x.arc(cx, cy, 1.6, 0, TAU); x.fill();
    x.fillStyle = '#9b7b55'; x.beginPath(); x.ellipse(cx, S * .84, 1.8, 4, 0, 0, TAU); x.fill();
  });
  const glow = () => sprite(48, 48 / 5, (x, S, m) => { // 반딧불이: 노랑 초록빛이 둘레로 번진다
    const gr = x.createRadialGradient(m, m, 0, m, m, m);
    gr.addColorStop(0, 'rgba(250,255,200,1)'); gr.addColorStop(.12, 'rgba(225,255,120,.9)'); gr.addColorStop(.35, 'rgba(180,240,80,.28)'); gr.addColorStop(1, 'rgba(160,230,60,0)');
    x.fillStyle = gr; x.fillRect(0, 0, S, S);
  });
  const build = (dark) => { // 계절·낮밤에 맞는 조각
    if (season === 'winter') spr = { flake: flake(dark), soft: flake(dark, true) };
    else if (season === 'spring') spr = { petal: [['#f6a9bd', '#ffe6ee'], ['#f2b8c8', '#fff1f5'], ['#ee9fb5', '#ffdbe6']].map(([a, b]) => petal(dark, a, b)) };
    else if (season === 'autumn') spr = { leaf: [['maple', '#c9361f', '#ef6a3a'], ['maple', '#e2741f', '#f7a945'], ['ginkgo', '#e8b420', '#f8db62'], ['maple', '#a65326', '#d98b45']].map(([k2, a, b]) => leaf(dark, k2, a, b)) };
    else spr = dark ? { glow: glow() } : { seed: seed(dark) };
  };
  const count = (perArea, cap, min) => Math.max(min, Math.min(cap, Math.round(W * H / perArea * (kind === 'land' ? 1 : .6))));
  const land = () => H - hill * rand(.08, .92); // 언덕 어딘가에 내려앉을 높이
  const spawn = (p, first) => { // 맨 위(처음엔 화면 아무 데나)에서 다시 시작
    p.x = rand(-.1, 1.1) * W; p.y = first ? rand(-.05, 1) * (p.ground || H) : -rand(10, 60); p.fade = 0; p.ground = land();
    if (first && p.y > p.ground) p.y = rand(0, p.ground);
    return p;
  };
  const make = () => {
    const n = mode === 'winter' ? count(8000, 170, 36) : mode === 'spring' ? count(18000, 70, 16) : mode === 'autumn' ? count(32000, 36, 10)
      : mode === 'summer-n' ? count(40000, 30, 10) : count(70000, 14, 5);
    parts = Array.from({ length: n }, () => {
      const z = Math.random() ** 1.6; // 0 = 멀리, 1 = 가까이 (먼 것이 더 많다)
      const p = { z, ph: rand(0, TAU), f: rand(.5, 1.4), amp: rand(.4, 1), rot: rand(0, TAU), spin: rand(-1, 1), flip: rand(0, TAU), flipV: rand(1.5, 3.5), v: Math.floor(Math.random() * 4) };
      if (mode === 'winter') {
        p.soft = z > .93 && Math.random() < .5; // 아주 가까이 스치는 흐릿한 큰 송이
        p.r = p.soft ? rand(6, 9) : 1 + z * 3.6 + Math.random() * .6; p.vy = 16 + z * 52 + rand(0, 10); p.a = p.soft ? .5 : .45 + z * .5; p.amp *= 6 + z * 14;
      } else if (mode === 'spring') { p.r = 5 + z * 6; p.vy = 18 + z * 26; p.a = .7 + z * .3; p.amp *= 14 + z * 26; }
      else if (mode === 'autumn') { p.r = 7 + z * 8; p.vy = 26 + z * 34; p.a = .75 + z * .25; p.amp *= 18 + z * 34; p.spin *= 2.4; }
      else if (mode === 'summer-n') { // 반딧불이: 언덕 위 낮은 하늘
        p.r = 1.8 + z * 1.6; p.blink = rand(2.6, 5.5); p.on = rand(.9, 1.7); p.off = rand(0, 6); p.top = H * (kind === 'land' ? .45 : .3); p.bot = H - hill * .25;
        p.x = rand(0, W); p.y = rand(p.top, p.bot); return p;
      } else { p.r = 9 + z * 8; p.vy = rand(-4, 6); p.vx = rand(8, 22); p.a = .75 + z * .25; p.x = rand(0, W); p.y = rand(.08, .7) * H; return p; }
      return spawn(p, true);
    });
    parts.sort((p, q) => p.z - q.z); // 먼 것부터 그려 가까운 것이 위에
  };
  const size = () => {
    const w0 = W, h0 = H;
    dpr = Math.min(devicePixelRatio || 1, 2); W = innerWidth; H = innerHeight;
    hill = s.querySelector('.hills')?.getBoundingClientRect().height || H * .1;
    c.width = Math.round(W * dpr); c.height = Math.round(H * dpr);
    if (w0 && h0) for (const p of parts) { p.x *= W / w0; p.y *= H / h0; p.ground = land(); if (p.top != null) { p.top *= H / h0; p.bot = H - hill * .25; } }
  };
  const put = (o, p, x, y, a, sx = 1, rot = 0) => { // 조각을 반지름 p.r 크기로 찍는다
    const d = p.r * o.k;
    g.globalAlpha = a;
    if (!rot && sx === 1) { g.drawImage(o, x - d / 2, y - d / 2, d, d); return; }
    g.setTransform(dpr * sx * Math.cos(rot), dpr * sx * Math.sin(rot), -dpr * Math.sin(rot), dpr * Math.cos(rot), x * dpr, y * dpr);
    g.drawImage(o, -d / 2, -d / 2, d, d);
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
  };
  const frame = (now) => {
    raf = requestAnimationFrame(frame);
    if (now - last < 15) return; // 화면이 120Hz 여도 초당 60장까지만
    last = now;
    const t = now / 1000, dt = Math.min(.05, t - (prev || t)); prev = t;
    const dark = night(), m = season === 'summer' ? (dark ? 'summer-n' : 'summer-d') : season;
    if (m !== mode) { mode = m; make(); } // 여름은 낮↔밤에 홀씨 ↔ 반딧불이
    if (dark !== spr.dark) { build(dark); spr.dark = dark; } // 다른 계절은 내리던 자리 그대로 색만
    const w = wind(t, now), dim = dark && mode !== 'winter' ? .55 : dark ? .85 : 1;
    g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
    if (mode === 'summer-n') {
      g.globalCompositeOperation = 'lighter';
      for (const p of parts) {
        p.x += (Math.sin(t * p.f * .7 + p.ph) * 16 + w * .04) * dt; p.y += Math.sin(t * p.f * .45 + p.flip) * 9 * dt;
        if (p.y < p.top) p.y += (p.top - p.y) * dt; if (p.y > p.bot) p.y -= (p.y - p.bot) * dt;
        if (p.x < -20) p.x += W + 40; else if (p.x > W + 20) p.x -= W + 40;
        const u = ((t + p.off) % p.blink) / p.on, b = u < 1 ? Math.sin(Math.PI * u) ** 2 : 0;
        if (b > .02) put(spr.glow, p, p.x, p.y, b * (.6 + p.z * .4), 1);
      }
      g.globalCompositeOperation = 'source-over'; g.globalAlpha = 1;
      return;
    }
    for (const p of parts) {
      let a = p.a * dim, sx = 1, rot = 0, o;
      if (mode === 'summer-d') { // 홀씨: 바람 따라 옆으로 흘러가며 위아래로 둥실
        p.x += (w * .9 + p.vx) * (.5 + p.z * .5) * dt; p.y += (Math.sin(t * p.f + p.ph) * 10 + p.vy) * dt;
        if (p.x > W + 30 || p.x < -30 || p.y < -20 || p.y > H * .9) { p.x = w + p.vx > 0 ? -20 : W + 20; p.y = rand(.08, .7) * H; }
        put(spr.seed, p, p.x, p.y, a, 1, Math.sin(t * .8 + p.ph) * .3);
        continue;
      }
      // 눈·꽃잎·잎: 흔들림(사인의 속도) + 바람(가까울수록 세게) + 떨어지는 빠르기
      const sway = Math.cos(t * p.f + p.ph) * p.amp * p.f;
      let vy = p.vy;
      if (mode !== 'winter') {
        p.flip += p.flipV * dt; p.rot += p.spin * dt;
        sx = Math.cos(p.flip); rot = p.rot;
        vy *= 1.35 - .7 * Math.abs(sx); // 옆으로 서면 빨리, 펼쳐지면 천천히
      }
      const k = 1 - p.fade;
      p.x += (sway + w * (.35 + p.z * .9)) * dt * k; p.y += vy * dt * k;
      if (p.y >= p.ground) p.fade += dt / (mode === 'winter' ? .9 : 1.4); // 언덕에 내려앉으며 사라진다
      if (p.fade >= 1) { spawn(p); continue; }
      if (p.x < -40) p.x += W + 80; else if (p.x > W + 40) p.x -= W + 80;
      a *= k;
      if (mode === 'winter') o = p.soft ? spr.soft : spr.flake;
      else if (mode === 'spring') o = spr.petal[p.v % 3];
      else o = spr.leaf[p.v];
      put(o, p, p.x, p.y, a, sx, rot);
    }
    g.globalAlpha = 1;
  };
  s.sfx = () => { // 처음과 창 크기가 바뀔 때
    cancelAnimationFrame(raf); raf = 0;
    size();
    g.setTransform(1, 0, 0, 1, 0, 0); g.clearRect(0, 0, c.width, c.height);
    if (still() || chat()) return;
    prev = 0; raf = requestAnimationFrame(frame);
  };
  // 움직임 줄이기 설정을 바꾸면 바로 따른다
  matchMedia('(prefers-reduced-motion: reduce)').addEventListener?.('change', () => s.sfx());
  // 페이지가 그려진 뒤(채팅 화면인지 알 수 있을 때) 시작한다
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => s.sfx()); else requestAnimationFrame(() => s.sfx());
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
  if (body !== undefined) early.clear(); // 무언가 바꿨으면 미리 받아 둔 응답은 낡았을 수 있다
  const pre = body === undefined && early.get(path);
  if (pre) early.delete(path); // 미리 받은 응답은 한 번만 쓴다 (본문은 한 번만 읽을 수 있다)
  const r = await (pre || fetch(path, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }));
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(data.error || '오류가 났어요.'), { status: r.status });
  return data;
}

// 로고 LD♡ (favicon·앱 아이콘과 같은 모양: Pretendard Black 의 L·D 윤곽 + 하트). 글자는 currentColor, 하트는 --rose
const LOGO_MARK = '<svg class="mark" viewBox="98 -1606 3098 1606" aria-hidden="true"><path fill="currentColor" d="M98 -1448H478V-308H1068V0H98ZM1172 0V-1448H1718Q1940 -1448 2103 -1361Q2266 -1274 2354 -1111Q2442 -948 2442 -724Q2442 -500 2354 -337Q2267 -174 2104 -87Q1942 0 1722 0ZM1708 -324Q1825 -324 1902 -362Q1978 -399 2018 -486Q2058 -574 2058 -724Q2058 -874 2018 -962Q1977 -1050 1898 -1087Q1820 -1124 1698 -1124H1552V-324Z"/><path fill="none" stroke="var(--rose)" stroke-width="8" stroke-linejoin="round" transform="translate(2440 -1675) scale(12.5)" d="M32 52C14 40 8 31 8 22.5 8 15.6 13.4 10 20.2 10 25.2 10 29.6 13 32 17.4 34.4 13 38.8 10 43.8 10 50.6 10 56 15.6 56 22.5 56 31 50 40 32 52Z"/></svg>';
function logoMark() { const t = document.createElement('template'); t.innerHTML = LOGO_MARK; return t.content.firstChild; } // 고정된 문자열만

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
const ROLE = { user: '일반', counselor: '상담사', interviewer: '면접관', admin: '관리자' };
// 상담사 지원서 상태 (면접관·관리자·지원자 화면 공통)
const APP_STATUS = { pending: '서류 심사중', interview: '면접', approved: '승인됨', rejected: '거절됨' };
const VERDICT = { pass: '합격 추천', hold: '보류', fail: '불합격 추천' };
// 면접 평가: 면접관·관리자가 저마다 100점 만점으로 매기고, 평균 점수로 보여준다
const avgText = (a) => (a.eval_count ? `평균 ${a.score_avg}점` : '평가 전');
// list 를 주면 그 평가들만 (평균 줄 없이) 보여준다
function evalSummary(a, meId, list) {
  const head = !list;
  list ||= a.evaluations || [];
  if (!list.length) return null;
  return el('div', { class: 'itv-eval' },
    head ? el('div', { class: 'eval-avg' }, el('b', {}, `평균 ${a.score_avg}점`), el('span', { class: 'muted' }, ` / 100 · ${list.length}명 평가`)) : null,
    el('ul', { class: 'eval-list' }, list.map((e) => el('li', {},
      el('div', { class: 'eval-head' }, el('b', {}, `${e.score}점`), el('span', { class: 'tag ' + e.verdict }, VERDICT[e.verdict]),
        el('span', { class: 'muted' }, `${e.judge_name} · ${ROLE[e.judge_role] || ''}${e.judge_id === meId ? ' (나)' : ''}`)),
      e.comment ? el('p', { class: 'pre' }, e.comment) : null,
      el('div', { class: 'muted' }, fmt(e.updated_at))))));
}
// 평가 창의 점수 칸: 막대와 숫자 칸을 맞춰 움직인다 (숫자를 넣기 전엔 막대를 흐리게)
function bindScore(form) {
  const n = form.elements.score, r = form.elements.scoreR;
  const sync = () => { r.classList.toggle('unset', n.value === ''); if (n.value !== '') r.value = Math.max(0, Math.min(100, Number(n.value))); };
  r.oninput = () => { n.value = r.value; sync(); };
  n.oninput = sync;
  return (v) => { n.value = v ?? ''; r.value = v ?? 50; sync(); };
}
// 평가 창 값 → 서버로 보낼 값 (검사 실패면 오류 글)
function readEval(form) {
  const f = form.elements, raw = f.score.value.trim(), score = Number(raw);
  if (raw === '' || !Number.isInteger(score) || score < 0 || score > 100) return { error: '점수를 0~100점 사이 정수로 매겨주세요.' };
  if (!f.verdict.value) return { error: '추천을 골라주세요.' };
  return { score, verdict: f.verdict.value, comment: f.comment.value };
}
// 지원서: 자기소개와 필수 면접 질문의 답 (면접관·관리자 화면 공통)
const appBody = (a) => el('div', { class: 'app-body' }, el('p', { class: 'pre' }, a.intro),
  (a.answers || []).map((x, i) => el('div', { class: 'app-qa' }, el('b', {}, `${i + 1}. ${x.q}`), el('p', { class: 'pre' }, x.a))));
const statusTag = (s) => el('span', { class: 'tag ' + s }, STATUS[s]);
const appTag = (s) => el('span', { class: 'tag ' + ({ pending: 'waiting', interview: 'active' }[s] || s) }, APP_STATUS[s]);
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
const isStaffRole = (u) => u.role === 'counselor' || u.role === 'interviewer' || u.role === 'admin'; // 면접관도 상담사 일을 한다
const isJudgeRole = (u) => u.role === 'interviewer' || u.role === 'admin'; // 상담사 지원자 면접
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
  '/interviews': '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0"/><path d="m16 11 2 2 4-4"/>',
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
    if (isJudgeRole(user)) nav.append(link('/interviews', '면접'));
    if (user.role === 'admin') nav.append(link('/admin', '관리자'));
    nav.append(link('/guide', '이용방법'));
  } else {
    nav.append(link('/guide', '이용방법'), link('/about', '소개'), link('/login', '로그인'));
  }
  return el('header', { class: 'top' }, el('div', { class: 'top-in' },
    // 앱은 '내 상담'에서 열리므로(manifest start_url) 로고도 그리로
    el('a', { class: 'logo', href: app && user ? '/my' : '/', 'aria-label': 'Love Design 처음으로' }, logoMark(), el('small', {}, el('b', {}, 'L'), 'ove ', el('b', {}, 'D'), 'esign')),
    nav, themeButton(), user ? noteBell(user) : null, user ? meMenu(user) : null,
    user ? el('a', { class: 'cta', href: '/new' }, '새 상담') : el('a', { class: 'cta', href: '/signup' }, '회원가입')));
}

// 로그인 상태를 기다리는 동안의 상단바: 로고는 그대로, 메뉴·버튼 자리는 뼈대
function topbarSkeleton() {
  const pill = (w) => el('i', { class: 'sk sk-pill', style: `width:${w}px` });
  return el('header', { class: 'top sk-top', 'aria-busy': 'true' }, el('div', { class: 'top-in' },
    el('a', { class: 'logo', href: '/', 'aria-label': 'Love Design 처음으로' }, logoMark(), el('small', {}, el('b', {}, 'L'), 'ove ', el('b', {}, 'D'), 'esign')),
    el('nav', { class: 'nav', 'aria-hidden': 'true' }, pill(56), pill(48), pill(44)),
    themeButton(), el('i', { class: 'sk sk-pill sk-cta', 'aria-hidden': 'true' })));
}

// 상단바를 그리고 로그인 정보를 돌려준다. need: true(로그인 필요) 또는 역할 배열
// 직전 화면에서 본 로그인 상태가 있으면 상단바를 먼저 그리고, 응답이 다르면 바꾼다
async function boot(need) {
  if (!document.querySelector('.sky-scene')) document.body.prepend(skyScene('page'));
  const known = cachedMe();
  // 로그인 상태를 아직 모르면(이 탭의 첫 화면) 같은 높이의 뼈대 상단바를 먼저 두어, 응답이 와도 본문이 밀려 내려가지 않게 한다
  const bar = document.body.insertBefore(known === undefined ? topbarSkeleton() : topbar(known), document.body.firstChild);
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
  let me;
  try { me = await api('/api/me'); }
  catch (x) { if (known === undefined) bar.replaceWith(topbar(null)); throw x; } // 뼈대만 남지 않게
  const { user } = me;
  rememberMe(user);
  if (known === undefined || !sameMe(user, known)) {
    const real = topbar(user);
    if (known === undefined) real.classList.add('top-reveal'); // 뼈대에서 바뀔 땐 메뉴가 스르르 나타난다
    bar.replaceWith(real);
  }
  if (need && !user) { location.href = '/login?next=' + encodeURIComponent(location.pathname + location.search); throw new Error('login'); }
  if (Array.isArray(need) && !need.includes(user.role)) { document.querySelector('main').replaceChildren(el('p', {}, '권한이 없어요.')); throw new Error('role'); }
  return me; // { user, categories, social }
}

// ── X·디스코드 로그인 ──
const X_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/></svg>';
const DISCORD_ICON = '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true"><path d="M20.317 4.37a19.791 19.791 0 0 0-4.885-1.515.074.074 0 0 0-.079.037c-.21.375-.444.864-.608 1.25a18.27 18.27 0 0 0-5.487 0 12.64 12.64 0 0 0-.617-1.25.077.077 0 0 0-.079-.037A19.736 19.736 0 0 0 3.677 4.37a.07.07 0 0 0-.032.027C.533 9.046-.32 13.58.099 18.057a.082.082 0 0 0 .031.057 19.9 19.9 0 0 0 5.993 3.03.078.078 0 0 0 .084-.028c.462-.63.874-1.295 1.226-1.994a.076.076 0 0 0-.041-.106 13.107 13.107 0 0 1-1.872-.892.077.077 0 0 1-.008-.128c.126-.094.252-.192.372-.292a.074.074 0 0 1 .077-.01c3.928 1.793 8.18 1.793 12.062 0a.074.074 0 0 1 .078.01c.12.098.246.198.373.292a.077.077 0 0 1-.006.127 12.299 12.299 0 0 1-1.873.892.077.077 0 0 0-.041.107c.36.698.772 1.362 1.225 1.993a.076.076 0 0 0 .084.028 19.839 19.839 0 0 0 6.002-3.03.077.077 0 0 0 .032-.054c.5-5.177-.838-9.674-3.549-13.66a.061.061 0 0 0-.031-.03zM8.02 15.33c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.956-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.956 2.418-2.157 2.418zm7.975 0c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.955-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.946 2.418-2.157 2.418z"/></svg>';
// 서버의 SOCIAL 과 같은 순서·이름 (조사는 '로' — X로, 디스코드로)
const SOCIAL = {
  x: { name: 'X', icon: X_ICON, cls: 'btn-x' },
  discord: { name: '디스코드', icon: DISCORD_ICON, cls: 'btn-discord' },
};
const SOCIAL_ERR = {
  off: (n) => `${n} 로그인이 아직 준비되지 않았어요.`,
  denied: (n) => `${n} 로그인을 취소했어요.`,
  expired: () => '시간이 지났거나 잘못된 요청이에요. 다시 시도해주세요.',
  fail: (n) => `${n}와 연결하지 못했어요. 잠시 후 다시 시도해주세요.`,
  banned: () => '이용이 정지된 계정이에요.',
  taken: (n) => `이 ${n} 계정은 이미 다른 회원에게 연결돼 있어요. 그 계정으로 ${n} 로그인해주세요.`,
  already: (n) => `이미 다른 ${n} 계정이 연결돼 있어요. 연결을 해제한 뒤 다시 시도해주세요.`,
};
// 로그인 서비스에서 돌아온 결과(?xerr= / ?x=linked, ?discorderr= / ?discord=linked)를 읽고 주소창에서 지운다
function socialResult() {
  const sp = new URLSearchParams(location.search);
  let r = { provider: '', error: '', ok: '' };
  for (const [p, { name }] of Object.entries(SOCIAL)) {
    if (sp.has(p + 'err')) r = { provider: p, error: (SOCIAL_ERR[sp.get(p + 'err')] || SOCIAL_ERR.fail)(name), ok: '' };
    else if (sp.has(p)) r = { provider: p, error: '', ok: sp.get(p) };
    else continue;
    sp.delete(p + 'err'); sp.delete(p);
  }
  if (r.provider) history.replaceState(null, '', location.pathname + (String(sp) ? '?' + sp : '') + location.hash);
  return r;
}
// 그 서비스로 시작하는 링크 버튼 (서버가 동의 화면으로 넘긴다)
function socialButton(provider, text, href) {
  const a = el('a', { class: 'btn wide ' + SOCIAL[provider].cls, href });
  a.insertAdjacentHTML('afterbegin', SOCIAL[provider].icon); // 고정된 아이콘 문자열만 넣는다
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
