const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const http = require('node:http');
const express = require('express');
const session = require('express-session');
const compression = require('compression');
const MySQLStore = require('express-mysql-session')(session);
const bcrypt = require('bcryptjs');
const { Server } = require('socket.io');
const webauthn = require('@simplewebauthn/server');
const { pool, init, url } = require('./db');
const mail = require('./mail');
const inbox = require('./inbox');
const xauth = require('./xauth');
const discordauth = require('./discordauth');
const push = require('./push');

const CATEGORIES = ['연애', '인간관계', '진로', '학업', '가족', '직장', '건강', '기타'];
const MAX_MSG = 2000;
const MAX_NOTE = 5000;
const MAX_REVIEW = 1000;
// 약관·개인정보처리방침 시행일 — 문서를 바꾸면 함께 올려서 회원이 어느 판에 동의했는지 남긴다
const TERMS_VER = '2026-12-07'; // 개인정보처리방침: 알림·기기 알림(웹 푸시), 상담사 면접 추가
const MAX_AVATAR = 512 * 1024; // 브라우저에서 줄여 보내므로 보통 수십 KB

const app = express();
app.set('trust proxy', 1);
// 응답 압축 (gzip/deflate): HTML·JS·CSS·JSON 이 몇 분의 1 로 줄어 첫 화면이 빨리 뜬다. 이미지 등 이미 압축된 형식과 1KB 미만은 그대로
app.use(compression());
// 메일 답장·작성은 본문이 길 수 있어서 따로 넉넉하게 받는다
const jsonSmall = express.json({ limit: '20kb' });
const jsonMail = express.json({ limit: '200kb' });
app.use((req, res, next) => (req.path.startsWith('/api/admin/mail') ? jsonMail : jsonSmall)(req, res, next));

const u = new URL(url);
const store = new MySQLStore({
  host: u.hostname, port: Number(u.port || 3306),
  user: decodeURIComponent(u.username), password: decodeURIComponent(u.password),
  database: u.pathname.slice(1),
});
const SESSION_SECRET = process.env.SESSION_SECRET || 'dev-secret-change-me';
const sessionMw = session({
  secret: SESSION_SECRET,
  store, resave: false, saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: 'lax', secure: 'auto', maxAge: 1000 * 60 * 60 * 24 * 30 },
});
app.use(sessionMw);

const q = async (sql, params) => (await pool.query(sql, params))[0];
// 프로필 사진 주소에 내용 해시를 붙여 바뀔 때마다 주소가 달라진다 → 오래 캐시해도 된다
const avatarUrl = (id, hash) => (hash ? `/api/users/${id}/avatar?v=${hash}` : null);
const pub = (x) => x && {
  id: x.id, nickname: x.nickname, role: x.role, is_anonymous: !!x.is_anonymous, email: x.email, avatar: avatarUrl(x.id, x.avatar),
};

async function getUser(id) {
  if (!id) return null;
  const [user] = await q('SELECT * FROM users WHERE id = ?', [id]);
  return user && !user.banned ? user : null;
}

// 세션의 버전이 회원의 session_ver 와 다르면 (비밀번호 변경·다른 기기 로그아웃) 무효
const sessionOk = (user, sess) => !!user && (sess?.ver ?? 0) === user.session_ver;
async function sessionUser(sess) {
  const user = await getUser(sess?.userId);
  return sessionOk(user, sess) ? user : null;
}

// 매 요청마다 DB에서 다시 읽는다 → 역할 변경·정지가 즉시 반영된다
app.use(async (req, res, next) => {
  try { req.user = await sessionUser(req.session); next(); } catch (e) { next(e); }
});

const wrap = (fn) => (req, res, next) => fn(req, res, next).catch(next);
const auth = (...roles) => (req, res, next) => {
  if (!req.user) return res.status(401).json({ error: '로그인이 필요해요.' });
  if (roles.length && !roles.includes(req.user.role)) return res.status(403).json({ error: '권한이 없어요.' });
  next();
};
// 면접관은 상담사 일(상담 수락·기록)도 하고, 상담사 지원자의 면접도 본다
const ROLES = ['user', 'counselor', 'interviewer', 'admin'];
const STAFF = ['counselor', 'interviewer', 'admin'];
const isStaff = (user) => STAFF.includes(user.role);

async function access(user, id) {
  const [c] = await q('SELECT * FROM consultations WHERE id = ?', [id]);
  if (!c) return null;
  const ok = user.role === 'admin' || c.client_id === user.id || c.counselor_id === user.id
    || (c.status === 'waiting' && isStaff(user));
  return ok ? c : null;
}

// 익명 상담: 회원이 익명으로 요청하면 내담자 본인 말고는 (담당 상담사·관리자도) 내담자가 누군지 모른다
// 닉네임·프로필 사진·회원 번호·역할을 가려서, 같은 회원의 다른 상담과 이어 볼 수도 없게 한다
// 관리자가 그 상담에서 내담자를 정지하면 그때 처벌 기록(sanctions)에 회원이 함께 남아 누군지 알 수 있다
const ANON_NAME = '익명';
const hidesClient = (c, viewer) => !!c.anonymous && c.client_id !== viewer.id;
const maskCase = (c, viewer) => (hidesClient(c, viewer) ? { ...c, client_id: null, client_name: ANON_NAME } : c);
const maskMsg = (m, c) => (m.sender_id === c.client_id ? { ...m, sender_id: 0, nickname: ANON_NAME, role: 'user', avatar: null } : m);

function login(req, user) {
  return new Promise((resolve, reject) =>
    req.session.regenerate((err) => {
      if (err) return reject(err);
      req.session.userId = user.id;
      req.session.ver = user.session_ver;
      req.session.save((e) => (e ? reject(e) : resolve()));
    }));
}

// ponytail: 메모리 카운터 — 인스턴스 1개 한정. 여러 대로 늘리면 Redis 등으로.
const fails = new Map();
function tooMany(key) {
  const f = fails.get(key);
  if (f && Date.now() - f.t > 15 * 60 * 1000) { fails.delete(key); return false; }
  return f && f.n >= 10;
}
function fail(key) {
  const f = fails.get(key) || { n: 0, t: Date.now() };
  f.n++; fails.set(key, f);
}

app.get('/healthz', (req, res) => res.type('text').send('ok\n'));

app.get('/api/me', (req, res) => res.json({ user: pub(req.user), categories: CATEGORIES, social: socialOn() }));

app.post('/api/anon', wrap(async (req, res) => {
  if (req.user) return res.json({ user: pub(req.user) });
  const nick = '익명#' + String(Math.floor(1000 + Math.random() * 9000));
  const r = await q('INSERT INTO users (nickname, is_anonymous) VALUES (?, 1)', [nick]);
  const user = await getUser(r.insertId);
  await login(req, user);
  res.json({ user: pub(user) });
}));

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const normEmail = (v) => String(v || '').trim().toLowerCase();
const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');

// 회원가입 이메일 인증번호 발송 (6자리, 10분 유효, 재발송 1분 간격, 입력 5회까지)
// 가입 여부는 응답으로 알려 주지 않는다: 이미 가입된 이메일이면 인증번호 대신 '이미 가입돼 있어요' 안내 메일을 보낸다
app.post('/api/email/code', wrap(async (req, res) => {
  const email = normEmail(req.body.email);
  if (!EMAIL_RE.test(email) || email.length > 190) return res.status(400).json({ error: '이메일 형식을 확인해주세요.' });
  if (!mail.enabled) return res.status(503).json({ error: `지금은 인증 메일을 보낼 수 없어요. ${mail.contact} 로 문의해주세요.` });
  const key = 'mail:' + req.ip;
  if (tooMany(key)) return res.status(429).json({ error: '요청이 너무 많아요. 잠시 후 다시 해주세요.' });
  fail(key);
  const [dup] = await q('SELECT id FROM users WHERE email = ?', [email]);
  await issueCode(res, email, dup ? () => mail.alreadyJoined() : (code) => mail.verifyCode(code, 'signup'));
}));

// 인증번호를 만들어 저장하고 message(code) 메일을 보낸다 (재발송 1분 간격). message 가 없으면 보내지 않는다.
// 가입 여부를 숨기려고, 인증번호를 보내지 않을 때도 아무도 모르는 번호를 저장한다
// → 틀린 번호·만료·1분 쿨다운 응답이 가입된 이메일과 똑같고, 그 번호는 누구도 맞힐 수 없다.
// 가입용·비밀번호 찾기·변경용이 같은 표를 쓰지만, 진짜 번호는 그 주소의 메일함에만 가므로 섞여도 안전하다.
// wait=false: 메일 발송을 기다리지 않고 답한다 (보내는 경우와 안 보내는 경우의 응답 시간을 맞춘다)
async function issueCode(res, email, message, { wait = true } = {}) {
  const [prev] = await q('SELECT sent_at > NOW() - INTERVAL 60 SECOND AS recent FROM email_codes WHERE email = ?', [email]);
  if (prev?.recent) return res.status(429).json({ error: '인증번호는 1분에 한 번만 보낼 수 있어요.' });
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  await q('REPLACE INTO email_codes (email, code_hash, expires_at) VALUES (?, ?, NOW() + INTERVAL 10 MINUTE)', [email, sha(code)]);
  if (!message) return res.json({ ok: true });
  const sending = mail.send({ to: email, ...message(code) });
  if (!wait) {
    sending.catch((e) => console.error('mail send failed', e));
    return res.json({ ok: true });
  }
  try {
    await sending;
  } catch (e) {
    console.error('mail send failed', e);
    await q('DELETE FROM email_codes WHERE email = ?', [email]);
    return res.status(502).json({ error: '메일을 보내지 못했어요. 주소를 확인하고 다시 시도해주세요.' });
  }
  res.json({ ok: true });
}

// 이메일 인증번호 확인 → 틀리면 오류 문구, 맞으면 null
async function checkCode(email, code) {
  if (!/^\d{6}$/.test(code)) return '이메일로 받은 6자리 인증번호를 입력해주세요.';
  // 시도 횟수를 먼저 원자적으로 올린다 → 동시 요청으로 5회 제한을 넘길 수 없다
  const r0 = await q('UPDATE email_codes SET attempts = attempts + 1 WHERE email = ? AND attempts < 5 AND expires_at > NOW()', [email]);
  if (!r0.affectedRows) return '인증번호가 만료됐어요. 다시 받아주세요.';
  const [ec] = await q('SELECT code_hash FROM email_codes WHERE email = ?', [email]);
  if (!ec || !crypto.timingSafeEqual(Buffer.from(sha(code)), Buffer.from(ec.code_hash))) return '인증번호가 맞지 않아요.';
  return null;
}

app.post('/api/signup', wrap(async (req, res) => {
  const email = normEmail(req.body.email);
  const password = String(req.body.password || '');
  const nickname = String(req.body.nickname || '').trim();
  const code = String(req.body.code || '').trim();
  if (!EMAIL_RE.test(email) || email.length > 190) return res.status(400).json({ error: '이메일 형식을 확인해주세요.' });
  if (password.length < 8 || password.length > 72) return res.status(400).json({ error: '비밀번호는 8~72자로 해주세요.' });
  if (nickname.length < 1 || nickname.length > 20) return res.status(400).json({ error: '닉네임은 1~20자로 해주세요.' });
  if (req.body.agree !== true) return res.status(400).json({ error: '필수 약관에 모두 동의해주세요.' });
  const bad = await checkCode(email, code);
  if (bad) return res.status(400).json({ error: bad });
  try {
    const r = await q('INSERT INTO users (email, password_hash, nickname, terms_ver, agreed_at) VALUES (?, ?, ?, ?, NOW())',
      [email, await bcrypt.hash(password, 10), nickname, TERMS_VER]);
    await q('DELETE FROM email_codes WHERE email = ?', [email]);
    const user = await getUser(r.insertId);
    await login(req, user);
    res.json({ user: pub(user) });
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: '이미 가입된 이메일이에요.' });
    throw e;
  }
}));

// 없는 이메일도 bcrypt 비교를 한 번 해서, 응답 시간으로 가입 여부가 드러나지 않게 한다
const DUMMY_HASH = bcrypt.hashSync(crypto.randomBytes(16).toString('hex'), 10);

app.post('/api/login', wrap(async (req, res) => {
  const key = req.ip;
  if (tooMany(key)) return res.status(429).json({ error: '시도가 너무 많아요. 잠시 후 다시 해주세요.' });
  const email = String(req.body.email || '').trim().toLowerCase();
  const [user] = await q('SELECT * FROM users WHERE email = ?', [email]);
  if (!(await bcrypt.compare(String(req.body.password || ''), user?.password_hash || DUMMY_HASH)) || !user) {
    fail(key);
    return res.status(401).json({ error: '이메일 또는 비밀번호가 맞지 않아요.' });
  }
  if (user.banned) return res.status(403).json({ error: '이용이 정지된 계정이에요.' });
  fails.delete(key);
  await login(req, user);
  res.json({ user: pub(user) });
}));

