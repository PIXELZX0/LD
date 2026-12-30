# LD — Love Design 고민상담

Node + Express + socket.io + MySQL. 익명/회원 상담, 상담사 지원·면접·승인, 관리자 페이지, 1:1 실시간 채팅, 패스키 로그인, 상담 기록(상담사 메모·내담자 후기), 알림.

- `server.js` — API, 인증, 실시간 채팅
- `xauth.js` — X(트위터) 로그인 (OAuth 2.0 + PKCE)
- `discordauth.js` — 디스코드 로그인 (OAuth 2.0, scope `identify`)
- `push.js` — 웹 푸시 발송 (VAPID), `public/sw.js` 서비스 워커가 받아서 띄운다
- `mail.js` — SMTP 메일 발송 (회원가입 이메일 인증)
- `inbox.js` — 문의 메일함 (관리자 페이지 > 메일함, IMAP 읽기·SMTP 답장, HTML 메일은 격리된 iframe 으로 표시, 받은편지함을 주기적으로 확인해 새 메일 원문을 `mail_cache` 테이블에 저장, 받은 지 30일 지난 읽은 메일 저장본은 자동 삭제 — 메일 서버의 메일은 지우지 않음)
- `db.js` / `schema.sql` — MySQL 연결, 부팅 시 테이블 자동 생성 + 관리자 시드
- `public/` — 페이지 (빌드 없음)
- `test.js` — 스모크 테스트 (`DATABASE_URL=... npm test`)

## 환경변수
| 이름 | 설명 |
|---|---|
| `DATABASE_URL` | `mysql://user:pass@host:3306/love_design` |
| `SESSION_SECRET` | 긴 랜덤 문자열 (필수) |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | 부팅 시 이 계정을 관리자로 생성/승격 |
| `PORT` | 기본 3000 |
| `SMTP_HOST` | 회원가입 인증메일 SMTP 서버 (예: `smtp.gmail.com`) |
| `SMTP_PORT` | 기본 587 (STARTTLS). 465면 SSL 자동 |
| `SMTP_SECURE` | `true`/`false` 로 SSL 강제 지정 (선택) |
| `SMTP_USER` / `SMTP_PASS` | SMTP 계정 (Gmail은 앱 비밀번호) |
| `SMTP_FROM` | 보내는 사람, 예: `Love Design <no-reply@example.com>` (기본 `SMTP_USER`) |
| `CONTACT_MAIL_USER` / `CONTACT_MAIL_PASS` | 문의 메일함 계정, 예: `contact@yourloveour.design` (없으면 메일함 꺼짐) |
| `CONTACT_IMAP_HOST` / `CONTACT_IMAP_PORT` | IMAP 서버 (기본 `SMTP_HOST` / 993) |
| `CONTACT_SMTP_HOST` / `CONTACT_SMTP_PORT` | 답장 보낼 SMTP (기본 `SMTP_HOST` / `SMTP_PORT`) |
| `CONTACT_MAIL_FROM` | 답장 보내는 사람 (기본 `Love Design <CONTACT_MAIL_USER>`) |
| `CONTACT_POLL_SEC` | 받은편지함 확인 주기 (초, 기본 60, 최소 15) |
| `WEBAUTHN_RP_ID` | 패스키 RP ID, 예: `example.com` (선택, 기본은 요청 호스트) |
| `WEBAUTHN_ORIGIN` | 패스키 origin, 예: `https://example.com` (선택, 기본은 요청 프로토콜+호스트) |
| `X_CLIENT_ID` / `X_CLIENT_SECRET` | X 로그인 OAuth 2.0 Client ID / Secret (없으면 X 버튼이 안 보임) |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` | 웹 푸시 키 (`npx web-push generate-vapid-keys` 로 만든다, 없으면 기기 알림이 꺼지고 종 알림만). 바꾸면 기존 구독이 모두 끊김 |
| `VAPID_SUBJECT` | 푸시 서비스에 알릴 연락처 (기본 `mailto:contact@yourloveour.design`) |
| `X_REDIRECT_URI` | X 콜백 주소 (선택, 기본 `요청 프로토콜+호스트/api/auth/x/callback`) |
| `DISCORD_CLIENT_ID` / `DISCORD_CLIENT_SECRET` | 디스코드 로그인 OAuth2 Client ID / Secret (둘 다 있어야 디스코드 버튼이 보임) |
| `DISCORD_REDIRECT_URI` | 디스코드 콜백 주소 (선택, 기본 `요청 프로토콜+호스트/api/auth/discord/callback`) |

`SMTP_HOST` 가 없으면 개발 환경에선 인증번호를 콘솔에 출력하고, 운영(`NODE_ENV=production`)에선 회원가입이 막혀요.

패스키: 회원이 `내 정보`(/account)에서 등록하고, 로그인 화면에서 이메일 없이 로그인해요 (`@simplewebauthn`).
X 로그인: [X 개발자 포털](https://developer.x.com)에서 앱의 User authentication settings 를 켜고
(App permissions `Read`, Type of App `Web App` = confidential client), Callback URI 에 `https://yourloveour.design/api/auth/x/callback` 을 넣은 뒤
OAuth 2.0 Client ID·Secret 을 env 에 넣어요. 처음 보는 X 계정은 약관 동의·닉네임을 받아 새로 가입시키고(이메일·비밀번호 없음),
회원은 `내 정보`에서 X 를 연결·해제하고, X 로만 가입한 회원은 이메일 인증 + 비밀번호로 이메일 로그인을 추가할 수 있어요. 로그인 방법(이메일+비밀번호 / X / 패스키)이 하나도 남지 않게 되는 해제·삭제는 막아요.
X 토큰은 프로필을 한 번 읽고 바로 폐기해요 (저장 안 함).

