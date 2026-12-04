CREATE TABLE IF NOT EXISTS users (
  id INT AUTO_INCREMENT PRIMARY KEY,
  email VARCHAR(190) NULL UNIQUE,
  password_hash VARCHAR(100) NULL,
  nickname VARCHAR(40) NOT NULL,
  role ENUM('user','counselor','interviewer','admin') NOT NULL DEFAULT 'user', -- 면접관: 상담사 일 + 상담사 지원자 면접
  is_anonymous TINYINT(1) NOT NULL DEFAULT 0,
  banned TINYINT(1) NOT NULL DEFAULT 0,
  session_ver INT NOT NULL DEFAULT 0,
  avatar CHAR(16) NULL,
  terms_ver VARCHAR(10) NULL,
  agreed_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
) DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS counselor_applications (
  id INT AUTO_INCREMENT PRIMARY KEY,
  user_id INT NOT NULL,
  intro TEXT NOT NULL,
  answers TEXT NULL, -- 필수 면접 질문의 답: JSON [{ q: 질문 글, a: 답 }] (지원할 때의 질문 글 그대로)
  status ENUM('pending','interview','approved','rejected') NOT NULL DEFAULT 'pending', -- 서류 심사 → 면접 → 승인·거절
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  decided_at DATETIME NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS consultations (
  id INT AUTO_INCREMENT PRIMARY KEY,
  client_id INT NOT NULL,
  counselor_id INT NULL,
  category VARCHAR(30) NOT NULL,
  title VARCHAR(120) NOT NULL,
  anonymous TINYINT(1) NOT NULL DEFAULT 0, -- 회원이 익명으로 요청: 내담자 본인 말고는 (상담사·관리자도) 누군지 모른다. 정지하면 sanctions 에 남는다
  status ENUM('waiting','active','closed') NOT NULL DEFAULT 'waiting',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  closed_at DATETIME NULL,
  FOREIGN KEY (client_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (counselor_id) REFERENCES users(id) ON DELETE SET NULL,
  INDEX (status)
) DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS messages (
  id INT AUTO_INCREMENT PRIMARY KEY,
  consultation_id INT NOT NULL,
  sender_id INT NOT NULL,
  body TEXT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (consultation_id) REFERENCES consultations(id) ON DELETE CASCADE,
  FOREIGN KEY (sender_id) REFERENCES users(id) ON DELETE CASCADE,
  INDEX (consultation_id, id)
) DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS email_codes (
  email VARCHAR(190) PRIMARY KEY,
  code_hash CHAR(64) NOT NULL,
  attempts INT NOT NULL DEFAULT 0,
  sent_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at DATETIME NOT NULL
) DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS passkeys (
  id VARCHAR(1400) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  user_id INT NOT NULL,
  public_key BLOB NOT NULL,
  counter BIGINT UNSIGNED NOT NULL DEFAULT 0,
  transports VARCHAR(200) NULL,
  name VARCHAR(60) NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_used_at DATETIME NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  INDEX (user_id)
) DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS counselor_notes (
  consultation_id INT PRIMARY KEY,
  author_id INT NULL,
  body TEXT NOT NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (consultation_id) REFERENCES consultations(id) ON DELETE CASCADE,
  FOREIGN KEY (author_id) REFERENCES users(id) ON DELETE SET NULL
) DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS reviews (
  consultation_id INT PRIMARY KEY,
  client_id INT NOT NULL,
  rating TINYINT NOT NULL,
  body TEXT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (consultation_id) REFERENCES consultations(id) ON DELETE CASCADE,
  FOREIGN KEY (client_id) REFERENCES users(id) ON DELETE CASCADE
) DEFAULT CHARSET=utf8mb4;

-- 프로필 사진: users 를 매 요청 읽으므로 이미지 바이트는 따로 둔다 (users.avatar 는 내용 해시)
CREATE TABLE IF NOT EXISTS avatars (
  user_id INT PRIMARY KEY,
  mime VARCHAR(20) NOT NULL,
  data MEDIUMBLOB NOT NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) DEFAULT CHARSET=utf8mb4;

-- 문의 메일 원문 저장본: 받은편지함을 주기적으로 확인해 새 메일을 넣어 두고 화면은 여기서 읽는다
-- 받은 지(received_at) 30일 지난 읽은(seen) 메일은 inbox.js 가 지운다
-- box 별 UID 는 IMAP 폴더의 UIDVALIDITY 가 바뀌면 다른 메일을 가리키므로 함께 남겨 두고, 바뀌면 그 메일함 캐시를 비운다
CREATE TABLE IF NOT EXISTS mail_cache (
  box VARCHAR(10) CHARACTER SET ascii NOT NULL,
  uid INT UNSIGNED NOT NULL,
  uidvalidity BIGINT UNSIGNED NOT NULL,
  source LONGBLOB NOT NULL,
  seen TINYINT(1) NOT NULL DEFAULT 0,
  received_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (box, uid),
  INDEX (received_at)
);

-- 외부 계정 로그인 연결 (지금은 X). subject 는 그 서비스의 고유 사용자 번호, username 은 표시용 아이디
-- 회원 1명당 서비스마다 1개, 외부 계정 1개는 회원 1명에게만 연결된다
CREATE TABLE IF NOT EXISTS social_accounts (
  provider VARCHAR(10) CHARACTER SET ascii NOT NULL,
  subject VARCHAR(64) CHARACTER SET ascii NOT NULL,
  user_id INT NOT NULL,
  username VARCHAR(60) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (provider, subject),
  UNIQUE KEY user_provider (user_id, provider),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) DEFAULT CHARSET=utf8mb4;

-- 알림 (상단바 종): 받는 사람마다 1줄. 글은 kind 로 화면에 그릴 때 만든다 (상담 제목은 consultations 에서)
-- actor 는 글에 넣을 이름 — 익명 상담이면 상담사에게 가는 알림엔 이미 '익명'으로 넣는다
-- 같은 상담의 읽지 않은 새 메시지 알림은 1줄로 묶어 n 을 올린다
-- 읽은 지 30일, 받은 지 90일 지난 알림은 서버가 지운다
CREATE TABLE IF NOT EXISTS notifications (
  id INT AUTO_INCREMENT PRIMARY KEY,
  user_id INT NOT NULL,
  kind VARCHAR(20) CHARACTER SET ascii NOT NULL,
  consultation_id INT NULL,
  actor VARCHAR(40) NULL,
  n INT NOT NULL DEFAULT 1,
  read_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (consultation_id) REFERENCES consultations(id) ON DELETE CASCADE,
  INDEX (user_id, read_at),
  INDEX (updated_at)
) DEFAULT CHARSET=utf8mb4;

-- 웹 푸시 구독: 브라우저(기기)마다 1줄, 주소(endpoint)는 길어서 해시로 찾는다
-- session_ver 는 구독할 때의 로그인 버전 — 비밀번호 변경·다른 기기 로그아웃 뒤엔 그 기기로 보내지 않는다 (다시 로그인하면 새로 맞춘다)
CREATE TABLE IF NOT EXISTS push_subscriptions (
  endpoint_hash CHAR(64) CHARACTER SET ascii PRIMARY KEY,
  user_id INT NOT NULL,
  endpoint VARCHAR(1000) CHARACTER SET ascii NOT NULL,
  p256dh VARCHAR(100) CHARACTER SET ascii NOT NULL,
  auth VARCHAR(40) CHARACTER SET ascii NOT NULL,
  session_ver INT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  INDEX (user_id)
) DEFAULT CHARSET=utf8mb4;

-- 처벌 기록: 정지·정지 해제를 1줄씩 남긴다
-- 익명 상담은 관리자에게도 내담자가 누군지 숨기고, 그 상담에서 내담자를 정지하면 그때 이 기록에 회원(user_id)이 함께 남아 알 수 있다
CREATE TABLE IF NOT EXISTS sanctions (
  id INT AUTO_INCREMENT PRIMARY KEY,
  user_id INT NOT NULL,
  action ENUM('ban','unban') NOT NULL,
  consultation_id INT NULL,
  admin_id INT NULL,
  reason VARCHAR(500) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (consultation_id) REFERENCES consultations(id) ON DELETE SET NULL,
  FOREIGN KEY (admin_id) REFERENCES users(id) ON DELETE SET NULL,
  INDEX (created_at)
) DEFAULT CHARSET=utf8mb4;

-- 상담사 면접: 지원서 1개에 면접 1개. 면접관(또는 관리자)이 일시를 잡으면 지원서가 'interview' 가 되고,
-- 그 시간에 면접실(/interview)에서 지원자와 맡은 면접관이 1:1 채팅으로 면접을 본다. 승인·거절은 관리자가 한다
-- 평가는 interview_evaluations 에 면접관·관리자마다 따로 남긴다
-- score·verdict·comment·evaluated_at 은 예전 한 사람 별점(1~5) 평가 — interview_evaluations 로 옮겼고 더 쓰지 않는다
CREATE TABLE IF NOT EXISTS interviews (
  application_id INT PRIMARY KEY,
  interviewer_id INT NULL,
  scheduled_at DATETIME NOT NULL,
  note VARCHAR(500) NULL,
  score TINYINT NULL,
  verdict ENUM('pass','hold','fail') NULL,
  comment TEXT NULL,
  evaluated_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (application_id) REFERENCES counselor_applications(id) ON DELETE CASCADE,
  FOREIGN KEY (interviewer_id) REFERENCES users(id) ON DELETE SET NULL,
  INDEX (interviewer_id)
) DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS interview_messages (
  id INT AUTO_INCREMENT PRIMARY KEY,
  application_id INT NOT NULL,
  sender_id INT NOT NULL,
  body TEXT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (application_id) REFERENCES counselor_applications(id) ON DELETE CASCADE,
  FOREIGN KEY (sender_id) REFERENCES users(id) ON DELETE CASCADE,
  INDEX (application_id, id)
) DEFAULT CHARSET=utf8mb4;

-- 면접 질문: 관리자가 더하고·고치고·지우고·순서를 바꾼다
-- required(필수): 상담사 지원서에서 지원자가 모두 답해야 한다. 답은 질문 글과 함께 counselor_applications.answers 에 남겨서
--   나중에 질문을 고치거나 지워도 이미 낸 지원서의 질문·답은 그대로다
-- optional(선택): 면접관이 면접실에서 골라 바로 지원자에게 묻는다
CREATE TABLE IF NOT EXISTS interview_questions (
  id INT AUTO_INCREMENT PRIMARY KEY,
  kind ENUM('required','optional') NOT NULL,
  body VARCHAR(300) NOT NULL,
  sort INT NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX (kind, sort)
) DEFAULT CHARSET=utf8mb4;

-- 면접 평가: 면접관·관리자가 저마다 100점 만점 점수·추천·의견을 남기고, 화면엔 평균 점수로 보인다
-- 면접관·관리자만 보고 지원자에게는 보이지 않는다. 심사가 끝나기 전까지 자기 평가를 고칠 수 있다
CREATE TABLE IF NOT EXISTS interview_evaluations (
  application_id INT NOT NULL,
  judge_id INT NOT NULL,
  score TINYINT UNSIGNED NOT NULL, -- 0~100
  verdict ENUM('pass','hold','fail') NOT NULL,
  comment TEXT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (application_id, judge_id),
  FOREIGN KEY (application_id) REFERENCES counselor_applications(id) ON DELETE CASCADE,
  FOREIGN KEY (judge_id) REFERENCES users(id) ON DELETE CASCADE
) DEFAULT CHARSET=utf8mb4;

-- 상담사 지원서 임시저장: 회원마다 1개. 쓰는 중에 저절로(또 '임시저장'을 누르면) 남기고, 지원서를 내면 지운다
-- answers 는 JSON { 필수 질문 번호: 답 }
CREATE TABLE IF NOT EXISTS application_drafts (
  user_id INT PRIMARY KEY,
  intro TEXT NULL,
  answers TEXT NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) DEFAULT CHARSET=utf8mb4;
