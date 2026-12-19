require("dotenv").config();
const express = require("express");
const cors = require("cors");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { Client, GatewayIntentBits, Partials } = require("discord.js");

const app = express();

const ALLOWED_ORIGINS = [
  "https://thmanbdallhalslamh-cmd.github.io",
  "http://localhost:3000",
  "http://127.0.0.1:5500"
];

app.use(
  cors({
    origin(origin, callback) {
      if (!origin || ALLOWED_ORIGINS.includes(origin)) {
        return callback(null, true);
      }
      return callback(null, true);
    },
    allowedHeaders: ["Content-Type", "x-api-key"],
    methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"]
  })
);
app.use(express.json());

const startedAt = Date.now();
const DATA_FILE = path.join(__dirname, "data.json");

function loadPersisted() {
  try {
    const raw = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
    return {
      welcome: {
        enabled: false,
        channelId: "",
        title: "أهلاً بك",
        message: "مرحباً {user} في {server}",
        color: "#d9a75a",
        ...(raw.welcome || {})
      },
      suggestions: {
        enabled: true,
        channelId: "",
        items: Array.isArray(raw.suggestions?.items) ? raw.suggestions.items : [],
        ...(raw.suggestions || {})
      },
      streams: {
        enabled: true,
        channelId: "",
        defaultRoleMention: "",
        items: Array.isArray(raw.streams?.items) ? raw.streams.items : [],
        ...(raw.streams || {})
      },
      applications: {
        enabled: true,
        channelId: "",
        staffRoleId: "",
        items: Array.isArray(raw.applications?.items) ? raw.applications.items : [],
        ...(raw.applications || {})
      },
      scheduled: Array.isArray(raw.scheduled) ? raw.scheduled : []
    };
  } catch {
    return {
      welcome: {
        enabled: false,
        channelId: "",
        title: "أهلاً بك",
        message: "مرحباً {user} في {server}",
        color: "#d9a75a"
      },
      suggestions: {
        enabled: true,
        channelId: "",
        items: []
      },
      streams: {
        enabled: true,
        channelId: "",
        defaultRoleMention: "",
        items: []
      },
      applications: {
        enabled: true,
        channelId: "",
        staffRoleId: "",
        items: []
      },
      scheduled: []
    };
  }
}

function savePersisted(cfg) {
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    fs.writeFileSync(DATA_FILE, JSON.stringify(cfg, null, 2));
  } catch (err) {
    console.error("تعذر حفظ data.json:", err.message);
  }
}

let persisted = loadPersisted();

const state = {
  notes: {},
  tickets: [],
  records: [],
  scheduled: persisted.scheduled,
  panelLogs: [],
  discordLogs: [],
  memberEvents: [],
  staffAccess: []
};

const ALL_PERMS = [
  "roles",
  "timeout",
  "ban",
  "voice",
  "channels",
  "announce",
  "tickets",
  "records",
  "logs",
  "events",
  "staff_manage",
  "welcome",
  "suggestions",
  "streams",
  "applications"
];

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildModeration,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent
  ],
  partials: [Partials.GuildMember]
});

function parseHexColor(color, fallback = 0xd9a75a) {
  if (!color) return fallback;
  const clean = String(color).replace("#", "").trim();
  const num = parseInt(clean, 16);
  return Number.isNaN(num) ? fallback : num;
}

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

