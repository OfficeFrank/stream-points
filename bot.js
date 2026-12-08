
require('dotenv').config();

const express = require('express');
const { Pool } = require('pg');

const {
  Client,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder
} = require('discord.js');

const app = express();
const port = Number(process.env.PORT || 3000);

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  connectionTimeoutMillis: 15000,
  idleTimeoutMillis: 30000
});

let botReady = false;
let databaseReady = false;

const bot = new Client({
  intents: [GatewayIntentBits.Guilds]
});

// فحص الخدمة حتى لا تدخل في وضع الخمول
app.get('/health', (_req, res) => {
  res.status(200).json({
    ok: true,
    service: 'discord-bot',
    bot: botReady ? 'online' : 'connecting',
    database: databaseReady ? 'connected' : 'connecting'
  });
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
  console.log('Bot database connected.');
}

const command = new SlashCommandBuilder()
  .setName('نقاطي')
  .setDescription('يعرض نقاطك وعدد مرات تسجيل حضورك');

async function registerCommands() {
  const rest = new REST({ version: '10' })
    .setToken(process.env.DISCORD_BOT_TOKEN);

  const route = process.env.DISCORD_GUILD_ID
    ? Routes.applicationGuildCommands(
        process.env.DISCORD_CLIENT_ID,
        process.env.DISCORD_GUILD_ID
      )
    : Routes.applicationCommands(
        process.env.DISCORD_CLIENT_ID
      );

  await rest.put(route, {
    body: [command.toJSON()]
  });

  console.log('Command /نقاطي registered.');
}

bot.once('ready', () => {
  botReady = true;
  console.log(`Bot online as ${bot.user.tag}`);
});

bot.on('shardDisconnect', () => {
  botReady = false;
});

bot.on('shardResume', () => {
  botReady = true;
});

bot.on('interactionCreate', async interaction => {
  if (
    !interaction.isChatInputCommand() ||
    interaction.commandName !== 'نقاطي'
  ) return;

  await interaction.deferReply({ ephemeral: true });

  try {
    if (!databaseReady) {
      return interaction.editReply(
        'قاعدة البيانات غير جاهزة حالياً، حاول بعد قليل.'
      );
    }

    const result = await pool.query(`
      SELECT display_name, points, attendance_count
      FROM members
      WHERE discord_id = $1
    `, [interaction.user.id]);

    if (!result.rowCount) {
      return interaction.editReply(
        'ما عندك نقاط مسجلة حتى الآن.'
      );
    }

    const member = result.rows[0];

    return interaction.editReply(
      `**رصيد نقاطك**\n\n` +
      `الاسم: **${member.display_name}**\n` +
      `النقاط: **${member.points}** ⭐\n` +
      `مرات الحضور: **${member.attendance_count}**`
    );

  } catch (error) {
    console.error('Points command error:', error);

    return interaction.editReply(
      'تعذر جلب نقاطك حالياً، حاول بعد قليل.'
    );
  }
});

let server;

async function start() {
  // فتح منفذ الخدمة أولاً
  server = app.listen(port, '0.0.0.0', () => {
    console.log(`Bot health server listening on ${port}`);
  });

  try {
    await initDatabase();
  } catch (error) {
    console.error('Database initialization failed:', error);
  }

  try {
    await registerCommands();
  } catch (error) {
    console.error('Command registration failed:', error);
  }

  try {
    await bot.login(process.env.DISCORD_BOT_TOKEN);
  } catch (error) {
    console.error('Bot login failed:', error);
  }
}

async function shutdown() {
  console.log('Shutting down bot...');

  if (server) {
    await new Promise(resolve => server.close(resolve));
  }

  bot.destroy();
  await pool.end().catch(() => {});
  process.exit(0);
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

start().catch(error => {
  console.error('Bot startup failed:', error);
  process.exit(1);
});
