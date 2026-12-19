// 스모크 테스트: 실제 MySQL 필요 (DATABASE_URL). node --test test.js
process.env.ADMIN_EMAIL ||= 'admin@test.local';
process.env.ADMIN_PASSWORD ||= 'admin-pass-123';
process.env.X_CLIENT_ID ||= 'x-test-client';
process.env.DISCORD_CLIENT_ID ||= 'discord-test-client';
process.env.DISCORD_CLIENT_SECRET ||= 'discord-test-secret';
{ const k = require('web-push').generateVAPIDKeys(); process.env.VAPID_PUBLIC_KEY ||= k.publicKey; process.env.VAPID_PRIVATE_KEY ||= k.privateKey; }
const test = require('node:test');
const assert = require('node:assert');
const { io: ioc } = require('socket.io-client');
const { server, init, pool, store, mail, push, fails } = require('./server');

const sent = [];
mail.send = async (m) => { sent.push(m); };
const pushed = []; // 웹 푸시는 실제로 보내지 않고 모아 둔다
push.send = async (sub, payload) => {
  pushed.push({ sub, payload });
  if (sub.endpoint.includes('gone')) throw Object.assign(new Error('gone'), { statusCode: 410 });
};
const lastCode = (to) => sent.filter((m) => m.to === to).at(-1).text.match(/\d{6}/)[0];

let base;
test.before(async () => {
  await init();
  await new Promise((r) => server.listen(0, r));
  base = 'http://127.0.0.1:' + server.address().port;
});
test.beforeEach(() => fails.clear()); // IP 당 시도 제한은 테스트마다 새로
test.after(async () => { server.close(); await store.close(); await pool.end(); });

function client() {
  let cookie = '';
  const call = async (path, body) => {
    const r = await fetch(base + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  call.cookie = () => cookie;
  // 리다이렉트를 따라가지 않는 GET → { status, location }
  call.go = async (path) => {
    const r = await fetch(base + path, { headers: { cookie }, redirect: 'manual' });
    const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
    return { status: r.status, location: r.headers.get('location') };
  };
  return call;
}
const rnd = () => Math.random().toString(36).slice(2, 8);
// 상담사 지원: 지금 있는 필수 면접 질문에 모두 답해서 낸다
const applyAs = async (call, intro = '열 글자 넘는 자기소개입니다') => {
  const qs = (await call('/api/apply/questions')).body;
  return call('/api/apply', { intro, answers: Object.fromEntries(qs.map((x) => [x.id, x.body + '에 대한 답'])) });
};

// ── 소프트웨어 패스키 (ES256, attestation none) ──
const crypto = require('node:crypto');
function cbor(v) {
  const head = (major, n) => n < 24 ? Buffer.from([major << 5 | n]) : n < 256 ? Buffer.from([major << 5 | 24, n])
    : Buffer.from([major << 5 | 25, n >> 8, n & 255]);
  if (typeof v === 'number') return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (typeof v === 'string') return Buffer.concat([head(3, Buffer.byteLength(v)), Buffer.from(v)]);
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
  const entries = v instanceof Map ? [...v] : Object.entries(v);
  return Buffer.concat([head(5, entries.length), ...entries.flatMap(([k, x]) => [cbor(k), cbor(x)])]);
}
function softPasskey(origin) {
  const rpIdHash = crypto.createHash('sha256').update(new URL(origin).hostname).digest();
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const id = crypto.randomBytes(16);
  let count = 0, userHandle;
  const client = (type, challenge) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
  return {
    id: id.toString('base64url'),
    create(opts) {
      userHandle = opts.user.id;
      const cose = cbor(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, 'base64url')], [-3, Buffer.from(jwk.y, 'base64url')]]));
      const authData = Buffer.concat([rpIdHash, Buffer.from([0x45]), u32(count), Buffer.alloc(16), Buffer.from([0, id.length]), id, cose]);
      return { id: id.toString('base64url'), rawId: id.toString('base64url'), type: 'public-key', clientExtensionResults: {},
        response: { clientDataJSON: client('webauthn.create', opts.challenge).toString('base64url'),
          attestationObject: cbor({ fmt: 'none', attStmt: {}, authData }).toString('base64url'), transports: ['internal'] } };
    },
    get(opts) {
      const authData = Buffer.concat([rpIdHash, Buffer.from([0x05]), u32(++count)]);
      const cd = client('webauthn.get', opts.challenge);
      const signature = crypto.sign('sha256', Buffer.concat([authData, crypto.createHash('sha256').update(cd).digest()]), privateKey);
      return { id: id.toString('base64url'), rawId: id.toString('base64url'), type: 'public-key', clientExtensionResults: {},
        response: { clientDataJSON: cd.toString('base64url'), authenticatorData: authData.toString('base64url'),
          signature: signature.toString('base64url'), userHandle } };
    },
  };
}

test('전체 흐름', async () => {
  const home = await (await fetch(base + '/')).text();
  assert.match(home, /당신에게 맞는<\/em> 사랑을 조각해드립니다/);
  for (const t of ['익명으로 이용하기', '회원으로 이용하기', 'href="/guide"', 'href="/about"', 'href="/login"', 'href="/terms"', 'href="/privacy"', 'href="/counsel"']) assert.ok(home.includes(t), t);
  for (const [page, t] of [['/counsel', '자살예방상담전화'], ['/terms', '이용약관'], ['/privacy', '국외 이전'], ['/signup', '개인정보 수집·이용 동의']])
    assert.ok((await (await fetch(base + page)).text()).includes(t), page);
  assert.equal((await fetch(base + '/healthz')).status, 200);

  // 익명 유저 → 상담 요청
  const anon = client();
  const a = await anon('/api/anon', {});
  assert.equal(a.status, 200); assert.ok(a.body.user.is_anonymous);
  assert.equal((await anon('/api/apply', { intro: '익명은 지원 불가해야 함' })).status, 403);
  const c = await anon('/api/consultations', { category: '연애', title: '고민', body: '첫 메시지' });
  assert.equal(c.status, 200);
  const cid = c.body.id;

  // 회원 → 상담사 지원 → 관리자 승인
  // 이메일 인증
  const coun = client();
  const email = rnd() + '@t.io';
  const form = { email, password: 'password1', nickname: '상담이', agree: true };
  assert.equal((await coun('/api/signup', form)).status, 400); // 인증번호 없음
  assert.equal((await coun('/api/signup', { ...form, code: '123456' })).status, 400); // 발송 전
  assert.equal((await coun('/api/email/code', { email })).status, 200);
  assert.equal((await coun('/api/email/code', { email })).status, 429); // 1분 쿨다운
  const code = lastCode(email);
  const wrong = code === '000000' ? '111111' : '000000';
  assert.equal((await coun('/api/signup', { ...form, code: wrong })).status, 400);
  assert.equal((await coun('/api/signup', { ...form, code, agree: false })).status, 400); // 약관 미동의
  assert.equal((await coun('/api/signup', { ...form, code })).status, 200);
  const [agreed] = (await pool.query('SELECT terms_ver, agreed_at FROM users WHERE email = ?', [email]))[0];
  assert.ok(agreed.terms_ver && agreed.agreed_at, '약관 동의 시각이 남아야 함');
  // 이미 가입된 이메일: 응답은 똑같이 200, 메일함에는 인증번호 대신 안내 메일 → 화면으로는 가입 여부를 알 수 없다
  assert.equal((await coun('/api/email/code', { email })).status, 200);
  assert.match(sent.at(-1).subject, /이미 가입된/); assert.doesNotMatch(sent.at(-1).text, /\d{6}/);
  assert.equal((await coun('/api/signup', { ...form, code: '000000' })).body.error, '인증번호가 맞지 않아요.');
  assert.equal((await client()('/api/email/code', { email: process.env.ADMIN_EMAIL })).status, 200);
  assert.equal((await coun('/api/consultations/waiting')).status, 403);
  assert.equal((await applyAs(coun)).status, 200);
  const adm = client();
  assert.equal((await adm('/api/login', { email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD })).status, 200);
  const apps = (await adm('/api/admin/applications')).body;
  // 문의 메일함: 관리자만, 계정 env 가 없으면 503 (CI 에는 메일 서버가 없다)
  assert.equal((await coun('/api/admin/mail/inbox')).status, 403);
  assert.equal((await adm('/api/admin/mail')).body.enabled, false);
  assert.equal((await adm('/api/admin/mail/inbox')).status, 503);
  assert.equal((await adm('/api/admin/mail/send', { to: 'a@b.co', subject: 's', body: 'b' })).status, 503);
  // 회원 검색·필터
  const found = (await adm('/api/admin/users?q=' + encodeURIComponent(email))).body;
  assert.equal(found.length, 1); assert.equal(found[0].email, email);
  assert.ok((await adm('/api/admin/users?role=admin')).body.every((x) => x.role === 'admin'));
  const all = (await adm('/api/admin/users')).body; // 일회성 익명 손님은 회원 목록에 없다
  assert.ok(all.length > 0 && !all.some((x) => x.id === a.body.user.id));
  assert.ok((await adm('/api/admin/users?role=user')).body.every((x) => x.role === 'user'));
  assert.equal((await adm('/api/admin/users?q=%25%25%25' + Date.now())).body.length, 0); // % 는 와일드카드가 아니다
  assert.equal((await coun('/api/admin/users')).status, 403);
  const mine = apps.find((x) => x.nickname === '상담이' && x.status === 'pending');
  assert.equal((await adm(`/api/admin/applications/${mine.id}/approve`, {})).status, 200);
  assert.equal((await coun('/api/me')).body.user.role, 'counselor');

  // 수락 + 중복 수락 거부
  assert.equal((await coun(`/api/consultations/${cid}/accept`, {})).status, 200);
  assert.equal((await adm(`/api/consultations/${cid}/accept`, {})).status, 409);

  // 제3자 열람 거부
  const other = client();
  await other('/api/anon', {});
  assert.equal((await other(`/api/consultations/${cid}`)).status, 403);

  // 실시간 채팅
  const sock = (call) => ioc(base, { extraHeaders: { cookie: call.cookie() }, transports: ['websocket'] });
  const s1 = sock(anon), s2 = sock(coun), s3 = sock(other);
  const join = (s) => new Promise((r) => s.emit('join', cid, r));
  assert.ok((await join(s1)).ok); assert.ok((await join(s2)).ok); assert.ok(!(await join(s3)).ok);
  const got = new Promise((r) => s1.on('msg', r));
  const ack = await new Promise((r) => s2.emit('send', { id: cid, body: '안녕하세요' }, r));
  assert.ok(ack.ok);
  assert.equal((await got).body, '안녕하세요');
  const bad = await new Promise((r) => s3.emit('send', { id: cid, body: '침입' }, r));
  assert.ok(bad.error);

  // 입력 중 표시: 내담자가 입력하면 상담사에게 'client' 로만 간다. 방에 못 들어온 사람의 신호는 버린다
  const seen = [];
  s1.on('typing', (x) => seen.push(['s1', x])); s3.on('typing', (x) => seen.push(['s3', x]));
  const typed = new Promise((r) => s2.once('typing', r));
  s3.emit('typing', { id: cid, on: true });
  s1.emit('typing', { id: cid, on: true });
  assert.deepEqual(await typed, { id: cid, from: 'client', on: true });
  const stopped = new Promise((r) => s2.once('typing', r));
  s1.emit('typing', { id: cid, on: false });
  assert.equal((await stopped).on, false);
  assert.deepEqual(seen, []); // 보낸 본인·제3자에겐 안 감

  // 종료 후 전송 불가
  assert.equal((await anon(`/api/consultations/${cid}/close`, {})).status, 200);
  const late = await new Promise((r) => s1.emit('send', { id: cid, body: '늦음' }, r));
  assert.ok(late.error);
  const detail = (await anon(`/api/consultations/${cid}`)).body;
  assert.deepEqual(detail.messages.map((m) => m.body), ['첫 메시지', '안녕하세요']);
  // 시각은 UTC 표시(Z)를 달고 오고, 실제 지금 시각과 맞아야 화면이 보는 사람 시간대로 바꿀 수 있다
  for (const m of detail.messages) {
    assert.match(m.created_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/);
    assert.ok(Math.abs(Date.now() - Date.parse(m.created_at)) < 5 * 60 * 1000, `메시지 시각이 UTC 여야 함: ${m.created_at}`);
  }
  [s1, s2, s3].forEach((s) => s.close());
});

