const fs = require('node:fs');
const path = require('node:path');
const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs');

const url = process.env.DATABASE_URL || 'mysql://root@127.0.0.1:3306/love_design';
// 시각은 UTC 로 저장하고, 내보낼 때 '2026-11-29T03:12:00Z' 처럼 UTC 표시를 붙인다 — 화면은 보는 사람의 시간대로 바꿔 보여준다
const utc = (field, next) => {
  if (field.type !== 'DATETIME' && field.type !== 'TIMESTAMP') return next();
  const s = field.string();
  return s && s.replace(' ', 'T') + 'Z';
};
const pool = mysql.createPool({ uri: url, charset: 'utf8mb4', dateStrings: true, timezone: 'Z', typeCast: utc, connectionLimit: 10 });
pool.pool.on('connection', (conn) => conn.query("SET time_zone = '+00:00'")); // NOW()·CURRENT_TIMESTAMP 도 UTC

const DEFAULT_QUESTIONS = {
  required: [
    '상담사에 지원한 이유는 무엇인가요?',
    '일주일에 몇 시간쯤, 주로 어느 시간대에 상담할 수 있나요?',
    '상담하면서 꼭 지키겠다고 생각하는 원칙이 있다면 알려 주세요.',
  ],
  optional: [
    '내담자가 같은 고민을 계속 되풀이해서 이야기하면 어떻게 하시겠어요?',
    '내담자의 생각이 내 가치관과 크게 다르면 어떻게 대하시겠어요?',
    '상담 중에 자해나 위험한 상황이 의심되면 어떻게 하시겠어요?',
    '상담하면서 쌓인 감정적인 부담은 어떻게 푸시나요?',
    '익명 상담에서 가장 조심해야 할 점은 무엇이라고 생각하세요?',
  ],
};

async function init() {
  const sql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  // 새로 생기는 표에만 한 번 하는 일(기본값 채우기·옮기기)을 위해 schema.sql 을 돌리기 전에 있던 표를 본다
  const [had] = await pool.query('SELECT table_name AS t FROM information_schema.tables WHERE table_schema = DATABASE()');
  const existed = new Set(had.map((r) => r.t));
  for (const stmt of sql.split(';').map(s => s.trim()).filter(Boolean)) await pool.query(stmt);
  // 기존 DB 마이그레이션: CREATE TABLE IF NOT EXISTS 는 컬럼을 추가해주지 않는다
  const addColumn = async (table, column, ddl) => {
    const [[col]] = await pool.query(
      'SELECT COUNT(*) AS n FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?', [table, column]);
    if (!col.n) await pool.query(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  };
  await addColumn('users', 'session_ver', 'INT NOT NULL DEFAULT 0');
  await addColumn('users', 'avatar', 'CHAR(16) NULL');
  await addColumn('users', 'terms_ver', 'VARCHAR(10) NULL'); // 동의한 약관 판(시행일)
  await addColumn('users', 'agreed_at', 'DATETIME NULL');
  await addColumn('consultations', 'anonymous', 'TINYINT(1) NOT NULL DEFAULT 0 AFTER title');
  await addColumn('mail_cache', 'seen', 'TINYINT(1) NOT NULL DEFAULT 0');
  await addColumn('mail_cache', 'received_at', 'DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP');
  await addColumn('counselor_applications', 'answers', 'TEXT NULL AFTER intro');
  // 면접 질문 표를 처음 만들 때만 기본 질문을 넣는다 (관리자가 다 지운 뒤에 다시 채우지는 않는다)
  if (!existed.has('interview_questions')) {
    const seed = [...DEFAULT_QUESTIONS.required.map((b) => ['required', b]), ...DEFAULT_QUESTIONS.optional.map((b) => ['optional', b])];
    await pool.query('INSERT INTO interview_questions (kind, body, sort) VALUES ?', [seed.map(([k, b], i) => [k, b, i + 1])]);
  }
  // 예전 면접 평가(맡은 면접관 한 사람의 별점 1~5)를 면접관마다 남기는 100점 만점 평가로 옮긴다 (별 1개 = 20점)
  if (!existed.has('interview_evaluations') && existed.has('interviews')) {
    await pool.query(`INSERT IGNORE INTO interview_evaluations (application_id, judge_id, score, verdict, comment, created_at, updated_at)
      SELECT application_id, interviewer_id, score * 20, verdict, comment, evaluated_at, evaluated_at FROM interviews
      WHERE evaluated_at IS NOT NULL AND interviewer_id IS NOT NULL AND score IS NOT NULL AND verdict IS NOT NULL`);
  }
  // ENUM 에 값이 새로 생기면 기존 컬럼 정의를 바꾼다 (값을 더하기만 하므로 기존 데이터는 그대로)
  const widenEnum = async (table, column, value, ddl) => {
    const [[col]] = await pool.query(
      'SELECT column_type AS t FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?', [table, column]);
    if (col && !col.t.includes(`'${value}'`)) await pool.query(`ALTER TABLE ${table} MODIFY COLUMN ${column} ${ddl}`);
  };
  await widenEnum('users', 'role', 'interviewer', "ENUM('user','counselor','interviewer','admin') NOT NULL DEFAULT 'user'");
  await widenEnum('counselor_applications', 'status', 'interview', "ENUM('pending','interview','approved','rejected') NOT NULL DEFAULT 'pending'");

  const { ADMIN_EMAIL, ADMIN_PASSWORD } = process.env;
  if (ADMIN_EMAIL && ADMIN_PASSWORD) {
    const [rows] = await pool.query('SELECT id FROM users WHERE email = ?', [ADMIN_EMAIL]);
    if (rows.length) {
      await pool.query("UPDATE users SET role = 'admin' WHERE id = ?", [rows[0].id]);
    } else {
      await pool.query(
        "INSERT INTO users (email, password_hash, nickname, role) VALUES (?, ?, '관리자', 'admin')",
        [ADMIN_EMAIL, await bcrypt.hash(ADMIN_PASSWORD, 10)]
      );
    }
  }
}

module.exports = { pool, init, url };