// ── 비밀번호 찾기 (로그아웃 상태): 가입한 이메일로 받은 인증번호로 새 비밀번호를 정하고 바로 로그인 ──
// 가입 여부는 알려 주지 않는다: 가입된(정지되지 않은) 이메일에만 인증번호를 보내고, 응답은 늘 같다
app.post('/api/password/reset/code', wrap(async (req, res) => {
  const email = normEmail(req.body.email);
  if (!EMAIL_RE.test(email) || email.length > 190) return res.status(400).json({ error: '이메일 형식을 확인해주세요.' });
  if (!mail.enabled) return res.status(503).json({ error: `지금은 인증 메일을 보낼 수 없어요. ${mail.contact} 로 문의해주세요.` });
  const key = 'reset:' + req.ip;
  if (tooMany(key)) return res.status(429).json({ error: '요청이 너무 많아요. 잠시 후 다시 해주세요.' });
  fail(key);
  const [user] = await q('SELECT banned FROM users WHERE email = ?', [email]);
  await issueCode(res, email, user && !user.banned ? (code) => mail.verifyCode(code, 'reset') : null, { wait: false });
}));

app.post('/api/password/reset', wrap(async (req, res) => {
  const email = normEmail(req.body.email);
  const password = String(req.body.password || '');
  if (password.length < 8 || password.length > 72) return res.status(400).json({ error: '새 비밀번호는 8~72자로 해주세요.' });
  // 인증번호부터 확인한다 → 맞히려면 그 메일함이 있어야 하므로, 그 전에는 가입 여부가 드러나지 않는다
  const bad = await checkCode(email, String(req.body.code || '').trim());
  if (bad) return res.status(400).json({ error: bad });
  await q('DELETE FROM email_codes WHERE email = ?', [email]);
  const [row] = await q('SELECT id, banned FROM users WHERE email = ?', [email]);
  if (!row || row.banned) return res.status(400).json({ error: '인증번호가 맞지 않아요.' });
  // 비밀번호가 새어 나갔을 수 있으니 다른 기기의 로그인은 모두 끊는다
  await q('UPDATE users SET password_hash = ?, session_ver = session_ver + 1 WHERE id = ?', [await bcrypt.hash(password, 10), row.id]);
  const user = await getUser(row.id);
  await login(req, user);
  res.json({ user: pub(user) });
}));

app.post('/api/logout', (req, res) => req.session.destroy(() => res.json({ ok: true })));

// ── X·디스코드 로그인·가입·계정 연결 ──
// /api/auth/:provider → 그 서비스의 동의 화면 → /api/auth/:provider/callback
//   이미 연결된 계정이면 그 회원으로 로그인, 처음 보는 계정이면 /signup?via=:provider 에서 약관 동의·닉네임을 받아 가입
//   ?link=1 (로그인한 회원) 이면 지금 계정에 연결한다. 회원당 서비스마다 계정 하나.
// 결과는 ?{provider}err=코드 (예: xerr, discorderr) 또는 ?{provider}=linked 로 돌려보낸다
const SOCIAL = {
  x: { mod: xauth, name: 'X', redirect: 'X_REDIRECT_URI' },
  discord: { mod: discordauth, name: '디스코드', redirect: 'DISCORD_REDIRECT_URI' },
};
const PROVIDERS = Object.keys(SOCIAL);
const socialOn = () => Object.fromEntries(PROVIDERS.map((p) => [p, SOCIAL[p].mod.enabled]));
const OAUTH_TTL = 10 * 60 * 1000;
const oauthRedirect = (req, p) => process.env[SOCIAL[p].redirect] || `${req.protocol}://${req.get('host')}/api/auth/${p}/callback`;
const safeNext = (v) => (typeof v === 'string' && /^\/(?![/\\])/.test(v) ? v : '/my');
// 회원에게 연결된 계정들 { x: { username, created_at } | null, discord: … }
async function socialAccounts(userId) {
  const rows = await q('SELECT provider, username, created_at FROM social_accounts WHERE user_id = ?', [userId]);
  return Object.fromEntries(PROVIDERS.map((p) => {
    const r = rows.find((x) => x.provider === p);
    return [p, r ? { username: r.username, created_at: r.created_at } : null];
  }));
}
const socialPending = (req, p) => { const s = req.session.socialSignup; return s && s.provider === p && s.exp > Date.now() ? s : null; };
const sameStr = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const saveSession = (req) => new Promise((ok, no) => req.session.save((e) => (e ? no(e) : ok())));
const provider = (req, res, next) => (SOCIAL[req.params.provider] ? next() : res.status(404).json({ error: '없는 로그인 방법이에요.' }));

app.get('/api/auth/:provider', provider, wrap(async (req, res) => {
  const p = req.params.provider, { mod } = SOCIAL[p];
  const link = req.query.link === '1';
  if (!mod.enabled) return res.redirect((link ? '/account' : '/login') + `?${p}err=off`);
  if (link && (!req.user || req.user.is_anonymous)) return res.redirect('/login?next=%2Faccount');
  const s = mod.start(oauthRedirect(req, p));
  req.session.oauth = { provider: p, state: s.state, verifier: s.verifier, link: link ? req.user.id : 0, next: safeNext(req.query.next), exp: Date.now() + OAUTH_TTL };
  await saveSession(req);
  res.redirect(s.url);
}));

app.get('/api/auth/:provider/callback', provider, wrap(async (req, res) => {
  const p = req.params.provider, { mod } = SOCIAL[p];
  const st = req.session.oauth;
  // state 는 한 번만 쓴다: 지운 것을 먼저 저장해 둔다 (응답이 끝날 때의 자동 저장을 기다리면 그 사이에 재사용될 수 있다)
  if (st) { delete req.session.oauth; await saveSession(req); }
  const back = st?.link ? '/account' : '/login';
  const oops = (code, path = back) => res.redirect(`${path}?${p}err=${code}`);
  if (!st || st.provider !== p || st.exp < Date.now() || !sameStr(req.query.state, st.state)) return oops('expired');
  if (req.query.error || typeof req.query.code !== 'string') return oops('denied'); // 사용자가 동의 화면에서 취소
  let prof;
  try { prof = await mod.profile(req.query.code, st.verifier, oauthRedirect(req, p)); } catch (e) {
    console.warn(`${p} login failed`, e.message);
    return oops('fail');
  }
  const [linked] = await q('SELECT user_id FROM social_accounts WHERE provider = ? AND subject = ?', [p, prof.id]);

  if (st.link) {
    if (!req.user || req.user.id !== st.link) return oops('expired', '/login');
    if (linked) return linked.user_id === req.user.id ? res.redirect(`/account?${p}=linked`) : oops('taken');
    try {
      await q('INSERT INTO social_accounts (provider, subject, user_id, username) VALUES (?, ?, ?, ?)', [p, prof.id, req.user.id, prof.username]);
    } catch (e) {
      if (e.code === 'ER_DUP_ENTRY') return oops((await socialAccounts(req.user.id))[p] ? 'already' : 'taken');
      throw e;
    }
    return res.redirect(`/account?${p}=linked`);
  }

  if (linked) {
    const user = await getUser(linked.user_id);
    if (!user) return oops('banned');
    await q('UPDATE social_accounts SET username = ? WHERE provider = ? AND subject = ?', [prof.username, p, prof.id]); // 아이디는 바뀔 수 있다
    await login(req, user);
    return res.redirect(st.next);
  }
  // 처음 보는 계정: 가입 화면에서 약관 동의·닉네임을 받는다 (표시 이름은 닉네임 기본값으로만 쓰고 저장하지 않음)
  req.session.socialSignup = { provider: p, id: prof.id, username: prof.username, name: prof.name, next: st.next, exp: Date.now() + OAUTH_TTL };
  await saveSession(req);
  res.redirect(`/signup?via=${p}`);
}));

app.get('/api/signup/:provider', provider, (req, res) => {
  const s = socialPending(req, req.params.provider);
  res.json({ pending: s ? { username: s.username, name: s.name } : null });
});

app.post('/api/signup/:provider', provider, wrap(async (req, res) => {
  const p = req.params.provider, { name } = SOCIAL[p];
  const s = socialPending(req, p);
  if (!s) return res.status(400).json({ error: `시간이 지났어요. ${name}로 가입하기를 다시 눌러주세요.` });
  const nickname = String(req.body.nickname || '').trim();
  if (nickname.length < 1 || nickname.length > 20) return res.status(400).json({ error: '닉네임은 1~20자로 해주세요.' });
  if (req.body.agree !== true) return res.status(400).json({ error: '필수 약관에 모두 동의해주세요.' });
  const conn = await pool.getConnection();
  let id;
  try {
    await conn.beginTransaction();
    const [r] = await conn.query('INSERT INTO users (nickname, terms_ver, agreed_at) VALUES (?, ?, NOW())', [nickname, TERMS_VER]);
    id = r.insertId;
    await conn.query('INSERT INTO social_accounts (provider, subject, user_id, username) VALUES (?, ?, ?, ?)', [p, s.id, id, s.username]);
    await conn.commit();
  } catch (e) {
    await conn.rollback();
    if (e.code === 'ER_DUP_ENTRY') {
      delete req.session.socialSignup;
      return res.status(409).json({ error: `이미 가입된 ${name} 계정이에요. ${name}로 로그인해주세요.` });
    }
    throw e;
  } finally { conn.release(); }
  const user = await getUser(id);
  await login(req, user); // 세션을 새로 만들면서 socialSignup 도 사라진다
  res.json({ user: pub(user), next: s.next });
}));

// 로그인할 방법이 하나도 남지 않게 되는 변경은 막는다 (이메일+비밀번호 / X / 디스코드 / 패스키)
async function loginMethods(user) {
  const [[pk], social] = await Promise.all([q('SELECT COUNT(*) AS n FROM passkeys WHERE user_id = ?', [user.id]), socialAccounts(user.id)]);
  return { password: !!(user.email && user.password_hash), social, socials: Object.values(social).filter(Boolean).length, passkeys: Number(pk.n) };
}

app.post('/api/account/:provider/unlink', provider, auth(), wrap(async (req, res) => {
  const p = req.params.provider, { name } = SOCIAL[p];
  const m = await loginMethods(req.user);
  if (!m.social[p]) return res.status(404).json({ error: `연결된 ${name} 계정이 없어요.` });
  if (!m.password && !m.passkeys && m.socials <= 1)
    return res.status(400).json({ error: `${name} 말고는 로그인할 방법이 없어서 연결을 해제할 수 없어요. 먼저 이메일 로그인이나 패스키를 추가해주세요.` });
  await q('DELETE FROM social_accounts WHERE provider = ? AND user_id = ?', [p, req.user.id]);
  res.json({ ok: true });
}));

// X·디스코드로 가입한 회원이 이메일 로그인(이메일 인증 + 비밀번호)을 추가한다
app.post('/api/account/email', auth(), wrap(async (req, res) => {
  if (req.user.is_anonymous) return res.status(403).json({ error: '회원만 이메일을 등록할 수 있어요.' });
  if (req.user.email) return res.status(400).json({ error: '이미 이메일이 등록돼 있어요.' });
  const email = normEmail(req.body.email);
  const password = String(req.body.password || '');
  if (!EMAIL_RE.test(email) || email.length > 190) return res.status(400).json({ error: '이메일 형식을 확인해주세요.' });
  if (password.length < 8 || password.length > 72) return res.status(400).json({ error: '비밀번호는 8~72자로 해주세요.' });
  const bad = await checkCode(email, String(req.body.code || '').trim());
  if (bad) return res.status(400).json({ error: bad });
  try {
    const r = await q('UPDATE users SET email = ?, password_hash = ? WHERE id = ? AND email IS NULL',
      [email, await bcrypt.hash(password, 10), req.user.id]);
    if (!r.affectedRows) return res.status(400).json({ error: '이미 이메일이 등록돼 있어요.' });
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: '이미 가입된 이메일이에요.' });
    throw e;
  }
  await q('DELETE FROM email_codes WHERE email = ?', [email]);
  res.json({ user: pub({ ...req.user, email }) });
}));

// ── 내 정보 ──
app.get('/api/account', auth(), wrap(async (req, res) => {
  const social = req.user.is_anonymous ? Object.fromEntries(PROVIDERS.map((p) => [p, null])) : await socialAccounts(req.user.id);
  res.json({ user: { ...pub(req.user), created_at: req.user.created_at, has_password: !!req.user.password_hash, ...social }, social: socialOn() });
}));

app.post('/api/account/nickname', auth(), wrap(async (req, res) => {
  if (req.user.is_anonymous) return res.status(403).json({ error: '회원만 닉네임을 바꿀 수 있어요.' });
  const nickname = String(req.body.nickname || '').trim();
  if (nickname.length < 1 || nickname.length > 20) return res.status(400).json({ error: '닉네임은 1~20자로 해주세요.' });
  await q('UPDATE users SET nickname = ? WHERE id = ?', [nickname, req.user.id]);
  res.json({ user: pub({ ...req.user, nickname }) });
}));

