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

async function init() {
  const sql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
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
