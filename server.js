// FALCON - Discord AFK Voice Panel (multi account, clan members, role gate)
// Node.js 22+ (built-in fetch & WebSocket) - no dependencies
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const SITE_PASSWORD = process.env.SITE_PASSWORD;
if (!SITE_PASSWORD) {
  console.error('ERROR: set SITE_PASSWORD environment variable');
  process.exit(1);
}
const weakAdmin = () => !(settings.admin && settings.admin.hash) && SITE_PASSWORD.length < 12;
if (SITE_PASSWORD.length < 12) console.warn('WARNING: SITE_PASSWORD is short. Change the admin password from the Admin tab.');
const DATA_DIR = process.env.DATA_DIR || __dirname;
try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch {}
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const LEGACY_FILE = path.join(DATA_DIR, 'accounts.json');
const TZ = process.env.TZ_NAME || 'Africa/Cairo';
const CLIENT_ID = process.env.DISCORD_CLIENT_ID || '';
const CLIENT_SECRET = process.env.DISCORD_CLIENT_SECRET || '';
const OAUTH_ON = !!(CLIENT_ID && CLIENT_SECRET);
const API = 'https://discord.com/api/v10';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isId = (s) => /^\d{5,25}$/.test(String(s || ''));
const WEBHOOK_RE = /^https:\/\/(?:(?:canary|ptb)\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+$/;

// ---------------- time helpers ----------------
function nowLocal() {
  const f = new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const p = Object.fromEntries(f.formatToParts(new Date()).map((x) => [x.type, x.value]));
  return { day: p.year + '-' + p.month + '-' + p.day, min: (+p.hour) * 60 + (+p.minute) };
}
const hm = (s) => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || '')); return m ? (+m[1]) * 60 + (+m[2]) : null; };
const UNIT_MS = { s: 1000, m: 60000, h: 3600000, d: 86400000 };
const UNIT_AR = { s: 'ثانية', m: 'دقيقة', h: 'ساعة', d: 'يوم' };
function dayKeyFor(ts) {
  const f = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
  const p = Object.fromEntries(f.formatToParts(new Date(ts)).map((x) => [x.type, x.value]));
  return p.year + '-' + p.month + '-' + p.day;
}
function streakDays(daily) {
  if (!daily) return 0;
  let n = 0;
  for (let i = 0; i < 400; i++) {
    if ((daily[dayKeyFor(Date.now() - i * 86400000)] || 0) > 0) n++; else break;
  }
  return n;
}
function last30(daily) {
  const out = [];
  for (let i = 29; i >= 0; i--) { const k = dayKeyFor(Date.now() - i * 86400000); out.push({ d: k, m: (daily && daily[k]) || 0 }); }
  return out;
}
// ---------------- achievements ----------------
const BADGE_DEFS = [
  { id: 'first_hour', test: (s) => s.totalMs >= 3600000 },
  { id: 'day1', test: (s) => s.totalMs >= 86400000 },
  { id: 'streak3', test: (s) => streakDays(s.daily) >= 3 },
  { id: 'week1', test: (s) => streakDays(s.daily) >= 7 },
  { id: 'month1', test: (s) => streakDays(s.daily) >= 30 },
  { id: 'perfect_day', test: (s) => Object.values(s.daily || {}).some((v) => v >= 23 * 3600000) },
  { id: 'legend', test: (s) => s.totalMs >= 500 * 3600000 },
];
function computeBadges(stats) {
  return BADGE_DEFS.filter((b) => { try { return b.test(stats); } catch { return false; } }).map((b) => b.id);
}
function normDelay(d) {
  const u = d && UNIT_MS[d.u] ? d.u : 's';
  let v = Math.floor(Number(d && d.v));
  if (!Number.isFinite(v) || v < 1) v = 1;
  let ms = v * UNIT_MS[u];
  if (ms < 1000) { ms = 1000; v = Math.ceil(1000 / UNIT_MS[u]); }
  if (ms > 62 * 86400000) v = Math.floor(62 * 86400000 / UNIT_MS[u]);
  return { v, u };
}
const delayMs = (d) => { const n = normDelay(d); return Math.max(1000, n.v * UNIT_MS[n.u]); };
const UNIT_FORMS = { s: ['ثانية', 'ثانيتين', 'ثواني'], m: ['دقيقة', 'دقيقتين', 'دقائق'], h: ['ساعة', 'ساعتين', 'ساعات'], d: ['يوم', 'يومين', 'أيام'] };
const fmtDelay = (d) => {
  const n = normDelay(d), f = UNIT_FORMS[n.u];
  if (n.v === 1) return f[0];
  if (n.v === 2) return f[1];
  return n.v + ' ' + (n.v <= 10 ? f[2] : f[0]);
};
function inWindow(min, start, end) {
  if (start === null || end === null || start === end) return false;
  return start < end ? (min >= start && min < end) : (min >= start || min < end);
}

// ---------------- state ----------------
let accounts = [];
let members = [];   // {id, username, avatar, passHash, salt, webhook, createdAt, lastLogin, oauth:{access, refresh, exp}, lastCheck}
const THEMES = ['falcon', 'draco', 'vamp'];
let settings = { gate: { guildId: '', guildName: '', roles: [] }, maxPerMember: 5, webhook: '', theme: 'falcon', admin: null, bans: [], clan: { name: '', motto: '' }, announcement: null };
const TAD_MS = 400 * 86400; // long-lived trusted-device cookie, seconds
let events = [];

let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try { fs.writeFileSync(STATE_FILE, JSON.stringify(snapshot())); } catch (e) { console.error('save failed', e.message); }
  }, 800);
}
function snapshot() {
  return { v: 3, accounts: accounts.map((a) => a.toJSON()), members, settings, events: events.slice(-300) };
}

// ---------------- webhooks ----------------
const whQ = []; let whBusy = false;
function webhook(url, embed) {
  if (!url || !WEBHOOK_RE.test(url)) return;
  whQ.push({ url, embed }); pump();
}
async function pump() {
  if (whBusy) return; whBusy = true;
  while (whQ.length) {
    const { url, embed } = whQ.shift();
    try {
      const r = await fetch(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'FALCON', embeds: [embed] }),
      });
      if (r.status === 429) { const j = await r.json().catch(() => ({})); await sleep((j.retry_after || 2) * 1000); }
    } catch {}
    await sleep(1100);
  }
  whBusy = false;
}

// ---------------- event log ----------------
const EV_COLOR = { join: 0x46e08f, kick: 0xff4040, token: 0xff4040, moved: 0xffb020, sched: 0xe8b45a, role: 0xee5a24, info: 0xa8907c, rejoin: 0x46e08f, yield: 0x5aa9ff, back: 0x46e08f };
const EV_TITLE = { join: '🟢 دخل الروم', kick: '🔴 انطرد / فصل من الروم', token: '⛔ التوكن غير صالح', moved: '🟠 انسحب لروم ثاني', sched: '⏰ الجدولة', role: '🛡️ الرتبة', info: 'ℹ️', rejoin: '🔁 رجع للروم', yield: '🤝 البوت وقف عشانك', back: '↩️ البوت رجع لرومه' };
function log(acc, type, text, opts = {}) {
  const e = {
    t: Date.now(), type, text,
    acc: acc ? acc.id : null, name: acc ? acc.username : (opts.name || ''),
    owner: acc ? acc.owner : (opts.owner || 'admin'),
  };
  events.push(e);
  if (events.length > 400) events = events.slice(-300);
  save();
  if (opts.webhook === false) return;
  const embed = {
    title: EV_TITLE[type] || type,
    description: (e.name ? '**' + e.name + '**\n' : '') + text,
    color: EV_COLOR[type] || 0xe8b45a,
    timestamp: new Date(e.t).toISOString(),
    footer: { text: 'FALCON' },
  };
  if (settings.webhook) webhook(settings.webhook, embed);
  if (e.owner !== 'admin') {
    const m = members.find((x) => x.id === e.owner);
    if (m && m.webhook && m.webhook !== settings.webhook) webhook(m.webhook, embed);
  }
}

// =============== Account (one gateway connection each) ===============
class Account {
  constructor(cfg) {
    this.id = cfg.id || crypto.randomBytes(6).toString('hex');
    this.token = cfg.token;
    this.owner = cfg.owner || 'admin';
    this.username = cfg.username || '';
    this.avatar = cfg.avatar || null;
    this.userId = cfg.userId || null;
    this.target = cfg.target || null;
    this.mute = cfg.mute !== false;
    this.deaf = cfg.deaf !== false;
    this.autoRejoin = cfg.autoRejoin !== false;
    this.running = !!cfg.running;
    this.presence = ['online', 'idle', 'dnd', 'invisible'].includes(cfg.presence) ? cfg.presence : 'online';
    this.customText = cfg.customText || '';
    this.customEmoji = cfg.customEmoji || '';
    this.schedule = cfg.schedule || { on: false, start: '20:00', end: '04:00' };
    this.stats = cfg.stats || { totalMs: 0, dayKey: '', dayMs: 0, daily: {}, badges: [] };
    if (!this.stats.daily) this.stats.daily = {};
    if (!this.stats.badges) this.stats.badges = computeBadges(this.stats);
    this.rejoinDelay = normDelay(cfg.rejoinDelay || { v: 5, u: 's' });
    this.rejoinAt = Number(cfg.rejoinAt) || 0;
    this.yieldToMe = cfg.yieldToMe !== false;
    this.yielded = false; this.sessionId = null; this.ownVoiceSession = null; this._yt = null;
    this.status = 'idle';
    this.inVoice = false;
    this.voiceSince = null; this._lt = 0; this._announced = false; this._leftAt = 0; this._schedIn = undefined;
    this.guildCache = null;
    this.ws = null; this.hb = null; this.rt = null; this.seq = null;
  }

  toJSON() {
    return {
      id: this.id, token: this.token, owner: this.owner, username: this.username, avatar: this.avatar, userId: this.userId,
      target: this.target, mute: this.mute, deaf: this.deaf, autoRejoin: this.autoRejoin, running: this.running,
      presence: this.presence, customText: this.customText, customEmoji: this.customEmoji,
      schedule: this.schedule, stats: this.stats, rejoinDelay: this.rejoinDelay, rejoinAt: this.rejoinAt, yieldToMe: this.yieldToMe,
    };
  }

  view(withOwner) {
    this.flushStats();
    const today = nowLocal().day;
    const v = {
      id: this.id, username: this.username, avatar: this.avatar, target: this.target,
      mute: this.mute, deaf: this.deaf, autoRejoin: this.autoRejoin,
      running: this.running, status: this.status, inVoice: this.inVoice,
      presence: this.presence, customText: this.customText, customEmoji: this.customEmoji, schedule: this.schedule,
      rejoinDelay: this.rejoinDelay, rejoinAt: this.running ? this.rejoinAt : 0,
      stats: { totalMs: this.stats.totalMs, dayMs: this.stats.dayKey === today ? this.stats.dayMs : 0, since: this.voiceSince,
        daily: last30(this.stats.daily), badges: this.stats.badges || [] },
      owner: this.owner, yieldToMe: this.yieldToMe, yielded: this.running && this.yielded,
    };
    if (withOwner) {
      const m = this.owner === 'admin' ? null : members.find((x) => x.id === this.owner);
      v.ownerName = m ? m.username : (this.owner === 'admin' ? '' : 'عضو محذوف');
    }
    return v;
  }

  // ---- uptime ----
  flushStats() {
    if (!this.voiceSince) return;
    const now = Date.now(), d = Math.max(0, now - this._lt); this._lt = now;
    const day = nowLocal().day;
    if (this.stats.dayKey !== day) { this.stats.dayKey = day; this.stats.dayMs = 0; }
    this.stats.dayMs += d; this.stats.totalMs += d;
    if (!this.stats.daily) this.stats.daily = {};
    this.stats.daily[day] = (this.stats.daily[day] || 0) + d;
    const keys = Object.keys(this.stats.daily);
    if (keys.length > 70) { keys.sort(); for (const k of keys.slice(0, keys.length - 70)) delete this.stats.daily[k]; }
    this.stats.badges = computeBadges(this.stats);
  }
  setInVoice(v) {
    if (v === this.inVoice) return;
    if (v) { this.inVoice = true; this.voiceSince = Date.now(); this._lt = this.voiceSince; }
    else { this.flushStats(); this.inVoice = false; this.voiceSince = null; this._leftAt = Date.now(); save(); }
  }

  async api(p) {
    const r = await fetch(API + p, { headers: { Authorization: this.token } });
    if (!r.ok) throw new Error('Discord API error ' + r.status);
    return r.json();
  }
  async guildIds() {
    if (this.guildCache && Date.now() - this.guildCache.t < 5 * 60000) return this.guildCache.ids;
    const g = await this.api('/users/@me/guilds');
    this.guildCache = { t: Date.now(), ids: new Set(g.map((x) => x.id)) };
    return this.guildCache.ids;
  }

  send(op, d) { if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify({ op, d })); }

  activities() {
    if (!this.customText && !this.customEmoji) return [];
    const a = { type: 4, name: 'Custom Status', state: this.customText || '' };
    if (this.customEmoji) a.emoji = { name: this.customEmoji };
    return [a];
  }
  presencePayload() { return { status: this.presence, since: 0, activities: this.activities(), afk: false }; }
  updatePresence() { if (this.status === 'connected') this.send(3, this.presencePayload()); }

  joinVoice() {
    if (!this.target) return;
    this.send(4, { guild_id: this.target.guildId, channel_id: this.target.channelId, self_mute: this.mute, self_deaf: this.deaf });
  }

  closeSocket() {
    clearInterval(this.hb); clearTimeout(this.rt);
    if (this.ws) {
      this.ws.onclose = null; this.ws.onmessage = null; this.ws.onerror = null;
      try { this.ws.close(); } catch {}
      this.ws = null;
    }
    this.setInVoice(false);
  }

  start() {
    this.running = true; this._announced = false; this.rejoinAt = 0; this.yielded = false;
    if (this.status === 'left' || this.status === 'waiting') this.status = 'idle';
    if (this.ws && this.ws.readyState === 1 && this.status === 'connected') this.joinVoice();
    else this.connect();
    save();
  }

  stop() {
    this.running = false; this.rejoinAt = 0; this.yielded = false; clearTimeout(this._yt);
    if (this.target) this.send(4, { guild_id: this.target.guildId, channel_id: null, self_mute: false, self_deaf: false });
    this.setInVoice(false);
    setTimeout(() => { if (!this.running) { this.closeSocket(); if (this.status !== 'invalid token') this.status = 'idle'; } }, 1000);
    save();
  }

  // wait the configured delay, then go back to the room
  scheduleRejoin() {
    if (this.yielded) return;
    const ms = delayMs(this.rejoinDelay);
    this.rejoinAt = Date.now() + ms;
    if (ms > 120000) {
      // long wait: drop the connection to save resources, reconnect when it's time
      this.status = 'waiting';
      setTimeout(() => { if (this.running && this.status === 'waiting') this.closeSocket(); }, 500);
    }
    save();
  }

  // ---- yield to the owner: if the owner joins any voice room from their own client, step aside ----
  async readyJoin() {
    if (this.rejoinAt > Date.now()) return;
    if (this.yieldToMe && this.target && isId(this.target.guildId)) {
      try {
        const r = await fetch(API + '/guilds/' + this.target.guildId + '/voice-states/@me', { headers: { Authorization: this.token } });
        if (r.ok) {
          const j = await r.json();
          // any active voice state here can't be ours yet (we just connected fresh) unless it's already our target
          if (j && j.channel_id && j.channel_id !== this.target.channelId) { this.setYield(true, 'ready'); return; }
          if (j && j.channel_id === this.target.channelId) this.ownVoiceSession = j.session_id || null;
        }
      } catch {}
    }
    if (this.running && !this.yielded) this.joinVoice();
  }
  setYield(on, why) {
    if (on === this.yielded) return;
    this.yielded = on;
    clearTimeout(this._yt);
    if (on) {
      this.rejoinAt = 0;
      log(this, 'yield', 'دخلت روم بنفسك، فالبوت وقف وما راح يزاحمك');
      save();
    } else {
      log(this, 'back', 'طلعت من الروم، البوت راجع لرومه');
      if (this.running) this._yt = setTimeout(() => { if (this.running && !this.yielded && !this.inVoice && this.status === 'connected') this.joinVoice(); }, 1000);
    }
  }
  async verifyYield() {
    if (!this.yielded || !this.running || this.status !== 'connected' || !this.target) return;
    try {
      const r = await fetch(API + '/guilds/' + this.target.guildId + '/voice-states/@me', { headers: { Authorization: this.token } });
      if (r.status === 404) return this.setYield(false);
      if (r.ok) { const j = await r.json(); if (!j || !j.channel_id) this.setYield(false); }
    } catch {}
  }
  handleDispatch(p) {
    if (p.t === 'READY') {
      this.userId = p.d.user.id;
      this.username = p.d.user.username;
      this.sessionId = p.d.session_id || null;
      this.ownVoiceSession = null;
      this.status = 'connected';
      this.yielded = false;
      this.readyJoin();
    } else if (p.t === 'VOICE_STATE_UPDATE' && p.d.user_id === this.userId && this.target) {
      const ch = p.d.channel_id;
      // a voice state carries its own per-connection session id (unrelated to the gateway session id).
      // whatever session we last saw sitting in OUR target channel is "ours"; anything else is a foreign client on the same account.
      const isOurs = !!(this.ownVoiceSession && p.d.session_id === this.ownVoiceSession);
      if (ch === this.target.channelId) {
        this.ownVoiceSession = p.d.session_id || this.ownVoiceSession;
        if (this.yielded) { this.yielded = false; }
        if (!this.inVoice) {
          const quick = this._announced && this._leftAt && Date.now() - this._leftAt < 90000;
          this.setInVoice(true);
          if (!this._announced) log(this, 'join', 'دخل ' + (this.target.channelName || 'الروم') + (this.target.guildName ? ' في ' + this.target.guildName : ''));
          else if (!quick) log(this, 'rejoin', 'رجع للروم بعد انقطاع');
          this._announced = true;
        }
      } else if (this.yieldToMe && !isOurs) {
        // the account's one real voice slot was taken over by another client (the owner): we're not there anymore either way
        this.setInVoice(false);
        if (!this.running) return;
        if (ch) this.setYield(true); else if (this.yielded) this.setYield(false);
      } else {
        const wasIn = this.inVoice;
        this.setInVoice(false);
        if (!this.running) return;
        if (this.yielded) return;
        if (this.rejoinAt > Date.now()) return; // already waiting
        if (ch) {
          if (wasIn) log(this, 'moved', 'أحد سحبه لروم ثاني' + (this.autoRejoin ? '، بيرجع لرومه بعد ' + fmtDelay(this.rejoinDelay) : ''));
          if (this.autoRejoin) this.scheduleRejoin();
        } else {
          if (this.autoRejoin) {
            if (wasIn) log(this, 'kick', 'انطرد أو انفصل من الروم، بيرجع بعد ' + fmtDelay(this.rejoinDelay));
            this.scheduleRejoin();
          } else {
            log(this, 'kick', 'انطرد من الروم، والرجوع التلقائي مقفل فتوقف');
            this.running = false; this.status = 'left'; save();
            setTimeout(() => { if (!this.running) this.closeSocket(); }, 500);
          }
        }
      }
    }
  }

  connect() {
    this.closeSocket();
    this.status = 'connecting'; this.seq = null;
    const ws = new WebSocket('wss://gateway.discord.gg/?v=10&encoding=json');
    this.ws = ws;

    ws.onmessage = (ev) => {
      let p;
      try { p = JSON.parse(ev.data); } catch { return; }
      if (p.s) this.seq = p.s;

      if (p.op === 10) {
        clearInterval(this.hb);
        this.hb = setInterval(() => this.send(1, this.seq), p.d.heartbeat_interval);
        this.send(2, {
          token: this.token,
          properties: { os: 'Windows', browser: 'Chrome', device: '' },
          presence: this.presencePayload(),
        });
      } else if (p.op === 7 || p.op === 9) {
        try { ws.close(); } catch {}
      } else if (p.op === 0) {
        this.handleDispatch(p);
      }
    };

    ws.onclose = (ev) => {
      clearInterval(this.hb);
      this.setInVoice(false);
      if (ev.code === 4004) {
        this.status = 'invalid token'; this.running = false; save();
        log(this, 'token', 'التوكن صار غير صالح، غالباً تغيرت كلمة السر. احذف الحساب وأضفه بالتوكن الجديد');
        return;
      }
      if (this.running) { this.status = 'reconnecting'; this.rt = setTimeout(() => this.connect(), 5000); }
      else if (this.status !== 'left') this.status = 'idle';
    };
    ws.onerror = () => {};
  }
}

// ---------------- load ----------------
function load() {
  let st = null;
  try { st = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch {}
  if (!st) {
    let list = null;
    try { list = JSON.parse(fs.readFileSync(LEGACY_FILE, 'utf8')); } catch {}
    const env = process.env.BACKUP || process.env.ACCOUNTS;
    if (!list && env) {
      try {
        const j = JSON.parse(Buffer.from(env, 'base64').toString('utf8'));
        if (Array.isArray(j)) list = j; else st = j;
      } catch { console.error('BACKUP/ACCOUNTS env var is not valid'); }
    }
    if (!st && list) st = { accounts: list };
  }
  st = st || {};
  members = Array.isArray(st.members) ? st.members : [];
  settings = Object.assign(settings, st.settings || {});
  settings.gate = Object.assign({ guildId: '', guildName: '', roles: [] }, settings.gate || {});
  if (!Array.isArray(settings.gate.roles)) settings.gate.roles = [];
  if (settings.gate.roleId) {
    if (!settings.gate.roles.some((r) => r.id === settings.gate.roleId)) settings.gate.roles.push({ id: settings.gate.roleId, name: settings.gate.roleName || '', color: Number(settings.gate.roleColor) || 0 });
  }
  delete settings.gate.roleId; delete settings.gate.roleName; delete settings.gate.roleColor;
  if (!Array.isArray(settings.bans)) settings.bans = [];
  if (settings.admin && !Array.isArray(settings.admin.trustedDevices)) settings.admin.trustedDevices = [];
  settings.clan = Object.assign({ name: '', motto: '' }, settings.clan || {});
  if (settings.announcement && (!settings.announcement.text || Date.now() - settings.announcement.at > 30 * 86400000)) settings.announcement = null;
  if (!THEMES.includes(settings.theme)) settings.theme = 'falcon';
  if (process.env.ADMIN_RESET === '1' && settings.admin) { settings.admin = null; console.warn('ADMIN_RESET=1: stored admin password cleared. Remove this variable now.'); }
  events = Array.isArray(st.events) ? st.events : [];
  accounts = (st.accounts || []).filter((c) => c && c.token).map((c) => new Account(c));
  let i = 0;
  for (const a of accounts.filter((x) => x.running)) {
    a._announced = true;
    if (a.rejoinAt > Date.now() + 120000) { a.status = 'waiting'; continue; }
    setTimeout(() => { if (a.running) a.connect(); }, (i++) * 6000);
  }
  save();
}

// ---------------- background jobs ----------------
setInterval(() => { accounts.forEach((a) => a.flushStats()); }, 15000);
setInterval(() => save(), 60000);

// delayed auto-rejoin
setInterval(() => {
  const now = Date.now();
  let k = 0;
  for (const a of accounts) {
    if (!a.running || !a.rejoinAt || a.rejoinAt > now) continue;
    a.rejoinAt = 0;
    if (a.yielded) continue;
    if (a.ws && a.ws.readyState === 1 && a.status === 'connected') a.joinVoice();
    else { a.status = 'connecting'; setTimeout(() => { if (a.running) a.connect(); }, (k++) * 6000); }
    save();
  }
}, 1000);

// safety net: while yielded, re-check the owner's real voice state now and then
setInterval(() => { accounts.forEach((a) => { if (a.yielded) a.verifyYield(); }); }, 45000);

// schedule: start/stop on window edges
setInterval(() => {
  const { min } = nowLocal();
  for (const a of accounts) {
    const s = a.schedule;
    if (!s || !s.on || !a.target || a.status === 'invalid token') { a._schedIn = undefined; continue; }
    const inW = inWindow(min, hm(s.start), hm(s.end));
    if (inW && a._schedIn !== true && !a.running) { a.start(); log(a, 'sched', 'بدأ حسب الجدول (' + s.start + ' ← ' + s.end + ')'); }
    if (!inW && a._schedIn === true && a.running) { a.stop(); log(a, 'sched', 'طلع حسب الجدول'); }
    a._schedIn = inW;
  }
}, 20000);

// ---------------- members / OAuth ----------------
function adminPassOk(pw) {
  const a = settings.admin;
  if (a && a.hash) return safeEqual(hashPass(pw, a.salt), a.hash);
  return safeEqual(pw, SITE_PASSWORD);
}
function hashPass(pw, salt) { return crypto.scryptSync(String(pw), salt, 32).toString('hex'); }
function roleHex(c) { return c ? '#' + Number(c).toString(16).padStart(6, '0') : '#99aab5'; }

async function oauthToken(params) {
  const r = await fetch('https://discord.com/api/oauth2/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, ...params }),
  });
  if (!r.ok) { const e = new Error('oauth ' + r.status); e.status = r.status; throw e; }
  return r.json();
}
// returns access token | false (access revoked by user) | null (temporary error)
async function memberAccess(m) {
  if (!m.oauth) return false;
  if (Date.now() > m.oauth.exp - 60000) {
    try {
      const t = await oauthToken({ grant_type: 'refresh_token', refresh_token: m.oauth.refresh });
      m.oauth = { access: t.access_token, refresh: t.refresh_token, exp: Date.now() + t.expires_in * 1000 };
      save();
    } catch (e) { return e.status === 400 || e.status === 401 ? false : null; }
  }
  return m.oauth.access;
}
// true = has role, false = no role, null = could not check
async function hasRole(access) {
  const g = settings.gate;
  if (!g.guildId || !g.roles.length) return false;
  const r = await fetch(API + '/users/@me/guilds/' + g.guildId + '/member', { headers: { Authorization: 'Bearer ' + access } });
  if (r.status === 404 || r.status === 403 || r.status === 401) return false;
  if (!r.ok) return null;
  const j = await r.json();
  return Array.isArray(j.roles) && g.roles.some((r) => j.roles.includes(r.id));
}
async function recheck(m) {
  if (isBanned(m.id)) return false;
  const acc = await memberAccess(m);
  if (acc === null) return true; // Discord hiccup: don't punish
  const ok = acc ? await hasRole(acc).catch(() => null) : false;
  if (ok === null) return true;
  m.lastCheck = Date.now();
  if (!ok) revoke(m, 'انسحبت منه الرتبة، فانطرد من الموقع ووقفت حساباته');
  save();
  return ok;
}
function isBanned(id) { return settings.bans.some((b) => b.id === String(id)); }
function enforceBan(id) {
  for (const [sid, s] of sessions) if (s.kind === 'member' && s.id === id) sessions.delete(sid);
  for (const [pid, pd] of pending) if (pd.id === id) pending.delete(pid);
  accounts.filter((a) => a.owner === id && a.running).forEach((a) => a.stop());
}
function revoke(m, reason) {
  for (const [sid, s] of sessions) if (s.kind === 'member' && s.id === m.id) sessions.delete(sid);
  accounts.filter((a) => a.owner === m.id && a.running).forEach((a) => a.stop());
  m.revoked = true;
  log(null, 'role', reason, { name: m.username, owner: m.id });
}
setInterval(async () => {
  for (const m of members) {
    if (m.revoked) continue;
    const active = accounts.some((a) => a.owner === m.id && a.running) || [...sessions.values()].some((s) => s.id === m.id);
    if (active && Date.now() - (m.lastCheck || 0) > 15 * 60000) { await recheck(m); await sleep(1500); }
  }
}, 5 * 60000);

// ---------------- HTTP helpers ----------------
const SESSION_MS = 7 * 86400000;
const sessions = new Map();  // sid -> {kind:'admin'|'member', id, exp}
const pending = new Map();   // pid -> {member data, exp}
const newSid = () => crypto.randomBytes(32).toString('base64url');
function getSession(sid) {
  if (!sid || sid.length > 100) return null;
  const s = sessions.get(sid);
  if (!s) return null;
  if (s.exp < Date.now()) { sessions.delete(sid); return null; }
  return s;
}
function clientIp(req) {
  const real = req.headers['x-real-ip'];
  if (real) return String(real).trim();
  const xff = String(req.headers['x-forwarded-for'] || '').split(',').map((x) => x.trim()).filter(Boolean);
  return xff.length ? xff[xff.length - 1] : (req.socket.remoteAddress || '?');
}
// simple per-IP rate limiter
const rl = new Map();
function bucket(req, key, winMs) {
  const k = key + '|' + clientIp(req), now = Date.now();
  let e = rl.get(k);
  if (!e || e.reset < now) { e = { n: 0, reset: now + winMs }; rl.set(k, e); }
  return e;
}
let globalFails = { n: 0, reset: 0 };
function failGlobal() {
  const now = Date.now();
  if (globalFails.reset < now) globalFails = { n: 0, reset: now + 60000 };
  globalFails.n++;
}
const tooManyGlobal = () => globalFails.reset > Date.now() && globalFails.n >= 30;
setInterval(() => { const n = Date.now(); for (const [k, v] of rl) if (v.reset < n) rl.delete(k); }, 10 * 60000);