// ── 프로필 사진 ──
// 형식은 파일 앞부분(매직 바이트)으로만 판단한다. 보낸 Content-Type 은 믿지 않는다.
function imageType(buf) {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.length > 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

app.post('/api/account/avatar', auth(), express.raw({ type: () => true, limit: MAX_AVATAR }), wrap(async (req, res) => {
  if (req.user.is_anonymous) return res.status(403).json({ error: '회원만 프로필 사진을 정할 수 있어요.' });
  const data = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  const mime = imageType(data);
  if (!mime) return res.status(400).json({ error: 'JPG·PNG·WEBP 사진만 올릴 수 있어요.' });
  const hash = sha(data).slice(0, 16);
  await q(`INSERT INTO avatars (user_id, mime, data) VALUES (?, ?, ?)
    ON DUPLICATE KEY UPDATE mime = VALUES(mime), data = VALUES(data), updated_at = NOW()`, [req.user.id, mime, data]);
  await q('UPDATE users SET avatar = ? WHERE id = ?', [hash, req.user.id]);
  res.json({ user: pub({ ...req.user, avatar: hash }) });
}));

app.post('/api/account/avatar/delete', auth(), wrap(async (req, res) => {
  await q('DELETE FROM avatars WHERE user_id = ?', [req.user.id]);
  await q('UPDATE users SET avatar = NULL WHERE id = ?', [req.user.id]);
  res.json({ user: pub({ ...req.user, avatar: null }) });
}));

// 상담 서비스라 사진도 아무에게나 보이지 않는다: 본인·관리자, 그리고 상담에서 마주치는 상대만
async function canSeeAvatar(viewer, ownerId) {
  if (viewer.id === ownerId || viewer.role === 'admin') return true;
  // 익명으로 요청한 상담에선 상담사에게 내담자 사진을 보여주지 않는다
  const [row] = await q(`SELECT 1 FROM consultations WHERE (anonymous = 0 AND client_id = ? AND counselor_id = ?)
    OR (counselor_id = ? AND client_id = ?) OR (anonymous = 0 AND client_id = ? AND status = 'waiting' AND ?) LIMIT 1`,
  [ownerId, viewer.id, ownerId, viewer.id, ownerId, isStaff(viewer) ? 1 : 0]);
  if (row) return true;
  // 상담사 면접에서 마주치는 지원자·맡은 면접관끼리, 그리고 면접실을 볼 수 있는 면접관에게 지원자
  const [itv] = await q(`SELECT 1 FROM interviews i JOIN counselor_applications a ON a.id = i.application_id
    WHERE (a.user_id = ? AND i.interviewer_id = ?) OR (a.user_id = ? AND i.interviewer_id = ?) OR (a.user_id = ? AND ?) LIMIT 1`,
  [ownerId, viewer.id, viewer.id, ownerId, ownerId, viewer.role === 'interviewer' ? 1 : 0]);
  return !!itv;
}

app.get('/api/users/:id/avatar', auth(), wrap(async (req, res) => {
  const id = Number(req.params.id);
  const [a] = Number.isInteger(id) && await canSeeAvatar(req.user, id)
    ? await q('SELECT mime, data FROM avatars WHERE user_id = ?', [id]) : [];
  if (!a) return res.status(404).json({ error: '사진이 없어요.' });
  res.set({
    'Content-Type': a.mime,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cache-Control': req.query.v ? 'private, max-age=31536000, immutable' : 'private, no-cache',
  });
  res.send(a.data);
}));

// 다른 기기의 세션은 session_ver 를 올려 끊고, 지금 세션만 새 버전으로 다시 로그인
async function bumpSessions(req) {
  await q('UPDATE users SET session_ver = session_ver + 1 WHERE id = ?', [req.user.id]);
  await login(req, await getUser(req.user.id));
}

// 비밀번호 변경: 현재 비밀번호를 모르면 가입한 이메일로 받은 인증번호나 등록한 패스키로 본인 확인
app.post('/api/account/password/code', auth(), wrap(async (req, res) => {
  if (req.user.is_anonymous || !req.user.email) return res.status(403).json({ error: '이메일로 가입한 회원만 쓸 수 있어요.' });
  if (!mail.enabled) return res.status(503).json({ error: `지금은 인증 메일을 보낼 수 없어요. ${mail.contact} 로 문의해주세요.` });
  const key = 'pwmail:' + req.user.id; // 자기 이메일로만 보내므로 회원별로 센다
  if (tooMany(key)) return res.status(429).json({ error: '요청이 너무 많아요. 잠시 후 다시 해주세요.' });
  fail(key);
  await issueCode(res, req.user.email, (code) => mail.verifyCode(code, 'password'));
}));

app.post('/api/account/password', auth(), wrap(async (req, res) => {
  if (req.user.is_anonymous) return res.status(403).json({ error: '회원만 비밀번호를 바꿀 수 있어요.' });
  if (!req.user.email) return res.status(400).json({ error: '먼저 이메일 로그인을 추가해주세요.' });
  const key = 'pw:' + req.user.id;
  if (tooMany(key)) return res.status(429).json({ error: '시도가 너무 많아요. 잠시 후 다시 해주세요.' });
  const password = String(req.body.password || '');
  if (password.length < 8 || password.length > 72) return res.status(400).json({ error: '새 비밀번호는 8~72자로 해주세요.' });
  if (req.body.passkey) {
    const expectedChallenge = takeChallenge(req, 'reauth');
    if (!expectedChallenge) return res.status(400).json({ error: '시간이 지났어요. 다시 시도해주세요.' });
    const pk = await verifyPasskey(req, req.body.passkey, expectedChallenge);
    if (!pk || pk.user_id !== req.user.id) {
      fail(key);
      return res.status(400).json({ error: '이 계정에 등록된 패스키가 아니에요.' });
    }
  } else if (req.body.code !== undefined) {
    const bad = await checkCode(req.user.email, String(req.body.code).trim());
    if (bad) return res.status(400).json({ error: bad });
    await q('DELETE FROM email_codes WHERE email = ?', [req.user.email]);
  } else if (!(await bcrypt.compare(String(req.body.current || ''), req.user.password_hash || ''))) {
    fail(key);
    return res.status(400).json({ error: '현재 비밀번호가 맞지 않아요.' });
  }
  fails.delete(key);
  await q('UPDATE users SET password_hash = ? WHERE id = ?', [await bcrypt.hash(password, 10), req.user.id]);
  await bumpSessions(req);
  res.json({ ok: true });
}));

app.post('/api/account/logout-others', auth(), wrap(async (req, res) => {
  await bumpSessions(req);
  res.json({ ok: true });
}));

// ── 패스키 (WebAuthn) ──
// RP ID·origin 은 요청 호스트에서 정한다 (trust proxy 로 X-Forwarded-* 반영). 고정하려면 env 로.
const rp = (req) => ({
  rpID: process.env.WEBAUTHN_RP_ID || req.hostname,
  origin: process.env.WEBAUTHN_ORIGIN || `${req.protocol}://${req.get('host')}`,
});
// 인증기에 저장되는 사용자 핸들: 회원 id 를 그대로 노출하지 않으면서 회원마다 고정된 값
const userHandle = (id) => crypto.createHmac('sha256', SESSION_SECRET).update('passkey:' + id).digest();
const b64url = (buf) => Buffer.from(buf).toString('base64url');
// 챌린지는 한 번만 쓸 수 있게 꺼내면서 지운다 (5분 유효)
function takeChallenge(req, kind) {
  const c = req.session.webauthn;
  delete req.session.webauthn;
  return c && c.kind === kind && c.exp > Date.now() ? c.challenge : null;
}
const keepChallenge = (req, kind, challenge) => { req.session.webauthn = { kind, challenge, exp: Date.now() + 5 * 60 * 1000 }; };
const member = (req, res, next) => (req.user?.is_anonymous ? res.status(403).json({ error: '회원만 패스키를 쓸 수 있어요.' }) : next());

app.post('/api/passkey/register/options', auth(), member, wrap(async (req, res) => {
  const mine = await q('SELECT id, transports FROM passkeys WHERE user_id = ?', [req.user.id]);
  if (mine.length >= 10) return res.status(400).json({ error: '패스키는 10개까지 등록할 수 있어요.' });
  const options = await webauthn.generateRegistrationOptions({
    rpName: 'Love Design',
    rpID: rp(req).rpID,
    userID: userHandle(req.user.id),
    userName: req.user.email || (await socialAccounts(req.user.id).then((a) => (a.x || a.discord) && '@' + (a.x || a.discord).username)) || req.user.nickname,
    userDisplayName: req.user.nickname,
    attestationType: 'none',
    excludeCredentials: mine.map((p) => ({ id: p.id, transports: p.transports ? p.transports.split(',') : undefined })),
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
  });
  keepChallenge(req, 'register', options.challenge);
  res.json(options);
}));

app.post('/api/passkey/register/verify', auth(), member, wrap(async (req, res) => {
  const expectedChallenge = takeChallenge(req, 'register');
  if (!expectedChallenge) return res.status(400).json({ error: '시간이 지났어요. 다시 시도해주세요.' });
  const { rpID, origin } = rp(req);
  let v;
  try {
    v = await webauthn.verifyRegistrationResponse({
      response: req.body.response, expectedChallenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true,
    });
  } catch (e) {
    console.warn('passkey register verify failed', e.message);
  }
  if (!v?.verified) return res.status(400).json({ error: '패스키를 확인하지 못했어요.' });
  const { credential, passkeyProviderMetadata } = v.registrationInfo;
  const name = String(req.body.name || passkeyProviderMetadata?.name || '패스키').trim().slice(0, 60) || '패스키';
  try {
    await q('INSERT INTO passkeys (id, user_id, public_key, counter, transports, name) VALUES (?, ?, ?, ?, ?, ?)',
      [credential.id, req.user.id, Buffer.from(credential.publicKey), credential.counter, credential.transports?.join(',') || null, name]);
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: '이미 등록된 패스키예요.' });
    throw e;
  }
  res.json({ ok: true });
}));

app.get('/api/passkeys', auth(), member, wrap(async (req, res) => {
  res.json(await q('SELECT id, name, created_at, last_used_at FROM passkeys WHERE user_id = ? ORDER BY created_at', [req.user.id]));
}));

app.post('/api/passkeys/delete', auth(), member, wrap(async (req, res) => {
  const m = await loginMethods(req.user);
  if (!m.password && !m.socials && m.passkeys <= 1)
    return res.status(400).json({ error: '마지막 로그인 방법이라 삭제할 수 없어요. 먼저 X나 디스코드 계정을 연결해주세요.' });
  const r = await q('DELETE FROM passkeys WHERE id = ? AND user_id = ?', [String(req.body.id || ''), req.user.id]);
  if (!r.affectedRows) return res.status(404).json({ error: '없는 패스키예요.' });
  res.json({ ok: true });
}));

// 패스키 서명 확인 → 맞으면 그 패스키 행(카운터·마지막 사용 갱신), 아니면 null
async function verifyPasskey(req, response, expectedChallenge) {
  const [pk] = await q('SELECT * FROM passkeys WHERE id = ?', [String(response?.id || '')]);
  if (!pk) return null;
  if (response.response?.userHandle && response.response.userHandle !== b64url(userHandle(pk.user_id))) return null;
  const { rpID, origin } = rp(req);
  let v;
  try {
    v = await webauthn.verifyAuthenticationResponse({
      response, expectedChallenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true,
      credential: { id: pk.id, publicKey: new Uint8Array(pk.public_key), counter: Number(pk.counter), transports: pk.transports?.split(',') },
    });
  } catch (e) {
    console.warn('passkey verify failed', e.message);
  }
  if (!v?.verified) return null;
  await q('UPDATE passkeys SET counter = ?, last_used_at = NOW() WHERE id = ?', [v.authenticationInfo.newCounter, pk.id]);
  return pk;
}

// 로그인한 회원의 본인 확인용 (비밀번호 변경) → 자기 패스키만 허용
app.post('/api/account/reauth/options', auth(), member, wrap(async (req, res) => {
  const mine = await q('SELECT id, transports FROM passkeys WHERE user_id = ?', [req.user.id]);
  if (!mine.length) return res.status(400).json({ error: '등록한 패스키가 없어요.' });
  const options = await webauthn.generateAuthenticationOptions({
    rpID: rp(req).rpID, userVerification: 'required',
    allowCredentials: mine.map((p) => ({ id: p.id, transports: p.transports ? p.transports.split(',') : undefined })),
  });
  keepChallenge(req, 'reauth', options.challenge);
  res.json(options);
}));

// 아이디 입력 없이 로그인 (discoverable credential) → allowCredentials 를 비워 둔다
app.post('/api/passkey/login/options', wrap(async (req, res) => {
  const options = await webauthn.generateAuthenticationOptions({ rpID: rp(req).rpID, userVerification: 'required' });
  keepChallenge(req, 'login', options.challenge);
  res.json(options);
}));

