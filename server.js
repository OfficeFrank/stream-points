
require('dotenv').config();

const path = require('path');
const express = require('express');
const rateLimit = require('express-rate-limit');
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