function readBody(req, limit = 200000) {
  return new Promise((resolve) => {
    let data = '', done = false;
    req.on('data', (c) => { data += c; if (data.length > limit && !done) { done = true; resolve({}); req.destroy(); } });
    req.on('end', () => {
      if (done) return;
      try { const j = JSON.parse(data || '{}'); resolve(j && typeof j === 'object' && !Array.isArray(j) ? j : {}); } catch { resolve({}); }
    });
  });
}
function cookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach((c) => {
    const i = c.indexOf('=');
    if (i > 0) { try { out[c.slice(0, i).trim().replace(/^__Host-/, '')] = decodeURIComponent(c.slice(i + 1).trim()); } catch {} }
  });
  return out;
}
function json(res, code, obj, headers = {}) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SEC_HEADERS, ...headers });
  res.end(JSON.stringify(obj));
}
function redirect(res, to, headers = {}) { res.writeHead(302, { Location: to, 'Cache-Control': 'no-store', ...SEC_HEADERS, ...headers }); res.end(); }
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}
const ck = (name, val, age) => '__Host-' + name + '=' + val + '; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=' + age;
const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
};
function baseUrl(req) {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/$/, '');
  const proto = (req.headers['x-forwarded-proto'] || 'https').split(',')[0];
  return proto + '://' + (req.headers['x-forwarded-host'] || req.headers.host);
}
async function checkToken(t) {
  const r = await fetch(API + '/users/@me', { headers: { Authorization: t } });
  if (!r.ok) return null;
  return r.json();
}
const avatarUrl = (id, hash) => hash ? 'https://cdn.discordapp.com/avatars/' + id + '/' + hash + '.png?size=64' : null;
function publicRole() {
  return settings.gate.roles.map((r) => ({ name: r.name || 'رتبة', color: roleHex(r.color) }));
}

// =============== Server ===============
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const ckz = cookies(req);
  const sess = getSession(ckz.sid);

  try {
    if (req.method === 'GET' && p === '/') {
      const nonce = crypto.randomBytes(16).toString('base64');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...SEC_HEADERS,
        'Content-Security-Policy': "default-src 'none'; script-src 'nonce-" + nonce + "'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
          "font-src https://fonts.gstatic.com; img-src 'self' data: https://cdn.discordapp.com; connect-src 'self'; " +
          "base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
      });
      return res.end(PAGE.replace(/<script>/g, '<script nonce="' + nonce + '">'));
    }
    if (p === '/health') { res.writeHead(200, SEC_HEADERS); return res.end('ok'); }

    // general rate limit: 240 requests / minute / IP
    const gb = bucket(req, 'all', 60000);
    if (++gb.n > 240) return json(res, 429, { error: 'طلبات كثيرة، تمهل شوي' });

    // CSRF: every state-changing API call must come from our page
    if (p.startsWith('/api/') && req.method !== 'GET') {
      const origin = req.headers.origin;
      let originHost = null;
      try { originHost = origin ? new URL(origin).host : null; } catch { originHost = 'bad'; }
      const myHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
      if (req.headers['x-draco'] !== '1' || (originHost && originHost !== myHost)) return json(res, 403, { error: 'forbidden' });
      if (!String(req.headers['content-type'] || '').startsWith('application/json')) return json(res, 415, { error: 'bad content type' });
    }

    // ---------- Discord OAuth ----------
    if (req.method === 'GET' && p === '/auth/discord') {
      if (!OAUTH_ON || !settings.gate.roles.length) return redirect(res, '/?err=oauth');
      const state = crypto.randomBytes(16).toString('hex');
      const q = new URLSearchParams({
        client_id: CLIENT_ID, response_type: 'code', redirect_uri: baseUrl(req) + '/auth/callback',
        scope: 'identify guilds.members.read', state, prompt: 'none',
      });
      return redirect(res, 'https://discord.com/oauth2/authorize?' + q, { 'Set-Cookie': ck('ostate', state, 600) });
    }
    if (req.method === 'GET' && p === '/auth/callback') {
      const ob = bucket(req, 'oauth', 10 * 60000);
      if (++ob.n > 20) return redirect(res, '/?err=rate');
      if (url.searchParams.get('error')) return redirect(res, '/?err=cancel');
      const code = url.searchParams.get('code'), state = url.searchParams.get('state');
      if (!code || !state || code.length > 200 || !ckz.ostate || !safeEqual(state, ckz.ostate)) return redirect(res, '/?err=state');
      let t;
      try { t = await oauthToken({ grant_type: 'authorization_code', code, redirect_uri: baseUrl(req) + '/auth/callback' }); }
      catch { return redirect(res, '/?err=oauth'); }
      const ur = await fetch(API + '/users/@me', { headers: { Authorization: 'Bearer ' + t.access_token } });
      if (!ur.ok) return redirect(res, '/?err=oauth');
      const u = await ur.json();
      if (isBanned(u.id)) return redirect(res, '/?denied=ban', { 'Set-Cookie': ck('ostate', '', 0) });
      const ok = await hasRole(t.access_token).catch(() => null);
      if (ok !== true) return redirect(res, '/?denied=' + (ok === null ? 'err' : '1'), { 'Set-Cookie': ck('ostate', '', 0) });
      const pid = crypto.randomBytes(24).toString('hex');
      pending.set(pid, {
        exp: Date.now() + 10 * 60000, id: u.id, username: u.global_name || u.username, avatar: avatarUrl(u.id, u.avatar),
        oauth: { access: t.access_token, refresh: t.refresh_token, exp: Date.now() + t.expires_in * 1000 },
      });
      return redirect(res, '/?step=pass', { 'Set-Cookie': [ck('pend', pid, 600), ck('ostate', '', 0)] });
    }

    // ---------- public ----------
    if (req.method === 'GET' && p === '/api/public') {
      return json(res, 200, { discordLogin: OAUTH_ON && settings.gate.roles.length > 0, roles: publicRole(), theme: settings.theme, clanName: settings.clan.name, clanMotto: settings.clan.motto });
    }
    if (req.method === 'GET' && p === '/api/pending') {
      const pd = ckz.pend ? pending.get(ckz.pend) : null;
      if (!pd || pd.exp < Date.now()) return json(res, 404, { error: 'انتهت المهلة، سجل دخول من جديد' });
      const m = members.find((x) => x.id === pd.id);
      return json(res, 200, { username: pd.username, avatar: pd.avatar, isNew: !m || !m.passHash });
    }
    if (req.method === 'POST' && p === '/api/member/login') {
      const pd = ckz.pend ? pending.get(ckz.pend) : null;
      if (!pd || pd.exp < Date.now()) return json(res, 400, { error: 'انتهت المهلة، سجل دخول من جديد' });
      if (isBanned(pd.id)) return json(res, 403, { error: 'تم حظرك من الموقع' });
      const lb = bucket(req, 'mlogin', 15 * 60000);
      if (lb.n >= 6 || tooManyGlobal()) return json(res, 429, { error: 'محاولات كثيرة، انتظر 15 دقيقة' });
      const { password } = await readBody(req, 4000);
      if (typeof password !== 'string' || password.length > 200) return json(res, 400, { error: 'كلمة السر غير صالحة' });
      let m = members.find((x) => x.id === pd.id);
      if (!m || !m.passHash) {
        if (password.length < 8) return json(res, 400, { error: 'كلمة السر لازم تكون 8 خانات أو أكثر' });
        if (!m) { m = { id: pd.id, createdAt: Date.now(), webhook: '' }; members.push(m); log(null, 'info', 'عضو جديد سجل في الموقع', { name: pd.username, owner: pd.id }); }
        m.salt = crypto.randomBytes(16).toString('hex');
        m.passHash = hashPass(password, m.salt);
      } else if (!safeEqual(hashPass(password, m.salt), m.passHash)) {
        lb.n++; failGlobal();
        return json(res, 401, { error: 'كلمة السر غلط (باقي ' + Math.max(0, 6 - lb.n) + ' محاولات)' });
      }
      Object.assign(m, { username: pd.username, avatar: pd.avatar, oauth: pd.oauth, lastLogin: Date.now(), lastCheck: Date.now(), revoked: false });
      pending.delete(ckz.pend);
      lb.n = 0;
      const sid = newSid();
      sessions.set(sid, { kind: 'member', id: m.id, exp: Date.now() + SESSION_MS });
      save();
      return json(res, 200, { ok: true }, { 'Set-Cookie': [ck('sid', sid, SESSION_MS / 1000), ck('pend', '', 0)] });
    }
    if (req.method === 'POST' && p === '/api/login') {
      const lb = bucket(req, 'alogin', 15 * 60000);
      if (lb.n >= 5 || tooManyGlobal()) return json(res, 429, { error: 'محاولات كثيرة، انتظر 15 دقيقة' });
      const { password } = await readBody(req, 4000);
      if (typeof password !== 'string' || !password || password.length > 200 || !adminPassOk(password)) {
        lb.n++; failGlobal();
        await sleep(400 + Math.random() * 400);
        return json(res, 401, { error: 'كلمة السر غلط (باقي ' + Math.max(0, 5 - lb.n) + ' محاولات)' });
      }
      lb.n = 0;
      const devRe = /^[a-f0-9]{32,64}$/;
      const deviceId = devRe.test(ckz.tad || '') ? ckz.tad : crypto.randomBytes(24).toString('hex');
      settings.admin = settings.admin || {};
      if (!Array.isArray(settings.admin.trustedDevices)) settings.admin.trustedDevices = [];
      const td = settings.admin.trustedDevices;
      const firstEver = td.length === 0;
      const trusted = firstEver || td.some((d) => d.id === deviceId);
      const tadCookie = ck('tad', deviceId, TAD_MS);
      if (trusted) {
        if (firstEver) td.push({ id: deviceId, label: 'أول جهاز', addedAt: Date.now() });
        const sid = newSid();
        sessions.set(sid, { kind: 'admin', id: 'admin', exp: Date.now() + SESSION_MS, device: deviceId });
        log(null, 'info', 'دخول الأدمن من IP ' + clientIp(req), { name: 'الأدمن', webhook: true });
        save();
        return json(res, 200, { ok: true }, { 'Set-Cookie': [ck('sid', sid, SESSION_MS / 1000), tadCookie] });
      }
      const sid = newSid();
      const reqId = crypto.randomBytes(8).toString('hex');
      sessions.set(sid, { kind: 'admin_pending', id: 'admin', exp: Date.now() + 10 * 60000, device: deviceId, reqId, ip: clientIp(req), at: Date.now() });
      log(null, 'info', 'محاولة دخول أدمن من جهاز غير معروف (IP ' + clientIp(req) + ')، بانتظار موافقة جهاز موثوق', { name: '🚨 تنبيه أمان', webhook: true });
      return json(res, 200, { pending: true }, { 'Set-Cookie': [ck('sid', sid, 10 * 60), tadCookie] });
    }

    if (!p.startsWith('/api/')) { res.writeHead(404); return res.end(); }
    if (!sess) return json(res, 401, { error: 'unauthorized' });

    if (sess.kind === 'admin_pending') {
      if (req.method === 'GET' && p === '/api/me') return json(res, 200, { kind: 'pending', at: sess.at });
      if (req.method === 'POST' && p === '/api/logout') { sessions.delete(ckz.sid); return json(res, 200, { ok: true }, { 'Set-Cookie': ck('sid', '', 0) }); }
      return json(res, 401, { error: 'بانتظار موافقة جهاز أدمن موثوق' });
    }

    const isAdmin = sess.kind === 'admin';
    const me = isAdmin ? null : members.find((x) => x.id === sess.id);
    if (!isAdmin) {
      if (!me || me.revoked || isBanned(me.id)) { sessions.delete(ckz.sid); return json(res, 401, { error: 'unauthorized' }); }
      if (Date.now() - (me.lastCheck || 0) > 10 * 60000) {
        const ok = await recheck(me);
        if (!ok) return json(res, 401, { error: 'unauthorized' });
      }
    }
    const visible = () => isAdmin ? accounts : accounts.filter((a) => a.owner === sess.id);
    const canSee = (a) => a && (isAdmin || a.owner === sess.id);

    if (req.method === 'POST' && p === '/api/logout') {
      sessions.delete(ckz.sid);
      return json(res, 200, { ok: true }, { 'Set-Cookie': ck('sid', '', 0) });
    }

    if (req.method === 'POST' && p === '/api/logout-all') {
      for (const [sid, s] of sessions) if (s.id === sess.id) sessions.delete(sid);
      return json(res, 200, { ok: true }, { 'Set-Cookie': ck('sid', '', 0) });
    }
    if (req.method === 'POST' && p === '/api/me/password') {
      if (isAdmin) return json(res, 400, { error: 'كلمة سر الأدمن تتغير من تبويب الأدمن' });
      const cb = bucket(req, 'chpass', 15 * 60000);
      if (cb.n >= 6) return json(res, 429, { error: 'محاولات كثيرة، انتظر 15 دقيقة' });
      const b = await readBody(req, 4000);
      if (typeof b.old !== 'string' || typeof b.new !== 'string' || b.new.length > 200) return json(res, 400, { error: 'بيانات غير صالحة' });
      if (!safeEqual(hashPass(b.old, me.salt), me.passHash)) { cb.n++; return json(res, 401, { error: 'كلمة السر الحالية غلط' }); }
      if (b.new.length < 8) return json(res, 400, { error: 'كلمة السر الجديدة لازم تكون 8 خانات أو أكثر' });
      me.salt = crypto.randomBytes(16).toString('hex'); me.passHash = hashPass(b.new, me.salt);
      for (const [sid, s] of sessions) if (s.id === me.id && sid !== ckz.sid) sessions.delete(sid);
      save();
      return json(res, 200, { ok: true });
    }

    if (req.method === 'GET' && p === '/api/me') {
      return json(res, 200, isAdmin
        ? { kind: 'admin', who: 'admin:admin', username: 'الأدمن', avatar: null, roles: publicRole(), tz: TZ }
        : { kind: 'member', who: 'member:' + me.id, username: me.username, avatar: me.avatar, roles: publicRole(), limit: settings.maxPerMember, tz: TZ });
    }

    if (req.method === 'GET' && p === '/api/accounts') {
      return json(res, 200, { now: Date.now(), who: sess.kind + ':' + sess.id, accounts: visible().map((a) => a.view(isAdmin)), announcement: settings.announcement, clanName: settings.clan.name, clanMotto: settings.clan.motto });
    }

    if (req.method === 'POST' && p === '/api/accounts') {
      const b = await readBody(req);
      const tokens = String(b.tokens || '').split(/[\r\n]+/).map((t) => t.trim().replace(/^"|"$/g, '')).filter(Boolean);
      if (!tokens.length) return json(res, 400, { error: 'حط توكن واحد على الأقل' });
      if (tokens.length > 25) return json(res, 400, { error: 'أقصى شي 25 توكن في المرة' });
      if (tokens.some((t) => t.length > 200 || /[^\w.\-]/.test(t))) return json(res, 400, { error: 'فيه توكن شكله غلط' });
      const added = [], failed = [];
      for (const t of tokens) {
        if (!isAdmin && accounts.filter((a) => a.owner === sess.id).length >= settings.maxPerMember) {
          failed.push('وصلت الحد (' + settings.maxPerMember + ')'); break;
        }
        if (accounts.some((a) => a.token === t)) { failed.push('مكرر'); continue; }
        const u = await checkToken(t);
        if (!u) { failed.push(t.slice(0, 6) + '...'); continue; }
        if (accounts.some((a) => a.userId === u.id)) { failed.push(u.username + ' (موجود)'); continue; }
        accounts.push(new Account({ token: t, owner: sess.id, userId: u.id, username: u.username, avatar: avatarUrl(u.id, u.avatar) }));
        added.push(u.username);
      }
      if (added.length) log(null, 'info', 'أضاف حسابات: ' + added.join('، '), { name: isAdmin ? 'الأدمن' : me.username, owner: sess.id });
      save();
      return json(res, 200, { added, failed });
    }

    // ---------- bulk ----------
    if (req.method === 'POST' && p === '/api/bulk/join') {
      const b = await readBody(req);
      if (!isId(b.guildId) || !isId(b.channelId)) return json(res, 400, { error: 'اختر سيرفر وروم' });
      const list = (Array.isArray(b.ids) ? b.ids : []).map((id) => accounts.find((a) => a.id === id)).filter(canSee);
      if (!list.length) return json(res, 400, { error: 'اختر حساب واحد على الأقل' });
      const joined = [], skipped = [];
      for (const a of list) {
        if (a.status === 'invalid token') { skipped.push(a.username); continue; }
        try { const ids = await a.guildIds(); if (!ids.has(b.guildId)) { skipped.push(a.username); continue; } }
        catch { skipped.push(a.username); continue; }
        joined.push(a);
      }
      const target = { guildId: b.guildId, channelId: b.channelId, guildName: String(b.guildName || '').slice(0, 100), channelName: String(b.channelName || '').slice(0, 100) };
      let delay = 0;
      for (const a of joined) {
        const needsConnect = !(a.ws && a.ws.readyState === 1 && a.status === 'connected');
        if (a.running && a.target && a.target.channelId !== target.channelId) a.setInVoice(false);
        a.target = { ...target };
        setTimeout(() => a.start(), delay);
        delay += needsConnect ? 6000 : 1200;
      }
      save();
      return json(res, 200, { joined: joined.map((a) => a.username), skipped });
    }
    if (req.method === 'POST' && p === '/api/bulk/stop') {
      const n = visible().filter((a) => a.running);
      n.forEach((a) => a.stop());
      return json(res, 200, { stopped: n.length });
    }

    // ---------- events ----------
    if (req.method === 'GET' && p === '/api/events') {
      const list = isAdmin ? events : events.filter((e) => e.owner === sess.id);
      return json(res, 200, list.slice(-200).reverse());
    }

    // ---------- leaderboard (aggregate uptime per clan member, no accounts/tokens leaked) ----------
    if (req.method === 'GET' && p === '/api/leaderboard') {
      accounts.forEach((a) => a.flushStats());
      const by = new Map(); // owner -> {name, avatar, ms, isAdmin}
      for (const a of accounts) {
        const key = a.owner;
        if (key !== 'admin') {
          const m = members.find((x) => x.id === key);
          if (!m || m.revoked || isBanned(m.id)) continue;
        }
        let e = by.get(key);
        if (!e) {
          const m = key === 'admin' ? null : members.find((x) => x.id === key);
          e = { name: key === 'admin' ? 'الأدمن' : (m ? m.username : 'عضو'), avatar: key === 'admin' ? null : (m ? m.avatar : null), ms: 0, isAdmin: key === 'admin' };
          by.set(key, e);
        }
        e.ms += a.stats.totalMs;
      }
      const list = [...by.values()].filter((e) => e.ms > 0).sort((x, y) => y.ms - x.ms).slice(0, 30);
      return json(res, 200, list);
    }

    // ---------- webhook ----------
    if (p === '/api/webhook') {
      if (req.method === 'GET') return json(res, 200, { url: isAdmin ? settings.webhook : (me.webhook || '') });
      if (req.method === 'POST') {
        const { url: w } = await readBody(req);
        const v = String(w || '').trim();
        if (v && !WEBHOOK_RE.test(v)) return json(res, 400, { error: 'رابط الويب هوك غير صحيح' });
        if (isAdmin) settings.webhook = v; else me.webhook = v;
        save();
        return json(res, 200, { ok: true });
      }
    }
    if (req.method === 'POST' && p === '/api/webhook/test') {
      const w = isAdmin ? settings.webhook : me.webhook;
      if (!w) return json(res, 400, { error: 'احفظ رابط الويب هوك أول' });
      webhook(w, { title: '🦅 FALCON', description: 'التنبيهات شغالة! بيوصلك هنا كل جديد عن حساباتك.', color: 0xe8b45a, timestamp: new Date().toISOString() });
      return json(res, 200, { ok: true });
    }

    // ---------- admin ----------
    if (p.startsWith('/api/admin/')) {
      if (!isAdmin) return json(res, 403, { error: 'للأدمن بس' });

      if (req.method === 'GET' && p === '/api/admin/settings') {
        return json(res, 200, {
          gate: { guildId: settings.gate.guildId, guildName: settings.gate.guildName, roles: settings.gate.roles.map((r) => ({ ...r, hex: roleHex(r.color) })) },
          maxPerMember: settings.maxPerMember, theme: settings.theme, adminCustom: !!(settings.admin && settings.admin.hash),
          oauth: OAUTH_ON, callback: baseUrl(req) + '/auth/callback', tz: TZ, weakPass: weakAdmin(),
          sessions: sessions.size, clan: settings.clan, announcement: settings.announcement,
        });
      }
      if (req.method === 'POST' && p === '/api/admin/settings') {
        const b = await readBody(req);
        if (b.gate) {
          const g = b.gate;
          const roles = Array.isArray(g.roles) ? g.roles.slice(0, 20) : [];
          if ((g.guildId && !isId(g.guildId)) || roles.some((r) => !r || !isId(r.id))) return json(res, 400, { error: 'الأرقام غير صحيحة' });
          const seen = new Set();
          settings.gate = {
            guildId: g.guildId || '', guildName: String(g.guildName || '').slice(0, 100),
            roles: roles.filter((r) => !seen.has(r.id) && seen.add(r.id)).map((r) => ({ id: r.id, name: String(r.name || '').slice(0, 100), color: Number(r.color) || 0 })),
          };
          members.forEach((m) => { m.lastCheck = 0; });
          log(null, 'role', settings.gate.roles.length ? 'الرتب المسموحة: ' + settings.gate.roles.map((r) => r.name || r.id).join('، ') : 'تم إلغاء رتب الدخول', { name: 'الأدمن', webhook: false });
        }
        if (b.theme !== undefined) { if (!THEMES.includes(b.theme)) return json(res, 400, { error: 'ثيم غير معروف' }); settings.theme = b.theme; }
        if (b.maxPerMember !== undefined) settings.maxPerMember = Math.max(0, Math.min(50, parseInt(b.maxPerMember, 10) || 0));
        if (b.clan) {
          settings.clan = { name: String(b.clan.name || '').slice(0, 40), motto: String(b.clan.motto || '').slice(0, 80) };
          log(null, 'info', 'تم تحديث هوية الكلان', { name: 'الأدمن', webhook: false });
        }
        if (b.announcement !== undefined) {
          if (b.announcement === null) { settings.announcement = null; log(null, 'info', 'تم إلغاء الإعلان العام', { name: 'الأدمن', webhook: false }); }
          else {
            const text = String(b.announcement.text || '').trim().slice(0, 300);
            if (!text) return json(res, 400, { error: 'اكتب نص الإعلان' });
            settings.announcement = { text, color: ['gold', 'bad', 'ok', 'warn'].includes(b.announcement.color) ? b.announcement.color : 'gold', at: Date.now() };
            log(null, 'info', 'إعلان عام جديد: ' + text, { name: 'الأدمن', webhook: true });
          }
        }
        save();
        return json(res, 200, { ok: true });
      }
      if (req.method === 'POST' && p === '/api/admin/password') {
        const cb = bucket(req, 'achpass', 15 * 60000);
        if (cb.n >= 5) return json(res, 429, { error: 'محاولات كثيرة، انتظر 15 دقيقة' });
        const b = await readBody(req, 4000);
        if (typeof b.old !== 'string' || typeof b.new !== 'string' || b.new.length > 200) return json(res, 400, { error: 'بيانات غير صالحة' });
        if (!adminPassOk(b.old)) { cb.n++; return json(res, 401, { error: 'كلمة السر الحالية غلط' }); }
        if (b.new.length < 12) return json(res, 400, { error: 'كلمة سر الأدمن لازم تكون 12 خانة أو أكثر' });
        if (b.new === b.old) return json(res, 400, { error: 'اختر كلمة سر مختلفة عن الحالية' });
        const salt = crypto.randomBytes(16).toString('hex');
        settings.admin = { salt, hash: hashPass(b.new, salt), at: Date.now() };
        for (const [sid, s2] of sessions) if (s2.kind === 'admin' && sid !== ckz.sid) sessions.delete(sid);
        log(null, 'info', 'تم تغيير كلمة سر الأدمن من الموقع', { name: 'الأدمن', webhook: true });
        save();
        return json(res, 200, { ok: true });
      }
      if (req.method === 'GET' && p === '/api/admin/roles') {
        const a = accounts.find((x) => x.id === url.searchParams.get('account'));
        const gid = url.searchParams.get('guild');
        if (!a || !isId(gid)) return json(res, 400, { error: 'bad request' });
        const roles = await a.api('/guilds/' + gid + '/roles');
        return json(res, 200, roles
          .filter((r) => r.id !== gid && !r.managed)
          .sort((x, y) => y.position - x.position)
          .map((r) => ({ id: r.id, name: r.name, color: r.color, hex: roleHex(r.color) })));
      }
      if (req.method === 'GET' && p === '/api/admin/members') {
        accounts.forEach((a) => a.flushStats());
        return json(res, 200, members.map((m) => ({
          id: m.id, username: m.username, avatar: m.avatar, lastLogin: m.lastLogin, revoked: !!m.revoked, banned: isBanned(m.id), hasPass: !!m.passHash,
          accounts: accounts.filter((a) => a.owner === m.id).length,
          live: accounts.filter((a) => a.owner === m.id && a.inVoice).length,
          totalMs: accounts.filter((a) => a.owner === m.id).reduce((s, a) => s + a.stats.totalMs, 0),
        })));
      }
      const mm = p.match(/^\/api\/admin\/members\/(\d+)(\/reset)?$/);
      if (mm) {
        const m = members.find((x) => x.id === mm[1]);
        if (!m) return json(res, 404, { error: 'العضو غير موجود' });
        if (req.method === 'POST' && mm[2]) {
          m.passHash = ''; m.salt = '';
          for (const [sid, s] of sessions) if (s.id === m.id) sessions.delete(sid);
          save(); return json(res, 200, { ok: true });
        }
        if (req.method === 'DELETE' && !mm[2]) {
          for (const [sid, s] of sessions) if (s.id === m.id) sessions.delete(sid);
          const own = accounts.filter((a) => a.owner === m.id);
          own.forEach((a) => { a.stop(); setTimeout(() => a.closeSocket(), 1200); });
          accounts = accounts.filter((a) => a.owner !== m.id);
          members = members.filter((x) => x !== m);
          log(null, 'info', 'تم حذف العضو وحساباته (' + own.length + ')', { name: m.username, webhook: false });
          save(); return json(res, 200, { ok: true });
        }
      }
      if (req.method === 'GET' && p === '/api/admin/logins') {
        const list = [];
        for (const s2 of sessions.values()) if (s2.kind === 'admin_pending' && s2.exp > Date.now()) list.push({ reqId: s2.reqId, ip: s2.ip, at: s2.at });
        return json(res, 200, list.sort((x, y) => y.at - x.at));
      }
      const lm = p.match(/^\/api\/admin\/logins\/([a-f0-9]{16})$/);
      if (lm) {
        let found = null, foundSid = null;
        for (const [sid2, s2] of sessions) if (s2.kind === 'admin_pending' && s2.reqId === lm[1]) { found = s2; foundSid = sid2; break; }
        if (!found) return json(res, 404, { error: 'انتهت صلاحية الطلب' });
        if (req.method === 'POST') {
          found.kind = 'admin'; found.exp = Date.now() + SESSION_MS; delete found.reqId;
          settings.admin = settings.admin || {}; if (!Array.isArray(settings.admin.trustedDevices)) settings.admin.trustedDevices = [];
          if (!settings.admin.trustedDevices.some((d) => d.id === found.device)) settings.admin.trustedDevices.push({ id: found.device, label: 'جهاز من IP ' + found.ip, addedAt: Date.now() });
          log(null, 'info', 'تمت الموافقة على جهاز أدمن جديد (IP ' + found.ip + ')', { name: 'الأدمن', webhook: true });
          save();
          return json(res, 200, { ok: true });
        }
        if (req.method === 'DELETE') {
          sessions.delete(foundSid);
          log(null, 'info', 'تم رفض محاولة دخول أدمن من جهاز غير معروف', { name: 'الأدمن', webhook: false });
          return json(res, 200, { ok: true });
        }
      }
      if (req.method === 'GET' && p === '/api/admin/devices') {
        settings.admin = settings.admin || {};
        return json(res, 200, (settings.admin.trustedDevices || []).map((d) => ({ id: d.id.slice(0, 10), full: d.id, label: d.label, addedAt: d.addedAt, thisOne: d.id === sess.device })));
      }
      const dm = p.match(/^\/api\/admin\/devices\/([a-f0-9]{32,64})$/);
      if (dm && req.method === 'DELETE') {
        if (!settings.admin || !settings.admin.trustedDevices) return json(res, 404, { error: 'not found' });
        const n = settings.admin.trustedDevices.length;
        settings.admin.trustedDevices = settings.admin.trustedDevices.filter((d) => d.id !== dm[1]);
        if (settings.admin.trustedDevices.length === n) return json(res, 404, { error: 'not found' });
        for (const [sid2, s2] of sessions) if (s2.kind === 'admin' && s2.device === dm[1]) sessions.delete(sid2);
        log(null, 'info', 'تم إلغاء الثقة بجهاز أدمن', { name: 'الأدمن', webhook: true });
        save();
        return json(res, 200, { ok: true });
      }
      const bm = p.match(/^\/api\/admin\/bans(?:\/(\d+))?$/);
      if (bm) {
        if (req.method === 'GET' && !bm[1]) return json(res, 200, settings.bans.slice().reverse());
        if (req.method === 'POST' && !bm[1]) {
          const b = await readBody(req);
          const id = String(b.id || '').trim();
          if (!isId(id)) return json(res, 400, { error: 'الأيدي غير صحيح' });
          if (isBanned(id)) return json(res, 400, { error: 'هذا الشخص محظور من قبل' });
          const mem = members.find((x) => x.id === id);
          const name = (mem && mem.username) || String(b.username || '').slice(0, 60);
          settings.bans.push({ id, username: name, reason: String(b.reason || '').slice(0, 200), at: Date.now() });
          enforceBan(id);
          log(null, 'role', 'تم حظر الشخص من الموقع' + (b.reason ? ' (' + String(b.reason).slice(0, 100) + ')' : ''), { name: name || id, webhook: false });
          save(); return json(res, 200, { ok: true });
        }
        if (req.method === 'DELETE' && bm[1]) {
          const n = settings.bans.length;
          const old = settings.bans.find((x) => x.id === bm[1]);
          settings.bans = settings.bans.filter((x) => x.id !== bm[1]);
          if (settings.bans.length === n) return json(res, 404, { error: 'مو محظور' });
          log(null, 'info', 'تم فك الحظر', { name: (old && old.username) || bm[1], webhook: false });
          save(); return json(res, 200, { ok: true });
        }
      }
      if (req.method === 'GET' && p === '/api/admin/export') {
        accounts.forEach((a) => a.flushStats());
        const s = snapshot(); s.events = [];
        return json(res, 200, { value: Buffer.from(JSON.stringify(s)).toString('base64') });
      }
      return json(res, 404, { error: 'not found' });
    }

    // ---------- single account ----------
    const m = p.match(/^\/api\/accounts\/([a-f0-9]+)(\/[a-z]+)?$/);
    if (!m) return json(res, 404, { error: 'not found' });
    const acc = accounts.find((a) => a.id === m[1]);
    if (!canSee(acc)) return json(res, 404, { error: 'الحساب غير موجود' });
    const action = m[2] || '';

    if (req.method === 'DELETE' && action === '') {
      acc.stop();
      setTimeout(() => acc.closeSocket(), 1200);
      accounts = accounts.filter((a) => a !== acc);
      save();
      return json(res, 200, { ok: true });
    }
    if (req.method === 'GET' && action === '/guilds') {
      const g = await acc.api('/users/@me/guilds');
      acc.guildCache = { t: Date.now(), ids: new Set(g.map((x) => x.id)) };
      return json(res, 200, g.map((x) => ({
        id: x.id, name: x.name, icon: x.icon ? 'https://cdn.discordapp.com/icons/' + x.id + '/' + x.icon + '.png?size=64' : null,
      })));
    }
    if (req.method === 'GET' && action === '/channels') {
      const gid = url.searchParams.get('guild');
      if (!isId(gid)) return json(res, 400, { error: 'bad guild' });
      const ch = await acc.api('/guilds/' + gid + '/channels');
      const cats = Object.fromEntries(ch.filter((c) => c.type === 4).map((c) => [c.id, { name: c.name, pos: c.position }]));
      const pos = (c) => (cats[c.parent_id] ? cats[c.parent_id].pos : -1);
      return json(res, 200, ch
        .filter((c) => c.type === 2 || c.type === 13)
        .sort((a, b) => (pos(a) - pos(b)) || a.position - b.position)
        .map((c) => ({ id: c.id, name: c.name, category: cats[c.parent_id] ? cats[c.parent_id].name : '', stage: c.type === 13 })));
    }
    if (req.method === 'POST' && action === '/settings') {
      const b = await readBody(req);
      if (typeof b.autoRejoin === 'boolean') acc.autoRejoin = b.autoRejoin;
      if (typeof b.yieldToMe === 'boolean') { acc.yieldToMe = b.yieldToMe; if (!b.yieldToMe && acc.yielded) { acc.setYield(false); } }
      let voice = false, pres = false;
      if (typeof b.mute === 'boolean' && b.mute !== acc.mute) { acc.mute = b.mute; voice = true; }
      if (typeof b.deaf === 'boolean' && b.deaf !== acc.deaf) { acc.deaf = b.deaf; voice = true; }
      if (['online', 'idle', 'dnd', 'invisible'].includes(b.presence)) { acc.presence = b.presence; pres = true; }
      if (typeof b.customText === 'string') { acc.customText = b.customText.slice(0, 128); pres = true; }
      if (typeof b.customEmoji === 'string') { acc.customEmoji = [...b.customEmoji.trim()].slice(0, 2).join(''); pres = true; }
      if (b.rejoinDelay && typeof b.rejoinDelay === 'object') acc.rejoinDelay = normDelay(b.rejoinDelay);
      if (b.schedule && typeof b.schedule === 'object') {
        const s = b.schedule;
        if (s.on && (hm(s.start) === null || hm(s.end) === null || s.start === s.end)) return json(res, 400, { error: 'أوقات الجدولة غير صحيحة' });
        acc.schedule = { on: !!s.on, start: hm(s.start) !== null ? s.start : '20:00', end: hm(s.end) !== null ? s.end : '04:00' };
        acc._schedIn = undefined;
      }
      if (voice && acc.running && acc.status === 'connected') acc.joinVoice();
      if (pres) acc.updatePresence();
      save();
      return json(res, 200, acc.view(isAdmin));
    }
    if (req.method === 'POST' && action === '/join') {
      const b = await readBody(req);
      if (!isId(b.guildId) || !isId(b.channelId)) return json(res, 400, { error: 'اختر سيرفر وروم' });
      if (acc.running && acc.target && acc.target.channelId !== b.channelId) acc.setInVoice(false);
      acc.target = {
        guildId: b.guildId, channelId: b.channelId,
        guildName: String(b.guildName || '').slice(0, 100), channelName: String(b.channelName || '').slice(0, 100),
      };
      acc.start();
      return json(res, 200, { ok: true });
    }
    if (req.method === 'POST' && action === '/leave') {
      acc.stop();
      return json(res, 200, { ok: true });
    }
    json(res, 404, { error: 'not found' });
  } catch (e) {
    const msg = /^Discord API error \d+$/.test(e.message) ? e.message : 'خطأ في السيرفر';
    if (msg === 'خطأ في السيرفر') console.error(e);
    if (!res.headersSent) json(res, 500, { error: msg });
  }
});
server.headersTimeout = 20000;
server.requestTimeout = 30000;