app.post('/api/passkey/login/verify', wrap(async (req, res) => {
  const key = req.ip;
  if (tooMany(key)) return res.status(429).json({ error: '시도가 너무 많아요. 잠시 후 다시 해주세요.' });
  const expectedChallenge = takeChallenge(req, 'login');
  if (!expectedChallenge) return res.status(400).json({ error: '시간이 지났어요. 다시 시도해주세요.' });
  const pk = await verifyPasskey(req, req.body.response, expectedChallenge);
  if (!pk) {
    fail(key);
    return res.status(401).json({ error: '등록되지 않은 패스키예요. 비밀번호로 로그인한 뒤 내 정보에서 등록해주세요.' });
  }
  const user = await getUser(pk.user_id);
  if (!user) return res.status(403).json({ error: '이용이 정지된 계정이에요.' });
  fails.delete(key);
  await login(req, user);
  res.json({ user: pub(user) });
}));

app.get('/vendor/webauthn.js', (req, res) =>
  res.sendFile(path.join(__dirname, 'node_modules/@simplewebauthn/browser/dist/bundle/index.umd.min.js'), { maxAge: '7d' }));

// ── 알림 (상단바 종) ──
// 남기는 곳: 새 상담 요청(상담사·관리자), 상담사 배정(내담자), 새 메시지(상대방, 그 상담 화면을 열어 두지 않았을 때),
// 상담 종료(상대방), 상담사 지원(관리자·면접관), 지원 결과(지원자), 면접 일정(지원자·맡은 면접관), 면접 평가(관리자). 열린 화면에는 소켓 방 u:회원번호 로 바로 알린다.
const NOTE_LIMIT = 30;
const NOTE_SELECT = `SELECT n.id, n.user_id, n.kind, n.consultation_id, n.actor, n.n, n.read_at, n.updated_at,
    TIMESTAMPDIFF(SECOND, n.updated_at, NOW()) AS age, c.title, c.category, c.client_id, c.counselor_id
  FROM notifications n LEFT JOIN consultations c ON c.id = n.consultation_id`;
function noteText(x) {
  const t = `‘${x.title}’`;
  switch (x.kind) {
    case 'new_case': return `새 상담 요청이 들어왔어요 · ${t} (${x.category})`;
    case 'accepted': return `${x.actor} 상담사가 ${t} 상담을 맡았어요. 지금 대화를 시작해 보세요.`;
    case 'message': return `${x.actor}님이 ${t} 상담에 메시지를 보냈어요${x.n > 1 ? ` (${x.n}개)` : ''}`;
    case 'closed': return `${t} 상담이 종료됐어요.${x.user_id === x.client_id && x.counselor_id ? ' 상담은 어떠셨나요? 후기를 남겨 주세요.' : ''}`;
    case 'app_new': return `${x.actor}님이 상담사로 지원했어요. 지원서를 확인해 주세요.`;
    case 'app_approved': return '상담사 지원이 승인됐어요. 이제 대기 중인 상담을 맡을 수 있어요.';
    case 'app_rejected': return '상담사 지원이 반려됐어요.';
    case 'itv_set': return `상담사 면접 일정이 정해졌어요${x.actor ? ` (면접관 ${x.actor})` : ''}. 내 상담에서 시간을 확인하고 면접실에 들어와 주세요.`;
    case 'itv_assigned': return `${x.actor}님의 상담사 면접을 맡게 됐어요. 면접 일정을 확인해 주세요.`;
    case 'itv_eval': return `${x.actor}님이 면접 평가를 남겼어요. 평균 점수를 보고 지원서를 심사해 주세요.`;
    default: return '새 알림이 있어요.';
  }
}
const NOTE_LINK = { app_new: '/interviews', app_approved: '/counselor', app_rejected: '/my', itv_set: '/my', itv_assigned: '/interviews', itv_eval: '/interviews' };
// 기기 알림(푸시·브라우저 알림) 문구: 잠금화면·화면 공유로 남에게 보일 수 있어서 상담 제목·이름은 넣지 않는다
const NOTE_BRIEF = {
  new_case: '새 상담 요청이 들어왔어요.', accepted: '상담사가 상담을 맡았어요.', message: '새 메시지가 왔어요.', closed: '상담이 종료됐어요.',
  app_new: '새 상담사 지원서가 있어요.', app_approved: '상담사 지원이 승인됐어요.', app_rejected: '상담사 지원 결과가 나왔어요.',
  itv_set: '상담사 면접 일정이 정해졌어요.', itv_assigned: '맡은 상담사 면접이 있어요.', itv_eval: '면접 평가가 올라왔어요.',
};
const noteOut = (x) => ({
  id: x.id, kind: x.kind, text: noteText(x), brief: NOTE_BRIEF[x.kind] || '새 알림이 있어요.',
  link: x.consultation_id ? `/chat?id=${x.consultation_id}` : (NOTE_LINK[x.kind] || '/my'),
  n: x.n, read: !!x.read_at, at: x.updated_at, age: Number(x.age) || 0,
});

// 알림을 남기고 그 회원의 열린 화면에 바로 보낸다. 알림이 실패해도 원래 동작(수락·전송 등)은 막지 않는다
// 새 메시지는 읽지 않은 알림이 있으면 새로 만들지 않고 개수(n)만 올린다
async function notify(userIds, kind, { cid = null, actor = null } = {}) {
  for (const uid of new Set(userIds.filter(Boolean))) {
    try {
      let id;
      if (kind === 'message') {
        const r = await q("UPDATE notifications SET n = n + 1, actor = ?, updated_at = NOW() WHERE user_id = ? AND kind = 'message' AND consultation_id = ? AND read_at IS NULL",
          [actor, uid, cid]);
        if (r.affectedRows) [{ id }] = await q("SELECT id FROM notifications WHERE user_id = ? AND kind = 'message' AND consultation_id = ? AND read_at IS NULL", [uid, cid]);
      }
      if (!id) id = (await q('INSERT INTO notifications (user_id, kind, consultation_id, actor) VALUES (?, ?, ?, ?)', [uid, kind, cid, actor])).insertId;
      const [row] = await q(`${NOTE_SELECT} WHERE n.id = ?`, [id]);
      if (!row) continue;
      const out = noteOut(row);
      io.to('u:' + uid).emit('notify', out);
      // 이 회원이 지금 사이트를 보고 있지 않을 때만 기기로 푸시 (보고 있으면 종 알림으로 충분)
      if (push.enabled && !(await looking(uid))) pushTo(uid, out); // 푸시 서비스 응답은 기다리지 않는다
    } catch (e) { console.error('notify failed', e); }
  }
}
// 화면이 보이는(다른 탭·창을 내려 두지 않은) 페이지: 클라이언트가 소켓으로 'visible' 을 알려 준다
const looking = async (uid) => (await io.in('u:' + uid).fetchSockets()).some((s) => s.data.visible);
function pushTo(uid, item) {
  (async () => {
    const subs = await q(`SELECT s.* FROM push_subscriptions s JOIN users u ON u.id = s.user_id
      WHERE s.user_id = ? AND u.banned = 0 AND s.session_ver = u.session_ver`, [uid]);
    await Promise.all(subs.map(async (s) => {
      try {
        await push.send({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
          { title: 'Love Design', body: item.brief, link: item.link, tag: 'ld-' + item.id });
      } catch (e) {
        // 404·410: 사용자가 브라우저에서 알림을 끄거나 구독이 만료됨 → 지운다
        if (e.statusCode === 404 || e.statusCode === 410) await q('DELETE FROM push_subscriptions WHERE endpoint_hash = ?', [s.endpoint_hash]);
        else console.warn('push failed', e.statusCode || '', e.body || e.message);
      }
    }));
  })().catch((e) => console.error('push failed', e));
}
// 읽음 처리 → 그 회원의 다른 탭·기기의 종 숫자도 바로 맞춘다
async function readNotes(uid, where, params) {
  const r = await q(`UPDATE notifications SET read_at = NOW() WHERE user_id = ? AND read_at IS NULL AND ${where}`, [uid, ...params]);
  if (r.affectedRows) io.to('u:' + uid).emit('notify', null);
}
// 누가 맡았거나 닫힌 상담의 '새 상담 요청' 알림은 더 할 일이 없으니 모두에게서 지운다
async function clearCaseNotes(cid) {
  const rows = await q("SELECT DISTINCT user_id FROM notifications WHERE kind = 'new_case' AND consultation_id = ?", [cid]);
  if (!rows.length) return;
  await q("DELETE FROM notifications WHERE kind = 'new_case' AND consultation_id = ?", [cid]);
  io.to(rows.map((x) => 'u:' + x.user_id)).emit('notify', null);
}
const staffIds = async (roles) => (await q('SELECT id FROM users WHERE role IN (?) AND banned = 0', [roles])).map((x) => x.id);
// 그 회원이 지금 이 상담 화면을 보고 있으면 (채팅으로 바로 보이니) 알림을 남기지 않는다
// 채팅 탭을 열어 뒀어도 다른 탭·앱을 보고 있으면 알린다 (돌아오면 채팅 화면이 그 상담 알림을 읽음으로)
const watching = async (cid, uid) => (await io.in(rooms(cid)).fetchSockets()).some((s) => s.data.me?.id === uid && s.data.visible);
const sweepNotes = async () => {
  try {
    await q('DELETE FROM notifications WHERE read_at < NOW() - INTERVAL 30 DAY OR updated_at < NOW() - INTERVAL 90 DAY');
    // 비밀번호 변경·다른 기기 로그아웃으로 끊긴 기기의 구독 (그 기기에서 다시 로그인하면 새로 등록된다)
    await q('DELETE s FROM push_subscriptions s JOIN users u ON u.id = s.user_id WHERE s.session_ver <> u.session_ver');
  } catch (e) { console.error('notification sweep failed', e); }
};

app.get('/api/notifications', auth(), wrap(async (req, res) => {
  const rows = await q(`${NOTE_SELECT} WHERE n.user_id = ? ORDER BY n.updated_at DESC, n.id DESC LIMIT ${NOTE_LIMIT}`, [req.user.id]);
  const [{ unread }] = await q('SELECT COUNT(*) AS unread FROM notifications WHERE user_id = ? AND read_at IS NULL', [req.user.id]);
  res.json({ items: rows.map(noteOut), unread: Number(unread), push: push.publicKey });
}));

// { id } 하나, { consultation } 그 상담 것 전부, { all: true } 전부 읽음
app.post('/api/notifications/read', auth(), wrap(async (req, res) => {
  if (req.body.all === true) await readNotes(req.user.id, '1', []);
  else if (req.body.consultation !== undefined) {
    const cid = Number(req.body.consultation);
    if (!Number.isInteger(cid)) return res.status(400).json({ error: '잘못된 상담이에요.' });
    await readNotes(req.user.id, 'consultation_id = ?', [cid]);
  } else {
    const id = Number(req.body.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: '잘못된 알림이에요.' });
    await readNotes(req.user.id, 'id = ?', [id]);
  }
  res.json({ ok: true });
}));

// ── 웹 푸시 구독 (이 기기로 알림 받기) ──
// 같은 브라우저 구독은 1줄 — 다른 회원이 그 브라우저로 로그인해 켜면 그 회원 것으로 바뀐다
app.post('/api/push/subscribe', auth(), wrap(async (req, res) => {
  if (!push.enabled) return res.status(503).json({ error: '지금은 기기 알림을 쓸 수 없어요.' });
  const { endpoint, keys } = req.body || {};
  if (!push.okEndpoint(endpoint) || !push.okKeys(keys)) return res.status(400).json({ error: '이 브라우저의 알림 정보를 확인하지 못했어요.' });
  await q(`INSERT INTO push_subscriptions (endpoint_hash, user_id, endpoint, p256dh, auth, session_ver) VALUES (?, ?, ?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE user_id = VALUES(user_id), endpoint = VALUES(endpoint), p256dh = VALUES(p256dh), auth = VALUES(auth),
      session_ver = VALUES(session_ver), updated_at = NOW()`,
  [sha(endpoint), req.user.id, endpoint, keys.p256dh, keys.auth, req.session.ver ?? 0]);
  // 회원 1명당 기기 10개까지 (오래 안 쓴 것부터 정리)
  await q(`DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint_hash NOT IN (
    SELECT endpoint_hash FROM (SELECT endpoint_hash FROM push_subscriptions WHERE user_id = ? ORDER BY updated_at DESC LIMIT 10) keep)`, [req.user.id, req.user.id]);
  res.json({ ok: true });
}));

app.post('/api/push/unsubscribe', auth(), wrap(async (req, res) => {
  await q('DELETE FROM push_subscriptions WHERE endpoint_hash = ? AND user_id = ?', [sha(String(req.body.endpoint || '')), req.user.id]);
  res.json({ ok: true });
}));

