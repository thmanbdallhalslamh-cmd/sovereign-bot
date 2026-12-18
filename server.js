require("dotenv").config();
const express = require("express");
const cors = require("cors");
const crypto = require("crypto");
const { Client, GatewayIntentBits, Partials } = require("discord.js");

const app = express();
app.use(cors());
app.use(express.json());

const startedAt = Date.now();

const state = {
  notes: {},
  tickets: [],
  records: [],
  scheduled: [],
  panelLogs: [],
  discordLogs: [],
  memberEvents: [],
  staffAccess: []
};

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildModeration
  ],
  partials: [Partials.GuildMember]
});

function addPanelLog(actor, type, action, details) {
  state.panelLogs.unshift({
    time: new Date().toISOString(),
    actor,
    type,
    action,
    details
  });
  state.panelLogs = state.panelLogs.slice(0, 300);
}

function addEvent(type, member) {
  const created = member.user?.createdTimestamp;
  const accountAgeDays = created ? Math.floor((Date.now() - created) / 86400000) : null;
  state.memberEvents.unshift({
    time: new Date().toISOString(),
    type,
    userId: member.id,
    username: member.user?.username || member.id,
    displayName: member.displayName || member.user?.username || member.id,
    accountAgeDays
  });
  state.memberEvents = state.memberEvents.slice(0, 300);
}

client.on("guildMemberAdd", (m) => addEvent("JOIN", m));
client.on("guildMemberRemove", (m) => addEvent("LEAVE", m));

app.get("/health", (req, res) => {
  const mem = process.memoryUsage();
  res.json({
    ok: true,
    botTag: client.user ? client.user.tag : null,
    uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
    rssMb: Math.round(mem.rss / 1024 / 1024)
  });
});

const ALL_PERMS = [
  "roles", "timeout", "ban", "voice", "channels",
  "announce", "tickets", "records", "logs", "events", "staff_manage"
];

function resolveActor(req) {
  const key = req.headers["x-api-key"] || "";
  if (process.env.API_SECRET && key === process.env.API_SECRET) {
    return { actor: "القيادة (Owner)", isOwner: true, perms: ALL_PERMS };
  }
  const found = state.staffAccess.find((s) => s.active && s.key === key);
  if (found) {
    return {
      actor: `${found.name} (${found.roleTitle || "إداري"})`,
      isOwner: false,
      perms: found.perms || []
    };
  }
  return null;
}

function requirePerm(perm) {
  return (req, res, next) => {
    const auth = resolveActor(req);
    if (!auth) return res.status(401).json({ error: "غير مصرح — تحقق من المفتاح" });
    if (perm && !auth.isOwner && !auth.perms.includes(perm)) {
      return res.status(403).json({ error: "لا تملك صلاحية هذا الإجراء" });
    }
    req.auth = auth;
    next();
  };
}

app.use("/api", (req, res, next) => {
  const auth = resolveActor(req);
  if (!auth) return res.status(401).json({ error: "غير مصرح — تحقق من المفتاح" });
  req.auth = auth;
  next();
});

let membersCache = { expiresAt: 0, map: null };

async function getGuild() {
  if (!process.env.GUILD_ID) throw new Error("GUILD_ID غير مضبوط في Render");
  return client.guilds.fetch(process.env.GUILD_ID);
}

async function getMembersCached(guild) {
  const now = Date.now();
  if (membersCache.map && now < membersCache.expiresAt) {
    return membersCache.map;
  }
  try {
    const fetched = await guild.members.fetch();
    membersCache = { map: fetched, expiresAt: now + 60_000 };
    return fetched;
  } catch (err) {
    if (guild.members.cache.size > 0) {
      return guild.members.cache;
    }
    throw err;
  }
}

app.get("/api/me", (req, res) => {
  res.json({
    actor: req.auth.actor,
    isOwner: req.auth.isOwner,
    perms: req.auth.perms
  });
});