test('패스키', async () => {
  const email = rnd() + '@t.io';
  const me = client();
  await me('/api/email/code', { email });
  assert.equal((await me('/api/signup', { email, password: 'password1', nickname: '패스키', code: lastCode(email), agree: true })).status, 200);
  const key = softPasskey(base);

  // 익명·비로그인은 등록 불가
  const anon = client(); await anon('/api/anon', {});
  assert.equal((await anon('/api/passkey/register/options', {})).status, 403);
  assert.equal((await client()('/api/passkey/register/options', {})).status, 401);

  // 등록: 챌린지 없이 검증하면 거부, 정상 등록, 같은 응답 재사용 거부
  assert.equal((await me('/api/passkey/register/verify', { response: {} })).status, 400);
  const ro = (await me('/api/passkey/register/options', {})).body;
  assert.equal(ro.authenticatorSelection.residentKey, 'required');
  const created = key.create(ro);
  assert.equal((await me('/api/passkey/register/verify', { response: created })).status, 200);
  assert.equal((await me('/api/passkey/register/verify', { response: created })).status, 400);
  const list = (await me('/api/passkeys')).body;
  assert.equal(list.length, 1); assert.equal(list[0].id, key.id);
  const ro2 = (await me('/api/passkey/register/options', {})).body;
  assert.deepEqual(ro2.excludeCredentials.map((c) => c.id), [key.id]);

  // 로그인: 새 브라우저에서 이메일 없이
  const fresh = client();
  const lo = (await fresh('/api/passkey/login/options', {})).body;
  const asserted = key.get(lo);
  const ok = await fresh('/api/passkey/login/verify', { response: asserted });
  assert.equal(ok.status, 200); assert.equal(ok.body.user.nickname, '패스키');
  assert.equal((await fresh('/api/me')).body.user.nickname, '패스키');
  // 같은 서명 재사용(리플레이) 거부
  const replay = client();
  await replay('/api/passkey/login/options', {});
  assert.equal((await replay('/api/passkey/login/verify', { response: asserted })).status, 401);
  // 모르는 패스키 거부
  const stranger = client();
  const so = (await stranger('/api/passkey/login/options', {})).body;
  const other = softPasskey(base); other.create({ user: { id: 'eA' }, challenge: 'x' });
  assert.equal((await stranger('/api/passkey/login/verify', { response: other.get(so) })).status, 401);

  // 현재 비밀번호를 몰라도 내 패스키로 본인 확인하고 바꿀 수 있다 (남의 패스키·챌린지 없이는 거부)
  assert.equal((await anon('/api/account/reauth/options', {})).status, 403);
  assert.equal((await me('/api/account/password', { passkey: key.get({ challenge: 'x' }), password: 'password2' })).status, 400);
  const so2 = (await me('/api/account/reauth/options', {})).body;
  assert.deepEqual(so2.allowCredentials.map((c) => c.id), [key.id]);
  assert.equal((await me('/api/account/password', { passkey: other.get(so2), password: 'password2' })).status, 400);
  const ra = (await me('/api/account/reauth/options', {})).body;
  assert.equal((await me('/api/account/password', { passkey: key.get(ra), password: 'password2' })).status, 200);
  assert.equal((await client()('/api/login', { email, password: 'password2' })).status, 200);

  // 남의 패스키는 못 지우고, 내 것은 지우면 더 이상 로그인 불가
  assert.equal((await anon('/api/passkeys/delete', { id: key.id })).status, 403);
  assert.equal((await me('/api/passkeys/delete', { id: key.id })).status, 200);
  const after = client();
  const ao = (await after('/api/passkey/login/options', {})).body;
  assert.equal((await after('/api/passkey/login/verify', { response: key.get(ao) })).status, 401);
  assert.equal((await fetch(base + '/vendor/webauthn.js')).status, 200);
});

test('내 정보', async () => {
  const email = rnd() + '@t.io';
  const me = client();
  await me('/api/email/code', { email });
  assert.equal((await me('/api/signup', { email, password: 'password1', nickname: '처음', code: lastCode(email), agree: true })).status, 200);
  const other = client(); // 같은 계정의 다른 기기
  assert.equal((await other('/api/login', { email, password: 'password1' })).status, 200);

  const acc = (await me('/api/account')).body.user;
  assert.equal(acc.email, email); assert.ok(acc.created_at);
  assert.equal((await client()('/api/account')).status, 401);

  // 닉네임
  assert.equal((await me('/api/account/nickname', { nickname: '' })).status, 400);
  assert.equal((await me('/api/account/nickname', { nickname: '바뀜' })).status, 200);
  assert.equal((await me('/api/me')).body.user.nickname, '바뀜');
  const anon = client(); await anon('/api/anon', {});
  assert.equal((await anon('/api/account')).status, 200);
  assert.equal((await anon('/api/account/nickname', { nickname: '익명아님' })).status, 403);
  assert.equal((await anon('/api/account/password', { current: '', password: 'password2' })).status, 403);

  // 비밀번호: 현재 비밀번호 틀림 → 거부, 바꾸면 다른 기기 로그아웃·지금 기기 유지
  assert.equal((await me('/api/account/password', { current: 'nope', password: 'password2' })).status, 400);
  assert.equal((await me('/api/account/password', { current: 'password1', password: 'short' })).status, 400);
  assert.equal((await me('/api/account/password', { current: 'password1', password: 'password2' })).status, 200);
  assert.equal((await me('/api/me')).body.user?.email, email);
  assert.equal((await other('/api/me')).body.user, null);
  assert.equal((await client()('/api/login', { email, password: 'password1' })).status, 401);
  const again = client();
  assert.equal((await again('/api/login', { email, password: 'password2' })).status, 200);

  // 현재 비밀번호를 몰라도 가입한 이메일로 받은 인증번호로 바꿀 수 있다
  assert.equal((await anon('/api/account/password/code', {})).status, 403);
  assert.equal((await again('/api/account/password/code', {})).status, 200);
  assert.match(sent.at(-1).subject, /비밀번호 변경/);
  assert.equal((await again('/api/account/password/code', {})).status, 429); // 1분 쿨다운
  assert.equal((await again('/api/account/password', { code: '000000', password: 'password3' })).status, 400);
  assert.equal((await again('/api/account/password', { code: lastCode(email), password: 'password3' })).status, 200);
  assert.equal((await again('/api/account/password', { code: lastCode(email), password: 'password4' })).status, 400); // 한 번만
  assert.equal((await me('/api/me')).body.user, null); // 다른 기기 로그아웃
  assert.equal((await me('/api/login', { email, password: 'password3' })).status, 200);

  // 다른 기기 모두 로그아웃
  assert.equal((await me('/api/account/logout-others', {})).status, 200);
  assert.equal((await me('/api/me')).body.user?.email, email);
  assert.equal((await again('/api/me')).body.user, null);
  assert.ok((await (await fetch(base + '/account')).text()).includes('내 정보'));

  // 비밀번호 찾기 (로그아웃 상태): 가입한 이메일로 인증번호 → 새 비밀번호 + 바로 로그인, 다른 기기는 로그아웃
  assert.ok((await (await fetch(base + '/reset')).text()).includes('비밀번호 찾기'));
  assert.ok((await (await fetch(base + '/login')).text()).includes('href="/reset"'));
  const lost = client();
  // 가입 안 된 이메일도 응답은 같다 (메일은 안 보냄, 틀린 번호·쿨다운도 같은 응답)
  const nobody = 'nobody-' + rnd() + '@t.io';
  const before = sent.length;
  assert.equal((await lost('/api/password/reset/code', { email: nobody })).status, 200);
  assert.equal((await lost('/api/password/reset/code', { email: nobody })).status, 429);
  assert.equal(sent.length, before);
  assert.equal((await lost('/api/password/reset', { email: nobody, code: '000000', password: 'password5' })).body.error, '인증번호가 맞지 않아요.');
  assert.equal((await client()('/api/login', { email: nobody, password: 'password5' })).body.error, '이메일 또는 비밀번호가 맞지 않아요.');
  assert.equal((await lost('/api/password/reset/code', { email: email.toUpperCase() })).status, 200);
  assert.match(sent.at(-1).subject, /비밀번호 찾기/);
  assert.equal((await lost('/api/password/reset/code', { email })).status, 429); // 1분 쿨다운
  assert.equal((await lost('/api/password/reset', { email, code: '000000', password: 'password5' })).status, 400);
  assert.equal((await lost('/api/password/reset', { email, code: lastCode(email), password: 'short' })).status, 400);
  const code = lastCode(email);
  assert.equal((await lost('/api/password/reset', { email, code, password: 'password5' })).status, 200);
  assert.equal((await lost('/api/me')).body.user?.email, email);
  assert.equal((await me('/api/me')).body.user, null);
  assert.equal((await client()('/api/password/reset', { email, code, password: 'password6' })).status, 400); // 한 번만
  assert.equal((await client()('/api/login', { email, password: 'password5' })).status, 200);
});

