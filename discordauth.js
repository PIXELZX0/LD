// 디스코드 로그인 — OAuth 2.0 Authorization Code (confidential client)
// https://discord.com/developers/docs/topics/oauth2#authorization-code-grant
// scope 는 identify 하나만 (이메일·서버 목록은 받지 않음).
// 토큰은 프로필(id·사용자명·표시 이름)을 한 번 읽는 데만 쓰고 바로 폐기한다 (저장하지 않음).
const crypto = require('node:crypto');

const CLIENT_ID = process.env.DISCORD_CLIENT_ID || '';
const CLIENT_SECRET = process.env.DISCORD_CLIENT_SECRET || '';
const SCOPE = 'identify';
const AUTHORIZE = 'https://discord.com/oauth2/authorize';
const API = 'https://discord.com/api/v10';

const discord = {
  get enabled() { return !!(CLIENT_ID && CLIENT_SECRET); },
  http: (...a) => fetch(...a), // 테스트에서 바꿔 끼운다

  // state 를 만들어 돌려준다 (세션에 보관). 디스코드는 비밀키로 확인하므로 PKCE 는 쓰지 않는다
  start(redirectUri) {
    const state = crypto.randomBytes(24).toString('base64url');
    const url = AUTHORIZE + '?' + new URLSearchParams({
      response_type: 'code', client_id: CLIENT_ID, redirect_uri: redirectUri, scope: SCOPE, state,
      prompt: 'none', // 이미 허락한 앱이면 동의 화면을 다시 띄우지 않는다
    });
    return { url, state, verifier: '' };
  },

  // 인가 코드 → 액세스 토큰 → 프로필 { id, username, name }
  async profile(code, _verifier, redirectUri) {
    const basic = { Authorization: 'Basic ' + Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64') };
    const form = { 'Content-Type': 'application/x-www-form-urlencoded', ...basic };
    const tr = await discord.http(API + '/oauth2/token', {
      method: 'POST', headers: form, body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri }),
      signal: AbortSignal.timeout(10000),
    });
    const tok = await tr.json().catch(() => ({}));
    if (!tr.ok || !tok.access_token) throw new Error(`Discord token ${tr.status} ${tok.error || ''}`);
    try {
      const ur = await discord.http(API + '/users/@me', { headers: { Authorization: 'Bearer ' + tok.access_token }, signal: AbortSignal.timeout(10000) });
      const me = await ur.json().catch(() => ({}));
      if (!ur.ok || !me?.id) throw new Error(`Discord users/@me ${ur.status}`);
      // 예전 방식 사용자명(이름#1234)은 태그까지 붙여야 한 사람으로 구별된다
      const tag = me.discriminator && me.discriminator !== '0' ? '#' + me.discriminator : '';
      const username = String(me.username || '') + tag;
      return { id: String(me.id), username, name: String(me.global_name || me.username || '') };
    } finally {
      // 더 쓸 일이 없으니 바로 폐기 (실패해도 일주일 뒤 만료)
      discord.http(API + '/oauth2/token/revoke', {
        method: 'POST', headers: form, body: new URLSearchParams({ token: tok.access_token, token_type_hint: 'access_token' }),
        signal: AbortSignal.timeout(5000),
      }).catch(() => {});
    }
  },
};

module.exports = discord;