// ── 상담 ──
app.post('/api/consultations', auth(), wrap(async (req, res) => {
  const category = CATEGORIES.includes(req.body.category) ? req.body.category : '기타';
  const title = String(req.body.title || '').trim();
  const body = String(req.body.body || '').trim();
  if (!title || title.length > 120) return res.status(400).json({ error: '제목은 1~120자로 해주세요.' });
  if (!body || body.length > MAX_MSG) return res.status(400).json({ error: `고민 내용은 1~${MAX_MSG}자로 해주세요.` });
  // 가입 없이 쓰는 익명 이용자는 원래 익명#번호 라서 따로 숨길 게 없다
  const anonymous = !req.user.is_anonymous && (req.body.anonymous === true || req.body.anonymous === 'on') ? 1 : 0;
  const r = await q('INSERT INTO consultations (client_id, category, title, anonymous) VALUES (?, ?, ?, ?)', [req.user.id, category, title, anonymous]);
  await q('INSERT INTO messages (consultation_id, sender_id, body) VALUES (?, ?, ?)', [r.insertId, req.user.id, body]);
  io.to('counselors').emit('queue');
  await notify((await staffIds(STAFF)).filter((x) => x !== req.user.id), 'new_case', { cid: r.insertId });
  res.json({ id: r.insertId });
}));

const withAvatar = (m) => ({ ...m, avatar: avatarUrl(m.sender_id, m.avatar) });

const LIST = `SELECT c.*, cl.nickname AS client_name, co.nickname AS counselor_name, r.rating
  FROM consultations c JOIN users cl ON cl.id = c.client_id LEFT JOIN users co ON co.id = c.counselor_id
  LEFT JOIN reviews r ON r.consultation_id = c.id`;

app.get('/api/consultations/mine', auth(), wrap(async (req, res) => {
  res.json((await q(`${LIST} WHERE c.client_id = ? OR c.counselor_id = ? ORDER BY c.id DESC`, [req.user.id, req.user.id]))
    .map((c) => maskCase(c, req.user)));
}));

app.get('/api/consultations/waiting', auth(...STAFF), wrap(async (req, res) => {
  res.json((await q(`${LIST} WHERE c.status = 'waiting' ORDER BY c.id`)).map((c) => maskCase(c, req.user)));
}));

app.get('/api/consultations/:id', auth(), wrap(async (req, res) => {
  const c = await access(req.user, req.params.id);
  if (!c) return res.status(403).json({ error: '볼 수 없는 상담이에요.' });
  const [info] = await q(`${LIST} WHERE c.id = ?`, [c.id]);
  const messages = (await q(
    `SELECT m.id, m.sender_id, m.body, m.created_at, u.nickname, u.role, u.avatar
     FROM messages m JOIN users u ON u.id = m.sender_id WHERE m.consultation_id = ? ORDER BY m.id`, [c.id]))
    .map((m) => (hidesClient(c, req.user) ? maskMsg(m, c) : withAvatar(m)));
  await readNotes(req.user.id, 'consultation_id = ?', [c.id]); // 상담을 열어 봤으니 그 상담 알림은 읽음
  // 상담 기록: 담당 상담사·관리자만 / 후기: 내담자·담당 상담사·관리자
  const staffView = req.user.role === 'admin' || (c.counselor_id === req.user.id && isStaff(req.user));
  const [note] = staffView ? await q(`SELECT n.body, n.updated_at, u.nickname AS author
    FROM counselor_notes n LEFT JOIN users u ON u.id = n.author_id WHERE n.consultation_id = ?`, [c.id]) : [];
  const [review] = staffView || c.client_id === req.user.id
    ? await q('SELECT rating, body, created_at, updated_at FROM reviews WHERE consultation_id = ?', [c.id]) : [];
  res.json({
    consultation: maskCase(info, req.user), messages, me: req.user.id,
    note: note || null, review: review || null, can_note: staffView && !!c.counselor_id,
  });
}));

// ── 상담 기록 (상담사 작성, 내담자에겐 보이지 않음) ──
app.post('/api/consultations/:id/note', auth(...STAFF), wrap(async (req, res) => {
  const [c] = await q('SELECT * FROM consultations WHERE id = ?', [req.params.id]);
  if (!c || !c.counselor_id || (c.counselor_id !== req.user.id && req.user.role !== 'admin'))
    return res.status(403).json({ error: '담당 상담사만 기록을 남길 수 있어요.' });
  const body = String(req.body.body ?? '').trim();
  if (body.length > MAX_NOTE) return res.status(400).json({ error: `상담 기록은 ${MAX_NOTE}자까지 쓸 수 있어요.` });
  if (!body) {
    await q('DELETE FROM counselor_notes WHERE consultation_id = ?', [c.id]);
    return res.json({ note: null });
  }
  await q(`INSERT INTO counselor_notes (consultation_id, author_id, body) VALUES (?, ?, ?)
    ON DUPLICATE KEY UPDATE author_id = VALUES(author_id), body = VALUES(body), updated_at = NOW()`, [c.id, req.user.id, body]);
  const [note] = await q('SELECT body, updated_at FROM counselor_notes WHERE consultation_id = ?', [c.id]);
  res.json({ note: { ...note, author: req.user.nickname } });
}));

// ── 상담 후기 (내담자, 종료된 상담에 1개 — 다시 쓰면 수정) ──
app.post('/api/consultations/:id/review', auth(), wrap(async (req, res) => {
  const [c] = await q('SELECT * FROM consultations WHERE id = ?', [req.params.id]);
  if (!c || c.client_id !== req.user.id) return res.status(403).json({ error: '내 상담에만 후기를 남길 수 있어요.' });
  if (c.status !== 'closed' || !c.counselor_id) return res.status(400).json({ error: '상담사와의 상담이 끝난 뒤에 후기를 남길 수 있어요.' });
  const rating = Number(req.body.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) return res.status(400).json({ error: '별점을 1~5점 중에서 골라주세요.' });
  const body = String(req.body.body || '').trim();
  if (body.length > MAX_REVIEW) return res.status(400).json({ error: `후기는 ${MAX_REVIEW}자까지 쓸 수 있어요.` });
  await q(`INSERT INTO reviews (consultation_id, client_id, rating, body) VALUES (?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE rating = VALUES(rating), body = VALUES(body), updated_at = NOW()`, [c.id, req.user.id, rating, body || null]);
  const [review] = await q('SELECT rating, body, created_at, updated_at FROM reviews WHERE consultation_id = ?', [c.id]);
  res.json({ review });
}));

// ── 상담 기록 모아보기: 상담사는 내가 맡은 상담, 관리자는 전체 ──
app.get('/api/records', auth(...STAFF), wrap(async (req, res) => {
  const scope = ['c.counselor_id IS NOT NULL'], sp = [];
  if (req.user.role !== 'admin') { scope.push('c.counselor_id = ?'); sp.push(req.user.id); }
  const where = [...scope], params = [...sp];
  if (req.user.role === 'admin' && req.query.counselor) { where.push('c.counselor_id = ?'); params.push(Number(req.query.counselor) || 0); }
  if (['active', 'closed'].includes(req.query.status)) { where.push('c.status = ?'); params.push(req.query.status); }
  const kw = String(req.query.q || '').trim().slice(0, 50);
  if (kw) {
    const like = '%' + kw.replace(/[\\%_]/g, '\\$&') + '%';
    // 익명 상담은 내담자 닉네임으로 찾을 수 없다 (찾아지면 누군지 드러난다)
    where.push('(c.title LIKE ? OR (c.anonymous = 0 AND cl.nickname LIKE ?) OR co.nickname LIKE ? OR n.body LIKE ? OR r.body LIKE ?)');
    params.push(like, like, like, like, like);
  }
  const rows = await q(`SELECT c.id, c.title, c.category, c.anonymous, c.status, c.created_at, c.closed_at, c.client_id, c.counselor_id,
      cl.nickname AS client_name, co.nickname AS counselor_name,
      (SELECT COUNT(*) FROM messages m WHERE m.consultation_id = c.id) AS msg_count,
      n.body AS note, n.updated_at AS note_at, nu.nickname AS note_author,
      r.rating, r.body AS review, r.updated_at AS review_at
    FROM consultations c JOIN users cl ON cl.id = c.client_id LEFT JOIN users co ON co.id = c.counselor_id
    LEFT JOIN counselor_notes n ON n.consultation_id = c.id LEFT JOIN users nu ON nu.id = n.author_id
    LEFT JOIN reviews r ON r.consultation_id = c.id
    WHERE ${where.join(' AND ')} ORDER BY c.id DESC LIMIT 300`, params);
  const counselors = await q(`SELECT co.id, co.nickname, COUNT(*) AS total,
      SUM(c.status = 'active') AS active, SUM(c.status = 'closed') AS closed,
      COUNT(r.rating) AS reviews, ROUND(AVG(r.rating), 1) AS avg_rating
    FROM consultations c JOIN users co ON co.id = c.counselor_id LEFT JOIN reviews r ON r.consultation_id = c.id
    WHERE ${scope.join(' AND ')} GROUP BY co.id, co.nickname ORDER BY total DESC`, sp);
  res.json({ rows: rows.map((x) => maskCase(x, req.user)), counselors: counselors.map((x) => ({ ...x, active: Number(x.active), closed: Number(x.closed),
    avg_rating: x.avg_rating == null ? null : Number(x.avg_rating) })) });
}));

app.post('/api/consultations/:id/accept', auth(...STAFF), wrap(async (req, res) => {
  const r = await q("UPDATE consultations SET status = 'active', counselor_id = ? WHERE id = ? AND status = 'waiting' AND client_id <> ?",
    [req.user.id, req.params.id, req.user.id]);
  if (!r.affectedRows) return res.status(409).json({ error: '이미 다른 상담사가 맡았거나 수락할 수 없는 상담이에요.' });
  io.to('counselors').emit('queue');
  io.to(rooms(req.params.id)).emit('status', { status: 'active', counselor: req.user.nickname });
  const [c] = await q('SELECT id, client_id FROM consultations WHERE id = ?', [req.params.id]);
  await clearCaseNotes(c.id);
  await notify([c.client_id], 'accepted', { cid: c.id, actor: req.user.nickname });
  res.json({ ok: true });
}));

app.post('/api/consultations/:id/close', auth(), wrap(async (req, res) => {
  const c = await access(req.user, req.params.id);
  if (!c || (c.status === 'waiting' && c.client_id !== req.user.id && req.user.role !== 'admin'))
    return res.status(403).json({ error: '권한이 없어요.' });
  const r = await q("UPDATE consultations SET status = 'closed', closed_at = NOW() WHERE id = ? AND status <> 'closed'", [c.id]);
  io.to('counselors').emit('queue');
  io.to(rooms(c.id)).emit('status', { status: 'closed' });
  if (r.affectedRows) {
    await clearCaseNotes(c.id);
    // 종료한 사람 말고 상담의 당사자에게 (관리자가 닫으면 둘 다)
    await notify([c.client_id, c.counselor_id].filter((x) => x !== req.user.id), 'closed', { cid: c.id });
  }
  res.json({ ok: true });
}));

// ── 상담사 지원 ──
// 면접 질문: 필수(required)는 지원서에서 모두 답해야 하고, 선택(optional)은 면접관이 면접실에서 골라 묻는다. 관리자가 관리
const Q_KINDS = ['required', 'optional'];
const MAX_QUESTION = 300;
const MAX_ANSWER = 1000;
const MAX_QUESTIONS = 30; // 종류마다
const questions = (kind) => q('SELECT id, kind, body FROM interview_questions WHERE kind = ? ORDER BY sort, id', [kind]);
// 지원서에 남긴 답: [{ q: 질문 글, a: 답 }] — 질문을 나중에 고치거나 지워도 낼 때의 글 그대로
const parseAnswers = (s) => { try { const v = JSON.parse(s || '[]'); return Array.isArray(v) ? v : []; } catch { return []; } };

app.get('/api/apply/questions', auth(), wrap(async (req, res) => {
  res.json(await questions('required'));
}));

// 지원서 임시저장 { intro, answers: { 질문번호: 답 } } — 다 비우면 지운다. 지원서를 내면 지운다
const parseObj = (s) => { try { const v = JSON.parse(s || '{}'); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; } catch { return {}; } };
app.get('/api/apply/draft', auth('user'), wrap(async (req, res) => {
  const [d] = await q('SELECT intro, answers, updated_at FROM application_drafts WHERE user_id = ?', [req.user.id]);
  res.json(d ? { intro: d.intro || '', answers: parseObj(d.answers), updated_at: d.updated_at } : null);
}));

app.post('/api/apply/draft', auth('user'), wrap(async (req, res) => {
  if (req.user.is_anonymous) return res.status(403).json({ error: '회원만 지원할 수 있어요.' });
  const intro = String(req.body.intro ?? '');
  if (intro.length > 2000) return res.status(400).json({ error: '소개글은 2000자까지 쓸 수 있어요.' });
  const given = req.body.answers && typeof req.body.answers === 'object' && !Array.isArray(req.body.answers) ? req.body.answers : {};
  const answers = {};
  for (const [k, v] of Object.entries(given)) {
    if (!/^\d{1,10}$/.test(k)) continue;
    const a = String(v ?? '');
    if (a.length > MAX_ANSWER) return res.status(400).json({ error: `답변은 질문마다 ${MAX_ANSWER}자까지 쓸 수 있어요.` });
    if (a.trim()) answers[k] = a;
  }
  if (Object.keys(answers).length > MAX_QUESTIONS) return res.status(400).json({ error: '답변이 너무 많아요.' });
  if (!intro.trim() && !Object.keys(answers).length) {
    await q('DELETE FROM application_drafts WHERE user_id = ?', [req.user.id]);
    return res.json({ updated_at: null });
  }
  await q(`INSERT INTO application_drafts (user_id, intro, answers) VALUES (?, ?, ?)
    ON DUPLICATE KEY UPDATE intro = VALUES(intro), answers = VALUES(answers), updated_at = NOW()`, [req.user.id, intro, JSON.stringify(answers)]);
  const [d] = await q('SELECT updated_at FROM application_drafts WHERE user_id = ?', [req.user.id]);
  res.json({ updated_at: d.updated_at });
}));