test('상담 기록·후기', async () => {
  const adm = client();
  assert.equal((await adm('/api/login', { email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD })).status, 200);
  async function counselor(nickname) {
    const call = client(), email = rnd() + '@t.io';
    await call('/api/email/code', { email });
    assert.equal((await call('/api/signup', { email, password: 'password1', nickname, code: lastCode(email), agree: true })).status, 200);
    await applyAs(call);
    const app = (await adm('/api/admin/applications')).body.find((x) => x.email === email);
    assert.equal((await adm(`/api/admin/applications/${app.id}/approve`, {})).status, 200);
    return call;
  }
  const co = await counselor('기록이'), co2 = await counselor('남상담');
  const cl = client(); await cl('/api/anon', {});
  const cid = (await cl('/api/consultations', { category: '진로', title: '진로 고민', body: '어떻게 할까요' })).body.id;

  // 배정 전에는 아무도 기록 못 씀, 후기도 못 씀
  assert.equal((await co(`/api/consultations/${cid}/note`, { body: '메모' })).status, 403);
  assert.equal((await adm(`/api/consultations/${cid}/note`, { body: '메모' })).status, 403);
  assert.equal((await cl(`/api/consultations/${cid}/review`, { rating: 5 })).status, 400);
  assert.equal((await co(`/api/consultations/${cid}/accept`, {})).status, 200);

  // 상담 기록: 담당 상담사만, 내담자·다른 상담사 거부
  assert.equal((await cl(`/api/consultations/${cid}/note`, { body: '메모' })).status, 403);
  assert.equal((await co2(`/api/consultations/${cid}/note`, { body: '메모' })).status, 403);
  assert.equal((await co(`/api/consultations/${cid}/note`, { body: 'x'.repeat(5001) })).status, 400);
  const saved = await co(`/api/consultations/${cid}/note`, { body: '  진로 불안, 다음엔 적성 이야기  ' });
  assert.equal(saved.status, 200); assert.equal(saved.body.note.body, '진로 불안, 다음엔 적성 이야기');
  let d = (await co(`/api/consultations/${cid}`)).body;
  assert.equal(d.note.body, '진로 불안, 다음엔 적성 이야기'); assert.equal(d.note.author, '기록이'); assert.ok(d.can_note);
  d = (await cl(`/api/consultations/${cid}`)).body;
  assert.equal(d.note, null); assert.ok(!d.can_note); // 내담자에겐 안 보임
  assert.equal((await adm(`/api/consultations/${cid}`)).body.note.body, '진로 불안, 다음엔 적성 이야기');

  // 후기: 종료 전 거부 → 종료 후 내담자만, 다시 쓰면 수정
  assert.equal((await cl(`/api/consultations/${cid}/review`, { rating: 5 })).status, 400);
  assert.equal((await cl(`/api/consultations/${cid}/close`, {})).status, 200);
  assert.equal((await co(`/api/consultations/${cid}/review`, { rating: 5 })).status, 403);
  assert.equal((await cl(`/api/consultations/${cid}/review`, { rating: 0 })).status, 400);
  assert.equal((await cl(`/api/consultations/${cid}/review`, { rating: 4.5 })).status, 400);
  assert.equal((await cl(`/api/consultations/${cid}/review`, { rating: 3, body: '그럭저럭' })).status, 200);
  const rv = await cl(`/api/consultations/${cid}/review`, { rating: 5, body: '큰 도움이 됐어요' });
  assert.equal(rv.status, 200); assert.equal(rv.body.review.rating, 5);
  assert.equal((await cl(`/api/consultations/${cid}`)).body.review.body, '큰 도움이 됐어요');
  assert.equal((await co(`/api/consultations/${cid}`)).body.review.rating, 5);
  assert.equal((await cl('/api/consultations/mine')).body.find((x) => x.id === cid).rating, 5);
  // 종료 뒤에도 기록은 고칠 수 있음
  assert.equal((await co(`/api/consultations/${cid}/note`, { body: '종결. 적성검사 권유' })).status, 200);

  // 상담 기록 모아보기: 상담사는 내 것만, 관리자는 전체 + 상담사 필터
  assert.equal((await cl('/api/records')).status, 403);
  const mine = (await co('/api/records')).body;
  assert.deepEqual(mine.rows.map((r) => r.id), [cid]);
  assert.equal(mine.rows[0].counselor_name, '기록이');
  assert.equal(mine.rows[0].note, '종결. 적성검사 권유');
  assert.equal(mine.rows[0].review, '큰 도움이 됐어요');
  assert.equal(mine.rows[0].msg_count, 1);
  assert.deepEqual(mine.counselors.map((x) => [x.nickname, x.total, x.closed, x.reviews, x.avg_rating]), [['기록이', 1, 1, 1, 5]]);
  assert.equal((await co2('/api/records')).body.rows.length, 0);
  const all = (await adm('/api/records')).body;
  assert.ok(all.rows.some((r) => r.id === cid));
  const byId = mine.rows[0].counselor_id;
  const filtered = (await adm('/api/records?counselor=' + byId)).body.rows;
  assert.ok(filtered.length && filtered.every((r) => r.counselor_id === byId));
  assert.ok((await adm('/api/records?q=' + encodeURIComponent('적성검사'))).body.rows.some((r) => r.id === cid));
  assert.equal((await adm('/api/records?q=' + encodeURIComponent('100%_없음'))).body.rows.length, 0);
  assert.equal((await co('/api/records?status=active')).body.rows.length, 0);
  // 내용을 비우면 기록 삭제
  assert.equal((await co(`/api/consultations/${cid}/note`, { body: '' })).body.note, null);
  assert.equal((await co(`/api/consultations/${cid}`)).body.note, null);
  assert.ok((await (await fetch(base + '/records')).text()).includes('상담 기록'));
});

test('프로필 사진', async () => {
  const email = rnd() + '@t.io';
  const me = client();
  await me('/api/email/code', { email });
  assert.equal((await me('/api/signup', { email, password: 'password1', nickname: '사진', code: lastCode(email), agree: true })).status, 200);
  const { id } = (await me('/api/me')).body.user;
  assert.equal((await me('/api/me')).body.user.avatar, null);
  const raw = (call, path, body, type) => fetch(base + path, {
    method: body === undefined ? 'GET' : 'POST', headers: { cookie: call.cookie(), ...(type && { 'Content-Type': type }) }, body,
  });

  // 형식은 파일 내용으로 판단: 이미지 아닌 것·너무 큰 것은 거부
  assert.equal((await raw(me, '/api/account/avatar', '<svg onload=alert(1)>', 'image/jpeg')).status, 400);
  assert.equal((await raw(me, '/api/account/avatar', Buffer.alloc(600 * 1024, 0xff), 'image/jpeg')).status, 413);
  const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(64)]);
  const up = await raw(me, '/api/account/avatar', jpg, 'image/jpeg');
  assert.equal(up.status, 200);
  const url = (await up.json()).user.avatar;
  assert.match(url, new RegExp(`^/api/users/${id}/avatar\\?v=[0-9a-f]{16}$`));
  assert.equal((await me('/api/me')).body.user.avatar, url);
  const got = await raw(me, url);
  assert.equal(got.status, 200);
  assert.equal(got.headers.get('content-type'), 'image/jpeg');
  assert.equal(got.headers.get('x-content-type-options'), 'nosniff');
  assert.ok(Buffer.from(await got.arrayBuffer()).equals(jpg));

  // 상담에서 마주치지 않은 사람·비로그인에게는 안 보인다
  const stranger = client(); await stranger('/api/anon', {});
  assert.equal((await raw(stranger, url)).status, 404);
  assert.equal((await fetch(base + url)).status, 401);
  const adm = client();
  await adm('/api/login', { email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD });
  assert.equal((await raw(adm, url)).status, 200);

  // 상담을 맡은 상담사에게는 보이고, 메시지에도 사진 주소가 실린다
  const { id: cid } = (await me('/api/consultations', { category: '연애', title: '사진 테스트', body: '안녕하세요' })).body;
  assert.equal((await adm(`/api/consultations/${cid}/accept`, {})).status, 200);
  const msgs = (await adm(`/api/consultations/${cid}`)).body.messages;
  assert.equal(msgs[0].avatar, url);

  // 익명은 사진을 정할 수 없다
  const anon = client(); await anon('/api/anon', {});
  assert.equal((await raw(anon, '/api/account/avatar', jpg, 'image/jpeg')).status, 403);

  // 삭제
  assert.equal((await me('/api/account/avatar/delete', {})).body.user.avatar, null);
  assert.equal((await raw(me, url)).status, 404);
  assert.equal((await me('/api/me')).body.user.avatar, null);
});

// ── X 로그인: X API 는 가짜로 바꿔 끼운다 ──
const xauth = require('./xauth');
const xCalls = [];
let xUser;
xauth.http = async (u, opts = {}) => {
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const form = opts.body instanceof URLSearchParams ? opts.body : null;
  xCalls.push({ url: u, form });
  if (u.endsWith('/oauth2/token')) return form.get('code') === 'good' ? json(200, { access_token: 'tok-' + xUser.id }) : json(400, { error: 'invalid_request' });
  if (u.endsWith('/users/me')) return json(200, { data: xUser });
  if (u.endsWith('/oauth2/revoke')) return json(200, { revoked: true });
  return json(404, {});
};
// X 동의 화면까지 가서 state 를 받고, X 가 돌려보내는 콜백을 흉내 낸다 → 콜백이 보낸 곳
async function viaX(c, user, start = '/api/auth/x', code = 'good') {
  xUser = user;
  const r = await c.go(start);
  assert.equal(r.status, 302);
  const to = new URL(r.location, base);
  if (to.origin === base) return r.location; // X 로 가지 않고 끝남 (권한 없음 등)
  assert.equal(to.origin + to.pathname, 'https://x.com/i/oauth2/authorize');
  assert.equal(to.searchParams.get('code_challenge_method'), 'S256');
  const challenge = to.searchParams.get('code_challenge');
  const n = xCalls.length;
  const loc = (await c.go(`/api/auth/x/callback?code=${code}&state=${to.searchParams.get('state')}`)).location;
  const tok = xCalls.slice(n).find((x) => x.url.endsWith('/oauth2/token'));
  if (tok) assert.equal(crypto.createHash('sha256').update(tok.form.get('code_verifier')).digest('base64url'), challenge); // PKCE
  return loc;
}