디스코드 로그인: [디스코드 개발자 포털](https://discord.com/developers/applications)에서 앱을 만들고 OAuth2 > Redirects 에
`https://yourloveour.design/api/auth/discord/callback` 을 넣은 뒤 Client ID·Client Secret 을 env 에 넣어요 (scope 는 `identify` 만, 이메일은 받지 않음).
X 와 똑같이 처음 보는 계정은 약관 동의·닉네임을 받아 가입시키고, `내 정보`에서 연결·해제해요. 회원당 X 하나·디스코드 하나까지 연결할 수 있고,
로그인 방법(이메일+비밀번호 / X / 디스코드 / 패스키)이 하나도 남지 않게 되는 해제·삭제는 막아요. 디스코드 토큰도 프로필을 한 번 읽고 바로 폐기해요.
로그인 결과는 `?xerr=` / `?x=linked`, `?discorderr=` / `?discord=linked` 로 돌려보내요.

상담사 면접: 역할은 일반·상담사·면접관·관리자. 면접관은 상담사 일(상담 수락·기록)에 더해 상담사 지원자의 면접을 봐요 (관리자가 회원 탭에서 역할을 줌).
지원서(서류 심사중) → 면접관이 `면접`(/interviews)에서 스스로 맡아 일시·안내를 정하거나, 관리자가 아무 면접관(관리자 포함)에게 맡김 → 지원서가 '면접'이 되고 지원자에게 알림,
`내 상담`에 일정과 면접실 입구가 보임 → 면접실(/interview?id=지원서번호)에서 지원자와 맡은 면접관이 1:1 채팅(다른 면접관·관리자는 보기만)
→ 면접관·관리자 누구나 저마다 100점 만점 점수·추천(합격·보류·불합격)·의견을 남기고 (`interview_evaluations`, 1인 1개·심사 전까지 고침), 화면엔 평균 점수로 보임. 처음 남기면 관리자에게 알림
→ 관리자가 평균과 평가를 보고 승인·거절 (서류만 보고 바로 정할 수도 있음). 평가는 면접관·관리자만 보고 지원자에겐 보이지 않아요. 면접관을 바꾸면 앞 면접관은 더 말할 수 없어요.
예전 별점 평가(맡은 면접관 1명, 1~5)는 서버가 처음 뜰 때 별 1개 = 20점으로 옮겨요.
면접 질문은 관리자 페이지 `면접 질문` 탭에서 더하고·고치고·지우고·순서를 바꿔요 (`interview_questions`, 처음 만들 때 기본 질문이 들어감).
필수 질문은 지원서에서 모두 답해야 하고 (답은 낼 때의 질문 글과 함께 `counselor_applications.answers` 에 남아 질문을 고치거나 지워도 그대로),
선택 질문은 면접관이 면접실의 `질문 고르기`에서 골라 바로 보내요 (이미 물어본 질문은 흐리게).
지원서는 두 단계(기본 사항 → 다음 → 필수 질문)로 쓰고, 쓰는 중엔 잠깐 멈추면 저절로·`임시저장`을 누르면 바로·창을 닫을 때도 서버에 임시저장돼요 (`application_drafts`, 회원당 1개, 내면 지움).

알림: 상단바 종 버튼. 새 상담 요청(상담사·관리자), 상담사 배정·상담 종료(상대방), 새 메시지(상대방이 그 상담 화면을 열어 두지 않았을 때, 읽기 전까지 한 줄로 묶음),
상담사 지원(관리자·면접관)·면접 일정(지원자·맡은 면접관)·면접 평가(관리자)·지원 결과(지원자)를 `notifications` 테이블에 남기고 열린 화면엔 소켓(`u:회원번호` 방)으로 바로 보내요. 상담을 열면 그 상담 알림은 읽음.
종 창의 '이 기기로 알림 받기'를 누르면 웹 푸시로 사이트를 닫아 둬도 기기에 알림이 와요 (그 회원이 사이트를 보고 있을 땐 종 알림만).
잠금화면에 보일 수 있어 기기 알림엔 상담 제목·이름을 넣지 않아요. 아이폰·아이패드는 홈 화면에 추가한 앱에서만 웹 푸시가 돼서(iOS 16.4+)
브라우저로 열면 '홈 화면에 추가하고 알림 받기' 안내를 보여 줘요 (`manifest.webmanifest`). 로그아웃하면 그 기기 구독을 지우고,
비밀번호 변경·다른 기기 로그아웃 뒤엔 그 전에 등록한 기기로 보내지 않아요. 푸시는 알려진 푸시 서비스(FCM·Apple·Mozilla·Windows) 주소로만 보내요.
읽은 지 30일·받은 지 90일 지난 알림은 서버가 지워요.

홈 화면 앱: 휴대폰 브라우저로 처음 들어오면(채팅 화면 제외) 한 번 '홈 화면에 추가' 시트를 띄워요 — 안드로이드는 설치 창을 바로 열 수 있으면 '앱 설치' 버튼,
아니면 메뉴 안내, 아이폰은 공유 → 홈 화면에 추가 안내. 이미 안내했으면(`localStorage.a2hsAsked`) 다시 띄우지 않고 바닥글의 '홈 화면에 추가'로 다시 볼 수 있어요.
카카오톡 등 앱 안 브라우저에선 띄우지 않아요. 홈 화면 앱으로 열면(`display-mode: standalone` → `<html class="pwa">`) 바닥글 없이,
휴대폰 폭에선 상단바 한 줄 + 아래 탭 막대(채팅 화면에선 숨김), 상태 표시줄 색을 화면 바탕과 맞추고 노치·홈 막대 영역을 비워요.
약관·개인정보처리방침·문의·위기 상담 번호(전화 걸기 링크)는 프로필 메뉴로 옮겨요.

도메인을 바꾸면 기존 패스키는 쓸 수 없어요 (RP ID 가 도메인에 묶임). 운영은 HTTPS 필수.

계절 효과: 하늘 배경이 이 기기 날짜의 계절을 따라요 — 겨울(12~2월) 눈 + 눈 덮인 언덕, 봄(3~5월) 벚꽃잎, 여름(6~8월) 낮엔 민들레 홀씨·밤엔 반딧불이,
가을(9~11월) 단풍잎·은행잎 + 물든 언덕. 채팅·면접실과 움직임 줄이기를 켠 기기에선 흩날리지 않아요. 주소에 `?season=spring|summer|autumn|winter|off` 를 붙이면 그 계절로 미리 볼 수 있어요.

## 배포
Coolify: MySQL 리소스 생성 → 앱(`ld-web`)에 위 env 설정, 포트 3000.
`main` push → CI(테스트·이미지 확인) 통과 시 Coolify 배포.
