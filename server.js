require('dotenv').config();
const path = require('path');
const express = require('express');
const rateLimit = require('express-rate-limit');
const { Pool } = require('pg');
const { Client, GatewayIntentBits, REST, Routes, SlashCommandBuilder } = require('discord.js');

const app = express();
const port = Number(process.env.PORT || 3000);
const required = ['DATABASE_URL', 'DISCORD_BOT_TOKEN', 'DISCORD_CLIENT_ID'];
const missing = required.filter((key) => !process.env[key]);
if (missing.length) {
  console.error(`Missing environment variables: ${missing.join(', ')}`);
  process.exit(1);
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : undefined,
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
});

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
      discord_id VARCHAR(24) NOT NULL REFERENCES members(discord_id) ON DELETE CASCADE,
      display_name VARCHAR(80) NOT NULL,
      points_added INTEGER NOT NULL DEFAULT 1,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS attendance_events_created_at_idx ON attendance_events(created_at DESC);
    CREATE INDEX IF NOT EXISTS members_points_idx ON members(points DESC, updated_at ASC);
  `);
  console.log('PostgreSQL schema is ready.');
}

app.use(express.json({ limit: '20kb' }));
app.use(express.static(path.join(__dirname, 'public')));
const attendanceLimiter = rateLimit({ windowMs: 60 * 1000, limit: 12, standardHeaders: 'draft-7', legacyHeaders: false, message: { error: 'محاولات كثيرة، انتظر دقيقة ثم حاول مجدداً.' } });

function cleanName(value) {
  return String(value || '').trim().replace(/\s+/g, ' ').slice(0, 80);
}
function validDiscordId(value) {
  return /^\d{17,20}$/.test(String(value || '').trim());
}

app.get('/api/health', async (_req, res) => {
  try { await pool.query('SELECT 1'); res.json({ ok: true, database: 'connected' }); }
  catch (error) { console.error(error); res.status(503).json({ ok: false, database: 'unavailable' }); }
});

app.post('/api/attend', attendanceLimiter, async (req, res) => {
  const displayName = cleanName(req.body?.displayName);
  const discordId = String(req.body?.discordId || '').trim();
  if (displayName.length < 2) return res.status(400).json({ error: 'اكتب اسماً صحيحاً (حرفان على الأقل).' });
  if (!validDiscordId(discordId)) return res.status(400).json({ error: 'Discord ID غير صحيح. أدخل الرقم المكوّن من 17 إلى 20 خانة.' });

  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const result = await db.query(`
      INSERT INTO members (discord_id, display_name, points, attendance_count)
      VALUES ($1, $2, 1, 1)
      ON CONFLICT (discord_id) DO UPDATE SET
        display_name = EXCLUDED.display_name,
        points = members.points + 1,
        attendance_count = members.attendance_count + 1,
        updated_at = NOW()
      RETURNING discord_id, display_name, points, attendance_count
    `, [discordId, displayName]);
    await db.query('INSERT INTO attendance_events (discord_id, display_name, points_added) VALUES ($1, $2, 1)', [discordId, displayName]);
    await db.query('COMMIT');
    const member = result.rows[0];

    if (process.env.DISCORD_WEBHOOK_URL) {
      fetch(process.env.DISCORD_WEBHOOK_URL, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: `تم تسجيل حضور **${member.display_name}**\nالنقاط الحالية: **${member.points}**` })
      }).catch((error) => console.error('Webhook error:', error.message));
    }
    res.status(201).json({ message: 'تم تسجيل حضورك وإضافة نقطة.', member });
  } catch (error) {
    await db.query('ROLLBACK').catch(() => {});
    console.error('Attendance error:', error);
    res.status(500).json({ error: 'تعذر تسجيل الحضور حالياً. حاول مرة أخرى.' });
  } finally { db.release(); }
});

app.get('/api/leaderboard', async (_req, res) => {
  try {
    const result = await pool.query(`
      SELECT discord_id, display_name, points, attendance_count
      FROM members ORDER BY points DESC, attendance_count DESC, updated_at ASC LIMIT 100
    `);
    const totals = await pool.query('SELECT COUNT(*)::int AS members, COALESCE(SUM(attendance_count),0)::int AS attendances, COALESCE(SUM(points),0)::int AS points FROM members');
    res.json({ members: result.rows, totals: totals.rows[0] });
  } catch (error) { console.error(error); res.status(500).json({ error: 'تعذر تحميل لوحة الترتيب.' }); }
});

const command = new SlashCommandBuilder()
  .setName('نقاطي')
  .setDescription('يعرض نقاطك وعدد مرات تسجيل حضورك');

async function registerCommands() {
  const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_BOT_TOKEN);
  const route = process.env.DISCORD_GUILD_ID
    ? Routes.applicationGuildCommands(process.env.DISCORD_CLIENT_ID, process.env.DISCORD_GUILD_ID)
    : Routes.applicationCommands(process.env.DISCORD_CLIENT_ID);
  await rest.put(route, { body: [command.toJSON()] });
  console.log(`Slash command /نقاطي registered (${process.env.DISCORD_GUILD_ID ? 'guild' : 'global'}).`);
}

const bot = new Client({ intents: [GatewayIntentBits.Guilds] });
bot.once('ready', () => console.log(`Discord bot online as ${bot.user.tag}`));
bot.on('interactionCreate', async (interaction) => {
  if (!interaction.isChatInputCommand() || interaction.commandName !== 'نقاطي') return;
  await interaction.deferReply({ ephemeral: true });
  try {
    const result = await pool.query(
      'SELECT display_name, points, attendance_count FROM members WHERE discord_id = $1',
      [interaction.user.id]
    );
    if (!result.rowCount) {
      return interaction.editReply('ما عندك نقاط مسجلة حتى الآن. تأكد أن Discord ID المرتبط بحضورك هو نفس حسابك الحالي.');
    }
    const member = result.rows[0];
    return interaction.editReply(
      `**رصيد نقاطك**\n\nالاسم: **${member.display_name}**\nالنقاط: **${member.points}** ⭐\nمرات الحضور: **${member.attendance_count}**`
    );
  } catch (error) {
    console.error('Slash command error:', error);
    return interaction.editReply('تعذر جلب نقاطك حالياً، حاول بعد قليل.');
  }
});

let server;
async function start() {
  await initDatabase();
  await registerCommands();
  await bot.login(process.env.DISCORD_BOT_TOKEN);
  server = app.listen(port, '0.0.0.0', () => console.log(`Website listening on ${port}`));
}

async function shutdown(signal) {
  console.log(`${signal} received, shutting down...`);
  if (server) server.close();
  bot.destroy();
  await pool.end();
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
start().catch((error) => { console.error('Startup failed:', error); process.exit(1); });