test('X 로그인·가입·연결', async () => {
  assert.equal((await client()('/api/me')).body.social.x, true);
  const xa = { id: String(Date.now()) + '1', username: 'x_' + rnd(), name: '엑스 사용자 이름이 아주 길어서 스무 자를 넘어요' };

  // 처음 보는 X 계정 → 가입 화면으로, 약관 동의 없이는 가입 불가
  const me = client();
  assert.equal(await viaX(me, xa), '/signup?via=x');
  assert.equal(xCalls.at(-1).url.endsWith('/oauth2/revoke'), true); // 토큰은 바로 폐기
  assert.deepEqual((await me('/api/signup/x')).body.pending, { username: xa.username, name: xa.name });
  assert.equal((await client()('/api/signup/x')).body.pending, null);
  assert.equal((await client()('/api/signup/x', { nickname: '남', agree: true })).status, 400);
  assert.equal((await me('/api/signup/x', { nickname: '엑스', agree: false })).status, 400);
  assert.equal((await me('/api/signup/x', { nickname: '', agree: true })).status, 400);
  // 같은 X 계정으로 두 곳에서 동시에 가입하면 하나만 된다
  const twin = client();
  assert.equal(await viaX(twin, xa), '/signup?via=x');
  const su = await me('/api/signup/x', { nickname: '엑스', agree: true });
  assert.equal(su.status, 200); assert.equal(su.body.user.email, null); assert.equal(su.body.next, '/my');
  assert.equal((await twin('/api/signup/x', { nickname: '쌍둥이', agree: true })).status, 409);
  assert.equal((await me('/api/me')).body.user.nickname, '엑스');
  const acc = (await me('/api/account')).body.user;
  assert.equal(acc.has_password, false); assert.equal(acc.x.username, xa.username);

  // 다시 X 로그인하면 바로 그 회원 (next 는 같은 사이트 경로만)
  const again = client();
  assert.equal(await viaX(again, xa, '/api/auth/x?next=%2Fnew'), '/new');
  assert.equal((await again('/api/me')).body.user.id, su.body.user.id);
  assert.equal(await viaX(client(), xa, '/api/auth/x?next=%2F%2Fevil.example'), '/my');

  // state 가 없거나 다르거나 다시 쓰면 거부, X 에서 취소·토큰 실패
  const s1 = client();
  const st = new URL((await s1.go('/api/auth/x')).location).searchParams.get('state');
  assert.equal((await s1.go('/api/auth/x/callback?code=good&state=wrong')).location, '/login?xerr=expired');
  assert.equal((await s1.go(`/api/auth/x/callback?code=good&state=${st}`)).location, '/login?xerr=expired'); // 이미 지워짐
  assert.equal((await client().go('/api/auth/x/callback?code=good&state=x')).location, '/login?xerr=expired');
  const s2 = client();
  const st2 = new URL((await s2.go('/api/auth/x')).location).searchParams.get('state');
  assert.equal((await s2.go(`/api/auth/x/callback?error=access_denied&state=${st2}`)).location, '/login?xerr=denied');
  assert.equal(await viaX(client(), xa, '/api/auth/x', 'bad'), '/login?xerr=fail');

  // X 로만 로그인하는 회원: 마지막 로그인 방법은 끊을 수 없다 → 패스키를 등록하면 해제 가능
  assert.equal((await me('/api/account/x/unlink', {})).status, 400);
  const key = softPasskey(base);
  const ro = (await me('/api/passkey/register/options', {})).body;
  assert.equal(ro.user.name, '@' + xa.username);
  assert.equal((await me('/api/passkey/register/verify', { response: key.create(ro) })).status, 200);
  assert.equal((await me('/api/account/x/unlink', {})).status, 200);
  assert.equal((await me('/api/account')).body.user.x, null);
  assert.equal((await me('/api/account/x/unlink', {})).status, 404);
  assert.equal((await me('/api/passkeys/delete', { id: key.id })).status, 400); // 마지막 패스키
  // 해제한 X 로 로그인하면 새 가입으로 이어진다 → 다시 연결
  assert.equal(await viaX(client(), xa), '/signup?via=x');
  assert.equal(await viaX(me, xa, '/api/auth/x?link=1'), '/account?x=linked');
  assert.equal(await viaX(me, xa, '/api/auth/x?link=1'), '/account?x=linked'); // 이미 내 것
  assert.equal((await me('/api/passkeys/delete', { id: key.id })).status, 200);

  // X 로 가입한 회원이 이메일 로그인 추가 → 이메일로 로그인 가능
  const mine = rnd() + '@t.io';
  const taken = rnd() + '@t.io';
  const first = client();
  await first('/api/email/code', { email: taken });
  assert.equal((await first('/api/signup', { email: taken, password: 'password1', nickname: '먼저', code: lastCode(taken), agree: true })).status, 200);
  assert.equal((await me('/api/email/code', { email: taken })).status, 200); // 이미 가입된 이메일 → 안내 메일만
  assert.match(sent.at(-1).subject, /이미 가입된/);
  assert.equal((await me('/api/account/email', { email: taken, code: '000000', password: 'password1' })).status, 400);
  assert.equal((await me('/api/account/x/unlink', {})).status, 400); // 아직 X 뿐
  await me('/api/email/code', { email: mine });
  assert.equal((await me('/api/account/email', { email: mine, code: '000000', password: 'password1' })).status, 400);
  assert.equal((await me('/api/account/email', { email: mine, code: lastCode(mine), password: 'short' })).status, 400);
  const added = await me('/api/account/email', { email: mine, code: lastCode(mine), password: 'password1' });
  assert.equal(added.status, 200); assert.equal(added.body.user.email, mine);
  const acc2 = (await me('/api/account')).body.user;
  assert.equal(acc2.email, mine); assert.equal(acc2.has_password, true);
  assert.equal((await me('/api/account/email', { email: rnd() + '@t.io', code: '123456', password: 'password1' })).status, 400); // 이미 있음
  const byMail = client();
  assert.equal((await byMail('/api/login', { email: mine, password: 'password1' })).status, 200);
  assert.equal((await byMail('/api/me')).body.user.id, su.body.user.id);
  const guest = client(); await guest('/api/anon', {});
  assert.equal((await guest('/api/account/email', { email: rnd() + '@t.io', code: '123456', password: 'password1' })).status, 403);

  // 이메일 회원에 X 연결 → X 로 로그인 가능
  const email = rnd() + '@t.io';
  const em = client();
  await em('/api/email/code', { email });
  assert.equal((await em('/api/signup', { email, password: 'password1', nickname: '메일', code: lastCode(email), agree: true })).status, 200);
  assert.equal(await viaX(em, xa, '/api/auth/x?link=1'), '/account?xerr=taken'); // 남의 X
  const xb = { id: String(Date.now()) + '2', username: 'x_' + rnd(), name: 'B' };
  assert.equal(await viaX(em, xb, '/api/auth/x?link=1'), '/account?x=linked');
  const xc = { id: String(Date.now()) + '3', username: 'x_' + rnd(), name: 'C' };
  assert.equal(await viaX(em, xc, '/api/auth/x?link=1'), '/account?xerr=already'); // 회원당 X 하나
  assert.equal((await em('/api/account')).body.user.has_password, true);
  const byX = client();
  assert.equal(await viaX(byX, { ...xb, username: xb.username + '_new' }), '/my');
  assert.equal((await byX('/api/me')).body.user.email, email);
  assert.equal((await em('/api/account')).body.user.x.username, xb.username + '_new'); // 바뀐 X 아이디 반영
  assert.equal((await em('/api/account/x/unlink', {})).status, 200); // 비밀번호가 있으니 해제 가능

  // 비로그인·익명은 연결 불가, 관리자 회원 검색에 X 아이디
  assert.equal(await viaX(client(), xc, '/api/auth/x?link=1'), '/login?next=%2Faccount');
  const anon = client(); await anon('/api/anon', {});
  assert.equal(await viaX(anon, xc, '/api/auth/x?link=1'), '/login?next=%2Faccount');
  const adm = client();
  await adm('/api/login', { email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD });
  const found = (await adm('/api/admin/users?q=' + encodeURIComponent(xa.username))).body;
  assert.equal(found.length, 1); assert.equal(found[0].x_username, xa.username);

  // 정지된 회원은 X 로도 로그인 불가
  assert.equal((await adm('/api/admin/users/' + su.body.user.id, { banned: true })).status, 200);
  assert.equal(await viaX(client(), xa), '/login?xerr=banned');
  for (const page of ['/login', '/signup', '/account']) assert.match(await (await fetch(base + page)).text(), /<script src="\/app\.js\?v=\w+">/, page); // 내용 해시(?v=)가 붙어 나간다
});

// ── 디스코드 로그인: 디스코드 API 도 가짜로 바꿔 끼운다 ──
const discordauth = require('./discordauth');
const dCalls = [];
let dUser;
discordauth.http = async (u, opts = {}) => {
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const form = opts.body instanceof URLSearchParams ? opts.body : null;
  dCalls.push({ url: u, form, auth: opts.headers?.Authorization });
  if (u.endsWith('/oauth2/token')) return form.get('code') === 'good' ? json(200, { access_token: 'dtok-' + dUser.id }) : json(400, { error: 'invalid_grant' });
  if (u.endsWith('/users/@me')) return json(200, dUser);
  if (u.endsWith('/oauth2/token/revoke')) return json(200, {});
  return json(404, {});
};
async function viaDiscord(c, user, start = '/api/auth/discord', code = 'good') {
  dUser = user;
  const r = await c.go(start);
  assert.equal(r.status, 302);
  const to = new URL(r.location, base);
  if (to.origin === base) return r.location;
  assert.equal(to.origin + to.pathname, 'https://discord.com/oauth2/authorize');
  assert.equal(to.searchParams.get('scope'), 'identify');
  return (await c.go(`/api/auth/discord/callback?code=${code}&state=${to.searchParams.get('state')}`)).location;
}