// { intro, answers: { 질문번호: 답 } } — 지금 있는 필수 질문에 모두 답해야 한다
app.post('/api/apply', auth('user'), wrap(async (req, res) => {
  if (req.user.is_anonymous) return res.status(403).json({ error: '회원만 지원할 수 있어요.' });
  const intro = String(req.body.intro || '').trim();
  if (intro.length < 10 || intro.length > 2000) return res.status(400).json({ error: '소개글은 10~2000자로 해주세요.' });
  const given = req.body.answers && typeof req.body.answers === 'object' ? req.body.answers : {};
  const answers = [];
  for (const x of await questions('required')) {
    // 쓰는 동안 관리자가 질문을 더했으면 화면에 없던 질문이다 → 새 질문을 다시 받아 가게
    if (!Object.hasOwn(given, x.id)) return res.status(409).json({ error: '필수 질문이 바뀌었어요. 새 질문을 확인하고 다시 제출해주세요.' });
    const a = String(given[x.id] ?? '').trim();
    if (!a) return res.status(400).json({ error: '필수 질문에 모두 답해주세요.' });
    if (a.length > MAX_ANSWER) return res.status(400).json({ error: `답변은 질문마다 ${MAX_ANSWER}자까지 쓸 수 있어요.` });
    answers.push({ q: x.body, a });
  }
  const [p] = await q("SELECT id FROM counselor_applications WHERE user_id = ? AND status IN ('pending', 'interview')", [req.user.id]);
  if (p) return res.status(409).json({ error: '이미 심사 중인 지원서가 있어요.' });
  await q('INSERT INTO counselor_applications (user_id, intro, answers) VALUES (?, ?, ?)',
    [req.user.id, intro, answers.length ? JSON.stringify(answers) : null]);
  await q('DELETE FROM application_drafts WHERE user_id = ?', [req.user.id]);
  await notify(await staffIds(['interviewer', 'admin']), 'app_new', { actor: req.user.nickname });
  res.json({ ok: true });
}));

// 내 지원서: 면접이 잡혔으면 일시·면접관·안내도 함께 (면접 평가는 보여 주지 않는다)
app.get('/api/apply', auth(), wrap(async (req, res) => {
  res.json(await q(`SELECT a.id, a.status, a.created_at, a.decided_at, i.scheduled_at, i.note, iv.nickname AS interviewer_name
    FROM counselor_applications a LEFT JOIN interviews i ON i.application_id = a.id LEFT JOIN users iv ON iv.id = i.interviewer_id
    WHERE a.user_id = ? ORDER BY a.id DESC`, [req.user.id]));
}));

// ── 상담사 면접 ──
// 지원(pending) → 면접관·관리자가 면접 일시를 잡음(interview) → 면접실(/interview)에서 지원자와 맡은 면접관이 1:1 채팅
// → 면접관·관리자 여럿이 면접실을 보고 저마다 100점 만점으로 평가 → 관리자가 평균 점수와 평가를 보고 승인·거절
// 면접관은 대기 중인 지원서를 스스로 맡고, 관리자는 아무 면접관(관리자 포함)에게나 맡기거나 바꾼다
// 평가(점수·추천·의견)는 면접관·관리자만 보고 지원자에게는 보이지 않는다
const MAX_ITV_NOTE = 500;
const MAX_EVAL = 2000;
const MAX_SCORE = 100;
const VERDICTS = ['pass', 'hold', 'fail'];
const ITV_AHEAD = 90; // 면접은 오늘부터 90일 안으로
const judges = auth('interviewer', 'admin');
const ITV = `SELECT a.id, a.user_id, a.intro, a.answers, a.status, a.created_at, a.decided_at, u.nickname, u.email, u.avatar,
    i.application_id AS itv, i.interviewer_id, iv.nickname AS interviewer_name, i.scheduled_at, i.note
  FROM counselor_applications a JOIN users u ON u.id = a.user_id
  LEFT JOIN interviews i ON i.application_id = a.id LEFT JOIN users iv ON iv.id = i.interviewer_id`;
const isJudge = (user) => user.role === 'interviewer' || user.role === 'admin';
// 면접 평가: 면접관·관리자마다 1개씩. 지원서 번호별로 묶어 돌려준다
async function evalsOf(ids) {
  const by = new Map(ids.map((id) => [id, []]));
  if (ids.length) {
    const rows = await q(`SELECT e.application_id, e.judge_id, u.nickname AS judge_name, u.role AS judge_role, e.score, e.verdict, e.comment,
        e.created_at, e.updated_at
      FROM interview_evaluations e JOIN users u ON u.id = e.judge_id WHERE e.application_id IN (?) ORDER BY e.created_at, e.judge_id`, [ids]);
    for (const { application_id: id, ...e } of rows) by.get(id)?.push(e);
  }
  return by;
}
const scoreAvg = (evals) => (evals.length ? Math.round((evals.reduce((n, e) => n + e.score, 0) / evals.length) * 10) / 10 : null);
// 보는 사람에 맞춰 내보낸다: 평가는 면접관·관리자에게만, 이메일은 관리자에게만
const itvOut = (x, viewer, evals = []) => ({
  id: x.id, user_id: x.user_id, nickname: x.nickname, avatar: avatarUrl(x.user_id, x.avatar),
  email: viewer.role === 'admin' ? x.email : undefined,
  intro: x.intro, answers: parseAnswers(x.answers), status: x.status, created_at: x.created_at, decided_at: x.decided_at,
  interview: x.itv ? {
    interviewer_id: x.interviewer_id, interviewer_name: x.interviewer_name, scheduled_at: x.scheduled_at, note: x.note,
  } : null,
  ...(isJudge(viewer) && viewer.id !== x.user_id ? { evaluations: evals, score_avg: scoreAvg(evals), eval_count: evals.length } : {}),
});
// 면접실을 볼 수 있는 사람: 지원자 본인, 면접관·관리자 모두 (면접이 잡힌 지원서만)
// 말할 수 있는 건 지원자와 맡은 면접관뿐이고, 다른 면접관·관리자는 보면서 평가를 남긴다
async function interviewAccess(user, id) {
  const [x] = await q(`${ITV} WHERE a.id = ?`, [Number(id) || 0]);
  if (!x?.itv) return null;
  return isJudge(user) || x.user_id === user.id ? x : null;
}
const ITV_MSG = `SELECT m.id, m.sender_id, m.body, m.created_at, u.nickname, u.role, u.avatar
  FROM interview_messages m JOIN users u ON u.id = m.sender_id`;

// 면접 목록: 대기 중인 지원서(맡을 수 있음)와 잡힌 면접, 끝난 심사
app.get('/api/interviews', judges, wrap(async (req, res) => {
  const rows = await q(`${ITV} ORDER BY FIELD(a.status, 'interview', 'pending', 'approved', 'rejected'),
    CASE WHEN a.status = 'interview' THEN i.scheduled_at END, a.id DESC LIMIT 200`);
  const interviewers = await q("SELECT id, nickname, role FROM users WHERE role IN ('interviewer', 'admin') AND banned = 0 ORDER BY role = 'admin', nickname");
  const evals = await evalsOf(rows.map((x) => x.id));
  res.json({ rows: rows.map((x) => itvOut(x, req.user, evals.get(x.id))), interviewers });
}));

app.get('/api/interviews/:id', auth(), wrap(async (req, res) => {
  const x = await interviewAccess(req.user, req.params.id);
  if (!x) return res.status(403).json({ error: '볼 수 없는 면접이에요.' });
  const messages = (await q(`${ITV_MSG} WHERE m.application_id = ? ORDER BY m.id`, [x.id])).map(withAvatar);
  // 면접관·관리자에겐 골라서 바로 물어볼 선택 질문도 함께
  const judge = isJudge(req.user) && req.user.id !== x.user_id;
  const evals = judge ? (await evalsOf([x.id])).get(x.id) : [];
  res.json({ application: itvOut(x, req.user, evals), messages, me: req.user.id, questions: judge ? await questions('optional') : undefined });
}));

// 면접 잡기·바꾸기 { at: ISO 시각, note?, interviewer?(관리자만 다른 사람 지정) }
app.post('/api/interviews/:id/schedule', judges, wrap(async (req, res) => {
  const [x] = await q(`${ITV} WHERE a.id = ?`, [Number(req.params.id) || 0]);
  if (!x || !['pending', 'interview'].includes(x.status)) return res.status(404).json({ error: '면접을 잡을 수 있는 지원서가 없어요.' });
  const isAdmin = req.user.role === 'admin';
  const pick = req.body.interviewer;
  const who = pick === undefined || pick === null || pick === '' ? (isAdmin && x.interviewer_id) || req.user.id : Number(pick);
  if (!isAdmin && who !== req.user.id) return res.status(403).json({ error: '면접관은 자기가 볼 면접만 잡을 수 있어요.' });
  if (!isAdmin && x.interviewer_id && x.interviewer_id !== req.user.id) return res.status(403).json({ error: '다른 면접관이 맡은 면접이에요.' });
  const [iv] = await q("SELECT id, nickname FROM users WHERE id = ? AND role IN ('interviewer', 'admin') AND banned = 0", [who]);
  if (!iv) return res.status(400).json({ error: '면접관을 다시 골라주세요.' });
  if (iv.id === x.user_id) return res.status(400).json({ error: '지원자 본인은 면접관이 될 수 없어요.' });
  const at = new Date(typeof req.body.at === 'string' ? req.body.at : NaN);
  if (isNaN(at)) return res.status(400).json({ error: '면접 날짜와 시간을 정해주세요.' });
  if (at < Date.now() - 10 * 60 * 1000 || at > Date.now() + ITV_AHEAD * 86400 * 1000)
    return res.status(400).json({ error: `면접 일시는 지금부터 ${ITV_AHEAD}일 안으로 정해주세요.` });
  const note = String(req.body.note || '').trim();
  if (note.length > MAX_ITV_NOTE) return res.status(400).json({ error: `안내는 ${MAX_ITV_NOTE}자까지 쓸 수 있어요.` });
  const when = at.toISOString().slice(0, 19).replace('T', ' ');
  const args = [iv.id, when, note || null, x.id];
  if (isAdmin) {
    await q(`INSERT INTO interviews (interviewer_id, scheduled_at, note, application_id) VALUES (?, ?, ?, ?)
      ON DUPLICATE KEY UPDATE interviewer_id = VALUES(interviewer_id), scheduled_at = VALUES(scheduled_at), note = VALUES(note), updated_at = NOW()`, args);
  } else if (!x.itv) {
    // 두 면접관이 같은 지원서를 동시에 맡으려 하면 먼저 넣은 쪽만
    try { await q('INSERT INTO interviews (interviewer_id, scheduled_at, note, application_id) VALUES (?, ?, ?, ?)', args); } catch (e) {
      if (e.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: '방금 다른 면접관이 이 면접을 맡았어요.' });
      throw e;
    }
  } else {
    const r = await q(`UPDATE interviews SET interviewer_id = ?, scheduled_at = ?, note = ?, updated_at = NOW()
      WHERE application_id = ? AND (interviewer_id = ? OR interviewer_id IS NULL)`, [...args, req.user.id]);
    if (!r.affectedRows) return res.status(409).json({ error: '방금 다른 면접관이 이 면접을 맡았어요.' });
  }
  await q("UPDATE counselor_applications SET status = 'interview' WHERE id = ? AND status = 'pending'", [x.id]);
  // 면접관이 바뀌면 앞 면접관은 더 말할 수 없고 (보는 건 다른 면접관처럼 계속 볼 수 있다)
  io.to('i:' + x.id).emit('istatus');
  await notify([x.user_id], 'itv_set', { actor: iv.nickname });
  if (iv.id !== req.user.id && iv.id !== x.interviewer_id) await notify([iv.id], 'itv_assigned', { actor: x.nickname });
  res.json({ ok: true });
}));

