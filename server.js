require("dotenv").config();
const express = require("express");
const cors = require("cors");
const { Client, GatewayIntentBits } = require("discord.js");

const app = express();
app.use(cors());
app.use(express.json());

app.get("/health", (req, res) => {
  res.status(200).json({ ok: true, status: "live" });
});

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers
  ]
});

app.use("/api", (req, res, next) => {
  const key = req.headers["x-api-key"];
  if (!process.env.API_SECRET || key !== process.env.API_SECRET) {
    return res.status(401).json({ error: "غير مصرح" });
  }
  next();
});

app.get("/api/status", (req, res) => {
  const mem = process.memoryUsage();
  res.json({
    ready: Boolean(client?.user),
    uptime: Math.floor(process.uptime()),
    ram: Math.round(mem.rss / 1024 / 1024)
  });
});

async function getGuild() {
  return client.guilds.fetch(process.env.GUILD_ID);
}

app.get("/api/overview", async (req, res) => {
  try {
    const guild = await getGuild();
    await guild.members.fetch();
    const online = guild.members.cache.filter(
      (m) => !m.user.bot && m.presence?.status !== "offline"
    ).size;
    res.json({
      name: guild.name,
      memberCount: guild.memberCount,
      onlineEstimate: online,
      channelsCount: guild.channels.cache.size
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/members", async (req, res) => {
  try {
    const guild = await getGuild();
    const members = await guild.members.fetch({ limit: 50 });
    const roles = guild.roles.cache
      .filter((r) => !r.managed && r.name !== "@everyone")
      .map((r) => ({ id: r.id, name: r.name }));

    const list = members.map((m) => ({
      id: m.id,
      username: m.user.username,
      displayName: m.displayName,
      bot: m.user.bot,
      roles: m.roles.cache
        .filter((r) => r.name !== "@everyone")
        .map((r) => ({ id: r.id, name: r.name }))
    }));

    res.json({ members: list, roles });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/members/:id/role", async (req, res) => {
  try {
    const { roleId, action } = req.body;
    const guild = await getGuild();
    const member = await guild.members.fetch(req.params.id);
    if (action === "remove") await member.roles.remove(roleId);
    else await member.roles.add(roleId);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/members/:id/timeout", async (req, res) => {
  try {
    const { minutes, reason } = req.body;
    const guild = await getGuild();
    const member = await guild.members.fetch(req.params.id);
    const ms = minutes > 0 ? minutes * 60 * 1000 : null;
    await member.timeout(ms, reason || "من لوحة Sovereign Panel");
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/channels", async (req, res) => {
  try {
    const guild = await getGuild();
    const channels = guild.channels.cache
      .filter((c) => c.isTextBased() && !c.isThread())
      .map((c) => ({ id: c.id, name: c.name, type: c.type }));
    res.json({ channels });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/channels/:id/lock", async (req, res) => {
  try {
    const { locked } = req.body;
    const guild = await getGuild();
    const channel = await guild.channels.fetch(req.params.id);
    await channel.permissionOverwrites.edit(guild.roles.everyone, {
      SendMessages: locked ? false : null
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/announce", async (req, res) => {
  try {
    const { channelId, content, title, description, color } = req.body;
    const guild = await getGuild();
    const channel = await guild.channels.fetch(channelId);
    await channel.send({
      content: content || undefined,
      embeds: [{
        title,
        description,
        color: color ? parseInt(String(color).replace("#", ""), 16) : 0xe2b97f,
        timestamp: new Date().toISOString()
      }]
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

client.once("ready", () => {
  console.log(`البوت شغال: ${client.user.tag}`);
  app.listen(process.env.PORT || 3001, () => {
    console.log(`API شغال على المنفذ ${process.env.PORT || 3001}`);
  });
});

client.login(process.env.DISCORD_TOKEN);