test('디스코드 로그인·가입·연결', async () => {
  const social = (await client()('/api/me')).body.social;
  assert.equal(social.discord, true); assert.equal(social.x, true);
  const da = { id: String(Date.now()) + '7', username: 'd_' + rnd(), discriminator: '0', global_name: '디코 사용자' };

  // 처음 보는 디스코드 계정 → 가입 화면, 토큰은 비밀키로 바꾸고 바로 폐기
  const me = client();
  assert.equal(await viaDiscord(me, da), '/signup?via=discord');
  const tok = dCalls.find((x) => x.url.endsWith('/oauth2/token'));
  assert.equal(tok.auth, 'Basic ' + Buffer.from('discord-test-client:discord-test-secret').toString('base64'));
  assert.equal(dCalls.at(-1).url.endsWith('/oauth2/token/revoke'), true);
  assert.deepEqual((await me('/api/signup/discord')).body.pending, { username: da.username, name: da.global_name });
  assert.equal((await me('/api/signup/x')).body.pending, null); // 다른 서비스의 가입으로는 못 쓴다
  assert.equal((await me('/api/signup/x', { nickname: '엑스', agree: true })).status, 400);
  assert.equal((await me('/api/signup/nope')).status, 404);
  const su = await me('/api/signup/discord', { nickname: '디코', agree: true });
  assert.equal(su.status, 200); assert.equal(su.body.user.email, null);
  const acc = (await me('/api/account')).body.user;
  assert.equal(acc.discord.username, da.username); assert.equal(acc.x, null);

  // 다시 로그인하면 바로 그 회원, 예전 방식 사용자명(이름#1234)은 태그까지 저장
  const again = client();
  assert.equal(await viaDiscord(again, { ...da, username: 'old', discriminator: '1234' }, '/api/auth/discord?next=%2Fnew'), '/new');
  assert.equal((await again('/api/me')).body.user.id, su.body.user.id);
  assert.equal((await me('/api/account')).body.user.discord.username, 'old#1234');

  // X 로 시작한 state 로는 디스코드 콜백을 통과할 수 없다
  const s1 = client();
  const st = new URL((await s1.go('/api/auth/x')).location).searchParams.get('state');
  assert.equal((await s1.go(`/api/auth/discord/callback?code=good&state=${st}`)).location, '/login?discorderr=expired');
  const s2 = client();
  const st2 = new URL((await s2.go('/api/auth/discord')).location).searchParams.get('state');
  assert.equal((await s2.go(`/api/auth/discord/callback?error=access_denied&state=${st2}`)).location, '/login?discorderr=denied');
  assert.equal(await viaDiscord(client(), da, '/api/auth/discord', 'bad'), '/login?discorderr=fail');

  // 디스코드뿐이면 해제 불가 → X 를 더 연결하면 디스코드 해제 가능, 그러면 X 가 마지막
  assert.equal((await me('/api/account/discord/unlink', {})).status, 400);
  const xa = { id: String(Date.now()) + '8', username: 'x_' + rnd(), name: 'X' };
  assert.equal(await viaX(me, xa, '/api/auth/x?link=1'), '/account?x=linked');
  assert.equal((await me('/api/account/discord/unlink', {})).status, 200);
  assert.equal((await me('/api/account')).body.user.discord, null);
  assert.equal((await me('/api/account/x/unlink', {})).status, 400);
  // 다시 연결, 남의 디스코드·두 번째 디스코드는 안 된다
  assert.equal(await viaDiscord(me, da, '/api/auth/discord?link=1'), '/account?discord=linked');
  const email = rnd() + '@t.io';
  const em = client();
  await em('/api/email/code', { email });
  assert.equal((await em('/api/signup', { email, password: 'password1', nickname: '메일', code: lastCode(email), agree: true })).status, 200);
  assert.equal(await viaDiscord(em, da, '/api/auth/discord?link=1'), '/account?discorderr=taken');
  const db = { id: String(Date.now()) + '9', username: 'd_' + rnd(), discriminator: '0', global_name: null };
  assert.equal(await viaDiscord(em, db, '/api/auth/discord?link=1'), '/account?discord=linked');
  const dc = { id: String(Date.now()) + '0', username: 'd_' + rnd(), discriminator: '0' };
  assert.equal(await viaDiscord(em, dc, '/api/auth/discord?link=1'), '/account?discorderr=already');
  assert.equal(await viaDiscord(client(), dc, '/api/auth/discord?link=1'), '/login?next=%2Faccount');

  // 관리자 회원 검색에 디스코드 사용자명, 정지된 회원은 디스코드로도 로그인 불가
  const adm = client();
  await adm('/api/login', { email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD });
  const found = (await adm('/api/admin/users?q=' + encodeURIComponent(db.username))).body;
  assert.equal(found.length, 1); assert.equal(found[0].discord_username, db.username);
  assert.equal((await adm('/api/admin/users/' + su.body.user.id, { banned: true })).status, 200);
  assert.equal(await viaDiscord(client(), da), '/login?discorderr=banned');
});

test('익명 상담', async () => {
  const adm = client();
  await adm('/api/login', { email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD });
  const signup = async (nickname) => {
    const call = client(), email = rnd() + '@t.io';
    await call('/api/email/code', { email });
    assert.equal((await call('/api/signup', { email, password: 'password1', nickname, code: lastCode(email), agree: true })).status, 200);
    return call;
  };
  const co = await signup('가림상담');
  await applyAs(co);
  const app = (await adm('/api/admin/applications')).body.find((x) => x.nickname === '가림상담' && x.status === 'pending');
  await adm(`/api/admin/applications/${app.id}/approve`, {});
  const nick = '숨은회원' + rnd();
  const me = await signup(nick);
  const meId = (await me('/api/me')).body.user.id;
  const raw = (call, path, body, type) => fetch(base + path, {
    method: body === undefined ? 'GET' : 'POST', headers: { cookie: call.cookie(), ...(type && { 'Content-Type': type }) }, body,
  });
  const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(64)]);
  const pic = (await (await raw(me, '/api/account/avatar', jpg, 'image/jpeg')).json()).user.avatar;

  const cid = (await me('/api/consultations', { category: '연애', title: '익명 고민', body: '아무도 모르게', anonymous: true })).body.id;
  // 대기열: 상담사에겐 '익명', 회원 번호도 없다
  const w = (await co('/api/consultations/waiting')).body.find((x) => x.id === cid);
  assert.equal(w.client_name, '익명'); assert.equal(w.client_id, null); assert.ok(w.anonymous);
  assert.equal((await raw(co, pic)).status, 404); // 대기 중 상담으로도 사진을 볼 수 없다
  assert.equal((await co(`/api/consultations/${cid}/accept`, {})).status, 200);
  assert.equal((await raw(co, pic)).status, 404); // 맡은 뒤에도

  let d = (await co(`/api/consultations/${cid}`)).body;
  assert.equal(d.consultation.client_name, '익명'); assert.equal(d.consultation.client_id, null);
  assert.deepEqual([d.messages[0].nickname, d.messages[0].sender_id, d.messages[0].avatar], ['익명', 0, null]);
  assert.ok(!JSON.stringify(d).includes(nick) && !JSON.stringify(d).includes(`"client_id":${meId}`));
  assert.equal((await co('/api/consultations/mine')).body.find((x) => x.id === cid).client_name, '익명');
  // 상담 기록: 이름 가림 + 닉네임으로 검색해도 안 나온다
  const rec = (await co('/api/records')).body.rows.find((x) => x.id === cid);
  assert.equal(rec.client_name, '익명'); assert.equal(rec.client_id, null);
  assert.equal((await co('/api/records?q=' + encodeURIComponent(nick))).body.rows.length, 0);

  // 내담자 본인만 그대로 본다. 관리자에게도 가린다
  d = (await me(`/api/consultations/${cid}`)).body;
  assert.equal(d.consultation.client_name, nick); assert.equal(d.messages[0].sender_id, meId);
  d = (await adm(`/api/consultations/${cid}`)).body;
  assert.equal(d.consultation.client_name, '익명'); assert.equal(d.consultation.client_id, null);
  assert.deepEqual([d.messages[0].nickname, d.messages[0].sender_id, d.messages[0].avatar], ['익명', 0, null]);
  assert.ok(!JSON.stringify(d).includes(nick));
  const ac = (await adm('/api/admin/consultations')).body.find((x) => x.id === cid);
  assert.ok(ac.anonymous); assert.equal(ac.client_name, '익명'); assert.equal(ac.client_id, null); assert.equal(ac.client_banned, false);
  assert.ok(!(await adm('/api/records?q=' + encodeURIComponent(nick))).body.rows.some((x) => x.id === cid));
  assert.equal((await adm('/api/records')).body.rows.find((x) => x.id === cid).client_name, '익명');

  // 실시간: 상담사·관리자 소켓 모두 가린 메시지
  const sock = (call) => new Promise((resolve) => {
    const s = ioc(base, { extraHeaders: { cookie: call.cookie() }, transports: ['websocket'] });
    s.on('connect', () => s.emit('join', cid, () => resolve(s)));
  });
  const [sc, sa, sm] = await Promise.all([sock(co), sock(adm), sock(me)]);
  const next = (s) => new Promise((r) => s.once('msg', r));
  const got = Promise.all([next(sc), next(sa)]);
  assert.ok((await new Promise((r) => sm.emit('send', { id: cid, body: '실시간 익명' }, r))).ok);
  const [mc, ma] = await got;
  assert.deepEqual([mc.nickname, mc.sender_id, mc.avatar], ['익명', 0, null]);
  assert.deepEqual([ma.nickname, ma.sender_id, ma.avatar], ['익명', 0, null]);
  [sc, sa, sm].forEach((s) => s.close());

  // 처벌: 관리자는 누군지 모른 채 상담에서 내담자를 정지하고, 그때 처벌 기록에 누군지 남는다
  assert.equal((await co(`/api/admin/consultations/${cid}/ban`, { reason: '규칙 위반' })).status, 403);
  assert.equal((await adm(`/api/admin/consultations/${cid}/ban`, {})).status, 400); // 사유 필수
  assert.ok(!(await adm('/api/admin/sanctions')).body.some((x) => x.user_id === meId));
  const ban = await adm(`/api/admin/consultations/${cid}/ban`, { reason: '욕설' });
  assert.equal(ban.status, 200); assert.equal(ban.body.user.nickname, nick); assert.equal(ban.body.user.id, meId);
  assert.equal((await adm(`/api/consultations/${cid}`)).body.consultation.client_name, '익명'); // 상담 화면은 계속 가림
  assert.ok((await adm('/api/admin/consultations')).body.find((x) => x.id === cid).client_banned);
  assert.equal((await adm(`/api/admin/consultations/${cid}/ban`, { reason: '또' })).status, 409);
  const sx = (await adm('/api/admin/sanctions')).body.find((x) => x.user_id === meId);
  assert.deepEqual([sx.action, sx.nickname, sx.consultation_id, sx.reason, !!sx.anonymous, !!sx.banned], ['ban', nick, cid, '욕설', true, true]);
  assert.equal((await me('/api/me')).body.user, null); // 정지되면 바로 로그아웃
  // 회원 탭에서 정지 해제해도 기록에 남는다
  assert.equal((await adm('/api/admin/users/' + meId, { banned: false })).status, 200);
  const after = (await adm('/api/admin/sanctions')).body.filter((x) => x.user_id === meId);
  assert.deepEqual(after.map((x) => x.action), ['unban', 'ban']); assert.ok(!after[0].banned);

  // 익명으로 고르지 않으면 평소처럼 보이고, 가입 없이 쓰는 익명 이용자는 표시하지 않는다
  const plain = (await me('/api/consultations', { category: '연애', title: '공개 고민', body: '보여도 돼요' })).body.id;
  assert.equal((await co('/api/consultations/waiting')).body.find((x) => x.id === plain).client_name, nick);
  const guest = client(); await guest('/api/anon', {});
  const gid = (await guest('/api/consultations', { category: '연애', title: '손님', body: '안녕', anonymous: true })).body.id;
  assert.ok(!(await adm(`/api/consultations/${gid}`)).body.consultation.anonymous);
});