// 면접 평가 { score: 0~100, verdict: pass|hold|fail, comment } — 면접관·관리자 누구나 저마다 1개, 심사가 끝나기 전까지 고칠 수 있다
// 화면에는 평균 점수와 각자의 평가가 보인다. 처음 평가를 남기면 (본인 말고) 관리자에게 알림
app.post('/api/interviews/:id/evaluate', judges, wrap(async (req, res) => {
  const x = await interviewAccess(req.user, req.params.id);
  if (!x || x.user_id === req.user.id) return res.status(403).json({ error: '평가할 수 없는 면접이에요.' });
  if (x.status !== 'interview') return res.status(400).json({ error: '이미 심사가 끝난 지원서예요.' });
  const score = Number(req.body.score);
  if (req.body.score === '' || req.body.score == null || !Number.isInteger(score) || score < 0 || score > MAX_SCORE)
    return res.status(400).json({ error: `점수는 0~${MAX_SCORE}점 사이 정수로 매겨주세요.` });
  if (!VERDICTS.includes(req.body.verdict)) return res.status(400).json({ error: '합격·보류·불합격 중 하나를 골라주세요.' });
  const comment = String(req.body.comment || '').trim();
  if (comment.length > MAX_EVAL) return res.status(400).json({ error: `면접 의견은 ${MAX_EVAL}자까지 쓸 수 있어요.` });
  const [had] = await q('SELECT 1 FROM interview_evaluations WHERE application_id = ? AND judge_id = ?', [x.id, req.user.id]);
  await q(`INSERT INTO interview_evaluations (application_id, judge_id, score, verdict, comment) VALUES (?, ?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE score = VALUES(score), verdict = VALUES(verdict), comment = VALUES(comment), updated_at = NOW()`,
  [x.id, req.user.id, score, req.body.verdict, comment || null]);
  io.to('i:' + x.id).emit('istatus');
  if (!had) await notify((await staffIds(['admin'])).filter((id) => id !== req.user.id), 'itv_eval', { actor: req.user.nickname });
  const evals = (await evalsOf([x.id])).get(x.id);
  res.json({ evaluations: evals, score_avg: scoreAvg(evals), eval_count: evals.length });
}));

// ── 관리자 ──
const admin = auth('admin');
app.get('/api/admin/applications', admin, wrap(async (req, res) => {
  res.json((await q(`SELECT a.*, u.nickname, u.email, i.scheduled_at, iv.nickname AS interviewer_name,
      (SELECT ROUND(AVG(e.score), 1) FROM interview_evaluations e WHERE e.application_id = a.id) AS score_avg,
      (SELECT COUNT(*) FROM interview_evaluations e WHERE e.application_id = a.id) AS eval_count
    FROM counselor_applications a JOIN users u ON u.id = a.user_id
    LEFT JOIN interviews i ON i.application_id = a.id LEFT JOIN users iv ON iv.id = i.interviewer_id
    ORDER BY a.status IN ('pending', 'interview') DESC, a.id DESC LIMIT 200`)).map((a) => ({ ...a, answers: parseAnswers(a.answers), score_avg: a.score_avg == null ? null : Number(a.score_avg), eval_count: Number(a.eval_count) })));
}));

// ── 면접 질문 관리 ──
// 고치거나 지워도 이미 낸 지원서의 질문·답은 그대로 남는다 (지원서에 글째로 남기므로)
const questionBody = (b) => String(b ?? '').replace(/\s+/g, ' ').trim();
const badQuestion = (body) => (!body || body.length > MAX_QUESTION ? `질문은 1~${MAX_QUESTION}자로 써주세요.` : null);
app.get('/api/admin/questions', admin, wrap(async (req, res) => {
  res.json(await q('SELECT id, kind, body, created_at, updated_at FROM interview_questions ORDER BY kind, sort, id'));
}));

app.post('/api/admin/questions', admin, wrap(async (req, res) => {
  const { kind } = req.body;
  if (!Q_KINDS.includes(kind)) return res.status(400).json({ error: '필수 질문인지 선택 질문인지 골라주세요.' });
  const body = questionBody(req.body.body), bad = badQuestion(body);
  if (bad) return res.status(400).json({ error: bad });
  const [{ n, top }] = await q('SELECT COUNT(*) AS n, COALESCE(MAX(sort), 0) AS top FROM interview_questions WHERE kind = ?', [kind]);
  if (n >= MAX_QUESTIONS) return res.status(400).json({ error: `질문은 종류마다 ${MAX_QUESTIONS}개까지 둘 수 있어요.` });
  const r = await q('INSERT INTO interview_questions (kind, body, sort) VALUES (?, ?, ?)', [kind, body, Number(top) + 1]);
  res.json({ id: r.insertId });
}));

app.post('/api/admin/questions/:id', admin, wrap(async (req, res) => {
  const body = questionBody(req.body.body), bad = badQuestion(body);
  if (bad) return res.status(400).json({ error: bad });
  const r = await q('UPDATE interview_questions SET body = ?, updated_at = NOW() WHERE id = ?', [body, Number(req.params.id) || 0]);
  if (!r.affectedRows) return res.status(404).json({ error: '없는 질문이에요.' });
  res.json({ ok: true });
}));

app.post('/api/admin/questions/:id/delete', admin, wrap(async (req, res) => {
  const r = await q('DELETE FROM interview_questions WHERE id = ?', [Number(req.params.id) || 0]);
  if (!r.affectedRows) return res.status(404).json({ error: '없는 질문이에요.' });
  res.json({ ok: true });
}));

// 순서 바꾸기 { dir: 'up' | 'down' } — 같은 종류 안에서 한 칸
app.post('/api/admin/questions/:id/move', admin, wrap(async (req, res) => {
  const [x] = await q('SELECT id, kind FROM interview_questions WHERE id = ?', [Number(req.params.id) || 0]);
  if (!x) return res.status(404).json({ error: '없는 질문이에요.' });
  if (!['up', 'down'].includes(req.body.dir)) return res.status(400).json({ error: '위나 아래로만 옮길 수 있어요.' });
  const list = (await questions(x.kind)).map((r) => r.id);
  const i = list.indexOf(x.id), j = req.body.dir === 'up' ? i - 1 : i + 1;
  if (j >= 0 && j < list.length) {
    [list[i], list[j]] = [list[j], list[i]];
    await Promise.all(list.map((id, k) => q('UPDATE interview_questions SET sort = ? WHERE id = ?', [k + 1, id])));
  }
  res.json({ ok: true });
}));

app.post('/api/admin/applications/:id/:decision', admin, wrap(async (req, res) => {
  if (!['approve', 'reject'].includes(req.params.decision)) return res.status(404).json({ error: '없는 주소예요.' });
  const status = req.params.decision === 'approve' ? 'approved' : 'rejected';
  // 서류만 보고 바로 정할 수도, 면접을 본 뒤에 정할 수도 있다
  const r = await q("UPDATE counselor_applications SET status = ?, decided_at = NOW() WHERE id = ? AND status IN ('pending', 'interview')", [status, req.params.id]);
  if (!r.affectedRows) return res.status(404).json({ error: '심사할 지원서가 없어요.' });
  const [a] = await q('SELECT * FROM counselor_applications WHERE id = ?', [req.params.id]);
  if (status === 'approved') await q("UPDATE users SET role = 'counselor' WHERE id = ? AND role = 'user'", [a.user_id]);
  io.to('i:' + a.id).emit('istatus'); // 면접실이 열려 있으면 닫힌 것으로 바꾼다
  await notify([a.user_id], status === 'approved' ? 'app_approved' : 'app_rejected');
  res.json({ ok: true });
}));

// 회원 목록: 일회성 익명 손님(/api/anon)은 빼고 가입한 회원만
// 검색(닉네임·이메일·X 아이디·디스코드 사용자명) + 필터: role=user|counselor|admin
app.get('/api/admin/users', admin, wrap(async (req, res) => {
  const where = ['u.is_anonymous = 0'], args = [];
  const s = String(req.query.q || '').trim().slice(0, 100);
  if (s) {
    const like = '%' + s.replace(/[\\%_]/g, '\\$&') + '%'; // % _ 는 글자 그대로 찾는다
    where.push('(u.nickname LIKE ? OR u.email LIKE ? OR sx.username LIKE ? OR sd.username LIKE ?)'); args.push(like, like, like, like);
  }
  if (ROLES.includes(req.query.role)) { where.push('u.role = ?'); args.push(req.query.role); }
  res.json(await q(`SELECT u.id, u.email, u.nickname, u.role, u.banned, u.created_at, sx.username AS x_username, sd.username AS discord_username
    FROM users u LEFT JOIN social_accounts sx ON sx.user_id = u.id AND sx.provider = 'x'
    LEFT JOIN social_accounts sd ON sd.user_id = u.id AND sd.provider = 'discord'
    WHERE ${where.join(' AND ')} ORDER BY u.id DESC LIMIT 500`, args));
}));

app.post('/api/admin/users/:id', admin, wrap(async (req, res) => {
  if (Number(req.params.id) === req.user.id) return res.status(400).json({ error: '자기 자신은 바꿀 수 없어요.' });
  const { role, banned } = req.body;
  if (role !== undefined) {
    if (!ROLES.includes(role)) return res.status(400).json({ error: '잘못된 역할' });
    await q('UPDATE users SET role = ? WHERE id = ?', [role, req.params.id]);
  }
  if (banned !== undefined) await setBanned(Number(req.params.id), !!banned, { admin: req.user.id });
  res.json({ ok: true });
}));

// 정지·정지 해제는 바뀔 때마다 처벌 기록에 남긴다
async function setBanned(uid, on, { admin, cid = null, reason = null }) {
  const r = await q('UPDATE users SET banned = ? WHERE id = ? AND banned <> ?', [on ? 1 : 0, uid, on ? 1 : 0]);
  if (r.affectedRows) await q('INSERT INTO sanctions (user_id, action, consultation_id, admin_id, reason) VALUES (?, ?, ?, ?, ?)',
    [uid, on ? 'ban' : 'unban', cid, admin, reason]);
  return r.affectedRows > 0;
}

// 전체 상담: 익명 상담은 관리자에게도 내담자를 가린다 (정지 여부만 보여 줘서 이미 정지했는지 알 수 있게)
app.get('/api/admin/consultations', admin, wrap(async (req, res) => {
  const rows = await q(`SELECT c.*, cl.nickname AS client_name, cl.banned AS client_banned, co.nickname AS counselor_name, r.rating
    FROM consultations c JOIN users cl ON cl.id = c.client_id LEFT JOIN users co ON co.id = c.counselor_id
    LEFT JOIN reviews r ON r.consultation_id = c.id ORDER BY c.id DESC LIMIT 500`);
  res.json(rows.map((c) => ({ ...maskCase(c, req.user), client_banned: !!c.client_banned })));
}));

// 상담에서 내담자 정지: 익명 상담이라도 관리자는 누군지 모른 채 정지할 수 있고,
// 정지하는 순간 처벌 기록에 그 회원이 사유와 함께 남는다 → 응답과 처벌 기록 탭에서 누군지 알 수 있다
app.post('/api/admin/consultations/:id/ban', admin, wrap(async (req, res) => {
  const reason = String(req.body.reason || '').trim();
  if (!reason || reason.length > 500) return res.status(400).json({ error: '정지 사유를 1~500자로 적어주세요.' });
  const [c] = await q('SELECT id, client_id FROM consultations WHERE id = ?', [req.params.id]);
  if (!c) return res.status(404).json({ error: '상담을 찾을 수 없어요.' });
  if (c.client_id === req.user.id) return res.status(400).json({ error: '자기 자신은 바꿀 수 없어요.' });
  if (!(await setBanned(c.client_id, true, { admin: req.user.id, cid: c.id, reason })))
    return res.status(409).json({ error: '이미 정지된 내담자예요.' });
  const [u] = await q('SELECT id, nickname, email FROM users WHERE id = ?', [c.client_id]);
  res.json({ user: u });
}));

// 처벌 기록: 누가 언제 어떤 상담 때문에 정지됐는지 (익명 상담의 내담자도 여기선 드러난다)
app.get('/api/admin/sanctions', admin, wrap(async (req, res) => {
  res.json(await q(`SELECT s.id, s.action, s.reason, s.created_at, s.consultation_id, s.user_id,
      u.nickname, u.email, u.is_anonymous, u.banned, a.nickname AS admin_name, c.title, c.anonymous
    FROM sanctions s JOIN users u ON u.id = s.user_id LEFT JOIN users a ON a.id = s.admin_id
    LEFT JOIN consultations c ON c.id = s.consultation_id ORDER BY s.id DESC LIMIT 500`));
}));

// ── 문의 메일함 (contact@) ──
const MAX_MAIL = 20000;
const BOXES = ['inbox', 'sent', 'trash'];
const mailbox = (req, res, next) => {
  if (!inbox.enabled) return res.status(503).json({ error: '메일함이 설정되지 않았어요. CONTACT_MAIL_USER / CONTACT_MAIL_PASS 환경변수를 넣어주세요.' });
  if (req.params.box && !BOXES.includes(req.params.box)) return res.status(404).json({ error: '없는 메일함이에요.' });
  if (req.params.uid && !/^\d{1,10}$/.test(req.params.uid)) return res.status(404).json({ error: '메일을 찾을 수 없어요.' });
  next();
};
// IMAP·SMTP 오류를 관리자에게 알아볼 수 있게 돌려준다 (내부 오류 문구는 숨김)
const mailWrap = (fn) => wrap(async (req, res) => {
  try { await fn(req, res); } catch (e) {
    if (e.status) return res.status(e.status).json({ error: e.message });
    console.error('mailbox', e);
    res.status(502).json({ error: e.authenticationFailed ? '메일 서버 로그인에 실패했어요. 계정 설정을 확인해주세요.' : '메일 서버와 통신하지 못했어요. 잠시 후 다시 해주세요.' });
  }
});
const mailText = (v) => String(v ?? '').replace(/\r\n/g, '\n');
const recipients = (v) => String(v || '').split(/[,;\s]+/).map(normEmail).filter(Boolean);