app.get("/api/directory", async (req, res) => {
  try {
    const guild = await getGuild();
    const membersMap = await getMembersCached(guild);
    const roles = guild.roles.cache
      .filter((r) => !r.managed && r.name !== "@everyone")
      .map((r) => ({ id: r.id, name: r.name }));

    const allMembers = [];
    const bots = [];
    const timeouts = [];
    const staff = [];

    for (const m of membersMap.values()) {
      const u = {
        id: m.id,
        username: m.user.username,
        displayName: m.displayName,
        bot: m.user.bot,
        note: state.notes[m.id] || "",
        timeoutUntil: m.communicationDisabledUntil ? m.communicationDisabledUntil.toISOString() : null,
        roles: m.roles.cache.filter((r) => r.name !== "@everyone").map((r) => ({ id: r.id, name: r.name }))
      };
      if (m.user.bot) bots.push(u);
      else {
        allMembers.push(u);
        if (u.timeoutUntil) timeouts.push(u);
        if (m.permissions.has("ManageRoles") || m.permissions.has("ModerateMembers") || m.permissions.has("Administrator")) {
          staff.push(u);
        }
      }
    }

    res.json({ allMembers, staff, bots, roles, memberEvents: state.memberEvents });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/overview", async (req, res) => {
  try {
    const guild = await getGuild();
    const membersMap = await getMembersCached(guild);
    let bansCount = 0;
    try { bansCount = (await guild.bans.fetch()).size; } catch {}

    const now = Date.now();
    const h24 = 86400000;
    const joins24h = state.memberEvents.filter((e) => e.type === "JOIN" && now - Date.parse(e.time) < h24).length;
    const leaves24h = state.memberEvents.filter((e) => e.type === "LEAVE" && now - Date.parse(e.time) < h24).length;

    let staffCount = 0;
    let timeoutsCount = 0;
    for (const m of membersMap.values()) {
      if (!m.user.bot) {
        if (m.communicationDisabledUntil && m.communicationDisabledUntil.getTime() > now) timeoutsCount++;
        if (m.permissions.has("ManageRoles") || m.permissions.has("ModerateMembers") || m.permissions.has("Administrator")) staffCount++;
      }
    }

    res.json({
      memberCount: membersMap.filter((m) => !m.user.bot).size,
      staffCount,
      panelStaffCount: state.staffAccess.filter((s) => s.active).length,
      bansCount,
      timeoutsCount,
      joins24h,
      leaves24h,
      openTickets: state.tickets.filter((t) => t.status !== "CLOSED").length
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/bans", requirePerm("ban"), async (req, res) => {
  try {
    const guild = await getGuild();
    const list = await guild.bans.fetch();
    res.json({
      bans: list.map((b) => ({ id: b.user.id, username: b.user.username, reason: b.reason || "-" }))
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get("/api/channels", requirePerm("channels"), async (req, res) => {
  try {
    const guild = await getGuild();
    const textChannels = guild.channels.cache
      .filter((c) => c.isTextBased() && !c.isThread())
      .map((c) => ({ id: c.id, name: c.name, slowmode: c.rateLimitPerUser || 0 }));
    const voiceChannels = guild.channels.cache
      .filter((c) => c.isVoiceBased())
      .map((c) => ({ id: c.id, name: c.name }));
    res.json({ textChannels, voiceChannels });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get("/api/templates", requirePerm("announce"), (req, res) => res.json({ scheduled: state.scheduled }));
app.get("/api/tickets", requirePerm("tickets"), (req, res) => res.json({ tickets: state.tickets }));
app.get("/api/records", requirePerm("records"), (req, res) => res.json({ records: state.records }));
app.get("/api/logs", requirePerm("logs"), (req, res) => {
  res.json({ panelLogs: state.panelLogs, discordLogs: state.discordLogs, memberEvents: state.memberEvents });
});

app.get("/api/staff-access", requirePerm("staff_manage"), (req, res) => {
  const actionsByActor = {};
  for (const l of state.panelLogs) actionsByActor[l.actor] = (actionsByActor[l.actor] || 0) + 1;
  res.json({
    staffAccess: state.staffAccess.map(({ key, ...rest }) => rest),
    actionsByActor
  });
});

app.post("/api/staff-access", requirePerm("staff_manage"), (req, res) => {
  const { name, discordId, roleTitle, customKey, perms } = req.body;
  const generatedKey = (customKey && customKey.trim()) || crypto.randomBytes(12).toString("hex");
  const item = {
    id: crypto.randomUUID().slice(0, 8),
    name: name || "إداري",
    discordId: discordId || "",
    roleTitle: roleTitle || "إداري",
    key: generatedKey,
    perms: Array.isArray(perms) ? perms : [],
    active: true
  };
  state.staffAccess.push(item);
  addPanelLog(req.auth.actor, "STAFF", "إضافة إداري", item.name);
  res.json({ ok: true, generatedKey });
});

app.post("/api/staff-access/:id/perms", requirePerm("staff_manage"), (req, res) => {
  const s = state.staffAccess.find((x) => x.id === req.params.id);
  if (!s) return res.status(404).json({ error: "غير موجود" });
  s.active = Boolean(req.body.active);
  if (Array.isArray(req.body.perms)) s.perms = req.body.perms;
  addPanelLog(req.auth.actor, "STAFF", "تحديث صلاحيات", s.name);
  res.json({ ok: true });
});

app.delete("/api/staff-access/:id", requirePerm("staff_manage"), (req, res) => {
  state.staffAccess = state.staffAccess.filter((x) => x.id !== req.params.id);
  addPanelLog(req.auth.actor, "STAFF", "حذف إداري", req.params.id);
  res.json({ ok: true });
});

app.post("/api/members/:id/note", requirePerm("tickets"), (req, res) => {
  state.notes[req.params.id] = req.body.note || "";
  addPanelLog(req.auth.actor, "NOTE", "حفظ ملاحظة", req.params.id);
  res.json({ ok: true });
});

app.post("/api/members/:id/role", requirePerm("roles"), async (req, res) => {
  try {
    const guild = await getGuild();
    const m = await guild.members.fetch(req.params.id);
    if (req.body.action === "remove") await m.roles.remove(req.body.roleId);
    else await m.roles.add(req.body.roleId);
    membersCache.expiresAt = 0;
    addPanelLog(req.auth.actor, "ROLE", req.body.action || "add", `${m.id} -> ${req.body.roleId}`);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/members/:id/timeout", requirePerm("timeout"), async (req, res) => {
  try {
    const guild = await getGuild();
    const m = await guild.members.fetch(req.params.id);
    const mins = Number(req.body.minutes || 0);
    await m.timeout(mins > 0 ? mins * 60000 : null, req.body.reason || "من Sovereign Panel");
    membersCache.expiresAt = 0;
    addPanelLog(req.auth.actor, "TIMEOUT", `${mins}m`, m.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/members/:id/voice", requirePerm("voice"), async (req, res) => {
  try {
    const guild = await getGuild();
    const m = await guild.members.fetch(req.params.id);
    await m.voice.setChannel(req.body.channelId);
    addPanelLog(req.auth.actor, "VOICE", "نقل صوتي", `${m.id} -> ${req.body.channelId}`);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/members/:id/ban", requirePerm("ban"), async (req, res) => {
  try {
    const guild = await getGuild();
    await guild.members.ban(req.params.id, { reason: req.body.reason || "حظر من Sovereign Panel" });
    membersCache.expiresAt = 0;
    addPanelLog(req.auth.actor, "BAN", "حظر", req.params.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/bans/:id/unban", requirePerm("ban"), async (req, res) => {
  try {
    const guild = await getGuild();
    await guild.members.unban(req.params.id, req.body.reason || "فك حظر من Sovereign Panel");
    addPanelLog(req.auth.actor, "UNBAN", "فك حظر", req.params.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/members/bulk", async (req, res) => {
  try {
    const { ids = [], action, roleId } = req.body;
    const guild = await getGuild();
    for (const id of ids) {
      const m = await guild.members.fetch(id).catch(() => null);
      if (!m) continue;
      if (action === "role_add" && req.auth.perms.includes("roles")) await m.roles.add(roleId);
      if (action === "role_remove" && req.auth.perms.includes("roles")) await m.roles.remove(roleId);
      if (action === "timeout" && req.auth.perms.includes("timeout")) await m.timeout(10 * 60000, "Bulk");
      if (action === "clear_timeout" && req.auth.perms.includes("timeout")) await m.timeout(null, "Bulk clear");
    }
    membersCache.expiresAt = 0;
    addPanelLog(req.auth.actor, "BULK", action, `${ids.length} عضو`);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/channels/:id/lock", requirePerm("channels"), async (req, res) => {
  try {
    const guild = await getGuild();
    const ch = await guild.channels.fetch(req.params.id);
    await ch.permissionOverwrites.edit(guild.roles.everyone, { SendMessages: req.body.locked ? false : null });
    addPanelLog(req.auth.actor, "CHANNEL", req.body.locked ? "قفل" : "فتح", ch.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/channels/:id/slowmode", requirePerm("channels"), async (req, res) => {
  try {
    const guild = await getGuild();
    const ch = await guild.channels.fetch(req.params.id);
    await ch.setRateLimitPerUser(Number(req.body.seconds || 0));
    addPanelLog(req.auth.actor, "SLOWMODE", `${req.body.seconds}s`, ch.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/announce", requirePerm("announce"), async (req, res) => {
  try {
    const guild = await getGuild();
    const ch = await guild.channels.fetch(req.body.channelId);
    await ch.send({
      embeds: [{
        title: req.body.title || undefined,
        description: req.body.description || "",
        color: req.body.color ? parseInt(String(req.body.color).replace("#", ""), 16) : 0xd9a75a,
        timestamp: new Date().toISOString()
      }]
    });
    addPanelLog(req.auth.actor, "ANNOUNCE", "إرسال", ch.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/schedule", requirePerm("announce"), (req, res) => {
  state.scheduled.push({ id: crypto.randomUUID().slice(0, 8), ...req.body });
  addPanelLog(req.auth.actor, "SCHEDULE", "جدولة", req.body.title || "");
  res.json({ ok: true });
});

app.post("/api/tickets", requirePerm("tickets"), (req, res) => {
  const t = { id: `T-${state.tickets.length + 1}`, subject: req.body.subject, by: req.body.by, status: "OPEN" };
  state.tickets.unshift(t);
  addPanelLog(req.auth.actor, "TICKET", "فتح", t.id);
  res.json({ ok: true });
});

app.post("/api/tickets/:id/update", requirePerm("tickets"), (req, res) => {
  const t = state.tickets.find((x) => x.id === req.params.id);
  if (t) t.status = req.body.status;
  addPanelLog(req.auth.actor, "TICKET", req.body.status, req.params.id);
  res.json({ ok: true });
});

app.post("/api/records", requirePerm("records"), async (req, res) => {
  const rec = { ...req.body, by: req.auth.actor, time: new Date().toISOString() };
  state.records.unshift(rec);
  if (req.body.channelId) {
    try {
      const guild = await getGuild();
      const ch = await guild.channels.fetch(req.body.channelId);
      await ch.send({ content: `**${rec.type}** — ${rec.username} (${rec.userId || "-"})\n${rec.details}` });
    } catch {}
  }
  addPanelLog(req.auth.actor, "RECORD", rec.type, rec.username);
  res.json({ ok: true });
});

client.once("clientReady", () => {
  console.log(`البوت شغال: ${client.user.tag}`);
  const port = process.env.PORT || 3001;
  app.listen(port, () => console.log(`API شغال على المنفذ ${port}`));
});

client.login(process.env.DISCORD_TOKEN);