test('알림', async () => {
  const adm = client();
  await adm('/api/login', { email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD });
  const signup = async (nickname) => {
    const call = client(), email = rnd() + '@t.io';
    await call('/api/email/code', { email });
    assert.equal((await call('/api/signup', { email, password: 'password1', nickname, code: lastCode(email), agree: true })).status, 200);
    return call;
  };
  const notes = async (call) => (await call('/api/notifications')).body;
  const find = async (call, kind, cid) => (await notes(call)).items.find((x) => x.kind === kind && (cid === undefined || x.link === `/chat?id=${cid}`));
  assert.equal((await client()('/api/notifications')).status, 401);

  // 지원 → 관리자에게, 승인 → 지원자에게
  const coNick = '알림상담' + rnd();
  const co = await signup(coNick);
  await applyAs(co);
  const an = (await notes(adm)).items.find((x) => x.kind === 'app_new' && x.text.includes(coNick));
  assert.ok(an && !an.read); assert.equal(an.link, '/interviews');
  const app = (await adm('/api/admin/applications')).body.find((x) => x.nickname === coNick && x.status === 'pending');
  await adm(`/api/admin/applications/${app.id}/approve`, {});
  assert.ok(await find(co, 'app_approved'));

  // 익명 상담 요청 → 상담사·관리자에게 '새 상담 요청', 본인에겐 없음
  const nick = '알림회원' + rnd();
  const me = await signup(nick);
  const cid = (await me('/api/consultations', { category: '연애', title: '알림 고민', body: '첫 메시지', anonymous: true })).body.id;
  assert.ok(await find(co, 'new_case', cid)); assert.ok(await find(adm, 'new_case', cid));
  assert.ok(!(await find(me, 'new_case', cid)));
  // 수락 → 내담자에게 '맡았어요', 다른 사람의 '새 상담 요청'은 사라진다
  assert.equal((await co(`/api/consultations/${cid}/accept`, {})).status, 200);
  const acc = await find(me, 'accepted', cid);
  assert.ok(acc.text.includes(coNick) && acc.text.includes('알림 고민'));
  assert.ok(!(await find(adm, 'new_case', cid)) && !(await find(co, 'new_case', cid)));

  // 새 메시지: 상대가 상담 화면을 열어 두지 않았을 때만, 읽지 않은 동안은 한 줄로 묶인다
  const sock = (call) => new Promise((resolve) => {
    const s = ioc(base, { extraHeaders: { cookie: call.cookie() }, transports: ['websocket'] });
    s.on('connect', () => resolve(s));
  });
  const [sm, sc] = await Promise.all([sock(me), sock(co)]);
  await new Promise((r) => sm.emit('visible', true, r)); // 내담자는 채팅 화면을 보고 있다
  await new Promise((r) => sm.emit('join', cid, r));
  const live = new Promise((r) => sc.once('notify', r)); // 상담사의 열린 화면(종)으로 바로 온다
  const say = (s, body) => new Promise((r) => s.emit('send', { id: cid, body }, r));
  assert.ok((await say(sm, '하나')).ok);
  const pushed = await live;
  assert.equal(pushed.kind, 'message'); assert.ok(pushed.text.includes('익명님') && !pushed.text.includes(nick), '익명 상담은 이름을 가린다');
  assert.ok((await say(sm, '둘')).ok);
  let m = await find(co, 'message', cid);
  assert.equal(m.n, 2); assert.match(m.text, /2개/);
  assert.equal((await co('/api/notifications')).body.items.filter((x) => x.kind === 'message' && x.link === `/chat?id=${cid}`).length, 1);
  // 상담사도 방에 들어와서(채팅 화면) 보고 있으면 내담자에게서 오는 알림은 더 쌓이지 않고, 상담사가 보낸 건 방에 있는 내담자에게 알리지 않는다
  await new Promise((r) => sc.emit('join', cid, r));
  await new Promise((r) => sc.emit('visible', false, r)); // 채팅 탭을 열어 뒀어도 다른 화면을 보고 있으면 알린다
  assert.ok((await say(sm, '셋')).ok);
  assert.equal((await find(co, 'message', cid)).n, 3);
  await new Promise((r) => sc.emit('visible', true, r));
  assert.ok((await say(sm, '넷')).ok);
  assert.equal((await find(co, 'message', cid)).n, 3);
  assert.ok((await say(sc, '답장')).ok);
  assert.ok(!(await find(me, 'message', cid)));
  // 상담을 열어 보면 그 상담 알림은 읽음, 그 회원의 다른 화면에도 알린다
  const syncd = new Promise((r) => sc.on('notify', (x) => x === null && r()));
  await co(`/api/consultations/${cid}`);
  await syncd;
  m = await find(co, 'message', cid);
  assert.ok(m.read);
  // 안 읽은 수 · 하나 읽음 · 모두 읽음 · 남의 알림은 못 건드림
  const before = (await notes(me)).unread;
  assert.ok(before >= 1);
  const one = (await notes(me)).items.find((x) => !x.read);
  assert.equal((await co('/api/notifications/read', { id: one.id })).status, 200);
  assert.equal((await notes(me)).unread, before, '다른 회원 알림은 읽음 처리되지 않는다');
  assert.equal((await me('/api/notifications/read', { id: one.id })).status, 200);
  assert.equal((await notes(me)).unread, before - 1);
  assert.equal((await me('/api/notifications/read', { id: 'x' })).status, 400);
  await me('/api/notifications/read', { all: true });
  assert.equal((await notes(me)).unread, 0);

  // 종료 → 상대방에게 (종료한 본인에겐 없음), 내담자에겐 후기 안내
  sm.close(); sc.close();
  assert.equal((await co(`/api/consultations/${cid}/close`, {})).status, 200);
  assert.match((await find(me, 'closed', cid)).text, /후기/);
  assert.ok(!(await find(co, 'closed', cid)));
  // 반려
  const rejNick = '알림반려' + rnd();
  const other = await signup(rejNick);
  await applyAs(other);
  const app2 = (await adm('/api/admin/applications')).body.find((x) => x.nickname === rejNick && x.status === 'pending');
  await adm(`/api/admin/applications/${app2.id}/reject`, {});
  assert.equal((await find(other, 'app_rejected')).link, '/my');
});

test('웹 푸시', async () => {
  const adm = client();
  await adm('/api/login', { email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD });
  const g = client();
  await g('/api/anon', {});
  assert.equal((await g('/api/notifications')).body.push, process.env.VAPID_PUBLIC_KEY);
  const keys = () => ({ p256dh: crypto.createECDH('prime256v1').generateKeys().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') });
  const ep = 'https://fcm.googleapis.com/fcm/send/' + rnd();
  // 알려진 푸시 서비스 주소만 (서버가 대신 요청을 보내므로)
  for (const endpoint of ['http://fcm.googleapis.com/x', 'https://evil.example/x', 'https://fcm.googleapis.com:8443/x', 'https://127.0.0.1/x', 'https://fcm.googleapis.com.evil.example/x'])
    assert.equal((await g('/api/push/subscribe', { endpoint, keys: keys() })).status, 400, endpoint);
  assert.equal((await g('/api/push/subscribe', { endpoint: ep, keys: { p256dh: 'abc', auth: 'def' } })).status, 400);
  assert.equal((await client()('/api/push/subscribe', { endpoint: ep, keys: keys() })).status, 401);
  assert.equal((await g('/api/push/subscribe', { endpoint: ep, keys: keys() })).status, 200);
  assert.equal((await g('/api/push/subscribe', { endpoint: 'https://web.push.apple.com/' + rnd(), keys: keys() })).status, 200);

  const until = async (fn) => { for (let i = 0; i < 50; i++) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 40)); } return false; };
  const to = (endpoint) => pushed.filter((p) => p.sub.endpoint === endpoint);
  const ask = async (title) => (await g('/api/consultations', { category: '연애', title, body: '내용' })).body.id;

  // 사이트를 보고 있지 않으면 기기로 푸시 — 상담 제목·이름은 넣지 않는다
  const cid = await ask('푸시비밀제목');
  await adm(`/api/consultations/${cid}/accept`, {});
  assert.ok(await until(() => to(ep).length === 1));
  const p = to(ep)[0].payload;
  assert.deepEqual([p.title, p.body, p.link], ['Love Design', '상담사가 상담을 맡았어요.', `/chat?id=${cid}`]);
  assert.ok(!JSON.stringify(p).includes('푸시비밀제목'));

  // 사이트를 보고 있으면 종 알림만
  const s = ioc(base, { extraHeaders: { cookie: g.cookie() }, transports: ['websocket'] });
  await new Promise((r) => s.on('connect', r));
  await new Promise((r) => s.emit('visible', true, r));
  const got = new Promise((r) => s.on('notify', (x) => x && r(x)));
  await adm(`/api/consultations/${cid}/close`, {});
  assert.equal((await got).kind, 'closed');
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(to(ep).length, 1);
  s.close();

  // 다른 기기 로그아웃 뒤엔 그 전에 등록한 기기로 보내지 않는다 → 다시 등록하면 받는다
  await g('/api/account/logout-others', {});
  const cid2 = await ask('두번째');
  await adm(`/api/consultations/${cid2}/accept`, {});
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(to(ep).length, 1);
  assert.equal((await g('/api/push/subscribe', { endpoint: ep, keys: keys() })).status, 200);
  await adm(`/api/consultations/${cid2}/close`, {});
  assert.ok(await until(() => to(ep).length === 2));

  // 푸시 서비스가 410(구독 없음)이면 지운다
  const gone = 'https://fcm.googleapis.com/fcm/send/gone-' + rnd();
  await g('/api/push/subscribe', { endpoint: gone, keys: keys() });
  const count = async (endpoint) => (await pool.query('SELECT COUNT(*) AS n FROM push_subscriptions WHERE endpoint = ?', [endpoint]))[0][0].n;
  await adm(`/api/consultations/${await ask('세번째')}/accept`, {});
  assert.ok(await until(async () => (await count(gone)) === 0));

  // 같은 브라우저로 다른 회원이 켜면 그 회원 것으로 바뀐다, 끄면(로그아웃) 지워진다
  const h = client(); await h('/api/anon', {});
  await h('/api/push/subscribe', { endpoint: ep, keys: keys() });
  const [[row]] = await pool.query('SELECT user_id FROM push_subscriptions WHERE endpoint = ?', [ep]);
  assert.equal(row.user_id, (await h('/api/me')).body.user.id);
  await g('/api/push/unsubscribe', { endpoint: ep });
  assert.equal(await count(ep), 1, '남의 구독은 지울 수 없다');
  await h('/api/push/unsubscribe', { endpoint: ep });
  assert.equal(await count(ep), 0);
  for (const f of ['/manifest.webmanifest', '/sw.js', '/icon-192.png', '/icon-512.png', '/icon-maskable.png'])
    assert.equal((await fetch(base + f)).status, 200, f);
});

