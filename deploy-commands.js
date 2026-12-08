require('dotenv').config();
const { REST, Routes, SlashCommandBuilder } = require('discord.js');
const required = ['DISCORD_BOT_TOKEN', 'DISCORD_CLIENT_ID'];
const missing = required.filter((key) => !process.env[key]);
if (missing.length) throw new Error(`Missing: ${missing.join(', ')}`);
const command = new SlashCommandBuilder().setName('نقاطي').setDescription('يعرض نقاطك وعدد مرات تسجيل حضورك');
const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_BOT_TOKEN);
const route = process.env.DISCORD_GUILD_ID
  ? Routes.applicationGuildCommands(process.env.DISCORD_CLIENT_ID, process.env.DISCORD_GUILD_ID)
  : Routes.applicationCommands(process.env.DISCORD_CLIENT_ID);
rest.put(route, { body: [command.toJSON()] })
  .then(() => console.log('تم تسجيل الأمر /نقاطي'))
  .catch((error) => { console.error(error); process.exit(1); });