app.get('/api/admin/mail', admin, (req, res) => res.json({ enabled: inbox.enabled, address: inbox.address || null }));
app.get('/api/admin/mail/:box', admin, mailbox, mailWrap(async (req, res) => {
  const page = Math.min(Math.max(parseInt(req.query.page, 10) || 0, 0), 1000);
  const q = String(req.query.q || '').replace(/[\x00-\x1f\x7f]/g, ' ').trim();
  if (q.length > 100) return res.status(400).json({ error: '검색어는 100자까지 넣을 수 있어요.' });
  res.json(await inbox.list(req.params.box, page, q));
}));
app.get('/api/admin/mail/:box/:uid', admin, mailbox, mailWrap(async (req, res) => {
  res.json(await inbox.get(req.params.box, Number(req.params.uid)));
}));
// HTML 본문: 관리자 화면의 iframe 안에서만 그린다. 스크립트·폼·플러그인은 sandbox 로 막고,
// 원격 이미지는 관리자가 '이미지 표시'를 눌렀을 때(images=1)만 허용한다 (열람 추적·IP 노출 방지)
app.get('/api/admin/mail/:box/:uid/html', admin, mailbox, mailWrap(async (req, res) => {
  const doc = await inbox.html(req.params.box, Number(req.params.uid));
  const remote = req.query.images === '1' ? ' https: http:' : '';
  res.type('html').set({
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'private, no-store',
    'Content-Security-Policy': `default-src 'none'; img-src data:${remote}; style-src 'unsafe-inline'${remote}; font-src data:${remote}; `
      + "form-action 'none'; frame-ancestors 'self'; sandbox allow-popups allow-popups-to-escape-sandbox",
  }).send(doc);
}));
app.get('/api/admin/mail/:box/:uid/att/:i', admin, mailbox, mailWrap(async (req, res) => {
  const a = await inbox.attachment(req.params.box, Number(req.params.uid), Number(req.params.i) || 0);
  // 메일 첨부는 신뢰할 수 없다 → 브라우저가 열지 않고 내려받게만 한다
  res.attachment(a.filename).type('application/octet-stream')
    .set({ 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox" }).send(a.content);
}));
app.post('/api/admin/mail/send', admin, mailbox, mailWrap(async (req, res) => {
  const to = recipients(req.body.to);
  const subject = String(req.body.subject || '').trim();
  const text = mailText(req.body.body).trimEnd();
  if (!to.length || to.length > 10 || !to.every((x) => EMAIL_RE.test(x) && x.length <= 190)) return res.status(400).json({ error: '받는 사람 이메일을 확인해주세요. (최대 10명, 쉼표로 구분)' });
  if (!subject || subject.length > 200) return res.status(400).json({ error: '제목은 1~200자로 해주세요.' });
  if (!text.trim() || text.length > MAX_MAIL) return res.status(400).json({ error: `본문은 1~${MAX_MAIL}자로 해주세요.` });
  await inbox.send({ to, subject, text });
  res.json({ ok: true });
}));
app.post('/api/admin/mail/:box/:uid/reply', admin, mailbox, mailWrap(async (req, res) => {
  const text = mailText(req.body.body).trimEnd();
  if (!text.trim() || text.length > MAX_MAIL) return res.status(400).json({ error: `답장은 1~${MAX_MAIL}자로 해주세요.` });
  await inbox.reply(req.params.box, Number(req.params.uid), text);
  res.json({ ok: true });
}));
app.post('/api/admin/mail/:box/:uid/delete', admin, mailbox, mailWrap(async (req, res) => {
  await inbox.remove(req.params.box, Number(req.params.uid));
  res.json({ ok: true });
}));

app.use('/api', (req, res) => res.status(404).json({ error: '없는 주소예요.' }));
// ── 정적 파일 캐시 ──
// HTML·CSS 안의 /style.css·/app.js·아이콘 주소에 내용 해시(?v=)를 붙여 서버가 시작할 때 메모리에 둔다.
// ?v= 가 붙은 요청은 1년 동안 다시 묻지 않고(immutable), 배포로 파일이 바뀌면 해시가 바뀌어 새 주소로 받는다.
// HTML 은 매번 확인(no-cache)해서 배포 즉시 새 해시를 가리킨다. 해시 없이 오는 아이콘·og.png(매니페스트·SNS 미리보기)는 하루.
const PUB = path.join(__dirname, 'public');
const pubFiles = fs.readdirSync(PUB);
const readPub = (f) => fs.readFileSync(path.join(PUB, f));
const assetVer = {};
for (const f of pubFiles) if (/\.(css|js|png|svg|webmanifest)$/.test(f) && f !== 'sw.js') assetVer[f] = sha(readPub(f)).slice(0, 10);
const stampAssets = (text) => text.replace(/(["'])\/([\w.-]+)\1/g, (m, q, f) => (assetVer[f] ? `${q}/${f}?v=${assetVer[f]}${q}` : m));
const memPub = new Map(); // 요청 경로 → 해시를 붙여 고친 내용
for (const f of pubFiles.filter((x) => x.endsWith('.css'))) {
  const body = stampAssets(readPub(f).toString());
  assetVer[f] = sha(body).slice(0, 10);
  memPub.set('/' + f, { f, body });
}
for (const f of pubFiles.filter((x) => x.endsWith('.html'))) {
  const page = { f, body: stampAssets(readPub(f).toString()) };
  memPub.set('/' + f, page).set('/' + f.slice(0, -5), page);
  if (f === 'index.html') memPub.set('/', page);
}
function pubCache(req, f) {
  if (assetVer[f] && req.query.v === assetVer[f]) return 'public, max-age=31536000, immutable';
  if (/\.(png|svg|webmanifest)$/.test(f)) return 'public, max-age=86400';
  return 'no-cache';
}
app.use((req, res, next) => {
  const hit = (req.method === 'GET' || req.method === 'HEAD') && memPub.get(req.path);
  if (!hit) return next();
  res.type(path.extname(hit.f)).set('Cache-Control', pubCache(req, hit.f)).send(hit.body);
});
app.use(express.static(PUB, { cacheControl: false, setHeaders: (res, file) => res.set('Cache-Control', pubCache(res.req, path.basename(file))) }));
app.use((err, req, res, next) => {
  if (err.type === 'entity.too.large') return res.status(413).json({ error: '보낸 내용이 너무 커요.' });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: '요청 형식이 잘못됐어요.' });
  console.error(err);
  res.status(500).json({ error: '서버 오류가 났어요.' });
});

// ── 실시간 채팅 ──
const server = http.createServer(app);
const io = new Server(server);
// 상담방: 내담자가 누군지 보이는 사람은 c:번호, 익명 상담에서 가려 보는 사람(상담사)은 c:번호:anon
const rooms = (id) => ['c:' + id, `c:${id}:anon`];
io.engine.use(sessionMw);

// 로그인 확인은 연결이 맺어지기 전에 끝낸다. connection 안에서 await 하면 그 사이에 도착한
// join(클라이언트는 connect 직후 바로 보낸다)이 핸들러 없이 버려져 방에 못 들어간다.
io.use(async (socket, next) => {
  const me = await sessionUser(socket.request.session).catch(() => null);
  if (!me) return next(new Error('login'));
  socket.data.me = me;
  next();
});

io.on('connection', (socket) => {
  const sess = socket.request.session;
  const { me } = socket.data;
  socket.join('u:' + me.id); // 알림
  socket.on('visible', (v, ack) => { socket.data.visible = v === true; if (typeof ack === 'function') ack(); }); // 이 화면을 지금 보고 있는지 (푸시·메시지 알림 판단)
  if (isStaff(me)) socket.join('counselors');

  socket.on('join', async (id, ack) => {
    const c = await access(me, id).catch(() => null);
    if (c) socket.join(hidesClient(c, me) ? `c:${c.id}:anon` : 'c:' + c.id);
    ack?.({ ok: !!c });
  });

  // 입력 중 표시: 진행 중인 상담의 내담자·상담사가 입력하면 같은 방의 다른 사람에게 알린다
  // 누가 입력 중인지는 이름 없이 'client' | 'counselor' 로만 보내서 익명 상담에서도 드러나는 게 없다
  // 받는 쪽은 몇 초 동안 새 신호가 없으면 스스로 지운다 (보낸 쪽이 2.5초마다 다시 보냄)
  const typedAt = new Map();
  socket.on('typing', async ({ id, on } = {}) => {
    id = Number(id);
    if (!socket.rooms.has('c:' + id) && !socket.rooms.has(`c:${id}:anon`)) return; // join 으로 열람 확인된 상담만
    on = on === true;
    if (on && Date.now() - (typedAt.get(id) || 0) < 1000) return; // 너무 잦은 신호는 버림
    typedAt.set(id, on ? Date.now() : 0);
    const c = await access(me, id).catch(() => null);
    if (!c || c.status !== 'active') return;
    const from = c.client_id === me.id ? 'client' : c.counselor_id === me.id ? 'counselor' : null;
    if (from) socket.to(rooms(c.id)).emit('typing', { id: c.id, from, on });
  });

  // 면접실: 지원자·맡은 면접관은 말할 수 있고, 관리자는 들어와 볼 수 있다
  socket.on('ijoin', async (id, ack) => {
    const x = await interviewAccess(me, id).catch(() => null);
    if (x) socket.join('i:' + x.id);
    ack?.({ ok: !!x });
  });
  socket.on('isend', async ({ id, body } = {}, ack) => {
    try {
      const u = await getUser(me.id); // 정지·로그아웃·역할 변경 재확인
      const user = sessionOk(u, sess) ? u : null;
      const text = String(body || '').trim();
      const x = user && await interviewAccess(user, id);
      if (!x || x.status !== 'interview' || (x.user_id !== user.id && x.interviewer_id !== user.id))
        return ack?.({ error: '메시지를 보낼 수 없어요.' });
      if (!text || text.length > MAX_MSG) return ack?.({ error: `메시지는 1~${MAX_MSG}자로 해주세요.` });
      const r = await q('INSERT INTO interview_messages (application_id, sender_id, body) VALUES (?, ?, ?)', [x.id, user.id, text]);
      const [m] = await q(`${ITV_MSG} WHERE m.id = ?`, [r.insertId]);
      io.to('i:' + x.id).emit('imsg', { ...withAvatar(m), application_id: x.id });
      ack?.({ ok: true });
    } catch (e) {
      console.error(e);
      ack?.({ error: '서버 오류가 났어요.' });
    }
  });

  socket.on('send', async ({ id, body } = {}, ack) => {
    try {
      const u = await getUser(me.id); // 정지·로그아웃 여부 재확인
      const user = sessionOk(u, sess) ? u : null;
      const text = String(body || '').trim();
      const c = user && await access(user, id);
      if (!c || c.status !== 'active' || (c.client_id !== user.id && c.counselor_id !== user.id))
        return ack?.({ error: '메시지를 보낼 수 없어요.' });
      if (!text || text.length > MAX_MSG) return ack?.({ error: `메시지는 1~${MAX_MSG}자로 해주세요.` });
      const r = await q('INSERT INTO messages (consultation_id, sender_id, body) VALUES (?, ?, ?)', [c.id, user.id, text]);
      const [m] = await q(`SELECT m.id, m.sender_id, m.body, m.created_at, u.nickname, u.role, u.avatar
        FROM messages m JOIN users u ON u.id = m.sender_id WHERE m.id = ?`, [r.insertId]);
      typedAt.delete(c.id); // 보낸 뒤 바로 다시 입력하면 곧장 입력 중으로 보이게
      io.to('c:' + c.id).emit('msg', withAvatar(m));
      io.to(`c:${c.id}:anon`).emit('msg', c.anonymous ? maskMsg(m, c) : withAvatar(m));
      // 상대방이 이 상담 화면을 열어 두지 않았으면 알림. 익명 상담의 내담자 이름은 가린다
      const to = user.id === c.client_id ? c.counselor_id : c.client_id;
      if (to && !(await watching(c.id, to)))
        await notify([to], 'message', { cid: c.id, actor: c.anonymous && user.id === c.client_id ? ANON_NAME : user.nickname });
      ack?.({ ok: true });
    } catch (e) {
      console.error(e);
      ack?.({ error: '서버 오류가 났어요.' });
    }
  });
});

if (require.main === module) {
  init().then(() => {
    const port = Number(process.env.PORT || 3000);
    server.listen(port, () => console.log(`Love Design on :${port}`));
    inbox.start(); // 문의 메일함: 받은편지함 주기 확인·저장, 30일 지난 읽은 메일 저장본 정리
    sweepNotes(); setInterval(sweepNotes, 6 * 60 * 60 * 1000).unref(); // 오래된 알림 정리
  }).catch((e) => { console.error(e); process.exit(1); });
}

module.exports = { server, init, pool, store, mail, push, fails };