test('상담사 면접', async () => {
  const adm = client();
  await adm('/api/login', { email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD });
  const admId = (await adm('/api/me')).body.user.id;
  const signup = async (nickname) => {
    const call = client(), email = rnd() + '@t.io';
    await call('/api/email/code', { email });
    assert.equal((await call('/api/signup', { email, password: 'password1', nickname, code: lastCode(email), agree: true })).status, 200);
    call.id = (await call('/api/me')).body.user.id;
    return call;
  };
  const notes = async (call) => (await call('/api/notifications')).body.items;
  const soon = (h = 24) => new Date(Date.now() + h * 3600 * 1000).toISOString();

  // 관리자가 면접관 역할을 준다 → 상담사 일도 하고 면접 화면도 쓴다
  const ivNick = '면접관' + rnd(), iv = await signup(ivNick);
  const iv2 = await signup('면접관2' + rnd());
  for (const x of [iv, iv2]) assert.equal((await adm('/api/admin/users/' + x.id, { role: 'interviewer' })).status, 200);
  assert.equal((await iv('/api/me')).body.user.role, 'interviewer');
  assert.equal((await iv('/api/consultations/waiting')).status, 200);
  assert.ok((await adm('/api/admin/users?role=interviewer')).body.some((x) => x.id === iv.id));

  // 지원 → 면접관에게도 알림, 심사 중에는 다시 지원할 수 없다
  const apNick = '지원자' + rnd(), ap = await signup(apNick);
  assert.equal((await applyAs(ap)).status, 200);
  const an = (await notes(iv)).find((x) => x.kind === 'app_new' && x.text.includes(apNick));
  assert.ok(an); assert.equal(an.link, '/interviews');
  const list = await iv('/api/interviews');
  assert.equal(list.status, 200);
  const row = list.body.rows.find((x) => x.nickname === apNick);
  assert.equal(row.status, 'pending'); assert.equal(row.interview, null);
  assert.equal(row.email, undefined, '면접관에겐 이메일을 보이지 않는다');
  assert.ok((await adm('/api/interviews')).body.rows.find((x) => x.id === row.id).email);
  assert.ok(list.body.interviewers.some((x) => x.id === iv.id) && list.body.interviewers.some((x) => x.id === admId));
  const aid = row.id;
  // 일반 회원·상담사·지원자는 면접 목록·면접 잡기 불가, 면접이 잡히기 전엔 면접실도 없다
  assert.equal((await ap('/api/interviews')).status, 403);
  assert.equal((await ap(`/api/interviews/${aid}/schedule`, { at: soon() })).status, 403);
  assert.equal((await ap(`/api/interviews/${aid}`)).status, 403);

  // 면접관이 스스로 맡는다 (일시 검사), 다른 사람을 면접관으로 정할 수는 없다
  assert.equal((await iv(`/api/interviews/${aid}/schedule`, {})).status, 400);
  assert.equal((await iv(`/api/interviews/${aid}/schedule`, { at: new Date(Date.now() - 86400000).toISOString() })).status, 400);
  assert.equal((await iv(`/api/interviews/${aid}/schedule`, { at: soon(24 * 100) })).status, 400);
  assert.equal((await iv(`/api/interviews/${aid}/schedule`, { at: soon(), interviewer: iv2.id })).status, 403);
  const at = soon();
  assert.equal((await iv(`/api/interviews/${aid}/schedule`, { at, note: '채팅으로 30분' })).status, 200);
  // 이미 맡은 면접은 다른 면접관이 가져갈 수 없다
  assert.equal((await iv2(`/api/interviews/${aid}/schedule`, { at: soon() })).status, 403);
  const set = (await notes(ap)).find((x) => x.kind === 'itv_set');
  assert.ok(set.text.includes(ivNick)); assert.equal(set.link, '/my');
  const [mine] = (await ap('/api/apply')).body;
  assert.equal(mine.status, 'interview'); assert.equal(mine.interviewer_name, ivNick); assert.equal(mine.note, '채팅으로 30분');
  assert.equal(new Date(mine.scheduled_at).getTime(), Math.floor(new Date(at).getTime() / 1000) * 1000);
  assert.equal((await applyAs(ap)).status, 409);

  // 면접실: 지원자와 면접관·관리자 모두 볼 수 있다 (맡지 않은 면접관도 보면서 평가한다)
  assert.equal((await ap(`/api/interviews/${aid}`)).status, 200);
  assert.equal((await iv(`/api/interviews/${aid}`)).status, 200);
  assert.equal((await adm(`/api/interviews/${aid}`)).status, 200);
  assert.equal((await iv2(`/api/interviews/${aid}`)).status, 200);
  assert.equal((await client()(`/api/interviews/${aid}`)).status, 401);
  // 서로 프로필 사진도 볼 수 있는 사이가 된다
  await pool.query("INSERT INTO avatars (user_id, mime, data) VALUES (?, 'image/png', ?) ON DUPLICATE KEY UPDATE data = VALUES(data)", [iv.id, Buffer.from('x')]);
  assert.equal((await ap(`/api/users/${iv.id}/avatar`)).status, 200);
  assert.equal((await iv2(`/api/users/${ap.id}/avatar`)).status, 404);

  // 실시간 면접 채팅: 지원자·맡은 면접관만 말하고, 다른 면접관·관리자는 보기만
  const sock = (call) => new Promise((resolve) => {
    const s = ioc(base, { extraHeaders: { cookie: call.cookie() }, transports: ['websocket'] });
    s.on('connect', () => resolve(s));
  });
  const [sa, si, sd, s2] = await Promise.all([ap, iv, adm, iv2].map(sock));
  const join = (s) => new Promise((r) => s.emit('ijoin', aid, r));
  assert.ok((await join(sa)).ok && (await join(si)).ok && (await join(sd)).ok && (await join(s2)).ok);
  const got = new Promise((r) => sa.on('imsg', r));
  const watched = new Promise((r) => s2.on('imsg', r));
  assert.ok((await new Promise((r) => si.emit('isend', { id: aid, body: '면접 시작할게요' }, r))).ok);
  const m = await got;
  assert.equal(m.body, '면접 시작할게요'); assert.equal(m.sender_id, iv.id); assert.equal(m.application_id, aid);
  assert.ok((await new Promise((r) => sa.emit('isend', { id: aid, body: '네 안녕하세요' }, r))).ok);
  assert.ok((await new Promise((r) => sd.emit('isend', { id: aid, body: '관리자' }, r))).error);
  assert.ok((await new Promise((r) => s2.emit('isend', { id: aid, body: '침입' }, r))).error);
  const room = (await ap(`/api/interviews/${aid}`)).body;
  assert.deepEqual(room.messages.map((x) => x.body), ['면접 시작할게요', '네 안녕하세요']);
  assert.equal((await watched).body, '면접 시작할게요', '맡지 않은 면접관도 실시간으로 본다');

  // 평가: 면접관·관리자 누구나 저마다 100점 만점으로 매기고 평균으로 본다. 지원자에게는 보이지 않는다
  assert.equal((await ap(`/api/interviews/${aid}/evaluate`, { score: 50, verdict: 'pass' })).status, 403);
  for (const score of [101, -1, 50.5, '', null, '팔십'])
    assert.equal((await iv(`/api/interviews/${aid}/evaluate`, { score, verdict: 'pass' })).status, 400, String(score));
  assert.equal((await iv(`/api/interviews/${aid}/evaluate`, { score: 80, verdict: 'maybe' })).status, 400);
  const ev = await iv(`/api/interviews/${aid}/evaluate`, { score: 80, verdict: 'pass', comment: '경청을 잘함' });
  assert.equal(ev.status, 200); assert.equal(ev.body.score_avg, 80); assert.equal(ev.body.eval_count, 1);
  assert.equal(ev.body.evaluations[0].judge_id, iv.id); assert.equal(ev.body.evaluations[0].judge_name, ivNick);
  // 처음 남기면 관리자에게 알림
  assert.ok((await notes(adm)).find((x) => x.kind === 'itv_eval' && x.text.includes(ivNick)));
  // 맡지 않은 면접관과 관리자도 평가한다 → 평균 (80 + 65 + 0) / 3
  assert.equal((await iv2(`/api/interviews/${aid}/evaluate`, { score: 65, verdict: 'hold', comment: '조금 더 보고 싶음' })).status, 200);
  const ev3 = await adm(`/api/interviews/${aid}/evaluate`, { score: 0, verdict: 'fail' });
  assert.equal(ev3.body.eval_count, 3); assert.equal(ev3.body.score_avg, 48.3);
  // 자기 평가를 고치면 그 1개만 바뀌고, 알림은 다시 가지 않는다 → (100 + 65 + 0) / 3
  const evNotes = async () => (await notes(adm)).filter((x) => x.kind === 'itv_eval').length;
  const n0 = await evNotes();
  const ev4 = await iv(`/api/interviews/${aid}/evaluate`, { score: 100, verdict: 'pass', comment: '경청을 정말 잘함' });
  assert.equal(ev4.body.eval_count, 3); assert.equal(ev4.body.score_avg, 55);
  assert.equal(await evNotes(), n0);
  const judgeView = (await iv2(`/api/interviews/${aid}`)).body.application;
  assert.equal(judgeView.score_avg, 55);
  const byJudge = (list) => list.map((e) => [e.judge_id, e.score, e.verdict]).sort((x, y) => x[0] - y[0]);
  assert.deepEqual(byJudge(judgeView.evaluations), byJudge([{ judge_id: iv.id, score: 100, verdict: 'pass' },
    { judge_id: iv2.id, score: 65, verdict: 'hold' }, { judge_id: admId, score: 0, verdict: 'fail' }]));
  const listRow = (await iv('/api/interviews')).body.rows.find((x) => x.id === aid);
  assert.equal(listRow.score_avg, 55); assert.equal(listRow.eval_count, 3);
  const seen = (await ap(`/api/interviews/${aid}`)).body.application;
  assert.equal(seen.evaluations, undefined); assert.equal(seen.score_avg, undefined); assert.equal(seen.eval_count, undefined);
  assert.equal(JSON.stringify((await ap('/api/apply')).body).includes('경청'), false);
  const adRow = (await adm('/api/admin/applications')).body.find((x) => x.id === aid);
  assert.equal(adRow.status, 'interview'); assert.equal(adRow.score_avg, 55); assert.equal(adRow.eval_count, 3); assert.equal(adRow.interviewer_name, ivNick);

  // 관리자는 면접관을 바꿀 수 있다 → 새 면접관에게 알림, 앞 면접관은 더 말할 수 없다 (보기·평가는 다른 면접관처럼)
  assert.equal((await adm(`/api/interviews/${aid}/schedule`, { at: soon(48), interviewer: ap.id })).status, 400, '지원자는 면접관이 될 수 없다');
  assert.equal((await adm(`/api/interviews/${aid}/schedule`, { at: soon(48), interviewer: iv2.id })).status, 200);
  assert.ok((await notes(iv2)).find((x) => x.kind === 'itv_assigned' && x.text.includes(apNick)));
  assert.equal((await iv(`/api/interviews/${aid}`)).status, 200);
  assert.equal((await iv(`/api/interviews/${aid}/evaluate`, { score: 90, verdict: 'pass' })).status, 200);
  assert.ok((await new Promise((r) => s2.emit('isend', { id: aid, body: '면접관이 바뀌었어요' }, r))).ok);
  assert.ok((await new Promise((r) => si.emit('isend', { id: aid, body: '앞 면접관' }, r))).error);

  // 관리자가 승인 → 상담사, 면접실은 닫힌다 (기록은 남는다)
  assert.equal((await iv(`/api/admin/applications/${aid}/approve`, {})).status, 403, '승인은 관리자만');
  assert.equal((await adm(`/api/admin/applications/${aid}/approve`, {})).status, 200);
  assert.equal((await ap('/api/me')).body.user.role, 'counselor');
  assert.ok((await new Promise((r) => sa.emit('isend', { id: aid, body: '끝난 뒤' }, r))).error);
  assert.equal((await iv2(`/api/interviews/${aid}/evaluate`, { score: 3, verdict: 'hold' })).status, 400);
  assert.equal((await iv2(`/api/interviews/${aid}/schedule`, { at: soon() })).status, 404);
  assert.equal((await ap(`/api/interviews/${aid}`)).body.application.status, 'approved');

  // 서류만 보고 바로 거절할 수도 있다
  const ap2 = await signup('지원자2' + rnd());
  await applyAs(ap2);
  const a2 = (await adm('/api/admin/applications')).body.find((x) => x.user_id === ap2.id);
  assert.equal((await adm(`/api/admin/applications/${a2.id}/reject`, {})).status, 200);
  assert.equal((await adm(`/api/admin/applications/${a2.id}/approve`, {})).status, 404);
  for (const s of [sa, si, sd, s2]) s.close();
  for (const p of ['/interviews', '/interview']) assert.equal((await fetch(base + p)).status, 200, p);
});