server.listen(PORT, () => {
  console.log('FALCON running on port ' + PORT + (OAUTH_ON ? ' (Discord login ON)' : ' (Discord login OFF)'));
  load();
});
setInterval(() => { const n = Date.now(); for (const [k, v] of pending) if (v.exp < n) pending.delete(k); }, 60000);

process.on('SIGTERM', () => {
  accounts.forEach((a) => a.flushStats());
  try { fs.writeFileSync(STATE_FILE, JSON.stringify(snapshot())); } catch {}
  process.exit(0);
});

// =============== Page ===============
const PAGE = `<!doctype html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="#03060d">
<meta name="referrer" content="no-referrer">
<title>FALCON</title>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'%3E%3Cpath d='M8 50Q50 8 92 50Q50 92 8 50Z' fill='%23f5b041'/%3E%3Cpath d='M50 22Q58 50 50 78Q42 50 50 22Z' fill='%23100'/%3E%3C/svg%3E">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Cinzel+Decorative:wght@700;900&family=Michroma&family=Orbitron:wght@500;700&family=Pirata+One&family=Cinzel:wght@500;700&family=Cairo:wght@400;600;700;800&display=swap" rel="stylesheet">
<style>
  @property --ang{syntax:'<angle>';inherits:false;initial-value:0deg}
  :root{
    --bg:#060303; --panel:rgba(var(--p1-rgb),.78); --panel2:rgba(var(--p2-rgb),.9);
    --line:rgba(var(--line-rgb),.18); --line2:rgba(var(--line-rgb),.42);
    --txt:#f7ecdb; --mut:#a8907c; --dim:#6d5748;
    --gold:#e8b45a; --gold2:#ffdc93; --ember:#ee5a24; --ember2:#ff8a3d; --blood:#7a0f0f;
    --ok:#46e08f; --warn:#ffb020; --bad:#ff4040;
    --r:16px;
  }
  *{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
  html{background:var(--bg)}
  body{margin:0;min-height:100vh;color:var(--txt);font-family:'Cairo',system-ui,sans-serif;overflow-x:hidden;
    background:
      radial-gradient(ellipse 70% 45% at 50% -8%, rgba(var(--bg1-rgb),.42), transparent 70%),
      radial-gradient(ellipse 50% 35% at 85% 105%, rgba(var(--bg2-rgb),.28), transparent 70%),
      radial-gradient(ellipse 50% 35% at 10% 100%, rgba(var(--bg3-rgb),.22), transparent 70%),
      var(--bg);
    background-attachment:fixed}
  body:after{content:"";position:fixed;inset:0;pointer-events:none;z-index:0;
    background:radial-gradient(ellipse at center, transparent 55%, rgba(0,0,0,.65) 100%)}
  #embers{position:fixed;inset:0;pointer-events:none;z-index:0}
  .hide{display:none!important}

  /* ================= SPLASH ================= */
  #splash{position:fixed;inset:0;z-index:50;display:grid;place-items:center;background:var(--splash-bg);
    transition:opacity .9s ease, visibility .9s}
  #splash.done{opacity:0;visibility:hidden}
  #splash .in{text-align:center}
  #splash .eye{width:130px;height:130px;animation:eyeOpen 1.3s cubic-bezier(.2,.9,.2,1) both;filter:drop-shadow(0 0 30px rgba(var(--glow-rgb),.7))}
  #splash .word{font-family:var(--fd);font-weight:900;font-size:54px;letter-spacing:12px;margin-top:10px;direction:ltr}
  #splash .word span{display:inline-block;opacity:0;transform:translateY(18px) scale(.9);filter:blur(6px);
    animation:letter .7s cubic-bezier(.2,.9,.2,1) forwards;
    background:linear-gradient(180deg,var(--shine),var(--gold2) 35%,var(--gold) 60%,var(--gold3));-webkit-background-clip:text;background-clip:text;color:transparent}
  #splash .line{height:1px;width:0;margin:14px auto 0;background:linear-gradient(90deg,transparent,var(--gold),transparent);animation:line 1s .9s forwards}
  @keyframes eyeOpen{0%{transform:scaleY(.02) scaleX(.6);opacity:0}40%{opacity:1}100%{transform:none}}
  @keyframes letter{to{opacity:1;transform:none;filter:none}}
  @keyframes line{to{width:220px}}

  /* ================= SHARED ================= */
  .eye{display:block}
  .eye .pupil{transform-origin:50px 50px;animation:blink 6s infinite}
  .eye .spikes{transform-origin:50px 50px;animation:spin 40s linear infinite}
  @keyframes blink{0%,93%,100%{transform:scaleX(1)}95%{transform:scaleX(.2)}}
  @keyframes spin{to{transform:rotate(360deg)}}
  .gtext{font-family:var(--fd);font-weight:900;background-size:160% 160%;
    background-image:linear-gradient(115deg,var(--gold3) 0%,var(--gold) 20%,var(--gold2) 38%,var(--shine) 48%,var(--gold2) 58%,var(--gold) 76%,var(--gold3) 100%);
    -webkit-background-clip:text;background-clip:text;color:transparent;filter:drop-shadow(0 0 16px rgba(var(--acc-rgb),.3));
    animation:shimmer 7s ease-in-out infinite}
  @keyframes shimmer{0%,100%{background-position:0% 50%}50%{background-position:100% 50%}}

  .panel{position:relative;background:linear-gradient(160deg,var(--panel),var(--panel2));border:1px solid var(--line);
    border-radius:var(--r);padding:20px;box-shadow:0 14px 50px rgba(0,0,0,.6),inset 0 1px 0 rgba(var(--hi-rgb),.06);
    backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px)}
  .panel .crn{position:absolute;width:16px;height:16px;border:2px solid var(--gold);opacity:.75;pointer-events:none}
  .crn.a{top:-1px;right:-1px;border-left:0;border-bottom:0;border-top-right-radius:var(--r)}
  .crn.b{bottom:-1px;left:-1px;border-right:0;border-top:0;border-bottom-left-radius:var(--r)}
  .ptitle{display:flex;align-items:center;gap:10px;margin:0 0 14px;font-size:15px;font-weight:800;color:var(--gold)}
  .ptitle i{width:9px;height:9px;transform:rotate(45deg);background:linear-gradient(135deg,var(--gold2),var(--ember));box-shadow:0 0 10px var(--ember);flex:none}
  .ptitle small{margin-inline-start:auto;color:var(--dim);font-weight:600;font-size:12px}

  input[type=password],input[type=search],textarea{width:100%;padding:12px 14px;border-radius:12px;border:1px solid var(--line);
    background:rgba(0,0,0,.5);color:var(--txt);font-size:14px;font-family:inherit;outline:none;transition:.25s}
  input:focus,textarea:focus{border-color:var(--gold);box-shadow:0 0 0 3px rgba(var(--gold-rgb),.14),0 0 22px rgba(var(--acc-rgb),.18)}
  textarea{min-height:92px;resize:vertical;-webkit-text-security:disc}
  ::placeholder{color:#6f5a4b}

  .btn{position:relative;overflow:hidden;font-family:inherit;font-weight:800;color:#fff;border:1px solid rgba(var(--hi-rgb),.35);border-radius:12px;
    padding:10px 16px;font-size:14px;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:7px;
    background:linear-gradient(180deg,var(--b1),var(--b2));box-shadow:0 6px 18px rgba(var(--acc-rgb),.35),inset 0 1px 0 rgba(255,255,255,.22);
    transition:transform .15s, box-shadow .25s, filter .25s}
  .btn:after{content:"";position:absolute;top:0;bottom:0;width:40%;left:-60%;transform:skewX(-20deg);
    background:linear-gradient(90deg,transparent,rgba(var(--shine-rgb),.35),transparent);transition:left .55s}
  .btn:hover:after{left:130%}
  .btn:hover{transform:translateY(-2px);filter:brightness(1.1);box-shadow:0 10px 26px rgba(var(--acc-rgb),.5),inset 0 1px 0 rgba(255,255,255,.25)}
  .btn:active{transform:translateY(0) scale(.98)}
  .btn.ghost{background:linear-gradient(180deg,rgba(var(--p3-rgb),.9),rgba(var(--p1-rgb),.95));border-color:var(--line);box-shadow:none;color:var(--txt)}
  .btn.ghost:hover{border-color:var(--gold);box-shadow:0 0 18px rgba(var(--gold-rgb),.18)}
  .btn.gold{background:linear-gradient(180deg,var(--gold2),var(--gold3));color:var(--on-gold);border-color:var(--hi2);box-shadow:0 6px 20px rgba(var(--gold-rgb),.35)}
  .btn.danger{background:linear-gradient(180deg,#c92222,#6a0b0b)}
  .btn.icon{padding:10px 12px}
  .btn:disabled{opacity:.38;cursor:default;transform:none;filter:none}
  .btn svg{width:16px;height:16px;flex:none}
  .w100{width:100%}
  .mt{margin-top:12px}

  /* ================= LOGIN ================= */
  #login{position:relative;z-index:2;min-height:100vh;display:grid;place-items:center;padding:20px}
  #login .panel{width:100%;max-width:410px;text-align:center;padding:34px 26px 28px;animation:rise .8s cubic-bezier(.2,.9,.2,1) both}
  #login .eye{width:110px;height:110px;margin:0 auto 4px;filter:drop-shadow(0 0 22px rgba(var(--glow-rgb),.6))}
  #login .gtext{font-size:46px;letter-spacing:9px;direction:ltr}
  #login .tag{font-family:var(--fd2);font-size:11px;letter-spacing:5px;color:var(--mut);margin:6px 0 26px;direction:ltr}
  #login .ptitle{justify-content:center}
  .shake{animation:shake .45s}
  @keyframes shake{20%,60%{transform:translateX(-8px)}40%,80%{transform:translateX(8px)}}
  #flash{position:fixed;inset:0;z-index:40;pointer-events:none;opacity:0;
    background:radial-gradient(circle at center, rgba(var(--glow-rgb),.9), rgba(var(--bg1-rgb),.6) 40%, transparent 75%)}
  #flash.go{animation:flash 1.1s ease-out}
  @keyframes flash{0%{opacity:0;transform:scale(.4)}25%{opacity:1}100%{opacity:0;transform:scale(1.6)}}

  /* ================= APP ================= */
  #app{position:relative;z-index:2;max-width:1180px;margin:auto;padding:18px 16px 30px}
  .top{display:flex;align-items:center;gap:16px;flex-wrap:wrap;padding:6px 0 22px;animation:drop .7s cubic-bezier(.2,.9,.2,1) both}
  .brand{display:flex;align-items:center;gap:14px}
  .brand .eye{width:60px;height:60px;filter:drop-shadow(0 0 14px rgba(var(--glow-rgb),.55))}
  .brand .gtext{font-size:32px;letter-spacing:6px;line-height:1;margin:0;direction:ltr}
  .brand .tag{font-family:var(--fd2);font-size:10px;letter-spacing:4px;color:var(--mut);margin-top:6px;direction:ltr;text-align:right}
  .stats{display:flex;gap:10px;margin-inline-start:auto;flex-wrap:wrap}
  .stat{min-width:92px;padding:9px 14px;border-radius:14px;border:1px solid var(--line);background:linear-gradient(160deg,rgba(var(--p1-rgb),.8),rgba(var(--p2-rgb),.85));text-align:center}
  .stat b{display:block;font-family:var(--fd2);font-size:22px;line-height:1.1;color:var(--gold2)}
  .stat span{font-size:11px;color:var(--mut)}
  .stat.live b{color:var(--ok);text-shadow:0 0 12px rgba(70,224,143,.5)}
  .tools{display:flex;gap:8px}

  .layout{display:grid;grid-template-columns:330px 1fr;gap:20px;align-items:start}
  aside{position:sticky;top:16px;display:flex;flex-direction:column;gap:18px;animation:rise .8s .1s cubic-bezier(.2,.9,.2,1) both}
  .note{color:var(--mut);font-size:13px;line-height:1.85}
  .note b{color:var(--gold2)}
  code{word-break:break-all;font-size:12px;background:rgba(0,0,0,.55);border:1px solid var(--line);display:block;padding:10px;border-radius:10px;max-height:100px;overflow:auto;color:var(--gold2);direction:ltr;text-align:left}

  .sechead{display:flex;align-items:center;gap:10px;margin:2px 4px 14px;color:var(--gold);font-weight:800}
  .sechead:after{content:"";flex:1;height:1px;background:linear-gradient(90deg,var(--line2),transparent)}
  #list{display:grid;grid-template-columns:repeat(auto-fill,minmax(310px,1fr));gap:16px;perspective:1400px}
  .empty{grid-column:1/-1;text-align:center;padding:44px 20px;color:var(--mut)}
  .empty .eye{width:70px;height:70px;margin:0 auto 10px;opacity:.55}

  /* ---- account card ---- */
  .acard{position:relative;border-radius:var(--r);padding:1px;background:var(--line);transform-style:preserve-3d;--rx:0deg;--ry:0deg;
    animation:rise .6s cubic-bezier(.2,.9,.2,1) both;animation-delay:calc(var(--i,0) * 70ms);transition:transform .2s ease-out, box-shadow .25s}
  .acard:hover{transform:translateY(-3px) rotateX(var(--rx)) rotateY(var(--ry));box-shadow:0 20px 50px rgba(0,0,0,.5)}
  .acard.live{background:conic-gradient(from var(--ang), transparent 0deg, var(--ember) 60deg, var(--gold2) 110deg, transparent 170deg, transparent 190deg, var(--ember) 250deg, var(--gold2) 300deg, transparent 360deg);
    animation:rise .6s cubic-bezier(.2,.9,.2,1) both, spinb 4s linear infinite;box-shadow:0 0 30px rgba(var(--acc-rgb),.22)}
  @keyframes spinb{to{--ang:360deg}}
  .acard .in{position:relative;border-radius:calc(var(--r) - 1px);padding:16px;overflow:hidden;
    background:linear-gradient(165deg,rgba(var(--p1-rgb),.96),rgba(var(--p2-rgb),.98))}
  .acard .in:before{content:"";position:absolute;inset:0 0 auto 0;height:70px;opacity:.5;pointer-events:none;
    background:radial-gradient(ellipse 70% 100% at 80% 0%, rgba(var(--acc-rgb),.25), transparent 70%)}
  .acard.live .in:before{background:radial-gradient(ellipse 70% 100% at 80% 0%, rgba(70,224,143,.18), transparent 70%);opacity:.9}
  .head{position:relative;display:flex;align-items:center;gap:12px}
  .ring{position:relative;width:56px;height:56px;flex:none;border-radius:50%;padding:2px;background:linear-gradient(135deg,var(--gold2),#7a3e10)}
  .acard.live .ring{background:conic-gradient(from var(--ang),var(--ok),var(--gold2),var(--ok));animation:spinb 3s linear infinite}
  .av{width:100%;height:100%;border-radius:50%;overflow:hidden;display:grid;place-items:center;font-weight:800;font-size:20px;color:var(--gold2);
    background:radial-gradient(circle at 30% 30%,var(--av1),var(--av2));border:2px solid #0b0504}
  .av img{width:100%;height:100%;object-fit:cover}
  .who{flex:1;min-width:0}
  .who b{display:block;font-size:16px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .status{display:flex;align-items:center;gap:7px;font-size:13px;color:var(--mut);margin-top:2px}
  .dot{width:9px;height:9px;border-radius:50%;background:#5e4c40;flex:none}
  .dot.on{background:var(--ok);box-shadow:0 0 10px var(--ok);animation:pulse 1.8s infinite}
  .dot.mid{background:var(--warn);box-shadow:0 0 10px var(--warn);animation:pulse .9s infinite}
  .dot.err{background:var(--bad);box-shadow:0 0 10px var(--bad)}
  @keyframes pulse{50%{opacity:.45}}
  .del{background:none;border:0;color:var(--dim);cursor:pointer;padding:6px;border-radius:8px;transition:.2s}
  .del:hover{color:var(--bad);background:rgba(255,64,64,.08)}
  .del svg{width:18px;height:18px;display:block}
  .room{position:relative;display:flex;align-items:center;gap:9px;margin:14px 0 0;padding:10px 12px;border-radius:12px;
    background:rgba(0,0,0,.4);border:1px solid var(--line);font-size:13px;min-height:44px}
  .room svg{width:18px;height:18px;color:var(--gold);flex:none}
  .room .rn{font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .room .gn{color:var(--dim);font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .room .txt{min-width:0;flex:1;line-height:1.35}
  .acard.live .room{border-color:rgba(70,224,143,.35)}
  .acard.live .room svg{color:var(--ok)}
  .eq{display:none;gap:2px;align-items:flex-end;height:14px}
  .acard.live .eq{display:flex}
  .eq i{width:3px;background:var(--ok);border-radius:2px;animation:eq 1s infinite ease-in-out}
  .eq i:nth-child(2){animation-delay:.2s}.eq i:nth-child(3){animation-delay:.4s}
  @keyframes eq{0%,100%{height:3px}50%{height:14px}}
  .toggles{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-top:12px}
  .tg{display:flex;flex-direction:column;align-items:center;gap:6px;padding:9px 4px;border-radius:12px;border:1px solid var(--line);
    background:rgba(0,0,0,.3);cursor:pointer;font-size:12px;color:var(--mut);transition:.2s;user-select:none}
  .tg:hover{border-color:var(--line2)}
  .tg.on{color:var(--txt);border-color:rgba(var(--acc-rgb),.5);background:linear-gradient(180deg,rgba(var(--acc-rgb),.16),rgba(0,0,0,.3))}
  .switch{position:relative;width:38px;height:20px}
  .switch input{position:absolute;opacity:0;width:0;height:0}
  .switch i{position:absolute;inset:0;background:var(--sw-off);border:1px solid var(--line);border-radius:20px;transition:.25s}
  .switch i:before{content:"";position:absolute;width:14px;height:14px;top:2px;right:2px;background:var(--dim2);border-radius:50%;transition:.25s cubic-bezier(.3,1.5,.6,1)}
  .switch input:checked+i{background:linear-gradient(90deg,var(--b2),var(--b1));border-color:var(--hi3);box-shadow:0 0 12px rgba(var(--acc-rgb),.5)}
  .switch input:checked+i:before{transform:translateX(-18px);background:#fff3d6}
  .actions{display:flex;gap:8px;margin-top:12px}
  .actions .btn{flex:1}
  .msg{color:#ff6b5b;font-size:13px;margin-top:8px}
  .msg:empty{display:none}

  /* ================= MODAL ================= */
  .modal{position:fixed;inset:0;z-index:30;display:grid;place-items:center;padding:16px;visibility:hidden}
  .modal.open{visibility:visible}
  .modal .bd{position:absolute;inset:0;background:rgba(0,0,0,.72);backdrop-filter:blur(5px);-webkit-backdrop-filter:blur(5px);opacity:0;transition:opacity .3s}
  .modal.open .bd{opacity:1}
  .modal .panel{width:100%;max-width:680px;max-height:calc(100vh - 32px);display:flex;flex-direction:column;
    transform:translateY(30px) scale(.96);opacity:0;transition:transform .4s cubic-bezier(.2,.9,.2,1), opacity .3s}
  .modal.open .panel{transform:none;opacity:1}
  .mhead{display:flex;align-items:center;gap:12px;margin-bottom:14px}
  .mhead .ring{width:42px;height:42px}
  .mhead b{font-size:16px}
  .mhead small{display:block;color:var(--mut);font-size:12px}
  .mhead .x{margin-inline-start:auto}
  .steps{display:flex;gap:8px;margin-bottom:12px}
  .step{flex:1;display:flex;align-items:center;gap:8px;padding:9px 12px;border-radius:12px;border:1px solid var(--line);font-size:13px;color:var(--mut);cursor:pointer;transition:.2s;min-width:0}
  .step span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .step em{font-style:normal;width:22px;height:22px;border-radius:50%;display:grid;place-items:center;font-size:12px;font-weight:800;background:var(--sw-off);flex:none}
  .step.act{border-color:var(--gold);color:var(--txt);background:rgba(var(--gold-rgb),.07)}
  .step.act em{background:linear-gradient(180deg,var(--gold2),var(--gold3));color:var(--on-gold)}
  .step.dis{opacity:.45;pointer-events:none}
  .mbody{flex:1;min-height:0;overflow:auto;margin-top:10px;padding:2px}
  .mbody::-webkit-scrollbar{width:6px}.mbody::-webkit-scrollbar-thumb{background:var(--line2);border-radius:6px}
  .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:8px}
  .item{display:flex;align-items:center;gap:10px;padding:10px;border-radius:12px;background:rgba(0,0,0,.4);cursor:pointer;
    border:1px solid var(--line);font-size:14px;overflow:hidden;transition:.18s;animation:pop .35s cubic-bezier(.2,.9,.2,1) both;animation-delay:calc(var(--i,0) * 18ms)}
  .item:hover{border-color:var(--line2);background:rgba(var(--bg2-rgb),.45);transform:translateY(-1px)}
  .item.sel{border-color:var(--gold);background:linear-gradient(135deg,rgba(var(--acc-rgb),.25),rgba(var(--gold-rgb),.12));box-shadow:0 0 16px rgba(var(--acc-rgb),.3)}
  .item img,.ph{width:34px;height:34px;border-radius:50%;flex:none;background:var(--p3s);display:grid;place-items:center;font-size:13px;border:1px solid var(--line);object-fit:cover}
  .item span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .item .ci{width:18px;height:18px;color:var(--gold);flex:none}
  .cat{grid-column:1/-1;font-family:var(--fd2),'Cairo',serif;font-size:11px;letter-spacing:1.5px;color:var(--gold);opacity:.75;margin:10px 4px 0;text-transform:uppercase}
  .loading{grid-column:1/-1;display:flex;justify-content:center;padding:36px}
  .loading .eye{width:54px;height:54px;animation:breathe 1.2s ease-in-out infinite}
  @keyframes breathe{50%{transform:scale(.85);opacity:.5}}
  .mfoot{display:flex;gap:8px;margin-top:14px;padding-top:14px;border-top:1px dashed var(--line)}
  .mfoot .btn:first-child{flex:1}

  /* ================= TOASTS ================= */
  #toasts{position:fixed;bottom:18px;left:50%;transform:translateX(-50%);z-index:60;display:flex;flex-direction:column;gap:8px;align-items:center;width:calc(100% - 32px);max-width:420px;pointer-events:none}
  .toast{display:flex;align-items:center;gap:10px;padding:11px 16px;border-radius:14px;border:1px solid var(--line2);font-size:14px;width:100%;
    background:linear-gradient(160deg,rgba(var(--p1-rgb),.97),rgba(var(--p2-rgb),.97));box-shadow:0 12px 34px rgba(0,0,0,.6);animation:tin .45s cubic-bezier(.2,.9,.2,1) both}
  .toast.out{animation:tout .35s forwards}
  .toast i{width:8px;height:8px;border-radius:50%;flex:none;background:var(--gold);box-shadow:0 0 10px var(--gold)}
  .toast.ok i{background:var(--ok);box-shadow:0 0 10px var(--ok)}
  .toast.bad i{background:var(--bad);box-shadow:0 0 10px var(--bad)}
  @keyframes tin{from{opacity:0;transform:translateY(20px) scale(.95)}}
  @keyframes tout{to{opacity:0;transform:translateY(10px) scale(.95)}}

  @keyframes rise{from{opacity:0;transform:translateY(22px)}}
  @keyframes drop{from{opacity:0;transform:translateY(-16px)}}
  @keyframes pop{from{opacity:0;transform:scale(.94)}}

  footer{text-align:center;font-family:var(--fd2);font-size:11px;letter-spacing:4px;color:var(--dim);padding:30px 0 4px;direction:ltr}

  @media (max-width:900px){
    .layout{grid-template-columns:1fr}
    aside{position:static}
  }
  @media (max-width:560px){
    .brand .gtext{font-size:26px;letter-spacing:4px}
    .brand .eye{width:48px;height:48px}
    .stats{width:100%;margin:0}
    .stat{flex:1;min-width:0;padding:8px}
    .tools{position:absolute;top:22px;left:16px}
    #list{grid-template-columns:1fr}
    #splash .word{font-size:40px;letter-spacing:8px}
  }
  @media (prefers-reduced-motion:reduce){*{animation-duration:.01ms!important;animation-iteration-count:1!important;transition:none!important}#embers{display:none}}
  /* ================= v3 additions ================= */
  .who .cs{font-size:12px;color:var(--mut);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-top:1px}
  .ring .pdot{position:absolute;bottom:0;left:0;width:15px;height:15px;border-radius:50%;border:3px solid var(--bg);background:#6d5748}
  .pdot.online{background:var(--ok)} .pdot.idle{background:var(--warn)} .pdot.dnd{background:var(--bad)} .pdot.invisible{background:#7d7d7d}
  .owner{display:inline-flex;align-items:center;gap:5px;font-size:11px;color:var(--gold2);background:rgba(var(--gold-rgb),.08);border:1px solid var(--line);padding:1px 8px;border-radius:20px;margin-top:4px;max-width:100%;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
  .owner img,.owner svg{width:12px;height:12px;border-radius:50%;flex:none}
  .av svg{width:55%;height:55%}
  .callout code{display:inline;padding:1px 6px;margin:0 2px}
  .acard{display:flex;flex-direction:column}
  .acard .in{flex:1}
  .up{display:grid;grid-template-columns:repeat(3,1fr);gap:6px;margin-top:10px}
  .up div{text-align:center;padding:7px 4px;border-radius:10px;background:rgba(0,0,0,.28);border:1px solid rgba(var(--line-rgb),.1)}
  .up b{display:block;font-family:'Cairo',sans-serif;font-weight:800;font-size:14px;color:var(--gold2);unicode-bidi:plaintext}
  .up b.u1{direction:ltr;font-family:var(--fd2),'Cairo',serif;letter-spacing:.5px}
  .up span{font-size:11px;color:var(--dim)}
  .acard.live .up div:first-child b{color:var(--ok);text-shadow:0 0 10px rgba(70,224,143,.45)}
  .chips{display:flex;gap:6px;flex-wrap:wrap;margin-top:10px}
  .chip{display:inline-flex;align-items:center;gap:6px;font-size:11.5px;padding:3px 9px;border-radius:20px;border:1px solid var(--line);color:var(--mut);background:rgba(0,0,0,.3)}
  .chip svg{width:13px;height:13px}
  .chip.gold{color:var(--gold2);border-color:rgba(var(--gold-rgb),.4)}
  .gear{flex:0 0 auto!important}

  /* role chip like discord */
  .rolechip{display:inline-flex;align-items:center;gap:7px;padding:4px 11px 4px 12px;border-radius:8px;background:rgba(0,0,0,.45);border:1px solid rgba(255,255,255,.08);font-weight:700;font-size:13px;color:#e8e8e8;max-width:100%}
  .rolechip i{width:11px;height:11px;border-radius:50%;flex:none;box-shadow:0 0 8px currentColor}
  .rolechip span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}

  /* user chip in header */
  .uchip{display:flex;align-items:center;gap:8px;padding:5px 12px 5px 6px;border-radius:40px;border:1px solid var(--line);background:rgba(0,0,0,.35)}
  .uchip .av{width:30px;height:30px;font-size:13px;border-width:1px}
  .uchip b{font-size:13px;max-width:120px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .uchip small{display:block;font-size:10px;color:var(--gold)}

  /* tabs */
  .tabs{display:flex;gap:6px;margin:0 0 16px;padding:5px;border-radius:14px;border:1px solid var(--line);background:rgba(0,0,0,.35);overflow-x:auto;scrollbar-width:none}
  .tabs::-webkit-scrollbar{display:none}
  .tab{flex:1;min-width:max-content;display:flex;align-items:center;justify-content:center;gap:7px;padding:9px 14px;border-radius:10px;border:0;background:none;color:var(--mut);font-family:inherit;font-weight:700;font-size:14px;cursor:pointer;transition:.2s;position:relative}
  .tab svg{width:16px;height:16px}
  .tab:hover{color:var(--txt)}
  .tab.act{color:var(--on-gold);background:linear-gradient(180deg,var(--gold2),var(--gold3));box-shadow:0 4px 16px rgba(var(--gold-rgb),.25)}
  .tab .badge{min-width:18px;height:18px;padding:0 5px;border-radius:9px;background:var(--ember);color:#fff;font-size:11px;display:grid;place-items:center}
  .view{animation:rise .45s cubic-bezier(.2,.9,.2,1) both}

  /* rows (log, members) */
  .rows{display:flex;flex-direction:column;gap:8px}
  .row{display:flex;align-items:center;gap:12px;padding:11px 14px;border-radius:12px;border:1px solid var(--line);background:linear-gradient(160deg,rgba(var(--p1-rgb),.85),rgba(var(--p2-rgb),.9));animation:pop .3s both;animation-delay:calc(var(--i,0) * 15ms)}
  .row .ic{width:34px;height:34px;border-radius:10px;display:grid;place-items:center;flex:none;font-size:16px;background:rgba(0,0,0,.4);border:1px solid var(--line)}
  .row .ic.join,.row .ic.rejoin{border-color:rgba(70,224,143,.4);box-shadow:inset 0 0 12px rgba(70,224,143,.15)}
  .row .ic.kick,.row .ic.token{border-color:rgba(255,64,64,.4);box-shadow:inset 0 0 12px rgba(255,64,64,.15)}
  .row .ic.moved{border-color:rgba(255,176,32,.4)}
  .row .ic.sched{border-color:rgba(var(--gold-rgb),.45)}
  .row .ic.role{border-color:rgba(var(--acc-rgb),.45)}
  .row .tx{flex:1;min-width:0;font-size:13.5px;line-height:1.5}
  .row .tx b{color:var(--gold2)}
  .row .tm{font-size:12px;color:var(--dim);white-space:nowrap;direction:ltr}
  .row .av{width:40px;height:40px;font-size:15px;border:2px solid var(--gold);flex:none}
  .row .acts{display:flex;gap:6px}
  .row .acts .btn{padding:7px 11px;font-size:12.5px}
  .muted{color:var(--dim);font-size:12px}
  .pill{display:inline-block;font-size:11px;padding:1px 8px;border-radius:20px;border:1px solid var(--line);margin-inline-start:6px;color:var(--mut)}
  .pill.bad{color:#ff8080;border-color:rgba(255,64,64,.4)}
  .pill.ok{color:var(--ok);border-color:rgba(70,224,143,.4)}

  /* forms */
  .field{margin-top:14px}
  .field label.lb{display:block;font-size:13px;color:var(--mut);margin-bottom:6px;font-weight:600}
  input[type=text],input[type=url],input[type=number],input[type=time],select{width:100%;padding:11px 13px;border-radius:12px;border:1px solid var(--line);background:rgba(0,0,0,.5);color:var(--txt);font-size:14px;font-family:inherit;outline:none;transition:.25s;color-scheme:dark}
  input[type=text]:focus,input[type=url]:focus,input[type=number]:focus,input[type=time]:focus,select:focus{border-color:var(--gold);box-shadow:0 0 0 3px rgba(var(--gold-rgb),.14)}
  .two{display:grid;grid-template-columns:1fr 1fr;gap:10px}
  .emo{display:grid;grid-template-columns:70px 1fr;gap:10px}
  .emo input:first-child{text-align:center;font-size:18px}
  .seg{display:grid;grid-template-columns:repeat(4,1fr);gap:6px}
  .seg button{display:flex;flex-direction:column;align-items:center;gap:6px;padding:10px 4px;border-radius:12px;border:1px solid var(--line);background:rgba(0,0,0,.35);color:var(--mut);font-family:inherit;font-size:12px;font-weight:700;cursor:pointer;transition:.2s}
  .seg button i{width:12px;height:12px;border-radius:50%}
  .seg button.act{color:var(--txt);border-color:var(--gold);background:rgba(var(--gold-rgb),.08);box-shadow:0 0 14px rgba(var(--gold-rgb),.12)}
  .swrow{display:flex;align-items:center;gap:10px;cursor:pointer;font-weight:700;font-size:14px}
  .hint{font-size:12px;color:var(--dim);margin-top:6px;line-height:1.7}
  .hint code{display:inline;padding:1px 6px;font-size:11.5px}
  .callout{padding:12px 14px;border-radius:12px;border:1px dashed rgba(255,176,32,.45);background:rgba(255,176,32,.06);font-size:13px;line-height:1.85;color:var(--txt)}
  .callout.ok{border-color:rgba(70,224,143,.4);background:rgba(70,224,143,.05)}
  .copyline{display:flex;gap:6px;margin-top:8px}
  .copyline code{flex:1;margin:0}
  details summary{cursor:pointer;color:var(--mut);font-size:13px;margin-top:14px}
  .rolegrid{display:flex;flex-wrap:wrap;gap:8px}
  .rolegrid .rolechip{cursor:pointer;transition:.2s}
  .rolegrid .rolechip:hover{border-color:var(--line2)}
  .rolegrid .rolechip.sel{border-color:var(--gold);box-shadow:0 0 14px rgba(var(--gold-rgb),.25)}
  .settings-grid{display:grid;grid-template-columns:1fr 1fr;gap:16px;align-items:start}
  .settings-grid .wide{grid-column:1/-1}

  /* checklist (bulk step 0) */
  .chk{display:flex;align-items:center;gap:10px}
  .chk .box{width:20px;height:20px;border-radius:6px;border:1.5px solid var(--line2);flex:none;display:grid;place-items:center;transition:.2s}
  .item.sel .chk .box{background:linear-gradient(180deg,var(--gold2),var(--gold3));border-color:var(--gold2)}
  .item.sel .chk .box:after{content:"✓";color:var(--on-gold);font-size:13px;font-weight:900}
  .selall{display:flex;justify-content:space-between;align-items:center;margin:10px 2px 0;font-size:13px;color:var(--mut)}
  .selall button{background:none;border:0;color:var(--gold);font-family:inherit;font-weight:700;cursor:pointer}

  /* login variants */
  .dbtn{background:linear-gradient(180deg,#6d78ff,#4752c4)!important;border-color:rgba(190,195,255,.45)!important;box-shadow:0 8px 24px rgba(88,101,242,.35)!important;font-size:15px!important;padding:13px 16px!important}
  .dbtn:hover{box-shadow:0 10px 30px rgba(88,101,242,.55)!important}
  .needrole{margin-top:16px;display:flex;flex-direction:column;align-items:center;gap:8px;font-size:12px;color:var(--mut)}
  .linkbtn{background:none;border:0;color:var(--mut);font-family:inherit;font-size:13px;cursor:pointer;margin-top:18px;text-decoration:underline;text-underline-offset:4px}
  .linkbtn:hover{color:var(--gold)}
  .meav{width:84px;height:84px;margin:0 auto 10px}
  .meav .av{font-size:30px}
  .denied .eye{filter:drop-shadow(0 0 22px rgba(255,40,40,.7)) hue-rotate(-25deg) saturate(1.4)}
  .denied h3{margin:6px 0 4px;color:#ff7a6a}

  @media (max-width:900px){.settings-grid{grid-template-columns:1fr}}
  @media (max-width:560px){
    .uchip{display:none}
    .tab{padding:9px 10px;font-size:13px}
    .row{flex-wrap:wrap}
    .row .acts{width:100%}
    .row .acts .btn{flex:1}
    .seg{grid-template-columns:repeat(2,1fr)}
  }
  .dbtn{text-decoration:none!important}
  #lpTag{letter-spacing:0;font-family:'Cairo',sans-serif;font-size:13px;color:var(--ok);direction:rtl}

  /* ================= THEMES ================= */
  :root,html[data-theme=draco]{
    --fd:'Cinzel Decorative',serif; --fd2:'Cinzel',serif;
    --acc-rgb:238,90,36; --glow-rgb:255,110,30; --bg1-rgb:190,35,12; --bg2-rgb:150,25,10; --bg3-rgb:120,20,10;
    --gold-rgb:232,180,90; --line-rgb:214,162,74; --hi-rgb:255,210,140; --shine-rgb:255,240,200;
    --p1-rgb:20,9,8; --p2-rgb:10,5,4; --p3-rgb:50,30,24;
    --b1:#f36a2e; --b2:#b0250d; --gold3:#b9792a; --on-gold:#2a1406; --sw-off:#2a1a15; --shine:#fff4d2;
    --splash-bg:#030101; --av1:#5a2416; --av2:#160806; --dim2:#857062; --p3s:#2a1712; --hi2:#ffe6b0; --hi3:#ffb27a;
  }
  html[data-theme=falcon]{
    --fd:'Michroma','Cairo',sans-serif; --fd2:'Orbitron','Cairo',sans-serif;
    --bg:#03060d; --panel:rgba(10,18,32,.78); --panel2:rgba(5,9,18,.9);
    --line:rgba(140,185,230,.2); --line2:rgba(140,185,230,.46);
    --txt:#e9f2fc; --mut:#8fa6c2; --dim:#566b86;
    --gold:#9ec7f0; --gold2:#e4f2ff; --ember:#2f86ff; --ember2:#63b3ff; --blood:#0f2a6a;
    --acc-rgb:52,140,255; --glow-rgb:90,175,255; --bg1-rgb:20,70,170; --bg2-rgb:14,50,135; --bg3-rgb:10,38,100;
    --gold-rgb:150,195,235; --line-rgb:140,185,230; --hi-rgb:200,225,255; --shine-rgb:235,245,255;
    --p1-rgb:10,18,32; --p2-rgb:5,9,18; --p3-rgb:26,40,64;
    --b1:#3d8bff; --b2:#1346a8; --gold3:#5f86b3; --on-gold:#04101f; --sw-off:#1a2536; --shine:#f0f8ff;
    --splash-bg:#02040a; --av1:#1a3a66; --av2:#060d18; --dim2:#6d819a; --p3s:#17263d; --hi2:#cfe5ff; --hi3:#8fc3ff;
  }
  html[data-theme=vamp]{
    --fd:'Pirata One','Cairo',serif; --fd2:'Cinzel',serif;
    --bg:#060104; --panel:rgba(24,7,14,.8); --panel2:rgba(11,3,7,.92);
    --line:rgba(200,170,160,.2); --line2:rgba(220,60,90,.5);
    --txt:#f5e8e8; --mut:#ab9096; --dim:#6b5258;
    --gold:#dccdbd; --gold2:#fff1e6; --ember:#d4143a; --ember2:#ff3b5c; --blood:#5a0610;
    --acc-rgb:205,20,55; --glow-rgb:255,35,70; --bg1-rgb:125,0,28; --bg2-rgb:95,0,22; --bg3-rgb:65,0,16;
    --gold-rgb:215,200,185; --line-rgb:200,175,165; --hi-rgb:255,215,205; --shine-rgb:255,240,235;
    --p1-rgb:24,7,14; --p2-rgb:11,3,7; --p3-rgb:54,16,28;
    --b1:#d9193f; --b2:#6a0618; --gold3:#8a7a6e; --on-gold:#1c0308; --sw-off:#28111a; --shine:#fff3ee;
    --splash-bg:#030003; --av1:#4a0a1c; --av2:#12030a; --dim2:#85686e; --p3s:#2a0f18; --hi2:#ffe3d6; --hi3:#ff8a9a;
  }
  html[data-theme=falcon] body{background:
      radial-gradient(ellipse 70% 45% at 50% -8%, rgba(var(--bg1-rgb),.45), transparent 70%),
      radial-gradient(ellipse 50% 35% at 85% 105%, rgba(var(--bg2-rgb),.3), transparent 70%),
      radial-gradient(ellipse 50% 35% at 10% 100%, rgba(var(--bg3-rgb),.25), transparent 70%), var(--bg);background-attachment:fixed}
  html[data-theme=falcon] .gtext,html[data-theme=falcon] #splash .word{font-weight:400}
  html[data-theme=falcon] #splash .word{font-size:46px;letter-spacing:10px}
  html[data-theme=vamp] #splash .word{font-size:62px;letter-spacing:8px;font-weight:400}
  html[data-theme=vamp] .gtext{font-weight:400;letter-spacing:2px}
  html[data-theme=falcon] .tab.act,html[data-theme=falcon] .btn{letter-spacing:.2px}
  .eye .wings{transform-origin:50px 40px;animation:sway 5s ease-in-out infinite}
  .eye .bat{transform-origin:50px 45px;animation:sway 2.4s ease-in-out infinite}
  @keyframes sway{50%{transform:scale(1.025,.965)}}
  .eye .pupil{transform-origin:center;transform-box:fill-box}
  @media(max-width:520px){
    html[data-theme=falcon] #splash .word{font-size:30px;letter-spacing:6px}
    html[data-theme=vamp] #splash .word{font-size:44px;letter-spacing:5px}
  }

  /* ================= ADMIN / THEME PICKER / MISC ================= */
  .thms{display:grid;grid-template-columns:repeat(3,1fr);gap:10px}
  .thm{position:relative;display:flex;flex-direction:column;align-items:center;gap:6px;padding:14px 8px 12px;border-radius:14px;border:1px solid var(--line);background:rgba(0,0,0,.3);color:var(--txt);font-family:inherit;cursor:pointer;transition:.25s}
  .thm:hover{border-color:var(--line2);transform:translateY(-2px)}
  .thm svg{width:54px;height:54px}
  .thm b{font-size:13px;font-weight:800}
  .thm small{font-size:11px;color:var(--mut)}
  .thm.act{border-color:var(--gold);box-shadow:0 0 0 1px var(--gold),0 8px 26px rgba(var(--acc-rgb),.3);background:rgba(var(--acc-rgb),.1)}
  .thm.act:after{content:"✓";position:absolute;top:6px;inset-inline-start:8px;font-size:12px;color:var(--gold2)}
  .thm[data-t=falcon] svg{filter:drop-shadow(0 0 8px rgba(90,175,255,.55))}
  .thm[data-t=draco] svg{filter:drop-shadow(0 0 8px rgba(255,110,30,.55))}
  .thm[data-t=vamp] svg{filter:drop-shadow(0 0 8px rgba(255,35,70,.55))}
  .volrow{display:flex;align-items:center;gap:12px;margin-top:6px}
  .volrow input{flex:1;accent-color:var(--gold)}
  .rolechip.sel{outline:2px solid var(--gold);outline-offset:1px}
  .rolechip .rm{margin-inline-start:6px;border:0;background:rgba(255,255,255,.1);color:var(--txt);width:18px;height:18px;border-radius:50%;cursor:pointer;font-size:12px;line-height:1;padding:0}
  .rolechip .rm:hover{background:var(--bad)}
  #curRole{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
  .admbadge{display:inline-block;font-size:11px;padding:2px 9px;border-radius:99px;background:rgba(var(--acc-rgb),.18);color:var(--gold2);margin-inline-start:8px;vertical-align:middle;font-weight:700}
  .hint.warn{color:var(--warn)}
  .tab.adm.act{box-shadow:0 4px 18px rgba(var(--acc-rgb),.4)}
  .st.yield{color:#7dc0ff}
  @media(max-width:520px){.thms{gap:6px}.thm{padding:10px 4px}.thm svg{width:42px;height:42px}}

  /* ================= ADMIN LOGIN SECURITY UI ================= */
  #lgPending .eye{width:90px;height:90px;margin:0 auto 10px;filter:drop-shadow(0 0 20px rgba(var(--glow-rgb),.55))}
  #lgPending .eye.spin{animation:spin 2.4s linear infinite}
  #loginsRows .row,#devRows .row{align-items:center}
  .pendbadge{display:inline-block;background:rgba(var(--acc-rgb),.18);color:var(--gold2);font-size:11px;padding:2px 8px;border-radius:99px;margin-inline-start:6px}
  .thisdev{color:var(--ok);font-size:11px;margin-inline-start:6px}

  /* custom clan name override (may be Arabic, not split into letters) */
  #splash .word.clanword{direction:rtl;letter-spacing:1px;font-family:var(--fd2),'Cairo',sans-serif;font-size:38px}
  @media(max-width:520px){ #splash .word.clanword{font-size:28px} }

  /* ================= TIER BADGES ================= */
  .tier{display:inline-block;font-size:11px;font-weight:700;padding:2px 9px;border-radius:99px;border:1px solid;white-space:nowrap}
  .tier.t0{color:#cd8a4a;border-color:#cd8a4a;background:rgba(205,138,74,.12)}
  .tier.t1{color:#c7cdd6;border-color:#c7cdd6;background:rgba(199,205,214,.12)}
  .tier.t2{color:#ffd76b;border-color:#ffd76b;background:rgba(255,215,107,.14)}
  .tier.t3{color:var(--gold2);border-color:var(--gold);background:rgba(var(--gold-rgb),.16);box-shadow:0 0 10px rgba(var(--gold-rgb),.25)}
  .tier.t4{color:#fff;border-color:rgba(var(--acc-rgb),.9);background:rgba(var(--acc-rgb),.22);box-shadow:0 0 14px rgba(var(--acc-rgb),.55);animation:tierglow 2s ease-in-out infinite}
  @keyframes tierglow{50%{box-shadow:0 0 22px rgba(var(--acc-rgb),.85)}}

  /* ================= LEADERBOARD ================= */
  .lbrow{display:flex;align-items:center;gap:12px;padding:10px 6px;border-bottom:1px solid var(--line)}
  .lbrow:last-child{border-bottom:0}
  .lbrank{width:28px;text-align:center;font-family:var(--fd2),'Cairo',sans-serif;font-weight:800;color:var(--mut);flex:none}
  .lbrow:nth-child(1) .lbrank{color:#ffd76b;font-size:18px}
  .lbrow:nth-child(2) .lbrank{color:#dfe4ea;font-size:16px}
  .lbrow:nth-child(3) .lbrank{color:#cd8a4a;font-size:16px}
  .lbinfo{flex:1;min-width:0}
  .lbinfo b{display:block;font-size:14px}
  .lbhrs{font-family:var(--fd2),'Cairo',sans-serif;color:var(--gold2);font-weight:800;flex:none;font-size:13px}

  /* ================= ACHIEVEMENTS: HEATMAP + BADGES ================= */
  .achvw{margin-top:12px}
  .heat{display:flex;gap:2px;flex-wrap:wrap;margin-bottom:8px}
  .heat i{width:7px;height:15px;border-radius:2px;background:rgba(255,255,255,.055);flex:none}
  .heat i.hl1{background:rgba(var(--acc-rgb),.28)}
  .heat i.hl2{background:rgba(var(--acc-rgb),.5)}
  .heat i.hl3{background:rgba(var(--acc-rgb),.75)}
  .heat i.hl4{background:var(--gold2);box-shadow:0 0 6px rgba(var(--gold-rgb),.7)}
  .badges{display:flex;gap:6px;flex-wrap:wrap}
  .badge{width:26px;height:26px;border-radius:50%;display:grid;place-items:center;font-size:13px;line-height:1;
    background:rgba(0,0,0,.35);border:1px solid var(--line);color:var(--dim);filter:grayscale(1) brightness(.7);opacity:.4;transition:.25s;cursor:default}
  .badge.on{filter:none;opacity:1;border-color:var(--gold);background:rgba(var(--gold-rgb),.16);box-shadow:0 0 10px rgba(var(--gold-rgb),.35)}
  .badge.on:hover{transform:scale(1.15)}

  /* ================= ACHIEVEMENT TOASTS ================= */
  .toastwrap{position:fixed;top:18px;inset-inline-end:18px;z-index:60;display:flex;flex-direction:column;gap:10px;pointer-events:none;max-width:280px}
  .achv{background:linear-gradient(160deg,var(--panel),var(--panel2));border:1px solid var(--gold);border-radius:14px;padding:12px 18px;
    box-shadow:0 14px 40px rgba(0,0,0,.6),0 0 24px rgba(var(--gold-rgb),.35);opacity:0;transform:translateY(-12px) scale(.95);
    transition:opacity .4s cubic-bezier(.2,.9,.2,1),transform .4s cubic-bezier(.2,.9,.2,1)}
  .achv.in{opacity:1;transform:none}
  .achv b{display:block;color:var(--gold2);font-weight:900;font-size:13px}
  .achv span{display:block;color:var(--mut);font-size:12px;margin-top:2px}

  /* ================= ANNOUNCEMENT BANNER ================= */
  #announce{display:flex;align-items:center;gap:10px;padding:10px 16px;margin-bottom:12px;border-radius:12px;border:1px solid var(--line2);background:rgba(var(--gold-rgb),.1);color:var(--gold2);font-size:13px;font-weight:700}
  #announce.bad{border-color:var(--bad);background:rgba(255,64,64,.1);color:#ffb0b0}
  #announce.ok{border-color:var(--ok);background:rgba(70,224,143,.1);color:#9df0c4}
  #announce.warn{border-color:var(--warn);background:rgba(255,176,32,.12);color:#ffdd9e}
  #announce span{flex:1}
  #announce button{background:none;border:0;color:inherit;font-size:16px;cursor:pointer;opacity:.7;flex:none;padding:0 4px}
  #announce button:hover{opacity:1}
</style>
</head>
<body>
<canvas id="embers"></canvas>
<div id="flash"></div>
<svg width="0" height="0" style="position:absolute" aria-hidden="true">
  <defs>
    <radialGradient id="iris" cx="50%" cy="50%" r="55%">
      <stop offset="0%" stop-color="#fff2b0"/><stop offset="35%" stop-color="#ffc341"/>
      <stop offset="75%" stop-color="#e2541d"/><stop offset="100%" stop-color="#5a0d06"/>
    </radialGradient>
    <linearGradient id="rim" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#ffe6a8"/><stop offset="100%" stop-color="#8a4a14"/>
    </linearGradient>
    <symbol id="dragonEye" viewBox="0 0 100 100">
      <g class="spikes"><path d="M50 4 L57 16 L70 9 L71 23 L85 21 L80 34 L94 38 L84 48 L94 58 L80 63 L85 77 L71 75 L70 89 L57 83 L50 96 L43 83 L30 89 L29 75 L15 77 L20 63 L6 58 L16 48 L6 38 L20 34 L15 21 L29 23 L30 9 L43 16 Z" fill="#1a0806" stroke="url(#rim)" stroke-width="2"/></g>
      <path d="M14 50 Q50 14 86 50 Q50 86 14 50 Z" fill="url(#iris)" stroke="#2a0a04" stroke-width="2.5"/>
      <g class="pupil"><path d="M50 26 Q58 50 50 74 Q42 50 50 26 Z" fill="#120302"/></g>
      <ellipse cx="40" cy="40" rx="5" ry="3" fill="#fff" opacity=".55"/>
    </symbol>
    <symbol id="i-vol" viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M11 5 6 9H2v6h4l5 4V5zM15.5 8.5a5 5 0 0 1 0 7M19 5a10 10 0 0 1 0 14"/></symbol>
    <symbol id="i-mute" viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M11 5 6 9H2v6h4l5 4V5zM22 9l-6 6M16 9l6 6"/></symbol>
    <symbol id="i-out" viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/></symbol>
    <symbol id="i-spk" viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M11 5 6 9H2v6h4l5 4V5zM15.5 8.5a5 5 0 0 1 0 7"/></symbol>
    <symbol id="i-trash" viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6"/></symbol>
    <symbol id="i-play" viewBox="0 0 24 24"><path fill="currentColor" d="M7 4v16l13-8z"/></symbol>
    <symbol id="i-stop" viewBox="0 0 24 24"><rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor"/></symbol>
    <symbol id="i-pick" viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3zM19 10v2a7 7 0 0 1-14 0v-2M12 19v3"/></symbol>
    <symbol id="i-x" viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" d="M6 6l12 12M18 6 6 18"/></symbol>
    <symbol id="i-plus" viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" d="M12 5v14M5 12h14"/></symbol>
    <linearGradient id="fMetal" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#f4faff"/><stop offset=".5" stop-color="#8fbfff"/><stop offset="1" stop-color="#25579f"/></linearGradient>
    <radialGradient id="fEye" cx="50%" cy="50%" r="60%"><stop offset="0" stop-color="#fff3b0"/><stop offset=".5" stop-color="#ffb800"/><stop offset="1" stop-color="#a85a00"/></radialGradient>
    <linearGradient id="vWing" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#8a0c24"/><stop offset="1" stop-color="#25030a"/></linearGradient>
    <linearGradient id="vBone" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff3ee"/><stop offset="1" stop-color="#9b8678"/></linearGradient>
    <radialGradient id="vRed" cx="50%" cy="40%" r="60%"><stop offset="0" stop-color="#ff8fa0"/><stop offset=".5" stop-color="#e0123a"/><stop offset="1" stop-color="#4a0010"/></radialGradient>
    <symbol id="i-shield" viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M12 2 4 5v6c0 5 3.5 9 8 11 4.5-2 8-6 8-11V5l-8-3zM9 12l2 2 4-4"/></symbol>
    <symbol id="i-list" viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/></symbol>
    <symbol id="i-users" viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM23 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/></symbol>
    <symbol id="i-gear" viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z"/><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></symbol>
    <symbol id="i-clock" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2"/><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M12 7v5l3 2"/></symbol>
  </defs>
</svg>

<div id="splash">
  <div class="in">
    <svg class="eye" style="margin:auto" viewBox="0 0 100 100"></svg>
    <div class="word" id="spWord"></div>
    <div class="line"></div>
  </div>
</div>

<!-- ================= LOGIN ================= -->
<div id="login" class="hide">
  <div class="panel"><span class="crn a"></span><span class="crn b"></span>
    <!-- main gate -->
    <div id="lgMain">
      <svg class="eye" viewBox="0 0 100 100"></svg>
      <div class="gtext" data-brand>FALCON</div>
      <div class="tag" data-tag>LEGENDARY HUNTER</div>
      <div id="lgDiscord" class="hide">
        <a id="dBtn" href="/auth/discord" class="btn w100 dbtn">دخول بحساب ديسكورد</a>
        <div class="needrole"><span>الدخول للي عندهم رتبة</span><span id="lgRole"></span></div>
        <button class="linkbtn hide" id="toAdmin">دخول الأدمن</button>
      </div>
      <div id="lgAdmin">
        <div class="ptitle"><i></i>دخول الأدمن</div>
        <input id="pw" type="password" placeholder="كلمة سر الأدمن" autocomplete="current-password" maxlength="200">
        <button id="loginBtn" class="btn w100 mt">دخول</button>
        <button class="linkbtn hide" id="toDiscord">رجوع لدخول ديسكورد</button>
      </div>
    </div>
    <!-- member password step -->
    <div id="lgPass" class="hide">
      <div class="ring meav"><div class="av" id="lpAv"></div></div>
      <div style="font-size:18px;font-weight:800" id="lpName"></div>
      <div class="tag" id="lpTag" style="margin:4px 0 18px"></div>
      <div class="ptitle" id="lpTitle"><i></i></div>
      <input id="lpPw" type="password" placeholder="كلمة السر" maxlength="200">
      <input id="lpPw2" type="password" placeholder="اكتبها مرة ثانية" class="mt hide" maxlength="200">
      <div class="hint" id="lpHint"></div>
      <button id="lpBtn" class="btn w100 mt">دخول</button>
    </div>
    <!-- denied -->
    <div id="lgDenied" class="hide denied">
      <svg class="eye" viewBox="0 0 100 100"></svg>
      <h3>ممنوع الدخول</h3>
      <div class="note" id="dnText"></div>
      <div class="needrole"><span id="dnRole"></span></div>
      <a href="/" class="btn ghost w100 mt" style="text-decoration:none">رجوع</a>
    </div>
    <!-- waiting for a trusted admin device to approve this login -->
    <div id="lgPending" class="hide">
      <svg class="eye spin" viewBox="0 0 100 100"></svg>
      <h3>بانتظار الموافقة</h3>
      <div class="note">هذا جهاز جديد ما سجل منه أدمن قبل كذا. لازم أدمن داخل من جهاز موثوق يوافق على هذا الدخول من تبويب الأدمن. الصفحة بتدخل لحالها أول ما توافق.</div>
      <button class="linkbtn mt" id="pendCancel">إلغاء</button>
    </div>
  </div>
</div>

<!-- ================= APP ================= -->
<div id="app" class="hide">
  <header class="top">
    <div class="brand">
      <svg class="eye" viewBox="0 0 100 100"></svg>
      <div><h1 class="gtext" data-brand>FALCON</h1><div class="tag">AFK COMMAND</div></div>
    </div>
    <div class="stats">
      <div class="stat"><b id="sAcc">0</b><span>الحسابات</span></div>
      <div class="stat live"><b id="sLive">0</b><span>في الرومات</span></div>
      <div class="stat"><b id="sRun">0</b><span>شغالة</span></div>
      <div class="stat"><b id="sDay">0</b><span>ساعات اليوم</span></div>
    </div>
    <div class="tools">
      <div class="uchip"><div class="av" id="uAv"></div><div><b id="uName"></b><small id="uKind"></small></div></div>
      <button id="sndBtn" class="btn ghost icon" title="الصوت"><svg><use href="#i-vol"/></svg></button>
      <button id="logout" class="btn ghost icon" title="خروج"><svg><use href="#i-out"/></svg></button>
    </div>
  </header>

  <div id="announce" class="hide"></div>

  <nav class="tabs" id="tabs">
    <button class="tab act" data-v="acc"><svg><use href="#i-pick"/></svg>الحسابات</button>
    <button class="tab" data-v="lead"><svg><use href="#i-users"/></svg>الصدارة</button>
    <button class="tab" data-v="log"><svg><use href="#i-list"/></svg>السجل</button>
    <button class="tab" data-v="set"><svg><use href="#i-gear"/></svg>الإعدادات</button>
    <button class="tab adm" data-v="adm"><svg><use href="#i-shield"/></svg>الأدمن</button>
  </nav>

  <!-- ===== accounts view ===== -->
  <div class="view" id="v-acc">
    <div class="layout">
      <aside>
        <div class="panel"><span class="crn a"></span><span class="crn b"></span>
          <div class="ptitle"><i></i>إضافة حسابات<small id="limitTxt"></small></div>
          <textarea id="tk" placeholder="حط توكن، أو أكثر من توكن كل واحد في سطر" maxlength="6000"></textarea>
          <button id="addBtn" class="btn w100 mt"><svg><use href="#i-plus"/></svg>إضافة</button>
        </div>
        <div class="panel"><span class="crn a"></span><span class="crn b"></span>
          <div class="ptitle"><i></i>أوامر جماعية</div>
          <button id="bulkBtn" class="btn gold w100"><svg><use href="#i-users"/></svg>الكل لروم واحد</button>
          <button id="stopAll" class="btn danger w100 mt"><svg><use href="#i-stop"/></svg>إيقاف الكل</button>
        </div>
      </aside>
      <section>
        <div class="sechead">الحسابات</div>
        <div id="list"></div>
      </section>
    </div>
  </div>

  <!-- ===== leaderboard view ===== -->
  <div class="view hide" id="v-lead">
    <div class="panel"><span class="crn a"></span><span class="crn b"></span>
      <div class="ptitle"><i></i>صدارة الكلان<small>حسب إجمالي ساعات التشغيل</small></div>
      <div id="lbRows"></div>
    </div>
  </div>

  <!-- ===== log view ===== -->
  <div class="view hide" id="v-log">
    <div class="panel"><span class="crn a"></span><span class="crn b"></span>
      <div class="ptitle"><i></i>سجل الأحداث<small>آخر 200 حدث</small></div>
      <div class="rows" id="logRows"></div>
    </div>
  </div>

  <!-- ===== settings view (everyone) ===== -->
  <div class="view hide" id="v-set">
    <div class="settings-grid">
      <div class="panel wide"><span class="crn a"></span><span class="crn b"></span>
        <div class="ptitle"><i></i>المظهر والصوت</div>
        <div class="thms" id="thmLocal">
          <button class="thm" data-t="falcon"><svg data-logo-t="falcon"></svg><b>FALCON</b><small>الصقر الأسطوري</small></button>
          <button class="thm" data-t="draco"><svg data-logo-t="draco"></svg><b>DRACO</b><small>عين التنين</small></button>
          <button class="thm" data-t="vamp"><svg data-logo-t="vamp"></svg><b>VAMPIRES</b><small>ليل الدم</small></button>
        </div>
        <div class="hint">الثيم يغيّر الشكل والشعار والأصوات. اختيارك يتحفظ في هذا المتصفح بس.</div>
        <div class="volrow"><svg style="width:20px;height:20px;color:var(--mut)"><use href="#i-vol"/></svg><input type="range" id="volR" min="0" max="100" step="1" aria-label="مستوى الصوت"><b id="volV" style="min-width:42px;text-align:end"></b></div>
      </div>
      <div class="panel"><span class="crn a"></span><span class="crn b"></span>
        <div class="ptitle"><i></i>تنبيهات ديسكورد</div>
        <div class="note" id="whNote">حط رابط Webhook من روم في سيرفرك، ويوصلك تنبيه لما حساب يدخل أو ينطرد أو يخرب توكنه.</div>
        <input type="url" id="whUrl" class="mt" placeholder="https://discord.com/api/webhooks/..." maxlength="300">
        <div style="display:flex;gap:8px" class="mt">
          <button class="btn" id="whSave" style="flex:1">حفظ</button>
          <button class="btn ghost" id="whTest">تجربة</button>
        </div>
        <div class="hint">طريقة الحصول عليه: إعدادات الروم ← Integrations ← Webhooks ← New Webhook ← Copy Webhook URL</div>
      </div>

      <div class="panel" id="secPanel"><span class="crn a"></span><span class="crn b"></span>
        <div class="ptitle"><i></i>الأمان</div>
        <div id="chPass" class="hide">
          <input type="password" id="cpOld" placeholder="كلمة السر الحالية" maxlength="200">
          <input type="password" id="cpNew" class="mt" placeholder="كلمة السر الجديدة (8 خانات أو أكثر)" maxlength="200">
          <button class="btn w100 mt" id="cpBtn">تغيير كلمة السر</button>
        </div>
        <button class="btn ghost w100 mt" id="logoutAll">تسجيل خروج من كل الأجهزة</button>
      </div>
    </div>
  </div>

  <!-- ===== admin view ===== -->
  <div class="view hide" id="v-adm">
    <div class="settings-grid">
      <div class="panel wide" id="gatePanel"><span class="crn a"></span><span class="crn b"></span>
        <div class="ptitle"><i></i>بوابة الرتب</div>
        <div id="oauthState"></div>
        <div class="field">
          <label class="lb">الرتب المسموح لها بدخول الموقع (أي رتبة منها تكفي)</label>
          <div id="curRole"></div>
        </div>
        <div class="field">
          <label class="lb">إضافة رتبة: اختر حساب من حساباتك داخل سيرفر الكلان</label>
          <div class="two"><select id="gAcc"></select><select id="gGuild" disabled><option>السيرفر</option></select></div>
        </div>
        <div class="field hide" id="gRolesWrap">
          <label class="lb">اضغط على الرتبة لإضافتها أو إزالتها</label>
          <div class="rolegrid" id="gRoles"></div>
        </div>
        <details>
          <summary>إضافة يدوية بالأرقام (ID)</summary>
          <div class="two mt"><input type="text" id="gGid" placeholder="Server ID" inputmode="numeric"><input type="text" id="gRid" placeholder="Role ID" inputmode="numeric"></div>
          <button class="btn ghost mt" id="gManual">إضافة</button>
        </details>
        <div style="display:flex;gap:8px" class="mt">
          <button class="btn danger" id="gClear">مسح كل الرتب (قفل دخول الأعضاء)</button>
        </div>
        <div class="field">
          <label class="lb">أقصى عدد حسابات لكل عضو</label>
          <div style="display:flex;gap:8px"><input type="number" id="maxPer" min="0" max="50" style="max-width:120px"><button class="btn ghost" id="maxSave">حفظ</button></div>
        </div>
      </div>
      <div class="panel wide"><span class="crn a"></span><span class="crn b"></span>
        <div class="ptitle"><i></i>أعضاء الكلان<small id="memCount"></small></div>
        <div class="rows" id="memRows"></div>
      </div>
      <div class="panel wide"><span class="crn a"></span><span class="crn b"></span>
        <div class="ptitle"><i></i>المحظورين<small id="banCount"></small></div>
        <div class="two"><input type="text" id="banId" placeholder="Discord ID للشخص" inputmode="numeric"><input type="text" id="banReason" placeholder="السبب (اختياري)" maxlength="200"></div>
        <button class="btn danger mt" id="banAdd">حظر</button>
        <div class="rows mt" id="banRows"></div>
      </div>
      <div class="panel wide" id="loginsPanel"><span class="crn a"></span><span class="crn b"></span>
        <div class="ptitle"><i></i>طلبات دخول أدمن قيد الموافقة<small id="loginsCount"></small></div>
        <div class="note">واجهة دخول الأدمن مخفية عن الأعضاء، وأي جهاز ما سجل منه أدمن قبل كذا لازم يوافق عليه جهاز موثوق من هنا قبل ما يدخل.</div>
        <div class="rows mt" id="loginsRows"></div>
      </div>
      <div class="panel wide" id="devicesPanel"><span class="crn a"></span><span class="crn b"></span>
        <div class="ptitle"><i></i>أجهزة الأدمن الموثوقة<small id="devCount"></small></div>
        <div class="rows mt" id="devRows"></div>
      </div>
      <div class="panel"><span class="crn a"></span><span class="crn b"></span>
        <div class="ptitle"><i></i>كلمة سر الأدمن</div>
        <div id="weakWarn"></div>
        <input type="password" id="apOld" placeholder="كلمة السر الحالية" maxlength="200" autocomplete="current-password">
        <input type="password" id="apNew" class="mt" placeholder="كلمة السر الجديدة (12 خانة أو أكثر)" maxlength="200" autocomplete="new-password">
        <input type="password" id="apNew2" class="mt" placeholder="أعد كتابة الجديدة" maxlength="200" autocomplete="new-password">
        <button class="btn w100 mt" id="apBtn">تغيير كلمة سر الأدمن</button>
        <div class="hint">تنحفظ في الموقع نفسه (مشفرة)، وما تحتاج تدخل Railway. بعد ما تغيرها ينطرد أي جهاز ثاني دخل كأدمن. تحتاج Volume على المسار /data عشان ما تضيع.</div>
        <div class="hint">لو نسيتها: في Railway حط متغير <b>ADMIN_RESET</b> = 1 وسوي Redeploy، ترجع كلمة <b>SITE_PASSWORD</b>، وبعدها احذف المتغير.</div>
      </div>
      <div class="panel"><span class="crn a"></span><span class="crn b"></span>
        <div class="ptitle"><i></i>هوية الكلان</div>
        <div class="note">اسم وشعار خاصين فيك يظهرون بدل اسم الثيم الافتراضي في كل الموقع (اختياري، تقدر تسيبه فاضي ويرجع اسم الثيم).</div>
        <input type="text" id="clanName" placeholder="اسم الكلان (مثلاً: Draco Clan)" maxlength="40">
        <input type="text" id="clanMotto" class="mt" placeholder="الشعار/الموتو (مثلاً: AFK COMMAND)" maxlength="80">
        <button class="btn w100 mt" id="clanSave">حفظ الهوية</button>
      </div>
      <div class="panel wide"><span class="crn a"></span><span class="crn b"></span>
        <div class="ptitle"><i></i>الإعلان العام</div>
        <div class="note">رسالة تظهر لكل الأعضاء والأدمن أعلى الصفحة لحد ما تلغيها.</div>
        <textarea id="annText" maxlength="300" placeholder="مثلاً: صيانة الموقع الساعة 2 الليلة"></textarea>
        <div class="seg mt" id="annColor">
          <button data-c="gold" class="act"><i style="background:var(--gold)"></i>تنبيه</button>
          <button data-c="ok"><i style="background:var(--ok)"></i>جيد</button>
          <button data-c="warn"><i style="background:var(--warn)"></i>تحذير</button>
          <button data-c="bad"><i style="background:var(--bad)"></i>خطر</button>
        </div>
        <div style="display:flex;gap:8px" class="mt">
          <button class="btn gold" id="annPost" style="flex:1">نشر الإعلان</button>
          <button class="btn danger" id="annClear">إلغاء الإعلان</button>
        </div>
      </div>
      <div class="panel"><span class="crn a"></span><span class="crn b"></span>
        <div class="ptitle"><i></i>الثيم الافتراضي للموقع</div>
        <div class="note">هذا الثيم اللي يشوفه أي واحد ما اختار ثيم لنفسه.</div>
        <div class="thms mt" id="thmDef">
          <button class="thm" data-t="falcon"><svg data-logo-t="falcon"></svg><b>FALCON</b><small>الصقر</small></button>
          <button class="thm" data-t="draco"><svg data-logo-t="draco"></svg><b>DRACO</b><small>التنين</small></button>
          <button class="thm" data-t="vamp"><svg data-logo-t="vamp"></svg><b>VAMPIRES</b><small>فامبيرز</small></button>
        </div>
      </div>
      <div class="panel adm"><span class="crn a"></span><span class="crn b"></span>
        <div class="ptitle"><i></i>نسخة احتياطية</div>
        <div class="note">انسخ هذا النص وحطه في متغير <b>BACKUP</b> في Railway. لو انمسحت البيانات يرجع كل شي: الحسابات والأعضاء والإعدادات. فيه التوكنات، فلا تعطيه لأحد.</div>
        <div style="display:flex;gap:8px" class="mt">
          <button id="expBtn" class="btn ghost" style="flex:1">إظهار النص</button>
          <button id="cpyBtn" class="btn ghost hide">نسخ</button>
        </div>
    </div>
  </div>
  <footer>⟡ <span data-brand>FALCON</span> ⟡</footer>
</div>

<!-- ================= ROOM PICKER (single + bulk) ================= -->
<div class="modal" id="modal">
  <div class="bd"></div>
  <div class="panel"><span class="crn a"></span><span class="crn b"></span>
    <div class="mhead">
      <div class="ring" id="mRing"><div class="av" id="mAv"></div></div>
      <div><b id="mName"></b><small id="mSub">اختر السيرفر ثم الروم</small></div>
      <button class="btn ghost icon x" id="mClose"><svg><use href="#i-x"/></svg></button>
    </div>
    <div class="steps">
      <div class="step hide" id="st0"><em>1</em><span id="st0t">الحسابات</span></div>
      <div class="step act" id="st1"><em id="st1n">1</em><span id="st1t">السيرفر</span></div>
      <div class="step dis" id="st2"><em id="st2n">2</em><span id="st2t">الروم</span></div>
    </div>
    <input type="search" id="mSearch" placeholder="ابحث..." maxlength="60">
    <div class="selall hide" id="selAll"><span id="selCount"></span><button id="selToggle">تحديد الكل</button></div>
    <div class="mbody"><div class="grid" id="mGrid"></div></div>
    <div class="mfoot">
      <button class="btn" id="mJoin" disabled><svg><use href="#i-play"/></svg><span id="mJoinT">ادخل الروم</span></button>
      <button class="btn ghost" id="mCancel">إلغاء</button>
    </div>
  </div>
</div>

<!-- ================= ACCOUNT SETTINGS ================= -->
<div class="modal" id="amodal">
  <div class="bd"></div>
  <div class="panel"><span class="crn a"></span><span class="crn b"></span>
    <div class="mhead">
      <div class="ring"><div class="av" id="aAv"></div></div>
      <div><b id="aName"></b><small>إعدادات الحساب</small></div>
      <button class="btn ghost icon x" id="aClose"><svg><use href="#i-x"/></svg></button>
    </div>
    <div class="mbody">
      <div class="ptitle"><i></i>لما تدخل روم بنفسك</div>
      <label class="swrow"><span class="switch"><input type="checkbox" id="aYield"><i></i></span>البوت يوقف لما تدخل أي روم، ويرجع لرومه أول ما تطلع</label>
      <div class="hint">البوت يعرف إنك دخلت من جهازك لأن حسابك يدخل الروم من جلسة ثانية. ما يزاحمك ولا يسحبك.</div>

      <div class="ptitle" style="margin-top:22px"><i></i>الرجوع التلقائي</div>
      <label class="swrow"><span class="switch"><input type="checkbox" id="aAuto"><i></i></span>يرجع للروم إذا انطرد أو انسحب</label>
      <div class="field" id="aDelayWrap">
        <label class="lb">يرجع بعد</label>
        <div class="two"><input type="number" id="aDv" min="1" max="99999"><select id="aDu"><option value="s">ثواني</option><option value="m">دقائق</option><option value="h">ساعات</option><option value="d">أيام</option></select></div>
        <div class="chips" id="aPresets">
          <button class="chip" data-v="1" data-u="s">ثانية</button>
          <button class="chip" data-v="5" data-u="s">5 ثواني</button>
          <button class="chip" data-v="1" data-u="m">دقيقة</button>
          <button class="chip" data-v="10" data-u="m">10 دقائق</button>
          <button class="chip" data-v="1" data-u="h">ساعة</button>
          <button class="chip" data-v="1" data-u="d">يوم</button>
          <button class="chip" data-v="7" data-u="d">أسبوع</button>
          <button class="chip" data-v="30" data-u="d">شهر</button>
        </div>
        <div class="hint">أقل شي ثانية وأكثر شي 62 يوم. إذا كانت المدة أكثر من دقيقتين يفصل الحساب أثناء الانتظار، عشان يوفر من رصيد الاستضافة.</div>
      </div>

      <div class="ptitle" style="margin-top:22px"><i></i>الحالة</div>
      <div class="seg" id="aPres">
        <button data-p="online"><i style="background:var(--ok)"></i>أونلاين</button>
        <button data-p="idle"><i style="background:var(--warn)"></i>خامل</button>
        <button data-p="dnd"><i style="background:var(--bad)"></i>مشغول</button>
        <button data-p="invisible"><i style="background:#7d7d7d"></i>مخفي</button>
      </div>
      <div class="field">
        <label class="lb">الحالة المخصصة (Custom Status)</label>
        <div class="emo"><input type="text" id="aEmoji" placeholder="🦅" maxlength="8"><input type="text" id="aText" placeholder="مثلاً: FALCON 🦅" maxlength="128"></div>
      </div>

      <div class="ptitle" style="margin-top:22px"><i></i>الجدولة</div>
      <label class="swrow"><span class="switch"><input type="checkbox" id="aSch"><i></i></span>يدخل ويطلع من نفسه بأوقات محددة</label>
      <div class="two field" id="aSchWrap">
        <div><label class="lb">يدخل الساعة</label><input type="time" id="aStart"></div>
        <div><label class="lb">يطلع الساعة</label><input type="time" id="aEnd"></div>
      </div>
      <div class="hint" id="aTz"></div>
    </div>
    <div class="mfoot">
      <button class="btn" id="aSave">حفظ</button>
      <button class="btn ghost" id="aCancel">إلغاء</button>
    </div>
  </div>
</div>

<div id="toasts"></div>

<script>
/* ================= THEMES (logo / name / particles / sound) ================= */
const WING = 'M47 30 L30 22 L12 14 L2 14 L9 22 L1 27 L10 32 L3 40 L14 42 L10 51 L22 50 L21 59 L33 55 L38 66 L47 56Z';
const WING_L = 'M44 32 L14 20 M44 38 L8 34 M44 44 L12 46 M44 50 L24 54';
const BATW = 'M56 38 Q72 14 98 20 Q90 28 93 38 Q84 34 80 46 Q74 40 68 54 Q62 46 56 52Z';
const BATW_L = 'M56 40 L97 21 M56 42 L92 38 M56 44 L80 47 M56 46 L68 54';
const LOGOS = {
  falcon:
    '<g class="wings">' +
      '<path d="' + WING + '" fill="url(#fMetal)" stroke="#0a1a33" stroke-width="1.2"/><path d="' + WING_L + '" stroke="#0a1a33" stroke-width=".9" opacity=".55" fill="none"/>' +
      '<g transform="translate(100 0) scale(-1 1)"><path d="' + WING + '" fill="url(#fMetal)" stroke="#0a1a33" stroke-width="1.2"/><path d="' + WING_L + '" stroke="#0a1a33" stroke-width=".9" opacity=".55" fill="none"/></g>' +
    '</g>' +
    '<path d="M43 62 L50 92 L57 62 L53 67 L50 80 L47 67Z" fill="url(#fMetal)" stroke="#0a1a33" stroke-width="1"/>' +
    '<path d="M50 12 C43 12 38 20 39 29 C40 37 45 41 47 48 L50 72 L53 48 C55 41 60 37 61 29 C62 20 57 12 50 12Z" fill="url(#fMetal)" stroke="#0a1a33" stroke-width="1.2"/>' +
    '<path d="M39 23 L50 26 L61 23" stroke="#0a1a33" fill="none" stroke-width="1.6" stroke-linecap="round"/>' +
    '<path d="M41 27 Q45 22.5 49 27.5 Q45 30 41 27Z" fill="url(#fEye)" stroke="#0a1a33" stroke-width=".8"/>' +
    '<path d="M59 27 Q55 22.5 51 27.5 Q55 30 59 27Z" fill="url(#fEye)" stroke="#0a1a33" stroke-width=".8"/>' +
    '<g class="pupil"><circle cx="45.4" cy="27" r="1.5" fill="#120400"/><circle cx="54.6" cy="27" r="1.5" fill="#120400"/></g>' +
    '<path d="M42 30 Q43 38 47 42 M58 30 Q57 38 53 42" stroke="#0a1a33" stroke-width="2" fill="none" stroke-linecap="round"/>' +
    '<path d="M47 32 Q50 31 53 32 Q53 39 50 46 Q47 39 47 32Z" fill="#ffc83a" stroke="#0a1a33" stroke-width=".8"/>',
  draco:
    '<g class="spikes"><path d="M50 4 L57 16 L70 9 L71 23 L85 21 L80 34 L94 38 L84 48 L94 58 L80 63 L85 77 L71 75 L70 89 L57 83 L50 96 L43 83 L30 89 L29 75 L15 77 L20 63 L6 58 L16 48 L6 38 L20 34 L15 21 L29 23 L30 9 L43 16 Z" fill="#1a0806" stroke="url(#rim)" stroke-width="2"/></g>' +
    '<path d="M14 50 Q50 14 86 50 Q50 86 14 50 Z" fill="url(#iris)" stroke="#2a0a04" stroke-width="2.5"/>' +
    '<g class="pupil"><path d="M50 26 Q58 50 50 74 Q42 50 50 26 Z" fill="#120302"/></g>' +
    '<ellipse cx="40" cy="40" rx="5" ry="3" fill="#fff" opacity=".55"/>',
  vamp:
    '<g class="bat">' +
      '<path d="' + BATW + '" fill="url(#vWing)" stroke="#ff2f55" stroke-width="1" stroke-linejoin="round"/><path d="' + BATW_L + '" stroke="#1a0207" stroke-width="1" fill="none" opacity=".8"/>' +
      '<g transform="translate(100 0) scale(-1 1)"><path d="' + BATW + '" fill="url(#vWing)" stroke="#ff2f55" stroke-width="1" stroke-linejoin="round"/><path d="' + BATW_L + '" stroke="#1a0207" stroke-width="1" fill="none" opacity=".8"/></g>' +
    '</g>' +
    '<path d="M43 37 L40 18 L48 31Z M57 37 L60 18 L52 31Z" fill="#1b0509" stroke="url(#vBone)" stroke-width="1" stroke-linejoin="round"/>' +
    '<path d="M44 52 Q50 74 56 52Z" fill="#1b0509" stroke="url(#vBone)" stroke-width="1"/>' +
    '<ellipse cx="50" cy="44" rx="8.5" ry="10.5" fill="#1b0509" stroke="url(#vBone)" stroke-width="1.2"/>' +
    '<g class="pupil"><circle cx="46.3" cy="41.5" r="2.1" fill="#ff2f55"/><circle cx="53.7" cy="41.5" r="2.1" fill="#ff2f55"/></g>' +
    '<path d="M47 50 L48.2 56 L49.6 50Z M50.4 50 L51.8 56 L53 50Z" fill="#fff3ee"/>' +
    '<path d="M48.2 57 Q46.8 61 48.2 63 Q49.6 61 48.2 57Z" fill="url(#vRed)"/>'
};
const INFO = {
  falcon: { name: 'FALCON', ar: 'فالكون', sub: 'الصقر الأسطوري', tag: 'LEGENDARY HUNTER', color: '#03060d', fav: "%3Cpath d='M50 8 L96 38 L66 36 L50 90 L34 36 L4 38Z' fill='%234da3ff'/%3E" },
  draco:  { name: 'DRACO', ar: 'دراكو', sub: 'عين التنين', tag: 'CLAN · AFK COMMAND', color: '#060303', fav: "%3Cpath d='M8 50Q50 8 92 50Q50 92 8 50Z' fill='%23f5b041'/%3E%3Cpath d='M50 22Q58 50 50 78Q42 50 50 22Z' fill='%23100'/%3E" },
  vamp:   { name: 'VAMPIRES', ar: 'فامبيرز', sub: 'ليل الدم', tag: 'NIGHT · BLOOD', color: '#060104', fav: "%3Cpath d='M50 30 L60 8 L58 30 L96 14 L84 44 L70 40 L50 90 L30 40 L16 44 L4 14 L42 30 L40 8Z' fill='%23e0123a'/%3E" },
};
const TIER_NAMES = {
  falcon: ['صقر فرخ', 'صقر صياد', 'صقر محارب', 'صقر أسطوري', 'إله الصقور'],
  draco: ['تنين وليد', 'تنين شاب', 'تنين محارب', 'تنين أسطوري', 'تنين خالد'],
  vamp: ['مصاص دماء مبتدئ', 'مصاص دماء', 'أرستقراطي الدم', 'قديم الدماء', 'أول الدماء'],
};
const TIER_HOURS = [0, 10, 50, 200, 1000];
function tierOf(ms){
  const h = (ms || 0) / 3600000;
  let idx = 0; for (let i = 0; i < TIER_HOURS.length; i++) if (h >= TIER_HOURS[i]) idx = i;
  const names = TIER_NAMES[Theme.cur] || TIER_NAMES.falcon;
  return { idx, name: names[idx], hours: h, next: idx < 4 ? TIER_HOURS[idx + 1] : null };
}
function tierChip(ms, withHours){
  const t = tierOf(ms);
  return '<span class="tier t' + t.idx + '" title="' + Math.floor(t.hours) + ' ساعة">' + esc(t.name) + (withHours ? ' · ' + Math.floor(t.hours) + 'س' : '') + '</span>';
}

/* ================= ACHIEVEMENTS (mirrors backend BADGE_DEFS) ================= */
const BADGE_INFO = {
  first_hour: { n: 'أول ساعة', h: 'ساعة تشغيل كاملة', i: '⏱' },
  day1: { n: 'يوم كامل', h: '24 ساعة تشغيل إجمالي', i: '🌙' },
  streak3: { n: 'ثلاثية', h: '3 أيام متتالية فيها تشغيل', i: '🔥' },
  week1: { n: 'أسبوع بلا توقف', h: '7 أيام متتالية فيها تشغيل', i: '⚡' },
  month1: { n: 'شهر أسطوري', h: '30 يوم متتالي فيها تشغيل', i: '👑' },
  perfect_day: { n: 'يوم مثالي', h: '23 ساعة في يوم واحد', i: '✦' },
  legend: { n: 'أسطورة حية', h: '500 ساعة تشغيل إجمالي', i: '★' },
};
const BADGE_ORDER = ['first_hour', 'day1', 'streak3', 'week1', 'month1', 'perfect_day', 'legend'];
function badgeShelf(unlocked){
  const u = new Set(unlocked || []);
  return '<div class="badges">' + BADGE_ORDER.map((id) => {
    const b = BADGE_INFO[id], on = u.has(id);
    return '<span class="badge' + (on ? ' on' : '') + '" title="' + esc(b.n) + ' — ' + esc(b.h) + '">' + b.i + '</span>';
  }).join('') + '</div>';
}
function heatStrip(daily){
  if (!daily || !daily.length) return '';
  const max = Math.max(3600000, ...daily.map((d) => d.m));
  return '<div class="heat">' + daily.map((d) => {
    const lvl = d.m <= 0 ? 0 : Math.min(4, 1 + Math.floor((d.m / max) * 3));
    const hrs = (d.m / 3600000).toFixed(1);
    return '<i class="hl' + lvl + '" title="' + d.d + ' · ' + hrs + 'س"></i>';
  }).join('') + '</div>';
}
// toast + confetti burst for level-ups / unlocked badges
let _toastWrap = null;
function achvToast(title, sub){
  if (!_toastWrap) { _toastWrap = document.createElement('div'); _toastWrap.className = 'toastwrap'; document.body.appendChild(_toastWrap); }
  const el = document.createElement('div'); el.className = 'achv';
  el.innerHTML = '<b>' + esc(title) + '</b><span>' + esc(sub || '') + '</span>';
  _toastWrap.appendChild(el);
  requestAnimationFrame(() => el.classList.add('in'));
  setTimeout(() => { el.classList.remove('in'); setTimeout(() => el.remove(), 500); }, 4200);
  if (window.emberBurst) window.emberBurst(innerWidth / 2, innerHeight * .25, 110);
  try { SFX.success(); } catch {}
}
const Theme = (function(){
  let cur = 'falcon', local = null, serverDef = 'falcon', clanName = '', clanMotto = '';
  try { const v = localStorage.getItem('fx_theme'); if (INFO[v]) local = v; } catch {}
  const hooks = [];
  function eye(){ return '<svg class="eye" viewBox="0 0 100 100" data-lt="' + cur + '">' + LOGOS[cur] + '</svg>'; }
  function paint(){
    document.querySelectorAll('svg.eye').forEach((s) => {
      if (s.dataset.lt === cur) return;
      s.setAttribute('viewBox', '0 0 100 100'); s.innerHTML = LOGOS[cur]; s.dataset.lt = cur;
    });
    document.querySelectorAll('svg[data-logo-t]').forEach((s) => { if (!s.firstChild) { s.setAttribute('viewBox', '0 0 100 100'); s.innerHTML = LOGOS[s.dataset.logoT]; } });
  }
  function word(){
    const w = document.getElementById('spWord'); if (!w) return;
    w.innerHTML = '';
    if (clanName) {
      // a custom clan name may be Arabic: don't split into letters (breaks Arabic shaping), fade the whole word in instead
      const sp = document.createElement('span'); sp.textContent = clanName; sp.style.animationDelay = '.55s'; w.appendChild(sp);
      w.classList.add('clanword');
      return;
    }
    w.classList.remove('clanword');
    [...INFO[cur].name].forEach((ch, i) => { const sp = document.createElement('span'); sp.textContent = ch; sp.style.animationDelay = (.55 + i * .1) + 's'; w.appendChild(sp); });
  }
  function apply(t, opts){
    if (!INFO[t]) t = 'falcon';
    const changed = t !== cur;
    cur = t; const I = INFO[t];
    document.documentElement.setAttribute('data-theme', t);
    document.title = clanName || I.name;
    document.querySelectorAll('[data-brand]').forEach((e) => { e.textContent = clanName || I.name; });
    document.querySelectorAll('[data-tag]').forEach((e) => { e.textContent = clanMotto || I.tag; });
    const m = document.querySelector('meta[name=theme-color]'); if (m) m.setAttribute('content', I.color);
    const ic = document.querySelector('link[rel=icon]'); if (ic) ic.setAttribute('href', "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'%3E" + I.fav + '%3C/svg%3E');
    paint(); word();
    document.querySelectorAll('.thm').forEach((b) => {
      if (b.dataset.t && b.closest('#thmLocal')) b.classList.toggle('act', b.dataset.t === cur);
      if (b.dataset.t && b.closest('#thmDef')) b.classList.toggle('act', b.dataset.t === serverDef);
    });
    if (changed) hooks.forEach((f) => { try { f(t); } catch {} });
  }
  return {
    get cur(){ return cur; }, get local(){ return local; }, get serverDef(){ return serverDef; },
    eye, paint, apply, info: INFO, onChange(f){ hooks.push(f); },
    init(){ apply(local || 'falcon'); },
    setServerDefault(t){ if (!INFO[t]) return; serverDef = t; if (!local) apply(t); else apply(cur); },
    setLocal(t){ local = t; try { localStorage.setItem('fx_theme', t); } catch {} apply(t); },
    clearLocal(){ local = null; try { localStorage.removeItem('fx_theme'); } catch {} apply(serverDef); },
    setClan(name, motto){ clanName = name || ''; clanMotto = motto || ''; apply(cur); },
    get clanName(){ return clanName; },
  };
})();

/* ================= PARTICLES ================= */
const FXP = (function(){
  const c = document.getElementById('embers'); const x = c.getContext('2d');
  let W, H, P = [], burst = [], bats = [], batT = 0;
  const size = () => { W = c.width = innerWidth; H = c.height = innerHeight; };
  size(); addEventListener('resize', size);
  const N = () => Math.min(80, Math.floor(innerWidth / 13));
  const BATP = new Path2D('M0 0 Q-5 -7 -16 -5 Q-11 0 -13 5 Q-6 1 0 7 Q6 1 13 5 Q11 0 16 -5 Q5 -7 0 0Z');
  function spawn(init){
    const t = Theme.cur;
    if (t === 'falcon') {
      const feather = Math.random() < .12;
      return { k: feather ? 'f' : 'w', x: init ? Math.random()*W : -60, y: Math.random()*H, len: 20 + Math.random()*60, vx: 1.2 + Math.random()*2.6,
        vy: (Math.random() - .5)*.25, r: 3 + Math.random()*3, rot: Math.random()*6, life: Math.random()*6, a: .12 + Math.random()*.25 };
    }
    if (t === 'vamp') {
      return { k: 'd', x: Math.random()*W, y: init ? Math.random()*H : -20, r: 1 + Math.random()*2, vy: 1.2 + Math.random()*2.4, vx: (Math.random() - .5)*.2, life: Math.random()*6, a: .35 + Math.random()*.45 };
    }
    return { k: 'e', x: Math.random()*W, y: init ? Math.random()*H : H + 10, r: Math.random()*2 + .5, vy: Math.random()*.6 + .2, vx: (Math.random() - .5)*.3, life: Math.random()*6.28, hue: 12 + Math.random()*32 };
  }
  function reset(){ P = []; for (let i = 0; i < N(); i++) P.push(spawn(true)); burst = []; bats = []; }
  reset(); Theme.onChange(reset);
  window.emberBurst = function(cx, cy, n){
    const t = Theme.cur;
    for (let i = 0; i < (n || 70); i++) {
      const a = Math.random()*6.28, s = Math.random()*7 + 2;
      const hue = t === 'falcon' ? 200 + Math.random()*25 : t === 'vamp' ? 345 + Math.random()*15 : 15 + Math.random()*35;
      burst.push({ x: cx, y: cy, vx: Math.cos(a)*s, vy: Math.sin(a)*s - (t === 'vamp' ? 0 : 2), r: Math.random()*2.6 + .8, t: 1, hue, l: t === 'falcon' ? 75 : t === 'vamp' ? 42 : 62, g: t === 'falcon' ? .02 : .08 });
    }
  };
  function drawBat(b){
    x.save(); x.translate(b.x, b.y); x.scale(b.s * b.dir, b.s * (.7 + .3*Math.sin(b.f)));
    x.fillStyle = 'rgba(30,2,8,' + b.a + ')'; x.shadowColor = 'rgba(255,30,70,.6)'; x.shadowBlur = 6; x.fill(BATP); x.restore();
  }
  (function loop(){
    x.clearRect(0, 0, W, H);
    for (const p of P) {
      if (p.k === 'e') {
        p.y -= p.vy; p.life += .03; p.x += p.vx + Math.sin(p.life)*.3;
        if (p.y < -10) Object.assign(p, spawn(false));
        const a = Math.max(0, Math.min(1, p.y / H)) * (.55 + .45*Math.sin(p.life*2));
        x.beginPath(); x.arc(p.x, p.y, p.r, 0, 6.283);
        x.fillStyle = 'hsla(' + p.hue + ',100%,60%,' + a + ')'; x.shadowColor = 'hsla(' + p.hue + ',100%,55%,1)'; x.shadowBlur = 8; x.fill();
      } else if (p.k === 'w') {
        p.x += p.vx; p.y += p.vy; p.life += .02;
        if (p.x - p.len > W) Object.assign(p, spawn(false));
        const g = x.createLinearGradient(p.x - p.len, 0, p.x, 0);
        g.addColorStop(0, 'rgba(170,210,255,0)'); g.addColorStop(1, 'rgba(210,235,255,' + p.a + ')');
        x.shadowBlur = 0; x.strokeStyle = g; x.lineWidth = 1; x.beginPath(); x.moveTo(p.x - p.len, p.y); x.lineTo(p.x, p.y + Math.sin(p.life)*2); x.stroke();
      } else if (p.k === 'f') {
        p.x += p.vx*.5; p.y += Math.sin(p.life)*.6 + .15; p.rot += .02; p.life += .03;
        if (p.x > W + 20) Object.assign(p, spawn(false));
        x.save(); x.translate(p.x, p.y); x.rotate(p.rot + Math.sin(p.life)*.5); x.globalAlpha = .5;
        x.fillStyle = 'rgba(200,225,255,.7)'; x.shadowColor = 'rgba(90,175,255,.8)'; x.shadowBlur = 6;
        x.beginPath(); x.ellipse(0, 0, p.r*2.4, p.r*.55, 0, 0, 6.283); x.fill(); x.restore();
      } else if (p.k === 'd') {
        p.y += p.vy; p.x += p.vx; p.life += .03;
        if (p.y > H + 20) Object.assign(p, spawn(false));
        x.shadowColor = 'rgba(255,30,60,.9)'; x.shadowBlur = 6; x.fillStyle = 'rgba(200,10,40,' + p.a + ')';
        x.beginPath(); x.moveTo(p.x, p.y - p.r*3.2); x.quadraticCurveTo(p.x + p.r*1.6, p.y, p.x, p.y + p.r*1.2); x.quadraticCurveTo(p.x - p.r*1.6, p.y, p.x, p.y - p.r*3.2); x.fill();
      }
    }
    if (Theme.cur === 'vamp') {
      if (--batT <= 0 && bats.length < 3) { batT = 260 + Math.random()*420; const dir = Math.random() < .5 ? 1 : -1;
        bats.push({ x: dir > 0 ? -30 : W + 30, y: 60 + Math.random()*H*.5, vx: dir*(1.6 + Math.random()*1.4), dir, s: .8 + Math.random()*.9, f: 0, ph: Math.random()*6, a: .85 }); }
      for (let i = bats.length - 1; i >= 0; i--) { const b = bats[i]; b.x += b.vx; b.f += .45; b.ph += .04; b.y += Math.sin(b.ph)*1.1;
        if (b.x < -60 || b.x > W + 60) { bats.splice(i, 1); continue; } drawBat(b); }
    }
    for (let i = burst.length - 1; i >= 0; i--) {
      const b = burst[i];
      b.x += b.vx; b.y += b.vy; b.vx *= .96; b.vy = b.vy*.96 + b.g; b.t -= .014;
      if (b.t <= 0) { burst.splice(i, 1); continue; }
      x.beginPath(); x.arc(b.x, b.y, b.r*b.t + .3, 0, 6.283);
      x.fillStyle = 'hsla(' + b.hue + ',100%,' + b.l + '%,' + b.t + ')'; x.shadowColor = 'hsla(' + b.hue + ',100%,55%,1)'; x.shadowBlur = 12; x.fill();
    }
    requestAnimationFrame(loop);
  })();
})();

/* ================= SOUND (generated, no files) ================= */
const SFX = (function(){
  let ctx = null, master = null, amb = null, muted = false, vol = .8, lastHover = 0;
  try {
    muted = (localStorage.getItem('fx_mute') || localStorage.getItem('draco_mute')) === '1';
    const v = parseFloat(localStorage.getItem('fx_vol')); if (v >= 0 && v <= 1) vol = v;
  } catch {}
  const th = () => Theme.cur;
  function ensure(){
    if (ctx) { if (ctx.state === 'suspended') ctx.resume(); return true; }
    const AC = window.AudioContext || window.webkitAudioContext; if (!AC) return false;
    ctx = new AC(); master = ctx.createGain(); master.gain.value = muted ? 0 : vol;
    const comp = ctx.createDynamicsCompressor(); master.connect(comp); comp.connect(ctx.destination);
    return true;
  }
  function noiseBuf(sec){
    const b = ctx.createBuffer(1, ctx.sampleRate*sec, ctx.sampleRate), d = b.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random()*2 - 1; return b;
  }
  function tone(f, t0, dur, type, vol2, f2, dest){
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.type = type || 'sine'; o.frequency.setValueAtTime(f, t0);
    if (f2) o.frequency.exponentialRampToValueAtTime(f2, t0 + dur);
    g.gain.setValueAtTime(0.0001, t0); g.gain.exponentialRampToValueAtTime(vol2, t0 + .012);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    o.connect(g); g.connect(dest || master); o.start(t0); o.stop(t0 + dur + .05);
  }
  function whoosh(t, dur, f0, f1, v, q){
    const s = ctx.createBufferSource(); s.buffer = noiseBuf(dur + .1); const f = ctx.createBiquadFilter(); f.type = 'bandpass'; f.Q.value = q || 1.2;
    f.frequency.setValueAtTime(f0, t); f.frequency.exponentialRampToValueAtTime(f1, t + dur*.7);
    const g = ctx.createGain(); g.gain.setValueAtTime(.0001, t); g.gain.exponentialRampToValueAtTime(v, t + dur*.35); g.gain.exponentialRampToValueAtTime(.0001, t + dur);
    s.connect(f); f.connect(g); g.connect(master); s.start(t);
  }
  function bell(f, t, v, dur){
    [[1, 1], [2.01, .5], [2.76, .35], [5.4, .15]].forEach(([m, a], i) => tone(f*m, t, dur / (1 + i*.5), 'sine', v*a));
  }
  // falcon "kee" scream
  function kee(t, v, f0, f1, len){
    const o = ctx.createOscillator(), o2 = ctx.createOscillator(), g = ctx.createGain(), bp = ctx.createBiquadFilter(), lfo = ctx.createOscillator(), lg = ctx.createGain();
    o.type = 'sawtooth'; o2.type = 'square';
    o.frequency.setValueAtTime(f0, t); o.frequency.exponentialRampToValueAtTime(f1, t + len);
    o2.frequency.setValueAtTime(f0*2.01, t); o2.frequency.exponentialRampToValueAtTime(f1*2.01, t + len);
    lfo.frequency.value = 34; lg.gain.value = f0*.03; lfo.connect(lg); lg.connect(o.frequency);
    bp.type = 'bandpass'; bp.frequency.setValueAtTime(f0*1.05, t); bp.frequency.exponentialRampToValueAtTime(f1*1.1, t + len); bp.Q.value = 3.2;
    const g2 = ctx.createGain(); g2.gain.value = .22; o2.connect(g2); g2.connect(bp); o.connect(bp);
    g.gain.setValueAtTime(.0001, t); g.gain.exponentialRampToValueAtTime(v, t + .03); g.gain.setValueAtTime(v, t + len*.55); g.gain.exponentialRampToValueAtTime(.0001, t + len);
    bp.connect(g); g.connect(master);
    [o, o2, lfo].forEach((n) => { n.start(t); n.stop(t + len + .05); });
  }
  function cry(t, v, n){ for (let i = 0; i < n; i++) kee(t + i*.27, v*(i === n - 1 ? 1 : .8), 3500 - i*80, 2300 - i*60, i === n - 1 ? .5 : .22); }

  let nodes = [], timers = [];
  const keep = (n) => { nodes.push(n); return n; };
  function stopAmbient(){
    if (!amb) return;
    const out = amb, n = nodes, tm = timers; amb = null; nodes = []; timers = [];
    tm.forEach((id) => clearTimeout(id));
    try { out.gain.cancelScheduledValues(ctx.currentTime); out.gain.setTargetAtTime(0, ctx.currentTime, .25); } catch {}
    setTimeout(() => { n.forEach((s) => { try { s.stop(); } catch {} }); try { out.disconnect(); } catch {} }, 1500);
  }
  function loopTimer(fn, min, rnd){ const run = () => { if (!amb) return; fn(); const id = setTimeout(run, min + Math.random()*rnd); timers.push(id); }; const id = setTimeout(run, min + Math.random()*rnd); timers.push(id); }
  function startAmbient(){
    if (amb || !ensure()) return;
    const t = ctx.currentTime, out = ctx.createGain(); out.gain.setValueAtTime(0, t); out.gain.linearRampToValueAtTime(.16, t + 4); out.connect(master);
    amb = out; const T = th();
    if (T === 'falcon') {
      const n = keep(ctx.createBufferSource()); n.buffer = noiseBuf(5); n.loop = true;
      const bp = ctx.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = 520; bp.Q.value = .6;
      const lfo = keep(ctx.createOscillator()), lg = ctx.createGain(); lfo.frequency.value = .09; lg.gain.value = 260; lfo.connect(lg); lg.connect(bp.frequency); lfo.start();
      const gg = ctx.createGain(); gg.gain.value = .55; const lf2 = keep(ctx.createOscillator()), l2g = ctx.createGain(); lf2.frequency.value = .13; l2g.gain.value = .25; lf2.connect(l2g); l2g.connect(gg.gain); lf2.start();
      n.connect(bp); bp.connect(gg); gg.connect(out); n.start();
      const hs = keep(ctx.createBufferSource()); hs.buffer = noiseBuf(4); hs.loop = true; const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 3500;
      const hg = ctx.createGain(); hg.gain.value = .05; hs.connect(hp); hp.connect(hg); hg.connect(out); hs.start();
      loopTimer(() => { if (!muted) cry(ctx.currentTime, .035, 2 + Math.floor(Math.random()*2)); }, 14000, 18000);
    } else if (T === 'vamp') {
      const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 320; lp.Q.value = 3; lp.connect(out);
      [55, 65.41, 82.41, 110.2].forEach((f, i) => { const o = keep(ctx.createOscillator()), g = ctx.createGain(); o.type = i % 2 ? 'triangle' : 'sawtooth'; o.frequency.value = f; g.gain.value = .22; o.connect(g); g.connect(lp); o.start(); });
      const lfo = keep(ctx.createOscillator()), lg = ctx.createGain(); lfo.frequency.value = .06; lg.gain.value = 120; lfo.connect(lg); lg.connect(lp.frequency); lfo.start();
      const beat = () => { if (muted) return; const tt = ctx.currentTime; tone(62, tt, .16, 'sine', .55, 38, out); tone(58, tt + .24, .18, 'sine', .38, 36, out); };
      const hb = setInterval(beat, 1500); timers.push(hb); nodes.push({ stop(){ clearInterval(hb); } });
      loopTimer(() => { if (!muted) tone(1500 + Math.random()*400, ctx.currentTime, .12, 'sine', .05, 520, out); }, 3000, 6000);
    } else {
      const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 180; lp.Q.value = 6; lp.connect(out);
      const lfo = keep(ctx.createOscillator()), lg = ctx.createGain(); lfo.frequency.value = .07; lg.gain.value = 70; lfo.connect(lg); lg.connect(lp.frequency); lfo.start();
      [36.7, 36.9, 55.1].forEach((f) => { const o = keep(ctx.createOscillator()), g = ctx.createGain(); o.type = 'sawtooth'; o.frequency.value = f; g.gain.value = .33; o.connect(g); g.connect(lp); o.start(); });
      const n = keep(ctx.createBufferSource()); n.buffer = noiseBuf(4); n.loop = true;
      const bp = ctx.createBiquadFilter(); bp.type = 'lowpass'; bp.frequency.value = 900;
      const ng = ctx.createGain(); ng.gain.value = .07; n.connect(bp); bp.connect(ng); ng.connect(out); n.start();
      const crack = () => { if (!amb) return;
        if (!muted) { const tt = ctx.currentTime, s = ctx.createBufferSource(); s.buffer = noiseBuf(.05);
          const hp = ctx.createBiquadFilter(); hp.type = 'bandpass'; hp.frequency.value = 1500 + Math.random()*3500; hp.Q.value = 2;
          const g = ctx.createGain(); const v = .05 + Math.random()*.12; g.gain.setValueAtTime(v, tt); g.gain.exponentialRampToValueAtTime(.0001, tt + .04 + Math.random()*.05);
          s.connect(hp); hp.connect(g); g.connect(out); s.start(tt); }
        const id = setTimeout(crack, 60 + Math.random()*500); timers.push(id);
      };
      crack();
    }
  }
  Theme.onChange(() => { if (amb) { stopAmbient(); setTimeout(startAmbient, 300); } });

  const ok = () => !muted && ensure();
  const api = {
    get muted(){ return muted; }, get vol(){ return vol; },
    unlock(){ ensure(); },
    toggle(){
      muted = !muted; try { localStorage.setItem('fx_mute', muted ? '1' : '0'); } catch {}
      if (ensure()) { master.gain.setTargetAtTime(muted ? 0 : vol, ctx.currentTime, .08); if (!muted) startAmbient(); }
      return muted;
    },
    setVol(v){ vol = Math.max(0, Math.min(1, v)); try { localStorage.setItem('fx_vol', String(vol)); } catch {}
      if (ensure() && !muted) master.gain.setTargetAtTime(vol, ctx.currentTime, .05); },
    ambient(){ if (!muted) startAmbient(); },
    hover(){ if (muted || !ctx) return; const n = performance.now(); if (n - lastHover < 60) return; lastHover = n;
      const T = th(); tone(T === 'vamp' ? 700 : T === 'falcon' ? 2600 : 1900, ctx.currentTime, .05, 'sine', .025); },
    click(){ if (!ok()) return; const t = ctx.currentTime, T = th();
      if (T === 'falcon') { tone(1760, t, .09, 'sine', .08, 2500); tone(880, t, .14, 'triangle', .05); whoosh(t, .12, 2000, 5000, .03, 2); }
      else if (T === 'vamp') { bell(330, t, .1, .7); tone(110, t, .25, 'sine', .12, 70); }
      else { tone(620, t, .25, 'triangle', .09); tone(1247, t, .18, 'sine', .04); tone(1873, t, .12, 'sine', .025); } },
    toggleSw(on){ if (!ok()) return; const t = ctx.currentTime, T = th();
      if (T === 'vamp') tone(on ? 330 : 220, t, .12, 'triangle', .06, on ? 440 : 160);
      else tone(on ? 700 : 500, t, .08, T === 'falcon' ? 'sine' : 'square', .03, on ? 1200 : 300); },
    open(){ if (!ok()) return; const t = ctx.currentTime, T = th();
      if (T === 'falcon') { whoosh(t, .45, 500, 4200, .16, 1.6); }
      else if (T === 'vamp') { const o = ctx.createOscillator(), g = ctx.createGain(), f = ctx.createBiquadFilter(); o.type = 'sawtooth'; o.frequency.setValueAtTime(60, t); o.frequency.linearRampToValueAtTime(95, t + .5);
        f.type = 'lowpass'; f.frequency.value = 500; g.gain.setValueAtTime(.0001, t); g.gain.exponentialRampToValueAtTime(.12, t + .15); g.gain.exponentialRampToValueAtTime(.0001, t + .55); o.connect(f); f.connect(g); g.connect(master); o.start(t); o.stop(t + .6); }
      else whoosh(t, .5, 300, 2600, .18, 1.2); },
    success(){ if (!ok()) return; const t = ctx.currentTime, T = th();
      if (T === 'falcon') { whoosh(t, .3, 800, 4000, .08, 2); [660, 880, 1320, 1760].forEach((f, i) => { tone(f, t + .06 + i*.07, .5, 'triangle', .06); }); }
      else if (T === 'vamp') { [440, 523.3, 659.3].forEach((f, i) => bell(f, t + i*.14, .07, 1.6)); }
      else [293.7, 349.2, 440, 587.3].forEach((f, i) => { tone(f, t + i*.09, .9, 'triangle', .08); tone(f*2, t + i*.09, .5, 'sine', .025); }); },
    error(){ if (!ok()) return; const t = ctx.currentTime, T = th();
      if (T === 'vamp') { tone(233, t, .5, 'sawtooth', .06, 200); tone(247, t, .5, 'sawtooth', .06, 210); tone(55, t, .6, 'sine', .15); }
      else if (T === 'falcon') { tone(260, t, .3, 'sawtooth', .07, 120); tone(130, t + .08, .35, 'sine', .1, 70); }
      else { tone(150, t, .35, 'sawtooth', .08, 70); tone(110, t + .1, .4, 'sine', .1, 55); } },
    hero(){ if (!ok()) return; const t = ctx.currentTime, T = th();
      if (T === 'falcon') {
        whoosh(t, .8, 200, 3400, .3, 1);
        whoosh(t + .15, .6, 150, 2600, .15, 1.5);
        cry(t + .5, .16, 4);
        tone(180, t + .4, 1.4, 'sine', .12, 90);
      } else if (T === 'vamp') {
        bell(98, t, .3, 4); bell(147, t + .02, .15, 3.5);
        tone(62, t + .1, .18, 'sine', .6, 38); tone(58, t + .36, .2, 'sine', .45, 36);
        for (let i = 0; i < 3; i++) { const tt = t + 1 + i*.22; tone(5200, tt, .16, 'sawtooth', .035, 8800); tone(7300, tt, .12, 'sine', .03, 3600); }
        whoosh(t + .9, .8, 4000, 9000, .05, 3);
      } else {
        const o = ctx.createOscillator(); o.type = 'sawtooth'; o.frequency.setValueAtTime(95, t); o.frequency.linearRampToValueAtTime(140, t + .35); o.frequency.exponentialRampToValueAtTime(42, t + 2);
        const am = ctx.createOscillator(), amg = ctx.createGain(); am.frequency.value = 28; amg.gain.value = .5; am.connect(amg);
        const og = ctx.createGain(); og.gain.setValueAtTime(.0001, t); og.gain.exponentialRampToValueAtTime(.35, t + .25); og.gain.exponentialRampToValueAtTime(.0001, t + 2.1);
        amg.connect(og.gain);
        const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.setValueAtTime(600, t); lp.frequency.exponentialRampToValueAtTime(200, t + 2);
        o.connect(lp); lp.connect(og); og.connect(master); o.start(t); am.start(t); o.stop(t + 2.2); am.stop(t + 2.2);
        const s = ctx.createBufferSource(); s.buffer = noiseBuf(2.2);
        const bp = ctx.createBiquadFilter(); bp.type = 'bandpass'; bp.Q.value = .8; bp.frequency.setValueAtTime(1800, t); bp.frequency.exponentialRampToValueAtTime(350, t + 2);
        const sg = ctx.createGain(); sg.gain.setValueAtTime(.0001, t); sg.gain.exponentialRampToValueAtTime(.4, t + .3); sg.gain.exponentialRampToValueAtTime(.0001, t + 2.1);
        s.connect(bp); bp.connect(sg); sg.connect(master); s.start(t);
        tone(70, t, .9, 'sine', .45, 30);
      }
    },
  };
  api.roar = api.hero;
  return api;
})();
Theme.init();

/* ================= HELPERS ================= */
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const ico = (n) => '<svg><use href="#i-' + n + '"/></svg>';
const safeImg = (u) => /^https:\\/\\/cdn\\.discordapp\\.com\\//.test(u || '') ? u : '';
const avHtml = (a) => safeImg(a && a.avatar) ? '<img src="' + esc(a.avatar) + '" alt="">' : esc(((a && a.username) || '?')[0].toUpperCase());
const roleChip = (r) => r ? '<span class="rolechip"><i style="background:' + esc(r.color) + ';color:' + esc(r.color) + '"></i><span>' + esc(r.name) + '</span></span>' : '<span class="muted">ما فيه رتبة محددة</span>';
const roleChips = (rs) => rs && rs.length ? rs.map((r) => roleChip(r)).join(' ') : '<span class="muted">ما فيه رتبة محددة</span>';
const eyeSvg = () => Theme.eye();
const pad = (n) => String(n).padStart(2, '0');
function clock(ms){ const s = Math.floor(ms/1000); return pad(Math.floor(s/3600)) + ':' + pad(Math.floor(s/60)%60) + ':' + pad(s%60); }
function dur(ms){
  const m = Math.floor(ms/60000); if (m < 1) return '0د';
  const d = Math.floor(m/1440), h = Math.floor(m/60)%24, mm = m%60;
  if (d) return d + 'ي ' + h + 'س';
  if (h) return h + 'س ' + mm + 'د';
  return mm + 'د';
}
function countdown(ms){
  if (ms <= 0) return 'الحين';
  const s = Math.ceil(ms/1000), d = Math.floor(s/86400);
  if (d) return d + 'ي ' + pad(Math.floor(s/3600)%24) + ':' + pad(Math.floor(s/60)%60);
  return clock(ms);
}
function when(t){
  const d = new Date(t), n = new Date();
  const time = pad(d.getHours()) + ':' + pad(d.getMinutes());
  return d.toDateString() === n.toDateString() ? time : (d.getDate() + '/' + (d.getMonth()+1) + ' ' + time);
}

function toast(text, kind){
  const t = document.createElement('div'); t.className = 'toast ' + (kind || '');
  t.innerHTML = '<i></i><span>' + esc(text) + '</span>';
  $('toasts').appendChild(t);
  setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 400); }, 3600);
}

async function call(path, body, method){
  const m = method || (body !== undefined ? 'POST' : 'GET');
  const opt = { method: m, credentials: 'same-origin', headers: {} };
  if (m !== 'GET') { opt.headers['Content-Type'] = 'application/json'; opt.headers['X-Draco'] = '1'; opt.body = JSON.stringify(body || {}); }
  const r = await fetch(path, opt);
  const d = await r.json().catch(() => ({}));
  if (r.status === 401 && path !== '/api/login' && path !== '/api/member/login' && path !== '/api/me/password') { if (authed) { toast('انتهت الجلسة، سجل دخول من جديد', 'bad'); } showLogin(); throw new Error(''); }
  if (!r.ok) throw new Error(d.error || 'خطأ');
  return d;
}

document.addEventListener('pointerover', (e) => { if (e.target.closest && e.target.closest('.btn,.item,.tg,.step,.del,.tab,.chip,.seg button,.rolechip')) SFX.hover(); });
document.addEventListener('pointerdown', () => SFX.unlock(), { once: true });

/* ================= STATE ================= */
let authed = false, ME = null, accs = [], fetchedAt = 0, serverOff = 0, view = 'acc';
const prev = {};

/* ================= LOGIN ================= */
function lgShow(which){
  ['lgMain','lgPass','lgDenied','lgPending'].forEach(id => $(id).classList.toggle('hide', id !== which));
}
let adminUnlocked = false;
function unlockAdminLink(){
  adminUnlocked = true;
  if (!$('lgDiscord').classList.contains('hide')) $('toAdmin').classList.remove('hide');
}
(function(){
  if (/[?&]admin(=1)?(&|$)/.test(location.search)) unlockAdminLink();
  let t = 0;
  document.querySelector('#lgMain .eye').addEventListener('pointerdown', () => { t = setTimeout(unlockAdminLink, 1400); });
  ['pointerup', 'pointerleave'].forEach(ev => document.querySelector('#lgMain .eye').addEventListener(ev, () => clearTimeout(t)));
})();
async function showLogin(){
  authed = false; ME = null;
  $('app').classList.add('hide'); $('login').classList.remove('hide');
  lgShow('lgMain');
  let pub = { discordLogin: false };
  try { pub = await call('/api/public'); } catch {}
  if (pub.clanName !== undefined) Theme.setClan(pub.clanName, pub.clanMotto);
  if (pub.discordLogin) {
    $('lgDiscord').classList.remove('hide'); $('lgAdmin').classList.add('hide'); $('toDiscord').classList.remove('hide');
    $('lgRole').innerHTML = roleChips(pub.roles);
    $('toAdmin').classList.toggle('hide', !adminUnlocked);
  } else {
    $('lgDiscord').classList.add('hide'); $('lgAdmin').classList.remove('hide'); $('toDiscord').classList.add('hide');
    setTimeout(() => $('pw').focus(), 60);
  }
  return pub;
}
$('toAdmin').onclick = () => { SFX.click(); $('lgDiscord').classList.add('hide'); $('lgAdmin').classList.remove('hide'); $('pw').focus(); };
$('toDiscord').onclick = () => { SFX.click(); $('lgDiscord').classList.remove('hide'); $('lgAdmin').classList.add('hide'); };
$('dBtn').onclick = () => SFX.open();

function loginFx(){
  announceLogin();
  SFX.hero();
  $('flash').classList.remove('go'); void $('flash').offsetWidth; $('flash').classList.add('go');
  emberBurst(innerWidth/2, innerHeight/2, 120);
  setTimeout(() => { boot(true); SFX.ambient(); }, 450);
}
function shake(){ const p = document.querySelector('#login .panel'); p.classList.remove('shake'); void p.offsetWidth; p.classList.add('shake'); }

let pendPoll = null;
function stopPendPoll(){ clearInterval(pendPoll); pendPoll = null; }
function showPendingAdmin(){
  $('app').classList.add('hide'); $('login').classList.remove('hide'); lgShow('lgPending');
  stopPendPoll();
  pendPoll = setInterval(async () => {
    try { const me = await call('/api/me'); if (me.kind === 'admin') { stopPendPoll(); loginFx(); } }
    catch { stopPendPoll(); toast('انتهت المهلة، سجل دخول من جديد', 'bad'); showLogin(); }
  }, 3000);
}
$('pendCancel').onclick = async () => { stopPendPoll(); try { await call('/api/logout', {}); } catch {} showLogin(); };
$('loginBtn').onclick = async () => {
  SFX.unlock(); const btn = $('loginBtn'); btn.disabled = true;
  try {
    const r = await call('/api/login', { password: $('pw').value }); $('pw').value = '';
    if (r && r.pending) showPendingAdmin(); else loginFx();
  }
  catch (e) { SFX.error(); shake(); if (e.message) toast(e.message, 'bad'); }
  btn.disabled = false;
};
$('pw').onkeydown = (e) => { if (e.key === 'Enter') $('loginBtn').click(); };

let pendNew = false;
async function showPassStep(){
  $('app').classList.add('hide'); $('login').classList.remove('hide'); lgShow('lgPass');
  try {
    const p = await call('/api/pending');
    pendNew = p.isNew;
    $('lpAv').innerHTML = avHtml(p); $('lpName').textContent = p.username;
    $('lpTag').textContent = 'تم التحقق من الرتبة ✓';
    $('lpTitle').innerHTML = '<i></i>' + (p.isNew ? 'سوّ كلمة سر خاصة فيك' : 'اكتب كلمة السر حقتك');
    $('lpPw2').classList.toggle('hide', !p.isNew);
    $('lpHint').textContent = p.isNew ? '8 خانات أو أكثر. هذي كلمة السر حقتك أنت بس، وبتستخدمها كل مرة تدخل.' : '';
    $('lpBtn').textContent = p.isNew ? 'حفظ ودخول' : 'دخول';
    setTimeout(() => $('lpPw').focus(), 60);
  } catch (e) { toast(e.message || 'انتهت المهلة', 'bad'); history.replaceState(null, '', '/'); showLogin(); }
}
$('lpBtn').onclick = async () => {
  SFX.unlock();
  const pw = $('lpPw').value;
  if (pendNew) {
    if (pw.length < 8) { SFX.error(); shake(); return toast('كلمة السر لازم تكون 8 خانات أو أكثر', 'bad'); }
    if (pw !== $('lpPw2').value) { SFX.error(); shake(); return toast('الكلمتين مو نفس الشي', 'bad'); }
  }
  $('lpBtn').disabled = true;
  try { await call('/api/member/login', { password: pw }); $('lpPw').value = ''; $('lpPw2').value = ''; history.replaceState(null, '', '/'); loginFx(); }
  catch (e) { SFX.error(); shake(); if (e.message) toast(e.message, 'bad'); }
  $('lpBtn').disabled = false;
};
$('lpPw').onkeydown = $('lpPw2').onkeydown = (e) => { if (e.key === 'Enter') $('lpBtn').click(); };

async function showDenied(kind){
  $('app').classList.add('hide'); $('login').classList.remove('hide'); lgShow('lgDenied');
  SFX.error();
  let pub = {}; try { pub = await call('/api/public'); } catch {}
  $('dnText').textContent = kind === 'ban'
    ? 'تم حظرك من الموقع.'
    : kind === 'err'
    ? 'ما قدرنا نتحقق من رتبتك الحين، جرب بعد شوي.'
    : 'حسابك ما عنده الرتبة المطلوبة، أو إنك مو داخل سيرفر الكلان.';
  $('dnRole').innerHTML = kind !== 'ban' && pub.roles && pub.roles.length ? 'يكفي وحدة من هذي الرتب: ' + roleChips(pub.roles) : '';
  history.replaceState(null, '', '/');
}

/* ================= APP SHELL ================= */
function showApp(){
  authed = true;
  $('login').classList.add('hide'); $('app').classList.remove('hide');
  const adm = ME.kind === 'admin';
  document.querySelectorAll('.adm').forEach(el => el.classList.toggle('hide', !adm));
  $('uAv').innerHTML = avHtml(ME); $('uName').textContent = ME.username;
  $('uKind').innerHTML = adm ? 'أدمن' : (ME.roles && ME.roles.length ? esc(ME.roles[0].name) : 'عضو');
  $('limitTxt').textContent = adm ? '' : '';
  $('chPass').classList.toggle('hide', adm);
  updSndBtn();
}
function updSndBtn(){ $('sndBtn').innerHTML = ico(SFX.muted ? 'mute' : 'vol'); }

$('tabs').onclick = (e) => {
  const b = e.target.closest('.tab'); if (!b) return;
  SFX.click(); setView(b.dataset.v);
};
function setView(v){
  view = v;
  document.querySelectorAll('.tab').forEach(t => t.classList.toggle('act', t.dataset.v === v));
  ['acc','log','set','adm','lead'].forEach(x => $('v-' + x).classList.toggle('hide', x !== v));
  const el = $('v-' + v); el.classList.remove('view'); void el.offsetWidth; el.classList.add('view');
  if (v === 'log') loadLog();
  if (v === 'set') loadSettings();
  if (v === 'adm') loadAdmin();
  if (v === 'lead') loadLeaderboard();
}
async function loadLeaderboard(){
  try {
    const list = await call('/api/leaderboard');
    $('lbRows').innerHTML = list.length ? '' : '<div class="empty">ما فيه ساعات تشغيل مسجلة بعد</div>';
    list.forEach((e, i) => {
      const row = document.createElement('div'); row.className = 'lbrow';
      row.innerHTML = '<div class="lbrank">' + (i + 1) + '</div>' +
        '<div class="av" style="width:36px;height:36px;border-radius:50%;flex:none;display:grid;place-items:center;background:var(--panel2);font-weight:800">' + (e.isAdmin ? '👑' : avHtml({ username: e.name, avatar: e.avatar })) + '</div>' +
        '<div class="lbinfo"><b>' + esc(e.name) + '</b>' + tierChip(e.ms) + '</div>' +
        '<div class="lbhrs">' + Math.floor(e.ms / 3600000) + ' ساعة</div>';
      $('lbRows').appendChild(row);
    });
  } catch {}
}

/* ================= ACCOUNTS ================= */
const ST = {
  connecting:['جاري الاتصال...','mid'], reconnecting:['يعيد الاتصال...','mid'], idle:['متوقف',''],
  left:['انطرد (الرجوع التلقائي مقفل)','err'], 'invalid token':['التوكن غير صالح','err'],
};
function statusOf(a){
  if (a.running && a.yielded && a.status === 'connected') return ['أنت داخل روم، البوت واقف', 'mid'];
  if (a.running && a.rejoinAt) return ['يرجع بعد ' + countdown(a.rejoinAt - (Date.now() + serverOff)), 'mid'];
  if (a.status === 'connected' && a.running) return a.inVoice ? ['في الروم','on'] : ['يدخل الروم...','mid'];
  if (a.status === 'connected') return ['متصل','on'];
  return ST[a.status] || [a.status, ''];
}
const UNIT_FORMS = { s: ['ثانية','ثانيتين','ثواني'], m: ['دقيقة','دقيقتين','دقائق'], h: ['ساعة','ساعتين','ساعات'], d: ['يوم','يومين','أيام'] };
function fmtDelay(d){ const f = UNIT_FORMS[d.u] || UNIT_FORMS.s; if (d.v === 1) return f[0]; if (d.v === 2) return f[1]; return d.v + ' ' + (d.v <= 10 ? f[2] : f[0]); }

let lastAnn = null;
function showAnnounce(ann){
  const box = $('announce');
  if (!ann || !ann.text) { box.classList.add('hide'); lastAnn = null; return; }
  const key = ann.text + '|' + ann.at;
  if (key === lastAnn) return;
  lastAnn = key;
  let dismissed = ''; try { dismissed = localStorage.getItem('fx_ann_dismissed') || ''; } catch {}
  if (dismissed === key) { box.classList.add('hide'); return; }
  box.className = ann.color || 'gold';
  box.innerHTML = '<span>📢 ' + esc(ann.text) + '</span><button id="annX">×</button>';
  $('annX').onclick = () => { box.classList.add('hide'); try { localStorage.setItem('fx_ann_dismissed', key); } catch {} };
}
async function refresh(){
  try {
    const r = await call('/api/accounts');
    // the browser shares one login across tabs: if another tab logged in as someone else, reload
    if (ME && r.who && ME.who && r.who !== ME.who) { location.reload(); return false; }
    accs = r.accounts; fetchedAt = Date.now(); serverOff = r.now - fetchedAt;
    showAnnounce(r.announcement);
    if (r.clanName !== undefined) Theme.setClan(r.clanName, r.clanMotto);
    render(); return true;
  } catch { return false; }
}

function liveMs(a){ return a.stats.since ? Math.max(0, Date.now() + serverOff - a.stats.since) : 0; }

function render(){
  const list = $('list');
  $('sAcc').textContent = accs.length;
  $('sLive').textContent = accs.filter(a => a.inVoice).length;
  $('sRun').textContent = accs.filter(a => a.running).length;
  if (ME && ME.kind === 'member') $('limitTxt').textContent = accs.length + ' / ' + ME.limit;

  if (!accs.length) {
    list.innerHTML = '<div class="panel empty">' + eyeSvg() + 'ما فيه حسابات. أضف أول حساب من خانة الإضافة.</div>';
    tick(); return;
  }
  const emp = list.querySelector('.empty'); if (emp) emp.remove();
  const ids = new Set(accs.map(a => a.id));
  [...list.children].forEach(el => { if (!ids.has(el.dataset.id)) el.remove(); });
  accs.forEach((a, i) => {
    let el = list.querySelector('[data-id="' + a.id + '"]');
    if (!el) { el = buildCard(a); el.style.setProperty('--i', i); list.appendChild(el); }
    updateCard(el, a);
    const p = prev[a.id];
    if (p) {
      if (!p.inVoice && a.inVoice) { SFX.success(); toast(a.username + ' دخل الروم', 'ok'); }
      if (p.status !== 'left' && a.status === 'left') { SFX.error(); toast(a.username + ' انطرد من الروم', 'bad'); }
      if (p.inVoice && !a.inVoice && a.running && a.rejoinAt) { SFX.error(); toast(a.username + ' طلع من الروم، بيرجع بعد ' + fmtDelay(a.rejoinDelay), 'bad'); }
      if (p.status !== 'invalid token' && a.status === 'invalid token') { SFX.error(); toast('توكن ' + a.username + ' صار غير صالح', 'bad'); }
    }
    prev[a.id] = { inVoice: a.inVoice, status: a.status };
    checkAchievements(a);
  });
  tick();
}

// level-up / new-badge detection, persisted per device so a toast fires only once when it actually unlocks
function checkAchievements(a){
  try {
    const key = 'falcon_ach_' + a.id;
    let old = null; try { old = JSON.parse(localStorage.getItem(key) || 'null'); } catch {}
    const tier = tierOf(a.stats.totalMs).idx, badges = a.stats.badges || [];
    if (old) {
      if (tier > old.tier) achvToast('🎉 ترقية رتبة: ' + a.username, tierOf(a.stats.totalMs).name);
      badges.filter(b => !old.badges.includes(b)).forEach(id => {
        const b = BADGE_INFO[id]; achvToast('إنجاز جديد: ' + a.username, b ? b.n : id);
      });
    }
    localStorage.setItem(key, JSON.stringify({ tier, badges }));
  } catch {}
}

function buildCard(a){
  const el = document.createElement('div');
  el.className = 'acard'; el.dataset.id = a.id;
  el.innerHTML =
    '<div class="in">' +
      '<div class="head">' +
        '<div class="ring"><div class="av">' + avHtml(a) + '</div><span class="pdot"></span></div>' +
        '<div class="who"><b>' + esc(a.username) + '</b><div class="status"><span class="dot"></span><span class="st"></span></div><div class="cs"></div><div class="ownerw"></div><div class="tierw"></div></div>' +
        '<button class="del" title="حذف">' + ico('trash') + '</button>' +
      '</div>' +
      '<div class="room">' + ico('spk') + '<div class="txt"><div class="rn"></div><div class="gn"></div></div><div class="eq"><i></i><i></i><i></i></div></div>' +
      '<div class="up"><div><b class="u1">--:--:--</b><span>الحين</span></div><div><b class="u2">0د</b><span>اليوم</span></div><div><b class="u3">0د</b><span>المجموع</span></div></div>' +
      '<div class="achvw hide"></div>' +
      '<div class="chips"></div>' +
      '<div class="toggles">' +
        '<label class="tg" data-k="autoRejoin"><span class="switch"><input type="checkbox"><i></i></span>رجوع تلقائي</label>' +
        '<label class="tg" data-k="mute"><span class="switch"><input type="checkbox"><i></i></span>ميوت</label>' +
        '<label class="tg" data-k="deaf"><span class="switch"><input type="checkbox"><i></i></span>ديفن</label>' +
      '</div>' +
      '<div class="actions">' +
        '<button class="btn ghost pick">' + ico('pick') + 'اختيار روم</button>' +
        '<button class="btn gold go hide">' + ico('play') + 'تشغيل</button>' +
        '<button class="btn danger stop hide">' + ico('stop') + 'إيقاف</button>' +
        '<button class="btn ghost icon gear" title="إعدادات الحساب">' + ico('gear') + '</button>' +
      '</div>' +
    '</div>';
  const q = (s) => el.querySelector(s);
  const cur = () => accs.find(x => x.id === a.id) || a;

  el.querySelectorAll('.tg').forEach(tg => {
    const inp = tg.querySelector('input');
    inp.onchange = async () => {
      SFX.toggleSw(inp.checked); tg.classList.toggle('on', inp.checked);
      try { await call('/api/accounts/' + a.id + '/settings', { [tg.dataset.k]: inp.checked }); refresh(); }
      catch (e) { if (e.message) toast(e.message, 'bad'); refresh(); }
    };
  });
  q('.pick').onclick = () => { SFX.open(); openPicker([cur()], false); };
  q('.gear').onclick = () => { SFX.open(); openAcc(cur()); };
  q('.go').onclick = async () => {
    const c = cur(); if (!c.target) return; SFX.click();
    try { await call('/api/accounts/' + a.id + '/join', c.target); toast('جاري إدخال ' + c.username + '...'); setTimeout(refresh, 1200); }
    catch (e) { SFX.error(); if (e.message) toast(e.message, 'bad'); }
  };
  q('.stop').onclick = async () => {
    SFX.click();
    try { await call('/api/accounts/' + a.id + '/leave', {}); toast('تم إيقاف ' + cur().username); setTimeout(refresh, 1200); } catch {}
  };
  q('.del').onclick = async () => {
    if (!confirm('تحذف الحساب ' + cur().username + ' من الموقع؟')) return;
    SFX.click();
    try { await call('/api/accounts/' + a.id, {}, 'DELETE'); el.style.transition = '.35s'; el.style.opacity = 0; el.style.transform = 'scale(.92)';
      setTimeout(refresh, 350); toast('تم حذف الحساب'); } catch (e) { if (e.message) toast(e.message, 'bad'); }
  };
  return el;
}

function updateCard(el, a){
  const q = (s) => el.querySelector(s);
  const [txt, cls] = statusOf(a);
  el.classList.toggle('live', !!a.inVoice);
  q('.st').textContent = txt; q('.dot').className = 'dot ' + cls;
  q('.pdot').className = 'pdot ' + (a.running && a.status === 'connected' ? a.presence : '');
  q('.cs').textContent = (a.customEmoji ? a.customEmoji + ' ' : '') + (a.customText || '');
  q('.cs').classList.toggle('hide', !a.customEmoji && !a.customText);
  q('.ownerw').innerHTML = a.ownerName ? '<span class="owner">' + ico('users') + esc(a.ownerName) + '</span>' : '';
  q('.tierw').innerHTML = a.stats.totalMs > 0 ? tierChip(a.stats.totalMs) : '';
  const achvw = q('.achvw');
  if (a.stats.totalMs > 0) { achvw.classList.remove('hide'); achvw.innerHTML = heatStrip(a.stats.daily) + badgeShelf(a.stats.badges); }
  else achvw.classList.add('hide');
  q('.rn').textContent = a.target ? (a.target.channelName || a.target.channelId) : 'ما اخترت روم';
  q('.gn').textContent = a.target ? (a.target.guildName || '') : 'اضغط "اختيار روم"';
  el.querySelectorAll('.tg').forEach(tg => {
    const v = !!a[tg.dataset.k], inp = tg.querySelector('input');
    if (document.activeElement !== inp) inp.checked = v;
    tg.classList.toggle('on', v);
  });
  const chips = [];
  if (a.autoRejoin) chips.push('<span class="chip">' + ico('clock') + 'يرجع بعد ' + esc(fmtDelay(a.rejoinDelay)) + '</span>');
  if (a.schedule && a.schedule.on) chips.push('<span class="chip gold">' + ico('clock') + 'جدولة ' + esc(a.schedule.start) + ' ← ' + esc(a.schedule.end) + '</span>');
  const ch = q('.chips'), html = chips.join('');
  if (ch.innerHTML !== html) ch.innerHTML = html;
  ch.classList.toggle('hide', !chips.length);
  q('.stop').classList.toggle('hide', !a.running);
  q('.go').classList.toggle('hide', a.running || !a.target);
}

// per-second counters
function tick(){
  let dayTotal = 0;
  for (const a of accs) {
    const live = liveMs(a);
    dayTotal += a.stats.dayMs + (a.stats.since ? Math.max(0, Date.now() - fetchedAt) : 0);
    const el = document.querySelector('.acard[data-id="' + a.id + '"]'); if (!el) continue;
    el.querySelector('.u1').textContent = a.stats.since ? clock(live) : '--:--:--';
    el.querySelector('.u2').textContent = dur(a.stats.dayMs + (a.stats.since ? Math.max(0, Date.now() - fetchedAt) : 0));
    el.querySelector('.u3').textContent = dur(a.stats.totalMs + (a.stats.since ? Math.max(0, Date.now() - fetchedAt) : 0));
    if (a.running && a.rejoinAt) el.querySelector('.st').textContent = statusOf(a)[0];
  }
  $('sDay').textContent = (dayTotal / 3600000).toFixed(dayTotal < 36000000 ? 1 : 0);
}
setInterval(() => { if (authed && view === 'acc') tick(); }, 1000);

/* ================= PICKER (single + bulk) ================= */
let pk = null; // {bulk, accs, sel:Set, src, step, guilds, channels, guild, channel}

function openPicker(list, bulk){
  pk = { bulk, all: list, sel: new Set(bulk ? [] : [list[0].id]), src: list[0], step: bulk ? 0 : 1, guilds: null, channels: null, guild: null, channel: null };
  if (bulk) { $('mAv').innerHTML = ico('users'); $('mName').textContent = 'الكل لروم واحد'; $('mSub').textContent = 'اختر الحسابات ثم السيرفر ثم الروم'; }
  else { $('mAv').innerHTML = avHtml(list[0]); $('mName').textContent = list[0].username; $('mSub').textContent = 'اختر السيرفر ثم الروم'; }
  $('st0').classList.toggle('hide', !bulk);
  $('st1n').textContent = bulk ? '2' : '1'; $('st2n').textContent = bulk ? '3' : '2';
  $('st1t').textContent = 'السيرفر'; $('st2t').textContent = 'الروم'; $('st0t').textContent = 'الحسابات';
  $('mJoinT').textContent = bulk ? 'التالي' : 'ادخل الروم';
  $('modal').classList.add('open'); $('mSearch').value = '';
  if (bulk) { setStep(0); drawAccs(); } else { setStep(1); loadGuilds(); }
}
function closePicker(){ $('modal').classList.remove('open'); pk = null; }
function setStep(n){
  pk.step = n;
  $('st0').classList.toggle('act', n === 0);
  $('st1').classList.toggle('act', n === 1);
  $('st2').classList.toggle('act', n === 2);
  $('st1').classList.toggle('dis', pk.bulk && !pk.sel.size);
  $('st2').classList.toggle('dis', !pk.guild);
  $('selAll').classList.toggle('hide', n !== 0);
  $('mSearch').value = '';
  $('mSearch').placeholder = n === 0 ? 'ابحث عن حساب...' : n === 1 ? 'ابحث عن سيرفر...' : 'ابحث عن روم...';
  if (n === 0) { $('mJoinT').textContent = 'التالي (' + pk.sel.size + ')'; $('mJoin').disabled = !pk.sel.size; }
  else { $('mJoinT').textContent = pk.bulk ? 'دخّل ' + pk.sel.size + ' حساب' : 'ادخل الروم'; $('mJoin').disabled = !(pk.guild && pk.channel); }
}
function loading(){ $('mGrid').innerHTML = '<div class="loading">' + eyeSvg() + '</div>'; }
function emptyMsg(t, err){ $('mGrid').innerHTML = '<div class="loading" style="color:' + (err ? '#ff6b5b' : 'var(--mut)') + '">' + esc(t) + '</div>'; }

function drawAccs(){
  const f = $('mSearch').value.trim().toLowerCase();
  const list = pk.all.filter(a => !f || a.username.toLowerCase().includes(f) || (a.ownerName || '').toLowerCase().includes(f));
  $('mGrid').innerHTML = list.length ? '' : '<div class="loading" style="color:var(--mut)">ما فيه حسابات</div>';
  list.forEach((a, i) => {
    const it = document.createElement('div');
    it.className = 'item' + (pk.sel.has(a.id) ? ' sel' : ''); it.style.setProperty('--i', Math.min(i, 30));
    it.innerHTML = '<span class="chk"><span class="box"></span></span>' + (safeImg(a.avatar) ? '<img src="' + esc(a.avatar) + '" alt="">' : '<div class="ph">' + esc((a.username || '?')[0]) + '</div>') +
      '<span>' + esc(a.username) + (a.ownerName ? ' <small class="muted">· ' + esc(a.ownerName) + '</small>' : '') + '</span>';
    it.onclick = () => { SFX.toggleSw(!pk.sel.has(a.id)); pk.sel.has(a.id) ? pk.sel.delete(a.id) : pk.sel.add(a.id); it.classList.toggle('sel'); updSel(); };
    $('mGrid').appendChild(it);
  });
  updSel();
}
function updSel(){
  $('selCount').textContent = 'محدد ' + pk.sel.size + ' من ' + pk.all.length;
  $('selToggle').textContent = pk.sel.size === pk.all.length ? 'إلغاء الكل' : 'تحديد الكل';
  $('mJoinT').textContent = 'التالي (' + pk.sel.size + ')'; $('mJoin').disabled = !pk.sel.size;
  $('st1').classList.toggle('dis', !pk.sel.size);
}
$('selToggle').onclick = () => {
  SFX.click();
  if (pk.sel.size === pk.all.length) pk.sel.clear(); else pk.all.forEach(a => pk.sel.add(a.id));
  drawAccs();
};

async function loadGuilds(){
  if (pk.guilds) return drawGuilds();
  loading();
  const src = pk.src;
  try { const g = await call('/api/accounts/' + src.id + '/guilds'); if (!pk || pk.src !== src) return; pk.guilds = g; drawGuilds(); }
  catch (e) { emptyMsg(e.message, true); }
}
function drawGuilds(){
  const f = $('mSearch').value.trim().toLowerCase();
  const g = pk.guilds.filter(x => !f || x.name.toLowerCase().includes(f));
  $('mGrid').innerHTML = g.length ? '' : '<div class="loading" style="color:var(--mut)">ما فيه نتائج</div>';
  g.forEach((x, i) => {
    const it = document.createElement('div');
    it.className = 'item' + (pk.guild && pk.guild.id === x.id ? ' sel' : ''); it.style.setProperty('--i', Math.min(i, 30));
    it.innerHTML = (safeImg(x.icon) ? '<img src="' + esc(x.icon) + '" alt="">' : '<div class="ph">' + esc(x.name[0] || '?') + '</div>') + '<span>' + esc(x.name) + '</span>';
    it.onclick = () => {
      SFX.click();
      pk.guild = x; pk.channel = null; pk.channels = null;
      $('st1t').textContent = x.name; $('st2t').textContent = 'الروم';
      setStep(2); loadChannels();
    };
    $('mGrid').appendChild(it);
  });
}
async function loadChannels(){
  if (pk.channels) return drawChannels();
  loading();
  const src = pk.src, gid = pk.guild.id;
  try { const ch = await call('/api/accounts/' + src.id + '/channels?guild=' + encodeURIComponent(gid));
    if (!pk || pk.src !== src || !pk.guild || pk.guild.id !== gid) return; pk.channels = ch; drawChannels(); }
  catch (e) { emptyMsg(e.message, true); }
}
function drawChannels(){
  const f = $('mSearch').value.trim().toLowerCase();
  const ch = pk.channels.filter(c => !f || c.name.toLowerCase().includes(f) || c.category.toLowerCase().includes(f));
  $('mGrid').innerHTML = ch.length ? '' : '<div class="loading" style="color:var(--mut)">ما فيه رومات صوتية</div>';
  let last = null;
  ch.forEach((c, i) => {
    if (c.category !== last) { last = c.category;
      if (c.category) { const h = document.createElement('div'); h.className = 'cat'; h.textContent = c.category; $('mGrid').appendChild(h); } }
    const it = document.createElement('div');
    it.className = 'item' + (pk.channel && pk.channel.id === c.id ? ' sel' : ''); it.style.setProperty('--i', Math.min(i, 30));
    it.innerHTML = (c.stage ? '<span style="flex:none">🎙️</span>' : '<svg class="ci"><use href="#i-spk"/></svg>') + '<span>' + esc(c.name) + '</span>';
    it.onclick = () => {
      SFX.toggleSw(true);
      pk.channel = c; $('st2t').textContent = c.name;
      $('mGrid').querySelectorAll('.item').forEach(n => n.classList.remove('sel')); it.classList.add('sel');
      $('mJoin').disabled = false;
    };
    it.ondblclick = () => { pk.channel = c; $('mJoin').click(); };
    $('mGrid').appendChild(it);
  });
}
$('mSearch').oninput = () => { if (!pk) return; if (pk.step === 0) drawAccs(); else if (pk.step === 1) { if (pk.guilds) drawGuilds(); } else if (pk.channels) drawChannels(); };
$('st0').onclick = () => { if (!pk || !pk.bulk) return; SFX.click(); setStep(0); drawAccs(); };
$('st1').onclick = () => { if (!pk || (pk.bulk && !pk.sel.size)) return; SFX.click(); goGuilds(); };
$('st2').onclick = () => { if (!pk || !pk.guild) return; SFX.click(); setStep(2); loadChannels(); };
function goGuilds(){
  if (pk.bulk) {
    const first = pk.all.find(a => pk.sel.has(a.id));
    if (!pk.src || !pk.sel.has(pk.src.id)) { pk.src = first; pk.guilds = null; pk.guild = null; pk.channels = null; pk.channel = null; $('st1t').textContent = 'السيرفر'; $('st2t').textContent = 'الروم'; }
  }
  setStep(1); loadGuilds();
}
$('mClose').onclick = $('mCancel').onclick = () => { SFX.click(); closePicker(); };
document.querySelector('#modal .bd').onclick = closePicker;

$('mJoin').onclick = async () => {
  if (!pk) return;
  if (pk.step === 0) { if (pk.sel.size) { SFX.click(); goGuilds(); } return; }
  if (!pk.guild || !pk.channel) return;
  const body = { guildId: pk.guild.id, guildName: pk.guild.name, channelId: pk.channel.id, channelName: pk.channel.name };
  $('mJoin').disabled = true;
  try {
    if (pk.bulk) {
      const r = await call('/api/bulk/join', Object.assign({ ids: [...pk.sel] }, body));
      SFX.success(); closePicker(); emberBurst(innerWidth/2, innerHeight/2, 90);
      if (r.joined.length) toast('جاري إدخال ' + r.joined.length + ' حساب إلى ' + body.channelName + ' (واحد ورا الثاني)', 'ok');
      if (r.skipped.length) toast('تخطيت (مو داخلين السيرفر أو التوكن خربان): ' + r.skipped.join('، '), 'bad');
    } else {
      const acc = pk.src;
      await call('/api/accounts/' + acc.id + '/join', body);
      SFX.click(); closePicker();
      const card = document.querySelector('[data-id="' + acc.id + '"]');
      if (card) { const rc = card.getBoundingClientRect(); emberBurst(rc.left + rc.width/2, rc.top + rc.height/2, 50); }
      toast('جاري إدخال ' + acc.username + ' إلى ' + body.channelName + '...');
    }
    setTimeout(refresh, 1200);
  } catch (e) { SFX.error(); if (e.message) toast(e.message, 'bad'); if (pk) $('mJoin').disabled = false; }
};

$('bulkBtn').onclick = () => {
  if (!accs.length) { SFX.error(); return toast('ما عندك حسابات', 'bad'); }
  SFX.open(); openPicker(accs.slice(), true);
};
$('stopAll').onclick = async () => {
  if (!accs.some(a => a.running)) return toast('ما فيه حسابات شغالة');
  if (!confirm('توقف كل الحسابات الشغالة؟')) return;
  SFX.click();
  try { const r = await call('/api/bulk/stop', {}); toast('تم إيقاف ' + r.stopped + ' حساب'); setTimeout(refresh, 1200); } catch (e) { if (e.message) toast(e.message, 'bad'); }
};

/* ================= ACCOUNT SETTINGS MODAL ================= */
let ac = null;
function openAcc(a){
  ac = { id: a.id, presence: a.presence };
  $('aAv').innerHTML = avHtml(a); $('aName').textContent = a.username;
  $('aYield').checked = a.yieldToMe !== false; $('aAuto').checked = a.autoRejoin; $('aDv').value = a.rejoinDelay.v; $('aDu').value = a.rejoinDelay.u;
  $('aDelayWrap').classList.toggle('hide', !a.autoRejoin);
  $('aEmoji').value = a.customEmoji || ''; $('aText').value = a.customText || '';
  $('aSch').checked = !!(a.schedule && a.schedule.on);
  $('aStart').value = (a.schedule && a.schedule.start) || '20:00'; $('aEnd').value = (a.schedule && a.schedule.end) || '04:00';
  $('aSchWrap').classList.toggle('hide', !$('aSch').checked);
  $('aTz').textContent = 'الأوقات بتوقيت ' + ((ME && ME.tz) || '') + '. إذا وقت الطلوع أصغر من وقت الدخول، معناها يطلع اليوم اللي بعده (مثلاً 20:00 ← 04:00).';
  markPres(); markPresets();
  $('amodal').classList.add('open');
}
function markPres(){ document.querySelectorAll('#aPres button').forEach(b => b.classList.toggle('act', b.dataset.p === ac.presence)); }
function markPresets(){ document.querySelectorAll('#aPresets .chip').forEach(c => c.classList.toggle('gold', c.dataset.v === String($('aDv').value) && c.dataset.u === $('aDu').value)); }
function closeAcc(){ $('amodal').classList.remove('open'); ac = null; }
$('aPres').onclick = (e) => { const b = e.target.closest('button'); if (!b || !ac) return; SFX.toggleSw(true); ac.presence = b.dataset.p; markPres(); };
$('aPresets').onclick = (e) => { const c = e.target.closest('.chip'); if (!c) return; SFX.toggleSw(true); $('aDv').value = c.dataset.v; $('aDu').value = c.dataset.u; markPresets(); };
$('aDv').oninput = $('aDu').onchange = markPresets;
$('aYield').onchange = () => SFX.toggleSw($('aYield').checked);
$('aAuto').onchange = () => { SFX.toggleSw($('aAuto').checked); $('aDelayWrap').classList.toggle('hide', !$('aAuto').checked); };
$('aSch').onchange = () => { SFX.toggleSw($('aSch').checked); $('aSchWrap').classList.toggle('hide', !$('aSch').checked); };
$('aClose').onclick = $('aCancel').onclick = () => { SFX.click(); closeAcc(); };
document.querySelector('#amodal .bd').onclick = closeAcc;
$('aSave').onclick = async () => {
  if (!ac) return;
  const body = {
    autoRejoin: $('aAuto').checked, yieldToMe: $('aYield').checked,
    rejoinDelay: { v: parseInt($('aDv').value, 10) || 5, u: $('aDu').value },
    presence: ac.presence, customEmoji: $('aEmoji').value, customText: $('aText').value,
    schedule: { on: $('aSch').checked, start: $('aStart').value, end: $('aEnd').value },
  };
  $('aSave').disabled = true;
  try { await call('/api/accounts/' + ac.id + '/settings', body); SFX.success(); toast('تم حفظ الإعدادات', 'ok'); closeAcc(); refresh(); }
  catch (e) { SFX.error(); if (e.message) toast(e.message, 'bad'); }
  $('aSave').disabled = false;
};
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { if (pk) closePicker(); if (ac) closeAcc(); } });

/* ================= ADD ACCOUNTS ================= */
$('addBtn').onclick = async () => {
  const btn = $('addBtn'); if (!$('tk').value.trim()) { SFX.error(); toast('حط توكن أول', 'bad'); return; }
  btn.disabled = true; SFX.click(); toast('جاري فحص التوكنات...');
  try {
    const r = await call('/api/accounts', { tokens: $('tk').value });
    $('tk').value = '';
    if (r.added.length) { SFX.success(); toast('تمت إضافة: ' + r.added.join('، '), 'ok');
      const b = btn.getBoundingClientRect(); emberBurst(b.left + b.width/2, b.top, 60); }
    if (r.failed.length) { if (!r.added.length) SFX.error(); toast('فشل: ' + r.failed.join('، '), 'bad'); }
    refresh();
  } catch (e) { SFX.error(); if (e.message) toast(e.message, 'bad'); }
  btn.disabled = false;
};

/* ================= LOG ================= */
const EV_ICON = { join: '🟢', rejoin: '🔁', kick: '🔴', token: '⛔', moved: '🟠', sched: '⏰', role: '🛡️', info: 'ℹ️', yield: '🤝', back: '↩️' };
async function loadLog(){
  try {
    const ev = await call('/api/events');
    $('logRows').innerHTML = ev.length ? ev.map((e, i) =>
      '<div class="row" style="--i:' + Math.min(i, 25) + '"><div class="ic ' + esc(e.type) + '">' + (EV_ICON[e.type] || '•') + '</div>' +
      '<div class="tx">' + (e.name ? '<b>' + esc(e.name) + '</b> · ' : '') + esc(e.text) + '</div><div class="tm">' + esc(when(e.t)) + '</div></div>'
    ).join('') : '<div class="empty">ما فيه أحداث للحين</div>';
  } catch {}
}
setInterval(() => { if (authed && view === 'log') loadLog(); }, 6000);

/* ================= MEMBERS (admin) ================= */
async function loadMembers(){
  try {
    const ms = await call('/api/admin/members');
    $('memCount').textContent = ms.length + ' عضو';
    $('memRows').innerHTML = ms.length ? '' : '<div class="empty">ما فيه أعضاء للحين. لما أحد عنده الرتبة يسجل دخول بديسكورد، بيطلع هنا.</div>';
    ms.forEach((m, i) => {
      const r = document.createElement('div'); r.className = 'row'; r.style.setProperty('--i', i);
      r.innerHTML = '<div class="av">' + avHtml(m) + '</div><div class="tx"><b>' + esc(m.username || m.id) + '</b>' +
        (m.totalMs > 0 ? ' ' + tierChip(m.totalMs) : '') +
        (m.banned ? '<span class="pill bad">محظور</span>' : '') + (m.revoked ? '<span class="pill bad">انسحبت رتبته</span>' : '<span class="pill ok">نشط</span>') + (m.hasPass ? '' : '<span class="pill">بدون كلمة سر</span>') +
        '<div class="muted">' + m.accounts + ' حساب · ' + m.live + ' في الرومات' + (m.lastLogin ? ' · آخر دخول ' + esc(when(m.lastLogin)) : '') + '</div></div>' +
        '<div class="acts"><button class="btn ghost rs">تصفير كلمة السر</button><button class="btn danger bn">' + (m.banned ? 'فك الحظر' : 'حظر') + '</button><button class="btn danger dl">حذف</button></div>';
      r.querySelector('.rs').onclick = async () => {
        if (!confirm('تصفر كلمة سر ' + m.username + '؟ بيطلع من الموقع، ولما يدخل مرة ثانية بديسكورد يسوي كلمة سر جديدة.')) return;
        try { await call('/api/admin/members/' + m.id + '/reset', {}); SFX.success(); toast('تم التصفير', 'ok'); loadMembers(); } catch (e) { if (e.message) toast(e.message, 'bad'); }
      };
      r.querySelector('.bn').onclick = async () => {
        if (m.banned) {
          try { await call('/api/admin/bans/' + m.id, {}, 'DELETE'); SFX.success(); toast('تم فك الحظر', 'ok'); loadMembers(); } catch (e) { if (e.message) toast(e.message, 'bad'); }
          return;
        }
        if (!confirm('تحظر ' + m.username + '؟ بيطلع من الموقع وتوقف حساباته، وما يقدر يدخل مرة ثانية.')) return;
        try { await call('/api/admin/bans', { id: m.id, username: m.username }); SFX.success(); toast('تم الحظر', 'ok'); loadMembers(); } catch (e) { if (e.message) toast(e.message, 'bad'); }
      };
      r.querySelector('.dl').onclick = async () => {
        if (!confirm('تحذف ' + m.username + ' وكل حساباته (' + m.accounts + ') من الموقع؟')) return;
        try { await call('/api/admin/members/' + m.id, {}, 'DELETE'); SFX.click(); toast('تم الحذف'); loadMembers(); refresh(); } catch (e) { if (e.message) toast(e.message, 'bad'); }
      };
      $('memRows').appendChild(r);
    });
  } catch {}
  loadBans();
}
async function loadBans(){
  try {
    const bs = await call('/api/admin/bans');
    $('banCount').textContent = bs.length ? bs.length + ' محظور' : '';
    $('banRows').innerHTML = bs.length ? '' : '<div class="empty">ما فيه أحد محظور</div>';
    bs.forEach((b, i) => {
      const r = document.createElement('div'); r.className = 'row'; r.style.setProperty('--i', i);
      r.innerHTML = '<div class="tx"><b>' + esc(b.username || b.id) + '</b><span class="pill bad">محظور</span><div class="muted">ID: ' + esc(b.id) + (b.reason ? ' · ' + esc(b.reason) : '') + ' · ' + esc(when(b.at)) + '</div></div><div class="acts"><button class="btn ghost ub">فك الحظر</button></div>';
      r.querySelector('.ub').onclick = async () => {
        try { await call('/api/admin/bans/' + b.id, {}, 'DELETE'); SFX.success(); toast('تم فك الحظر', 'ok'); loadMembers(); } catch (e) { if (e.message) toast(e.message, 'bad'); }
      };
      $('banRows').appendChild(r);
    });
  } catch {}
}
$('banAdd').onclick = async () => {
  const id = $('banId').value.trim();
  if (!/^\\d{5,25}$/.test(id)) return toast('الأيدي غير صحيح', 'bad');
  if (!confirm('تحظر هذا الشخص؟ ما راح يقدر يدخل الموقع لين تفك عنه الحظر.')) return;
  try { await call('/api/admin/bans', { id, reason: $('banReason').value.trim() }); SFX.success(); toast('تم الحظر', 'ok'); $('banId').value = ''; $('banReason').value = ''; loadMembers(); }
  catch (e) { if (e.message) toast(e.message, 'bad'); }
};

/* ================= SETTINGS ================= */
let gsel = null;

/* ================= SETTINGS (everyone) ================= */
async function loadSettings(){
  try { const w = await call('/api/webhook'); $('whUrl').value = w.url || ''; } catch {}
  $('whNote').textContent = ME.kind === 'admin'
    ? 'هذا الويب هوك العام: يوصله تنبيه عن كل الحسابات وكل الأعضاء، ويوصله تنبيه لما أحد يدخل كأدمن.'
    : 'حط رابط Webhook من روم خاص فيك، ويوصلك تنبيه لما حساباتك تدخل أو تنطرد أو يخرب توكنها.';
  Theme.apply(Theme.cur);
  $('volR').value = Math.round(SFX.vol * 100); $('volV').textContent = Math.round(SFX.vol * 100) + '%';
}
$('thmLocal').onclick = (e) => {
  const b = e.target.closest('.thm'); if (!b) return;
  Theme.setLocal(b.dataset.t); SFX.hero(); emberBurst(innerWidth/2, innerHeight/2, 80); toast('تم تغيير الثيم: ' + Theme.info[b.dataset.t].name, 'ok');
};
$('volR').oninput = () => { SFX.setVol($('volR').value / 100); $('volV').textContent = $('volR').value + '%'; };
$('volR').onchange = () => SFX.click();

/* ================= ADMIN TAB ================= */
let gate = { guildId: '', guildName: '', roles: [] };
async function saveGate(g, msg){
  await call('/api/admin/settings', { gate: { guildId: g.guildId, guildName: g.guildName, roles: g.roles.map(r => ({ id: r.id, name: r.name, color: r.color })) } });
  SFX.success(); toast(msg || 'تم الحفظ', 'ok'); loadAdmin();
}
function drawGate(){
  const el = $('curRole'); el.innerHTML = '';
  if (!gate.roles.length) { el.innerHTML = '<span class="muted">ما فيه رتب، يعني دخول الأعضاء مقفل</span>'; return; }
  gate.roles.forEach(r => {
    const c = document.createElement('span'); c.className = 'rolechip';
    c.innerHTML = '<i style="background:' + esc(r.hex) + ';color:' + esc(r.hex) + '"></i><span>' + esc(r.name || r.id) + '</span><button class="rm" title="إزالة">×</button>';
    c.querySelector('.rm').onclick = async () => {
      try { await saveGate({ ...gate, roles: gate.roles.filter(x => x.id !== r.id) }, 'تمت إزالة الرتبة'); } catch (e) { if (e.message) toast(e.message, 'bad'); }
    };
    el.appendChild(c);
  });
  if (gate.guildName) { const s = document.createElement('span'); s.className = 'muted'; s.textContent = 'في ' + gate.guildName; el.appendChild(s); }
}
async function addRole(gid, gname, r){
  let g = { ...gate };
  if (g.guildId && g.guildId !== gid && g.roles.length) {
    if (!confirm('الرتب الحالية من سيرفر ثاني. تبدلها برتبة هذا السيرفر؟')) return;
    g = { guildId: gid, guildName: gname, roles: [] };
  }
  g.guildId = gid; g.guildName = gname || g.guildName;
  if (g.roles.some(x => x.id === r.id)) g.roles = g.roles.filter(x => x.id !== r.id);
  else g.roles = g.roles.concat([r]);
  try { await saveGate(g, 'تم تحديث الرتب'); } catch (e) { if (e.message) toast(e.message, 'bad'); }
}
let admPoll = null;
async function loadLogins(){
  try {
    const list = await call('/api/admin/logins');
    $('loginsCount').textContent = list.length ? list.length + ' طلب' : '';
    $('loginsPanel').classList.toggle('hide', !list.length);
    $('loginsRows').innerHTML = '';
    list.forEach((r, i) => {
      const row = document.createElement('div'); row.className = 'row'; row.style.setProperty('--i', i);
      row.innerHTML = '<div class="tx"><b>جهاز غير معروف</b><span class="pendbadge">بانتظار الموافقة</span><div class="muted">IP: ' + esc(r.ip) + ' · ' + esc(when(r.at)) + '</div></div>' +
        '<div class="acts"><button class="btn gold ap">موافقة</button><button class="btn danger dn">رفض</button></div>';
      row.querySelector('.ap').onclick = async () => {
        if (!confirm('توافق على دخول أدمن من هذا الجهاز؟ بيصير جهاز موثوق بعدها.')) return;
        try { await call('/api/admin/logins/' + r.reqId, {}); SFX.success(); toast('تمت الموافقة', 'ok'); loadLogins(); loadDevices(); } catch (e) { if (e.message) toast(e.message, 'bad'); }
      };
      row.querySelector('.dn').onclick = async () => {
        try { await call('/api/admin/logins/' + r.reqId, {}, 'DELETE'); toast('تم الرفض'); loadLogins(); } catch (e) { if (e.message) toast(e.message, 'bad'); }
      };
      $('loginsRows').appendChild(row);
    });
  } catch {}
}
async function loadDevices(){
  try {
    const list = await call('/api/admin/devices');
    $('devCount').textContent = list.length + ' جهاز';
    $('devRows').innerHTML = list.length ? '' : '<div class="empty">ما فيه أجهزة موثوقة بعد</div>';
    list.forEach((d, i) => {
      const row = document.createElement('div'); row.className = 'row'; row.style.setProperty('--i', i);
      row.innerHTML = '<div class="tx"><b>' + esc(d.label || d.id) + '</b>' + (d.thisOne ? '<span class="thisdev">هذا جهازك الحين</span>' : '') +
        '<div class="muted">أُضيف ' + esc(when(d.addedAt)) + '</div></div><div class="acts"><button class="btn danger rm"' + (d.thisOne ? ' disabled' : '') + '>إلغاء الثقة</button></div>';
      const btn = row.querySelector('.rm');
      if (!d.thisOne) btn.onclick = async () => {
        if (!confirm('تلغي الثقة بهذا الجهاز؟ أي جلسة أدمن شغالة عليه تنطرد فوراً.')) return;
        try { await call('/api/admin/devices/' + d.full, {}, 'DELETE'); SFX.click(); toast('تم الإلغاء'); loadDevices(); } catch (e) { if (e.message) toast(e.message, 'bad'); }
      };
      $('devRows').appendChild(row);
    });
  } catch {}
}
async function loadAdmin(){
  if (!ME || ME.kind !== 'admin') return;
  loadMembers(); loadLogins(); loadDevices();
  try {
    const s = await call('/api/admin/settings');
    $('clanName').value = (s.clan && s.clan.name) || ''; $('clanMotto').value = (s.clan && s.clan.motto) || '';
    if (s.announcement) { $('annText').value = s.announcement.text; document.querySelectorAll('#annColor button').forEach(b => b.classList.toggle('act', b.dataset.c === s.announcement.color)); }
  } catch {}
  if (!admPoll) admPoll = setInterval(() => { if (view === 'adm') loadLogins(); }, 8000);
  try {
    const s = await call('/api/admin/settings');
    gate = { guildId: s.gate.guildId, guildName: s.gate.guildName, roles: s.gate.roles };
    $('weakWarn').innerHTML = s.weakPass ? '<div class="callout">⚠️ كلمة سر الأدمن قصيرة. غيّرها من هنا لكلمة 12 خانة أو أكثر.</div>' : '<div class="callout ok">✓ كلمة سر الأدمن قوية' + (s.adminCustom ? ' (محفوظة في الموقع).' : '.') + '</div>';
    $('oauthState').innerHTML = s.oauth
      ? '<div class="callout ok">✓ دخول ديسكورد مفعّل.</div>'
      : '<div class="callout">دخول ديسكورد مو مفعّل للحين. لازم تضيف <code>DISCORD_CLIENT_ID</code> و <code>DISCORD_CLIENT_SECRET</code> في Railway، وتحط رابط الـ Redirect هذا في Discord Developer Portal:' +
        '<div class="copyline"><code id="cbUrl">' + esc(s.callback) + '</code><button class="btn ghost" id="cbCopy">نسخ</button></div></div>';
    const cb = $('cbCopy'); if (cb) cb.onclick = () => copyText(s.callback);
    drawGate();
    $('maxPer').value = s.maxPerMember;
    $('gGid').value = s.gate.guildId || '';
    Theme.setServerDefault(s.theme);
    $('gAcc').innerHTML = '<option value="">اختر حساب</option>' + accs.filter(a => a.status !== 'invalid token').map(a => '<option value="' + esc(a.id) + '">' + esc(a.username) + '</option>').join('');
    $('gGuild').innerHTML = '<option>السيرفر</option>'; $('gGuild').disabled = true; $('gRolesWrap').classList.add('hide');
  } catch {}
}
$('clanSave').onclick = async () => {
  try { await call('/api/admin/settings', { clan: { name: $('clanName').value.trim(), motto: $('clanMotto').value.trim() } }); SFX.success(); toast('تم حفظ الهوية', 'ok'); refresh(); } catch (e) { if (e.message) toast(e.message, 'bad'); }
};
$('annColor').onclick = (e) => { const b = e.target.closest('button'); if (!b) return; SFX.click(); document.querySelectorAll('#annColor button').forEach(x => x.classList.toggle('act', x === b)); };
$('annPost').onclick = async () => {
  const text = $('annText').value.trim(); if (!text) return toast('اكتب نص الإعلان', 'bad');
  const color = (document.querySelector('#annColor button.act') || {}).dataset ? document.querySelector('#annColor button.act').dataset.c : 'gold';
  try { await call('/api/admin/settings', { announcement: { text, color } }); SFX.success(); toast('تم نشر الإعلان', 'ok'); refresh(); } catch (e) { if (e.message) toast(e.message, 'bad'); }
};
$('annClear').onclick = async () => {
  try { await call('/api/admin/settings', { announcement: null }); $('annText').value = ''; toast('تم إلغاء الإعلان'); refresh(); } catch (e) { if (e.message) toast(e.message, 'bad'); }
};
$('thmDef').onclick = async (e) => {
  const b = e.target.closest('.thm'); if (!b) return;
  try { await call('/api/admin/settings', { theme: b.dataset.t }); Theme.setServerDefault(b.dataset.t); SFX.success(); toast('تم تحديد الثيم الافتراضي', 'ok'); } catch (er) { if (er.message) toast(er.message, 'bad'); }
};
$('apBtn').onclick = async () => {
  const n = $('apNew').value;
  if (n.length < 12) return toast('كلمة سر الأدمن لازم تكون 12 خانة أو أكثر', 'bad');
  if (n !== $('apNew2').value) { SFX.error(); return toast('الكلمتين مو نفس الشي', 'bad'); }
  try { await call('/api/admin/password', { old: $('apOld').value, new: n }); ['apOld', 'apNew', 'apNew2'].forEach(i => { $(i).value = ''; }); SFX.success(); toast('تم تغيير كلمة سر الأدمن', 'ok'); loadAdmin(); }
  catch (e) { SFX.error(); if (e.message) toast(e.message, 'bad'); }
};
$('gAcc').onchange = async () => {
  const id = $('gAcc').value; $('gRolesWrap').classList.add('hide');
  if (!id) { $('gGuild').disabled = true; return; }
  $('gGuild').innerHTML = '<option>جاري التحميل...</option>'; $('gGuild').disabled = true;
  try {
    const g = await call('/api/accounts/' + id + '/guilds');
    $('gGuild').innerHTML = '<option value="">اختر السيرفر</option>' + g.map(x => '<option value="' + esc(x.id) + '">' + esc(x.name) + '</option>').join('');
    $('gGuild').disabled = false;
  } catch (e) { if (e.message) toast(e.message, 'bad'); }
};
$('gGuild').onchange = async () => {
  const gid = $('gGuild').value, acc = $('gAcc').value; if (!gid) return;
  const gname = $('gGuild').selectedOptions[0].textContent;
  $('gRoles').innerHTML = '<span class="muted">جاري التحميل...</span>'; $('gRolesWrap').classList.remove('hide');
  try {
    const roles = await call('/api/admin/roles?account=' + encodeURIComponent(acc) + '&guild=' + encodeURIComponent(gid));
    $('gRoles').innerHTML = '';
    roles.forEach(r => {
      const c = document.createElement('span'); c.className = 'rolechip' + (gate.roles.some(x => x.id === r.id) ? ' sel' : '');
      c.innerHTML = '<i style="background:' + esc(r.hex) + ';color:' + esc(r.hex) + '"></i><span>' + esc(r.name) + '</span>';
      c.onclick = () => addRole(gid, gname, { id: r.id, name: r.name, color: r.color, hex: r.hex });
      $('gRoles').appendChild(c);
    });
    if (!roles.length) $('gRoles').innerHTML = '<span class="muted">ما فيه رتب</span>';
  } catch (e) { $('gRoles').innerHTML = '<span class="muted">' + esc(e.message) + '</span>'; }
};
$('gManual').onclick = async () => {
  const gid = $('gGid').value.trim(), rid = $('gRid').value.trim();
  if (!/^\\d{5,25}$/.test(gid) || !/^\\d{5,25}$/.test(rid)) return toast('الأرقام غير صحيحة', 'bad');
  await addRole(gid, gate.guildName, { id: rid, name: 'رتبة ' + rid.slice(-4), color: 0, hex: '#99aab5' });
  $('gRid').value = '';
};
$('gClear').onclick = async () => {
  if (!confirm('تمسح كل الرتب؟ ما راح يقدر أي عضو يدخل لين تحدد رتب جديدة.')) return;
  try { await saveGate({ guildId: '', guildName: '', roles: [] }, 'تم المسح'); } catch (e) { if (e.message) toast(e.message, 'bad'); }
};
$('maxSave').onclick = async () => {
  try { await call('/api/admin/settings', { maxPerMember: $('maxPer').value }); SFX.success(); toast('تم الحفظ', 'ok'); } catch (e) { if (e.message) toast(e.message, 'bad'); }
};
$('whSave').onclick = async () => {
  try { await call('/api/webhook', { url: $('whUrl').value.trim() }); SFX.success(); toast('تم الحفظ', 'ok'); } catch (e) { SFX.error(); if (e.message) toast(e.message, 'bad'); }
};
$('whTest').onclick = async () => {
  try { await call('/api/webhook/test', {}); toast('أرسلت رسالة تجربة، شيك الروم', 'ok'); } catch (e) { if (e.message) toast(e.message, 'bad'); }
};
$('cpBtn').onclick = async () => {
  if ($('cpNew').value.length < 8) return toast('كلمة السر الجديدة لازم تكون 8 خانات أو أكثر', 'bad');
  try { await call('/api/me/password', { old: $('cpOld').value, new: $('cpNew').value }); $('cpOld').value = ''; $('cpNew').value = ''; SFX.success(); toast('تم تغيير كلمة السر، وانطردت الأجهزة الثانية', 'ok'); }
  catch (e) { SFX.error(); if (e.message) toast(e.message, 'bad'); }
};
$('logoutAll').onclick = async () => {
  if (!confirm('تطلع من الموقع في كل الأجهزة؟')) return;
  try { await call('/api/logout-all', {}); } catch {}
  showLogin();
};
$('expBtn').onclick = async () => {
  SFX.click();
  const o = $('expOut');
  if (!o.classList.contains('hide')) { o.classList.add('hide'); o.textContent = ''; $('cpyBtn').classList.add('hide'); $('expBtn').textContent = 'إظهار النص'; return; }
  try { const r = await call('/api/admin/export'); o.textContent = r.value; o.classList.remove('hide'); $('cpyBtn').classList.remove('hide'); $('expBtn').textContent = 'إخفاء'; } catch {}
};
async function copyText(t){
  try { await navigator.clipboard.writeText(t); SFX.success(); toast('تم النسخ', 'ok'); }
  catch { toast('ما قدرت أنسخ، ظلّل النص وانسخه يدوي', 'bad'); }
}
$('cpyBtn').onclick = () => copyText($('expOut').textContent);

$('logout').onclick = async () => { SFX.click(); try { await call('/api/logout', {}); } catch {} announceLogin(); showLogin(); };
$('sndBtn').onclick = () => { const m = SFX.toggle(); updSndBtn(); if (!m) { SFX.click(); toast('الصوت شغال'); } else toast('الصوت مقفل'); };

function announceLogin(){ try { localStorage.setItem('draco_login', String(Date.now())); } catch {} }
addEventListener('storage', (e) => { if (e.key === 'draco_login') location.reload(); });

/* ---- subtle 3D tilt on account cards (pointer / mouse only) ---- */
(() => {
  const list = $('list'); if (!list) return;
  let active = null;
  list.addEventListener('pointermove', (e) => {
    if (e.pointerType === 'touch') return;
    const card = e.target.closest('.acard'); if (!card) { if (active) { active.style.setProperty('--rx', '0deg'); active.style.setProperty('--ry', '0deg'); active = null; } return; }
    const r = card.getBoundingClientRect();
    const px = (e.clientX - r.left) / r.width - .5, py = (e.clientY - r.top) / r.height - .5;
    card.style.setProperty('--ry', (px * 9).toFixed(2) + 'deg');
    card.style.setProperty('--rx', (-py * 9).toFixed(2) + 'deg');
    active = card;
  });
  list.addEventListener('pointerleave', () => { if (active) { active.style.setProperty('--rx', '0deg'); active.style.setProperty('--ry', '0deg'); active = null; } });
})();

/* ================= BOOT ================= */
async function boot(afterLogin){
  try { ME = await call('/api/me'); } catch { return false; }
  if (ME.kind === 'pending') { showPendingAdmin(); return false; }
  showApp();
  if (afterLogin) setView('acc');
  await refresh();
  return true;
}
(async () => {
  const qs = new URLSearchParams(location.search);
  const minSplash = new Promise(r => setTimeout(r, 1900));
  try { const pb = await (await fetch('/api/public', { credentials: 'same-origin' })).json(); if (pb && pb.theme) Theme.setServerDefault(pb.theme); if (pb && pb.clanName !== undefined) Theme.setClan(pb.clanName, pb.clanMotto); } catch {}
  let ok = false, mode = 'login';
  if (qs.get('step') === 'pass') mode = 'pass';
  else if (qs.get('denied')) mode = 'denied';
  else {
    try { ME = await (await fetch('/api/me', { credentials: 'same-origin' })).json(); ok = !!(ME && ME.kind); } catch {}
  }
  await minSplash;
  if (mode === 'pass') showPassStep();
  else if (mode === 'denied') showDenied(qs.get('denied'));
  else if (ok && ME && ME.kind === 'pending') { showPendingAdmin(); }
  else if (ok) { showApp(); await refresh(); document.addEventListener('pointerdown', () => SFX.ambient(), { once: true }); }
  else {
    await showLogin();
    const err = qs.get('err');
    if (err) {
      const msg = { oauth: 'دخول ديسكورد مو جاهز أو صار خطأ، جرب مرة ثانية', state: 'انتهت صلاحية الطلب، جرب مرة ثانية', cancel: 'لغيت تسجيل الدخول', rate: 'محاولات كثيرة، انتظر شوي' }[err];
      if (msg) toast(msg, 'bad');
      history.replaceState(null, '', '/');
    }
  }
  $('splash').classList.add('done');
  setTimeout(() => { const s = $('splash'); if (s) s.remove(); }, 1000);
  setInterval(() => { if (authed) refresh(); }, 4000);
})();
</script>
</body></html>`;
