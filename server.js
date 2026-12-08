
require('dotenv').config();

const path = require('path');
const express = require('express');
const rateLimit = require('express-rate-limit');
const crypto = require('crypto');
const { Pool } = require('pg');

// ==========================================
// 1. إعداد الموقع
// ==========================================

const app = express();
const port = Number(process.env.PORT || 3000);

app.use(express.json({ limit: '20kb' }));
app.use(express.static(path.join(__dirname, 'public')));

const attendanceLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 12,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: {
    error: 'محاولات كثيرة، انتظر دقيقة ثم حاول مجدداً.'
  }
});

// ==========================================
// 2. التحقق من الإعدادات
// ==========================================

if (!process.env.DATABASE_URL) {
  console.error('Missing environment variable: DATABASE_URL');
  process.exit(1);
}

// ==========================================
// 3. قاعدة البيانات PostgreSQL
// ==========================================

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: {
    rejectUnauthorized: false
  },
  connectionTimeoutMillis: 15000,
  idleTimeoutMillis: 30000
});

let databaseReady = false;

pool.on('error', error => {
  console.error('PostgreSQL pool error:', error);
});

// ==========================================
// 4. إنشاء الجداول
// ==========================================

async function initDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS members (
      discord_id VARCHAR(24) PRIMARY KEY,
      display_name VARCHAR(80) NOT NULL,
      points INTEGER NOT NULL DEFAULT 0 CHECK (points >= 0),
      attendance_count INTEGER NOT NULL DEFAULT 0 CHECK (attendance_count >= 0),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS attendance_events (
      id BIGSERIAL PRIMARY KEY,
      discord_id VARCHAR(24) NOT NULL
        REFERENCES members(discord_id) ON DELETE CASCADE,
      display_name VARCHAR(80) NOT NULL,
      points_added INTEGER NOT NULL DEFAULT 1,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS attendance_events_created_at_idx
      ON attendance_events(created_at DESC);

    CREATE INDEX IF NOT EXISTS members_points_idx
      ON members(points DESC, updated_at ASC);

    CREATE TABLE IF NOT EXISTS attendance_roster (
      discord_id VARCHAR(24) PRIMARY KEY,
      display_name VARCHAR(80) NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS attendance_sessions (
      id BIGSERIAL PRIMARY KEY,
      title VARCHAR(100) NOT NULL DEFAULT 'جلسة بث',
      status VARCHAR(12) NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'ended')),
      started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      ended_at TIMESTAMPTZ
    );

    CREATE UNIQUE INDEX IF NOT EXISTS one_active_attendance_session
      ON attendance_sessions ((status)) WHERE status = 'active';

    CREATE TABLE IF NOT EXISTS session_attendance (
      id BIGSERIAL PRIMARY KEY,
      session_id BIGINT NOT NULL REFERENCES attendance_sessions(id),
      discord_id VARCHAR(24) NOT NULL REFERENCES members(discord_id),
      display_name VARCHAR(80) NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (session_id, discord_id)
    );
  `);

  databaseReady = true;

  console.log('PostgreSQL schema is ready.');
}

// ==========================================
// 5. أدوات مساعدة
// ==========================================

function cleanName(value) {
  return String(value || '')
    .trim()
    .replace(/\s+/g, ' ')
    .slice(0, 80);
}

function validDiscordId(value) {
  return /^\d{17,20}$/.test(String(value || '').trim());
}

// ==========================================
// 6. فحص حالة الموقع
// ==========================================

app.get('/api/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');

    res.json({
      ok: true,
      website: 'online',
      database: 'connected'
    });

  } catch (error) {
    console.error('Health check error:', error.message);

    res.status(503).json({
      ok: false,
      website: 'online',
      database: 'unavailable'
    });
  }
});

// ==========================================
// 7. تسجيل الحضور وإضافة نقطة
// ==========================================

app.post('/api/attend', attendanceLimiter, async (req, res) => {
  if (!databaseReady) {
    return res.status(503).json({
      error: 'قاعدة البيانات لا تزال قيد التشغيل.'
    });
  }

  const displayName = cleanName(req.body?.displayName);
  const discordId = String(req.body?.discordId || '').trim();

  if (displayName.length < 2) {
    return res.status(400).json({
      error: 'اكتب اسماً صحيحاً (حرفان على الأقل).'
    });
  }

  if (!validDiscordId(discordId)) {
    return res.status(400).json({
      error: 'Discord ID غير صحيح.'
    });
  }

  let db;

  try {
    db = await pool.connect();

    await db.query('BEGIN');

    const result = await db.query(`
      INSERT INTO members (
        discord_id,
        display_name,
        points,
        attendance_count
      )
      VALUES ($1, $2, 1, 1)

      ON CONFLICT (discord_id)
      DO UPDATE SET
        display_name = EXCLUDED.display_name,
        points = members.points + 1,
        attendance_count = members.attendance_count + 1,
        updated_at = NOW()

      RETURNING
        discord_id,
        display_name,
        points,
        attendance_count
    `, [discordId, displayName]);

    await db.query(`
      INSERT INTO attendance_events (
        discord_id,
        display_name,
        points_added
      )
      VALUES ($1, $2, 1)
    `, [discordId, displayName]);

    await db.query('COMMIT');

    const member = result.rows[0];

    // إشعار Discord اختياري عبر Webhook

    if (process.env.DISCORD_WEBHOOK_URL) {
      fetch(process.env.DISCORD_WEBHOOK_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          content:
            `تم تسجيل حضور **${member.display_name}**\n` +
            `النقاط الحالية: **${member.points}**`
        })
      }).catch(error => {
        console.error('Webhook error:', error.message);
      });
    }

    return res.status(201).json({
      message: 'تم تسجيل حضورك وإضافة نقطة.',
      member
    });

  } catch (error) {
    if (db) {
      await db.query('ROLLBACK').catch(() => {});
    }

    console.error('Attendance error:', error);

    return res.status(500).json({
      error: 'تعذر تسجيل الحضور حالياً.'
    });

  } finally {
    if (db) db.release();
  }
});


// ==========================================
// نظام التحضير والجلسات - لوحة إدارة محمية
// ==========================================

const ADMIN_COOKIE = 'prep_admin';
const ADMIN_TTL_SECONDS = 12 * 60 * 60;
const adminSecret = process.env.ADMIN_SESSION_SECRET || process.env.ADMIN_PASSWORD || '';

function signAdminPayload(payload) {
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = crypto.createHmac('sha256', adminSecret).update(encoded).digest('base64url');
  return encoded + '.' + signature;
}

function isAdminRequest(req) {
  if (!adminSecret || !process.env.ADMIN_PASSWORD) return false;
  const cookies = String(req.headers.cookie || '');
  const entry = cookies.split(';').map(v => v.trim()).find(v => v.startsWith(ADMIN_COOKIE + '='));
  if (!entry) return false;
  const token = decodeURIComponent(entry.slice(ADMIN_COOKIE.length + 1));
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const expected = crypto.createHmac('sha256', adminSecret).update(parts[0]).digest();
  let supplied;
  try { supplied = Buffer.from(parts[1], 'base64url'); } catch { return false; }
  if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) return false;
  try {
    const payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    return payload.exp > Math.floor(Date.now() / 1000);
  } catch { return false; }
}

function requireAdmin(req, res, next) {
  if (!isAdminRequest(req)) return res.status(401).json({ error: 'سجّل دخول الإدارة أولاً.' });
  next();
}

app.post('/api/admin/login', attendanceLimiter, (req, res) => {
  const supplied = String(req.body?.password || '');
  const actual = String(process.env.ADMIN_PASSWORD || '');
  if (!actual || !adminSecret) {
    return res.status(503).json({ error: 'إعداد كلمة مرور الإدارة غير مكتمل في الاستضافة.' });
  }
  const a = Buffer.from(supplied);
  const b = Buffer.from(actual);
  const valid = a.length === b.length && crypto.timingSafeEqual(a, b);
  if (!valid) return res.status(401).json({ error: 'كلمة المرور غير صحيحة.' });
  const token = signAdminPayload({ exp: Math.floor(Date.now() / 1000) + ADMIN_TTL_SECONDS });
  res.setHeader('Set-Cookie', `${ADMIN_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${ADMIN_TTL_SECONDS}${process.env.NODE_ENV === 'production' ? '; Secure' : ''}`);
  res.json({ ok: true });
});

app.post('/api/admin/logout', (req, res) => {
  res.setHeader('Set-Cookie', `${ADMIN_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${process.env.NODE_ENV === 'production' ? '; Secure' : ''}`);
  res.json({ ok: true });
});

app.get('/api/admin/status', (req, res) => res.json({ authenticated: isAdminRequest(req) }));

app.get('/api/prep/state', requireAdmin, async (_req, res) => {
  try {
    const active = await pool.query("SELECT id, title, started_at FROM attendance_sessions WHERE status = 'active' LIMIT 1");
    const people = await pool.query(`
      SELECT r.discord_id, r.display_name,
        (sa.discord_id IS NOT NULL) AS attended,
        sa.created_at AS attended_at
      FROM attendance_roster r
      LEFT JOIN session_attendance sa
        ON sa.discord_id = r.discord_id
       AND sa.session_id = $1
      ORDER BY r.display_name ASC
    `, [active.rows[0]?.id || null]);
    res.json({ session: active.rows[0] || null, people: people.rows });
  } catch (error) {
    console.error('Prep state error:', error);
    res.status(500).json({ error: 'تعذر تحميل قائمة التحضير.' });
  }
});

app.post('/api/prep/session/start', requireAdmin, async (req, res) => {
  const title = cleanName(req.body?.title || 'جلسة بث').slice(0, 100) || 'جلسة بث';
  try {
    const existing = await pool.query("SELECT id FROM attendance_sessions WHERE status = 'active' LIMIT 1");
    if (existing.rowCount) return res.status(409).json({ error: 'هناك جلسة بث نشطة بالفعل.' });
    const result = await pool.query(
      "INSERT INTO attendance_sessions (title, status) VALUES ($1, 'active') RETURNING id, title, started_at",
      [title]
    );
    res.status(201).json({ session: result.rows[0] });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'هناك جلسة بث نشطة بالفعل.' });
    console.error('Start session error:', error);
    res.status(500).json({ error: 'تعذر بدء الجلسة.' });
  }
});

app.post('/api/prep/session/end', requireAdmin, async (_req, res) => {
  try {
    const result = await pool.query(
      "UPDATE attendance_sessions SET status = 'ended', ended_at = NOW() WHERE status = 'active' RETURNING id"
    );
    if (!result.rowCount) return res.status(400).json({ error: 'لا توجد جلسة نشطة لإنهائها.' });
    res.json({ ok: true });
  } catch (error) {
    console.error('End session error:', error);
    res.status(500).json({ error: 'تعذر إنهاء الجلسة.' });
  }
});

app.post('/api/prep/people', requireAdmin, async (req, res) => {
  const displayName = cleanName(req.body?.displayName);
  const discordId = String(req.body?.discordId || '').trim();
  if (displayName.length < 2) return res.status(400).json({ error: 'اكتب اسماً صحيحاً.' });
  if (!validDiscordId(discordId)) return res.status(400).json({ error: 'Discord ID غير صحيح.' });
  try {
    await pool.query(`
      INSERT INTO attendance_roster (discord_id, display_name)
      VALUES ($1, $2)
      ON CONFLICT (discord_id) DO UPDATE
      SET display_name = EXCLUDED.display_name, updated_at = NOW()
    `, [discordId, displayName]);
    res.status(201).json({ ok: true });
  } catch (error) {
    console.error('Add roster member error:', error);
    res.status(500).json({ error: 'تعذر إضافة العضو.' });
  }
});

app.delete('/api/prep/people/:discordId', requireAdmin, async (req, res) => {
  const discordId = String(req.params.discordId || '');
  try {
    await pool.query('DELETE FROM attendance_roster WHERE discord_id = $1', [discordId]);
    res.json({ ok: true });
  } catch (error) {
    console.error('Remove roster member error:', error);
    res.status(500).json({ error: 'تعذر حذف العضو من القائمة.' });
  }
});

app.post('/api/prep/attend/:discordId', requireAdmin, async (req, res) => {
  const discordId = String(req.params.discordId || '');
  let db;
  try {
    db = await pool.connect();
    await db.query('BEGIN');
    const sessionResult = await db.query(
      "SELECT id FROM attendance_sessions WHERE status = 'active' FOR UPDATE"
    );
    if (!sessionResult.rowCount) {
      await db.query('ROLLBACK');
      return res.status(400).json({ error: 'ابدأ جلسة بث أولاً.' });
    }
    const rosterResult = await db.query(
      'SELECT discord_id, display_name FROM attendance_roster WHERE discord_id = $1',
      [discordId]
    );
    if (!rosterResult.rowCount) {
      await db.query('ROLLBACK');
      return res.status(404).json({ error: 'العضو غير موجود في قائمة التحضير.' });
    }
    const person = rosterResult.rows[0];
    const sessionId = sessionResult.rows[0].id;
    await db.query(`
      INSERT INTO members (discord_id, display_name, points, attendance_count)
      VALUES ($1, $2, 0, 0)
      ON CONFLICT (discord_id) DO UPDATE
      SET display_name = EXCLUDED.display_name, updated_at = NOW()
    `, [person.discord_id, person.display_name]);

    const marked = await db.query(`
      INSERT INTO session_attendance (session_id, discord_id, display_name)
      VALUES ($1, $2, $3)
      ON CONFLICT (session_id, discord_id) DO NOTHING
      RETURNING id
    `, [sessionId, person.discord_id, person.display_name]);

    if (!marked.rowCount) {
      await db.query('ROLLBACK');
      return res.status(409).json({ error: 'تم تحضير هذا العضو مسبقاً في الجلسة الحالية.' });
    }

    const updated = await db.query(`
      UPDATE members
      SET points = points + 1,
          attendance_count = attendance_count + 1,
          updated_at = NOW()
      WHERE discord_id = $1
      RETURNING discord_id, display_name, points, attendance_count
    `, [person.discord_id]);

    await db.query(`
      INSERT INTO attendance_events (discord_id, display_name, points_added)
      VALUES ($1, $2, 1)
    `, [person.discord_id, person.display_name]);

    await db.query('COMMIT');
    res.json({ ok: true, member: updated.rows[0] });
  } catch (error) {
    if (db) await db.query('ROLLBACK').catch(() => {});
    console.error('Mark attendance error:', error);
    res.status(500).json({ error: 'تعذر تسجيل التحضير.' });
  } finally {
    if (db) db.release();
  }
});

// ==========================================
// 8. لوحة المتصدرين
// ==========================================

app.get('/api/leaderboard', async (_req, res) => {
  if (!databaseReady) {
    return res.status(503).json({
      error: 'قاعدة البيانات غير جاهزة.'
    });
  }

  try {
    const result = await pool.query(`
      SELECT
        discord_id,
        display_name,
        points,
        attendance_count
      FROM members
      ORDER BY
        points DESC,
        attendance_count DESC,
        updated_at ASC
      LIMIT 100
    `);

    const totals = await pool.query(`
      SELECT
        COUNT(*)::int AS members,
        COALESCE(SUM(attendance_count), 0)::int AS attendances,
        COALESCE(SUM(points), 0)::int AS points
      FROM members
    `);

    res.json({
      members: result.rows,
      totals: totals.rows[0]
    });

  } catch (error) {
    console.error('Leaderboard error:', error);

    res.status(500).json({
      error: 'تعذر تحميل لوحة الترتيب.'
    });
  }
});

// ==========================================
// 9. تشغيل الموقع
// ==========================================

let server;
let shuttingDown = false;

function startWebsite() {
  return new Promise((resolve, reject) => {
    server = app.listen(port, '0.0.0.0', () => {
      console.log(`Website listening on port ${port}`);
      resolve();
    });

    server.once('error', reject);
  });
}

// ==========================================
// 10. تشغيل قاعدة البيانات
// ==========================================

async function startDatabase() {
  try {
    await initDatabase();
  } catch (error) {
    databaseReady = false;
    console.error('Database initialization failed:', error);
  }
}

// ==========================================
// 11. إغلاق آمن
// ==========================================

async function shutdown(signal) {
  if (shuttingDown) return;

  shuttingDown = true;

  console.log(`${signal} received, shutting down...`);

  if (server) {
    await new Promise(resolve => server.close(resolve));
  }

  await pool.end().catch(error => {
    console.error('Database shutdown error:', error);
  });

  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// ==========================================
// 12. بدء التطبيق
// ==========================================

async function start() {
  await startWebsite();

  // تشغيل قاعدة البيانات بعد فتح منفذ الموقع
  startDatabase().catch(error => {
    console.error('Database background error:', error);
  });
}

start().catch(error => {
  console.error('Website startup failed:', error);
  process.exit(1);
});