function hasPerm(auth, perm) {
  if (!auth) return false;
  if (auth.isOwner) return true;
  if (!perm) return true;
  return Array.isArray(auth.perms) && auth.perms.includes(perm);
}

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
    if (!hasPerm(auth, perm)) {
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

client.on("guildMemberAdd", async (m) => {
  addEvent("JOIN", m);
  if (persisted.welcome?.enabled && persisted.welcome.channelId) {
    try {
      const ch = await m.guild.channels.fetch(persisted.welcome.channelId);
      const description = (persisted.welcome.message || "مرحباً {user} في {server}")
        .replaceAll("{user}", `<@${m.id}>`)
        .replaceAll("{username}", m.user?.username || m.id)
        .replaceAll("{server}", m.guild.name)
        .replaceAll("{count}", String(m.guild.memberCount || ""));

      await ch.send({
        embeds: [
          {
            title: persisted.welcome.title || "عضو جديد",
            description,
            color: parseHexColor(persisted.welcome.color, 0xd9a75a),
            thumbnail: m.user?.displayAvatarURL?.() ? { url: m.user.displayAvatarURL() } : undefined,
            timestamp: new Date().toISOString()
          }
        ]
      });
    } catch (err) {
      console.error("فشل إرسال رسالة الترحيب:", err.message);
    }
  }
});

client.on("guildMemberRemove", (m) => addEvent("LEAVE", m));

client.on("messageCreate", async (msg) => {
  try {
    if (msg.author.bot || !msg.guild) return;

    const targetChannelId = persisted.suggestions?.channelId;
    if (!persisted.suggestions?.enabled || !targetChannelId) return;
    if (msg.channel.id !== targetChannelId) return;

    const text = (msg.content || "").trim();
    if (!text) return;

    const item = {
      id: `S-${persisted.suggestions.items.length + 1}`,
      title: "اقتراح جديد",
      description: text,
      by: `${msg.author.username} (${msg.author.id})`,
      status: "PENDING",
      channelId: msg.channel.id,
      messageId: null,
      createdAt: new Date().toISOString()
    };

    const embedMsg = await msg.channel.send({
      embeds: [
        {
          title: `${item.id} — ${item.title}`,
          description: item.description,
          color: 0x3b82f6,
          fields: [
            { name: "المقترح", value: `<@${msg.author.id}>`, inline: true },
            { name: "الحالة", value: "قيد المراجعة", inline: true }
          ],
          timestamp: item.createdAt
        }
      ]
    });

    await embedMsg.react("✅").catch(() => {});
    await embedMsg.react("❌").catch(() => {});

    item.messageId = embedMsg.id;
    persisted.suggestions.items.unshift(item);
    savePersisted(persisted);
    addPanelLog(msg.author.username, "SUGGESTION", "من الروم", item.id);

    await msg.delete().catch(() => {});
  } catch (err) {
    console.error("خطأ في تحويل رسالة الاقتراح:", err.message);
  }
});

app.get("/health", (req, res) => {
  const mem = process.memoryUsage();
  res.json({
    ok: true,
    botTag: client.user ? client.user.tag : null,
    uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
    rssMb: Math.round(mem.rss / 1024 / 1024)
  });
});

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
    const staff = [];

    for (const m of membersMap.values()) {
      const u = {
        id: m.id,
        username: m.user.username,
        displayName: m.displayName,
        bot: m.user.bot,
        note: state.notes[m.id] || "",
        timeoutUntil: m.communicationDisabledUntil
          ? m.communicationDisabledUntil.toISOString()
          : null,
        roles: m.roles.cache
          .filter((r) => r.name !== "@everyone")
          .map((r) => ({ id: r.id, name: r.name }))
      };
      if (m.user.bot) bots.push(u);
      else {
        allMembers.push(u);
        if (
          m.permissions.has("ManageRoles") ||
          m.permissions.has("ModerateMembers") ||
          m.permissions.has("Administrator")
        ) {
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
    try {
      bansCount = (await guild.bans.fetch()).size;
    } catch {}

    const now = Date.now();
    const h24 = 86400000;
    const joins24h = state.memberEvents.filter(
      (e) => e.type === "JOIN" && now - Date.parse(e.time) < h24
    ).length;
    const leaves24h = state.memberEvents.filter(
      (e) => e.type === "LEAVE" && now - Date.parse(e.time) < h24
    ).length;

    let staffCount = 0;
    let timeoutsCount = 0;
    for (const m of membersMap.values()) {
      if (!m.user.bot) {
        if (m.communicationDisabledUntil && m.communicationDisabledUntil.getTime() > now) {
          timeoutsCount++;
        }
        if (
          m.permissions.has("ManageRoles") ||
          m.permissions.has("ModerateMembers") ||
          m.permissions.has("Administrator")
        ) {
          staffCount++;
        }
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
      openTickets: state.tickets.filter((t) => t.status !== "CLOSED").length,
      suggestionsCount: persisted.suggestions.items.length,
      pendingApplications: persisted.applications.items.filter((a) => a.status === "PENDING").length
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
      bans: list.map((b) => ({
        id: b.user.id,
        username: b.user.username,
        reason: b.reason || "-"
      }))
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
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
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/templates", requirePerm("announce"), (req, res) =>
  res.json({ scheduled: state.scheduled })
);

app.get("/api/tickets", requirePerm("tickets"), (req, res) =>
  res.json({ tickets: state.tickets })
);

app.get("/api/records", requirePerm("records"), (req, res) =>
  res.json({ records: state.records })
);

app.get("/api/logs", requirePerm("logs"), (req, res) => {
  res.json({
    panelLogs: state.panelLogs,
    discordLogs: state.discordLogs,
    memberEvents: state.memberEvents
  });
});

/* ==================== الترحيب ==================== */
app.get("/api/welcome", requirePerm("welcome"), (req, res) => {
  res.json({ welcome: persisted.welcome });
});

app.post("/api/welcome", requirePerm("welcome"), (req, res) => {
  persisted.welcome = {
    ...persisted.welcome,
    enabled: req.body.enabled !== undefined ? Boolean(req.body.enabled) : persisted.welcome.enabled,
    channelId: req.body.channelId ?? persisted.welcome.channelId,
    title: req.body.title ?? persisted.welcome.title,
    message: req.body.message ?? persisted.welcome.message,
    color: req.body.color ?? persisted.welcome.color
  };
  savePersisted(persisted);
  addPanelLog(req.auth.actor, "WELCOME", "تحديث الترحيب", persisted.welcome.channelId || "-");
  res.json({ ok: true, welcome: persisted.welcome });
});

app.post("/api/welcome/test", requirePerm("welcome"), async (req, res) => {
  try {
    const channelId = req.body.channelId || persisted.welcome.channelId;
    if (!channelId) return res.status(400).json({ error: "حدد قناة الترحيب أولاً" });
    const guild = await getGuild();
    const ch = await guild.channels.fetch(channelId);
    const description = (persisted.welcome.message || "مرحباً {user} في {server}")
      .replaceAll("{user}", `<@${client.user.id}>`)
      .replaceAll("{username}", client.user.username)
      .replaceAll("{server}", guild.name)
      .replaceAll("{count}", String(guild.memberCount || ""));

    await ch.send({
      embeds: [
        {
          title: persisted.welcome.title || "اختبار الترحيب",
          description,
          color: parseHexColor(persisted.welcome.color, 0xd9a75a),
          timestamp: new Date().toISOString()
        }
      ]
    });
    addPanelLog(req.auth.actor, "WELCOME", "اختبار ترحيب", channelId);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/* ==================== الاقتراحات ==================== */
app.get("/api/suggestions", requirePerm("suggestions"), (req, res) => {
  res.json({
    config: {
      enabled: persisted.suggestions.enabled,
      channelId: persisted.suggestions.channelId
    },
    items: persisted.suggestions.items || []
  });
});

app.post("/api/suggestions/config", requirePerm("suggestions"), (req, res) => {
  persisted.suggestions.enabled =
    req.body.enabled !== undefined ? Boolean(req.body.enabled) : persisted.suggestions.enabled;
  if (req.body.channelId !== undefined) {
    persisted.suggestions.channelId = req.body.channelId;
  }
  savePersisted(persisted);
  addPanelLog(
    req.auth.actor,
    "SUGGESTIONS",
    "تحديث إعدادات الاقتراحات",
    persisted.suggestions.channelId || "-"
  );
  res.json({ ok: true, config: persisted.suggestions });
});

app.post("/api/suggestions", requirePerm("suggestions"), async (req, res) => {
  try {
    const { title, description, author, channelId } = req.body;
    const targetChannel = channelId || persisted.suggestions.channelId;

    const item = {
      id: `S-${persisted.suggestions.items.length + 1}`,
      title: title || "اقتراح جديد",
      description: description || "",
      by: author || req.auth.actor,
      status: "PENDING",
      channelId: targetChannel || null,
      messageId: null,
      createdAt: new Date().toISOString()
    };

    if (targetChannel) {
      const guild = await getGuild();
      const ch = await guild.channels.fetch(targetChannel);
      const msg = await ch.send({
        embeds: [
          {
            title: `${item.id} — ${item.title}`,
            description: item.description || "-",
            color: 0x3b82f6,
            fields: [
              { name: "المقترح", value: item.by, inline: true },
              { name: "الحالة", value: "قيد المراجعة", inline: true }
            ],
            timestamp: item.createdAt
          }
        ]
      });
      await msg.react("✅").catch(() => {});
      await msg.react("❌").catch(() => {});
      item.messageId = msg.id;
    }

    persisted.suggestions.items.unshift(item);
    savePersisted(persisted);
    addPanelLog(req.auth.actor, "SUGGESTION", "إرسال اقتراح", item.id);
    res.json({ ok: true, item });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/suggestions/:id/status", requirePerm("suggestions"), async (req, res) => {
  const item = persisted.suggestions.items.find((x) => x.id === req.params.id);
  if (!item) return res.status(404).json({ error: "الاقتراح غير موجود" });

  const status = req.body.status === "APPROVED" ? "APPROVED" : "REJECTED";
  item.status = status;
  item.note = req.body.note || "";

  if (item.channelId && item.messageId) {
    try {
      const guild = await getGuild();
      const ch = await guild.channels.fetch(item.channelId);
      const msg = await ch.messages.fetch(item.messageId);
      await msg.edit({
        embeds: [
          {
            title: `${item.id} — ${item.title}`,
            description: item.description || "-",
            color: status === "APPROVED" ? 0x22c55e : 0xef4444,
            fields: [
              { name: "المقترح", value: item.by, inline: true },
              {
                name: "الحالة",
                value: status === "APPROVED" ? "تم القبول" : "مرفوض",
                inline: true
              },
              ...(item.note ? [{ name: "ملاحظة الإدارة", value: item.note }] : [])
            ],
            timestamp: new Date().toISOString()
          }
        ]
      });
    } catch {}
  }

  savePersisted(persisted);
  addPanelLog(req.auth.actor, "SUGGESTION", status, item.id);
  res.json({ ok: true, item });
});

/* ==================== البثوث / الإشعارات الحية ==================== */
app.get("/api/streams", requirePerm("streams"), (req, res) => {
  res.json({
    config: {
      enabled: persisted.streams.enabled,
      channelId: persisted.streams.channelId,
      defaultRoleMention: persisted.streams.defaultRoleMention || ""
    },
    items: persisted.streams.items || []
  });
});

app.post("/api/streams/config", requirePerm("streams"), (req, res) => {
  persisted.streams.enabled =
    req.body.enabled !== undefined ? Boolean(req.body.enabled) : persisted.streams.enabled;
  if (req.body.channelId !== undefined) persisted.streams.channelId = req.body.channelId;
  if (req.body.defaultRoleMention !== undefined) {
    persisted.streams.defaultRoleMention = req.body.defaultRoleMention;
  }
  savePersisted(persisted);
  addPanelLog(req.auth.actor, "STREAMS", "تحديث إعدادات البثوث", persisted.streams.channelId || "-");
  res.json({ ok: true, config: persisted.streams });
});

app.post("/api/streams/notify", requirePerm("streams"), async (req, res) => {
  try {
    const { streamer, title, url, game, platform, channelId, mentionRoleId } = req.body;
    const targetChannel = channelId || persisted.streams.channelId;
    if (!targetChannel) return res.status(400).json({ error: "حدد قناة البثوث أولاً" });

    const guild = await getGuild();
    const ch = await guild.channels.fetch(targetChannel);

    const roleId = mentionRoleId || persisted.streams.defaultRoleMention;
    const content = roleId ? `<@&${roleId}>` : undefined;

    const item = {
      id: `ST-${persisted.streams.items.length + 1}`,
      streamer: streamer || req.auth.actor,
      title: title || "بث مباشر الآن",
      url: url || "",
      game: game || "GTA V / RP",
      platform: platform || "Twitch / Kick",
      channelId: targetChannel,
      createdAt: new Date().toISOString()
    };

    await ch.send({
      content,
      embeds: [
        {
          title: `🔴 بث مباشر: ${item.title}`,
          description: item.url ? `[اضغط هنا لمشاهدة البث](${item.url})` : "البث شغال الآن",
          color: 0x9146ff,
          fields: [
            { name: "المذيع", value: item.streamer, inline: true },
            { name: "المنصة", value: item.platform, inline: true },
            { name: "المحتوى", value: item.game, inline: true }
          ],
          timestamp: item.createdAt
        }
      ]
    });

    persisted.streams.items.unshift(item);
    persisted.streams.items = persisted.streams.items.slice(0, 100);
    savePersisted(persisted);
    addPanelLog(req.auth.actor, "STREAM", "إشعار بث", item.streamer);
    res.json({ ok: true, item });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/* ==================== التقديم على الإدارة ==================== */
app.get("/api/applications", requirePerm("applications"), (req, res) => {
  res.json({
    config: {
      enabled: persisted.applications.enabled,
      channelId: persisted.applications.channelId,
      staffRoleId: persisted.applications.staffRoleId || ""
    },
    items: persisted.applications.items || []
  });
});

app.post("/api/applications/config", requirePerm("applications"), (req, res) => {
  persisted.applications.enabled =
    req.body.enabled !== undefined
      ? Boolean(req.body.enabled)
      : persisted.applications.enabled;
  if (req.body.channelId !== undefined) {
    persisted.applications.channelId = req.body.channelId;
  }
  if (req.body.staffRoleId !== undefined) {
    persisted.applications.staffRoleId = req.body.staffRoleId;
  }
  savePersisted(persisted);
  addPanelLog(
    req.auth.actor,
    "APPLICATIONS",
    "تحديث إعدادات التقديم",
    persisted.applications.channelId || "-"
  );
  res.json({ ok: true, config: persisted.applications });
});

app.post("/api/applications", async (req, res) => {
  try {
    if (!persisted.applications.enabled) {
      return res.status(403).json({ error: "التقديم على الإدارة مغلق حالياً" });
    }
    const { applicantName, discordId, age, experience, reason, channelId } = req.body;
    const targetChannel = channelId || persisted.applications.channelId;
    if (!targetChannel) {
      return res.status(400).json({ error: "حدد قناة التقديم أولاً من الإعدادات" });
    }

    const item = {
      id: `A-${persisted.applications.items.length + 1}`,
      applicantName: applicantName || req.auth.actor,
      discordId: discordId || "",
      age: age || "-",
      experience: experience || "-",
      reason: reason || "-",
      status: "PENDING",
      note: "",
      channelId: targetChannel,
      messageId: null,
      createdAt: new Date().toISOString()
    };

    const guild = await getGuild();
    const ch = await guild.channels.fetch(targetChannel);
    const msg = await ch.send({
      embeds: [
        {
          title: `تقديم إداري — ${item.id}`,
          description: `**السبب:** ${item.reason}`,
          color: 0xd9a75a,
          fields: [
            { name: "المتقدم", value: item.applicantName, inline: true },
            { name: "Discord ID", value: item.discordId || "-", inline: true },
            { name: "العمر", value: String(item.age), inline: true },
            { name: "الخبرة", value: item.experience, inline: false },
            { name: "الحالة", value: "قيد المراجعة", inline: true }
          ],
          timestamp: item.createdAt
        }
      ]
    });
    await msg.react("✅").catch(() => {});
    await msg.react("❌").catch(() => {});
    item.messageId = msg.id;

    persisted.applications.items.unshift(item);
    savePersisted(persisted);
    addPanelLog(req.auth.actor, "APPLICATION", "تقديم جديد", item.id);
    res.json({ ok: true, item });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/applications/:id/decision", requirePerm("applications"), async (req, res) => {
  try {
    const item = persisted.applications.items.find((x) => x.id === req.params.id);
    if (!item) return res.status(404).json({ error: "الطلب غير موجود" });

    const decision = req.body.decision === "APPROVED" ? "APPROVED" : "REJECTED";
    const roleId = req.body.roleId || persisted.applications.staffRoleId;
    item.status = decision;
    item.note = req.body.note || "";

    const guild = await getGuild();

    if (decision === "APPROVED" && item.discordId && roleId) {
      try {
        const member = await guild.members.fetch(item.discordId);
        await member.roles.add(roleId);
        membersCache.expiresAt = 0;
      } catch (err) {
        console.error("تعذر إعطاء رتبة الإدارة:", err.message);
      }
    }

    if (item.channelId && item.messageId) {
      try {
        const ch = await guild.channels.fetch(item.channelId);
        const msg = await ch.messages.fetch(item.messageId);
        await msg.edit({
          embeds: [
            {
              title: `تقديم إداري — ${item.id}`,
              description: `**السبب:** ${item.reason}`,
              color: decision === "APPROVED" ? 0x22c55e : 0xef4444,
              fields: [
                { name: "المتقدم", value: item.applicantName, inline: true },
                { name: "Discord ID", value: item.discordId || "-", inline: true },
                {
                  name: "القرار",
                  value: decision === "APPROVED" ? "مقبول" : "مرفوض",
                  inline: true
                },
                ...(item.note ? [{ name: "ملاحظة القيادة", value: item.note }] : [])
              ],
              timestamp: new Date().toISOString()
            }
          ]
        });
      } catch {}
    }

    savePersisted(persisted);
    addPanelLog(req.auth.actor, "APPLICATION", decision, item.id);
    res.json({ ok: true, item });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/* ==================== صلاحيات الإداريين ==================== */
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
  const validPerms = Array.isArray(perms) ? perms.filter((p) => ALL_PERMS.includes(p)) : [];
  const item = {
    id: crypto.randomUUID().slice(0, 8),
    name: name || "إداري",
    discordId: discordId || "",
    roleTitle: roleTitle || "إداري",
    key: generatedKey,
    perms: validPerms,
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
  if (Array.isArray(req.body.perms)) {
    s.perms = req.body.perms.filter((p) => ALL_PERMS.includes(p));
  }
  addPanelLog(req.auth.actor, "STAFF", "تحديث صلاحيات", s.name);
  res.json({ ok: true });
});

app.delete("/api/staff-access/:id", requirePerm("staff_manage"), (req, res) => {
  state.staffAccess = state.staffAccess.filter((x) => x.id !== req.params.id);
  addPanelLog(req.auth.actor, "STAFF", "حذف إداري", req.params.id);
  res.json({ ok: true });
});

/* ==================== الأعضاء والقنوات والجدولة ==================== */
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
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/members/:id/timeout", requirePerm("timeout"), async (req, res) => {
  try {
    const guild = await getGuild();
    const m = await guild.members.fetch(req.params.id);
    const mins = Number(req.body.minutes || 0);
    await m.timeout(mins > 0 ? mins * 60000 : null, req.body.reason || "من OutlOST Panel");
    membersCache.expiresAt = 0;
    addPanelLog(req.auth.actor, "TIMEOUT", `${mins}m`, m.id);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/members/:id/voice", requirePerm("voice"), async (req, res) => {
  try {
    const guild = await getGuild();
    const m = await guild.members.fetch(req.params.id);
    await m.voice.setChannel(req.body.channelId);
    addPanelLog(req.auth.actor, "VOICE", "نقل صوتي", `${m.id} -> ${req.body.channelId}`);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/members/:id/ban", requirePerm("ban"), async (req, res) => {
  try {
    const guild = await getGuild();
    await guild.members.ban(req.params.id, { reason: req.body.reason || "حظر من OutlOST Panel" });
    membersCache.expiresAt = 0;
    addPanelLog(req.auth.actor, "BAN", "حظر", req.params.id);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/bans/:id/unban", requirePerm("ban"), async (req, res) => {
  try {
    const guild = await getGuild();
    await guild.members.unban(req.params.id, req.body.reason || "فك حظر من OutlOST Panel");
    addPanelLog(req.auth.actor, "UNBAN", "فك حظر", req.params.id);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/members/bulk", async (req, res) => {
  try {
    const { ids = [], action, roleId } = req.body;
    const guild = await getGuild();
    for (const id of ids) {
      const m = await guild.members.fetch(id).catch(() => null);
      if (!m) continue;
      if (action === "role_add" && hasPerm(req.auth, "roles")) await m.roles.add(roleId);
      if (action === "role_remove" && hasPerm(req.auth, "roles")) await m.roles.remove(roleId);
      if (action === "timeout" && hasPerm(req.auth, "timeout")) {
        await m.timeout(10 * 60000, "Bulk");
      }
      if (action === "clear_timeout" && hasPerm(req.auth, "timeout")) {
        await m.timeout(null, "Bulk clear");
      }
    }
    membersCache.expiresAt = 0;
    addPanelLog(req.auth.actor, "BULK", action, `${ids.length} عضو`);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/channels/:id/lock", requirePerm("channels"), async (req, res) => {
  try {
    const guild = await getGuild();
    const ch = await guild.channels.fetch(req.params.id);
    await ch.permissionOverwrites.edit(guild.roles.everyone, {
      SendMessages: req.body.locked ? false : null
    });
    addPanelLog(req.auth.actor, "CHANNEL", req.body.locked ? "قفل" : "فتح", ch.id);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/channels/:id/slowmode", requirePerm("channels"), async (req, res) => {
  try {
    const guild = await getGuild();
    const ch = await guild.channels.fetch(req.params.id);
    await ch.setRateLimitPerUser(Number(req.body.seconds || 0));
    addPanelLog(req.auth.actor, "SLOWMODE", `${req.body.seconds}s`, ch.id);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/announce", requirePerm("announce"), async (req, res) => {
  try {
    const guild = await getGuild();
    const ch = await guild.channels.fetch(req.body.channelId);
    await ch.send({
      embeds: [
        {
          title: req.body.title || undefined,
          description: req.body.description || "",
          color: parseHexColor(req.body.color, 0xd9a75a),
          timestamp: new Date().toISOString()
        }
      ]
    });
    addPanelLog(req.auth.actor, "ANNOUNCE", "إرسال", ch.id);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/schedule", requirePerm("announce"), (req, res) => {
  const entry = {
    id: crypto.randomUUID().slice(0, 8),
    channelId: req.body.channelId || "",
    title: req.body.title || "",
    description: req.body.description || "",
    color: req.body.color || "#d9a75a",
    runAt: req.body.runAt || null,
    sent: false
  };
  state.scheduled.push(entry);
  persisted.scheduled = state.scheduled;
  savePersisted(persisted);
  addPanelLog(req.auth.actor, "SCHEDULE", "جدولة", entry.title || entry.id);
  res.json({ ok: true, item: entry });
});

setInterval(async () => {
  const now = Date.now();
  let changed = false;
  for (const item of state.scheduled) {
    if (item.sent || !item.runAt || !item.channelId) continue;
    const targetTime = Date.parse(item.runAt);
    if (!Number.isNaN(targetTime) && now >= targetTime) {
      try {
        const guild = await getGuild();
        const ch = await guild.channels.fetch(item.channelId);
        await ch.send({
          embeds: [
            {
              title: item.title || undefined,
              description: item.description || "",
              color: parseHexColor(item.color, 0xd9a75a),
              timestamp: new Date().toISOString()
            }
          ]
        });
        item.sent = true;
        changed = true;
      } catch {}
    }
  }
  if (changed) {
    persisted.scheduled = state.scheduled;
    savePersisted(persisted);
  }
}, 60_000);

app.post("/api/tickets", requirePerm("tickets"), (req, res) => {
  const t = {
    id: `T-${state.tickets.length + 1}`,
    subject: req.body.subject,
    by: req.body.by,
    status: "OPEN"
  };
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
      await ch.send({
        embeds: [
          {
            title: `سجل: ${rec.type || "إجراء"}`,
            description: rec.details || "-",
            color: 0xd9a75a,
            fields: [
              { name: "العضو", value: `${rec.username || "-"} (${rec.userId || "-"})`, inline: true },
              { name: "بواسطة", value: req.auth.actor, inline: true }
            ],
            timestamp: rec.time
          }
        ]
      });
    } catch {}
  }
  addPanelLog(req.auth.actor, "RECORD", rec.type, rec.username);
  res.json({ ok: true });
});

client.once("ready", () => {
  console.log(`البوت شغال: ${client.user.tag}`);
  const port = process.env.PORT || 3001;
  app.listen(port, () => console.log(`API شغال على المنفذ ${port}`));
});

client.login(process.env.DISCORD_TOKEN);