test('면접 질문', async () => {
  const adm = client();
  await adm('/api/login', { email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD });
  const signup = async (nickname) => {
    const call = client(), email = rnd() + '@t.io';
    await call('/api/email/code', { email });
    assert.equal((await call('/api/signup', { email, password: 'password1', nickname, code: lastCode(email), agree: true })).status, 200);
    call.id = (await call('/api/me')).body.user.id;
    return call;
  };
  const iv = await signup('질문면접관' + rnd());
  assert.equal((await adm('/api/admin/users/' + iv.id, { role: 'interviewer' })).status, 200);
  const ap = await signup('질문지원자' + rnd());

  // 관리는 관리자만
  assert.equal((await iv('/api/admin/questions')).status, 403);
  assert.equal((await iv('/api/admin/questions', { kind: 'required', body: '면접관이 만든 질문' })).status, 403);
  assert.equal((await adm('/api/admin/questions', { kind: 'maybe', body: '종류가 틀림' })).status, 400);
  assert.equal((await adm('/api/admin/questions', { kind: 'required', body: '   ' })).status, 400);
  assert.equal((await adm('/api/admin/questions', { kind: 'required', body: 'ㄱ'.repeat(301) })).status, 400);

  // 필수 질문 추가 (공백은 한 칸으로) → 지원서에 나온다
  const req1 = (await adm('/api/admin/questions', { kind: 'required', body: '  상담 가능한   요일은?  ' })).body.id;
  assert.ok(req1);
  const form = (await ap('/api/apply/questions')).body;
  const mine = form.find((x) => x.id === req1);
  assert.equal(mine.body, '상담 가능한 요일은?');
  assert.ok(form.every((x) => x.kind === 'required'));

  // 필수 질문에 모두 답해야 지원된다
  const intro = '열 글자 넘는 자기소개입니다';
  const full = Object.fromEntries(form.map((x) => [x.id, `답 ${x.id}`]));
  const { [req1]: _, ...missing } = full;
  assert.equal((await ap('/api/apply', { intro })).status, 409);
  assert.equal((await ap('/api/apply', { intro, answers: missing })).status, 409, '화면에 없던 새 질문');
  assert.equal((await ap('/api/apply', { intro, answers: { ...full, [req1]: '  ' } })).status, 400);
  assert.equal((await ap('/api/apply', { intro, answers: { ...full, [req1]: 'ㄱ'.repeat(1001) } })).status, 400);
  assert.equal((await ap('/api/apply', { intro, answers: { ...full, [req1]: '주말 저녁' } })).status, 200);

  // 질문을 고쳐도 이미 낸 지원서엔 낼 때의 질문 글이 남는다 (면접관·관리자에게 보임, 순서도 그대로)
  assert.equal((await adm('/api/admin/questions/' + req1, { body: '고친 질문' })).status, 200);
  assert.equal((await adm('/api/admin/questions/999999999', { body: '없는 질문' })).status, 404);
  assert.equal((await adm('/api/admin/questions/' + req1, { body: '' })).status, 400);
  const row = (await adm('/api/admin/applications')).body.find((x) => x.user_id === ap.id);
  assert.deepEqual(row.answers.map((x) => x.q), form.map((x) => x.id === req1 ? '상담 가능한 요일은?' : x.body));
  assert.equal(row.answers.find((x) => x.q === '상담 가능한 요일은?').a, '주말 저녁');
  const itvRow = (await iv('/api/interviews')).body.rows.find((x) => x.id === row.id);
  assert.equal(itvRow.answers.length, form.length);

  // 선택 질문: 추가·순서 바꾸기
  const o1 = (await adm('/api/admin/questions', { kind: 'optional', body: '선택 질문 하나' + rnd() })).body.id;
  const o2 = (await adm('/api/admin/questions', { kind: 'optional', body: '선택 질문 둘' + rnd() })).body.id;
  const order = async () => (await adm('/api/admin/questions')).body.filter((x) => x.kind === 'optional').map((x) => x.id);
  assert.deepEqual((await order()).slice(-2), [o1, o2]);
  assert.equal((await adm(`/api/admin/questions/${o2}/move`, { dir: 'up' })).status, 200);
  assert.deepEqual((await order()).slice(-2), [o2, o1]);
  assert.equal((await adm(`/api/admin/questions/${o2}/move`, { dir: 'sideways' })).status, 400);
  assert.ok(!(await ap('/api/apply/questions')).body.some((x) => x.id === o1), '선택 질문은 지원서에 없다');

  // 면접실: 면접관·관리자에겐 선택 질문 목록이 오고, 지원자에겐 오지 않는다. 고른 질문은 그대로 보낸다
  assert.equal((await iv(`/api/interviews/${row.id}/schedule`, { at: new Date(Date.now() + 86400000).toISOString() })).status, 200);
  const room = (await iv(`/api/interviews/${row.id}`)).body;
  assert.deepEqual(room.questions.slice(-2).map((x) => x.id), [o2, o1]);
  assert.ok((await adm(`/api/interviews/${row.id}`)).body.questions);
  const apRoom = (await ap(`/api/interviews/${row.id}`)).body;
  assert.equal(apRoom.questions, undefined);
  assert.equal(apRoom.application.answers.length, form.length, '지원자는 자기 답을 볼 수 있다');

  // 지우기: 이미 낸 지원서의 답은 남는다
  for (const id of [req1, o1, o2]) assert.equal((await adm(`/api/admin/questions/${id}/delete`, {})).status, 200);
  assert.equal((await adm(`/api/admin/questions/${req1}/delete`, {})).status, 404);
  assert.ok(!(await ap('/api/apply/questions')).body.some((x) => x.id === req1));
  assert.equal((await adm('/api/admin/applications')).body.find((x) => x.id === row.id).answers.length, form.length);
});

test('지원서 임시저장', async () => {
  const signup = async (nickname) => {
    const call = client(), email = rnd() + '@t.io';
    await call('/api/email/code', { email });
    assert.equal((await call('/api/signup', { email, password: 'password1', nickname, code: lastCode(email), agree: true })).status, 200);
    return call;
  };
  const ap = await signup('임시저장' + rnd()), other = await signup('남' + rnd());
  assert.equal((await ap('/api/apply/draft')).body, null);
  const [q1] = (await ap('/api/apply/questions')).body;

  // 쓰다 만 지원서를 남긴다 (질문 번호가 아닌 키·빈 답은 버린다)
  const saved = await ap('/api/apply/draft', { intro: '쓰다 만 자기소개', answers: { [q1.id]: '답 일부', x: '무시', 999999: '  ' } });
  assert.equal(saved.status, 200); assert.ok(saved.body.updated_at);
  const d = (await ap('/api/apply/draft')).body;
  assert.equal(d.intro, '쓰다 만 자기소개'); assert.deepEqual(d.answers, { [q1.id]: '답 일부' });
  assert.equal((await other('/api/apply/draft')).body, null, '남의 임시저장본은 안 보인다');
  assert.equal((await ap('/api/apply/draft', { intro: 'ㄱ'.repeat(2001) })).status, 400);
  assert.equal((await ap('/api/apply/draft', { intro: '', answers: { [q1.id]: 'ㄱ'.repeat(1001) } })).status, 400);
  assert.equal((await ap('/api/apply/draft')).body.intro, '쓰다 만 자기소개', '실패한 저장은 덮어쓰지 않는다');

  // 익명 손님·로그인 안 한 사람은 못 쓴다
  const anon = client(); await anon('/api/anon', {});
  assert.equal((await anon('/api/apply/draft', { intro: '익명' })).status, 403);
  assert.equal((await client()('/api/apply/draft', { intro: '로그인 안 함' })).status, 401);

  // 다 비우면 지운다
  assert.equal((await ap('/api/apply/draft', { intro: '  ', answers: {} })).body.updated_at, null);
  assert.equal((await ap('/api/apply/draft')).body, null);

  // 지원서를 내면 임시저장본은 지운다
  await ap('/api/apply/draft', { intro: '다시 쓰는 중' });
  assert.equal((await applyAs(ap)).status, 200);
  assert.equal((await ap('/api/apply/draft')).body, null);
});
