// DRACO - Discord AFK Voice Panel (multi account, clan members, multi-role gate, bans)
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
const WEAK_ADMIN_PASS = SITE_PASSWORD.length < 12;
if (WEAK_ADMIN_PASS) console.warn('WARNING: SITE_PASSWORD is short. Use 12+ characters.');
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
function normDelay(d) {
  const u = d && UNIT_MS[d.u] ? d.u : 's';
  let v = Math.floor(Number(d && d.v));
  if (!Number.isFinite(v) || v < 1) v = 5;
  let ms = v * UNIT_MS[u];
  if (ms < 5000) { ms = 5000; v = Math.ceil(5000 / UNIT_MS[u]); }
  if (ms > 62 * 86400000) v = Math.floor(62 * 86400000 / UNIT_MS[u]);
  return { v, u };
}
const delayMs = (d) => { const n = normDelay(d); return Math.max(5000, n.v * UNIT_MS[n.u]); };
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
let settings = { gate: { guildId: '', guildName: '', roles: [] }, maxPerMember: 5, webhook: '', bans: [] };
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
        body: JSON.stringify({ username: 'DRACO', embeds: [embed] }),
      });
      if (r.status === 429) { const j = await r.json().catch(() => ({})); await sleep((j.retry_after || 2) * 1000); }
    } catch {}
    await sleep(1100);
  }
  whBusy = false;
}

// ---------------- event log ----------------
const EV_COLOR = { join: 0x46e08f, kick: 0xff4040, token: 0xff4040, moved: 0xffb020, sched: 0xe8b45a, role: 0xee5a24, info: 0xa8907c, rejoin: 0x46e08f };
const EV_TITLE = { join: '🟢 دخل الروم', kick: '🔴 انطرد / فصل من الروم', token: '⛔ التوكن غير صالح', moved: '🟠 انسحب لروم ثاني', sched: '⏰ الجدولة', role: '🛡️ الرتبة', info: 'ℹ️', rejoin: '🔁 رجع للروم' };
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
    footer: { text: 'DRACO' },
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
    this.stats = cfg.stats || { totalMs: 0, dayKey: '', dayMs: 0 };
    this.rejoinDelay = normDelay(cfg.rejoinDelay || { v: 5, u: 's' });
    this.rejoinAt = Number(cfg.rejoinAt) || 0;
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
      schedule: this.schedule, stats: this.stats, rejoinDelay: this.rejoinDelay, rejoinAt: this.rejoinAt,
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
      stats: { totalMs: this.stats.totalMs, dayMs: this.stats.dayKey === today ? this.stats.dayMs : 0, since: this.voiceSince },
      owner: this.owner,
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
    this.running = true; this._announced = false; this.rejoinAt = 0;
    if (this.status === 'left' || this.status === 'waiting') this.status = 'idle';
    if (this.ws && this.ws.readyState === 1 && this.status === 'connected') this.joinVoice();
    else this.connect();
    save();
  }

  stop() {
    this.running = false; this.rejoinAt = 0;
    if (this.target) this.send(4, { guild_id: this.target.guildId, channel_id: null, self_mute: false, self_deaf: false });
    this.setInVoice(false);
    setTimeout(() => { if (!this.running) { this.closeSocket(); if (this.status !== 'invalid token') this.status = 'idle'; } }, 1000);
    save();
  }

  // wait the configured delay, then go back to the room
  scheduleRejoin() {
    const ms = delayMs(this.rejoinDelay);
    this.rejoinAt = Date.now() + ms;
    if (ms > 120000) {
      // long wait: drop the connection to save resources, reconnect when it's time
      this.status = 'waiting';
      setTimeout(() => { if (this.running && this.status === 'waiting') this.closeSocket(); }, 500);
    }
    save();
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
        if (p.t === 'READY') {
          this.userId = p.d.user.id;
          this.username = p.d.user.username;
          this.status = 'connected';
          if (!(this.rejoinAt > Date.now())) this.joinVoice();
        } else if (p.t === 'VOICE_STATE_UPDATE' && p.d.user_id === this.userId && this.target) {
          const ch = p.d.channel_id;
          if (ch === this.target.channelId) {
            if (!this.inVoice) {
              const quick = this._announced && this._leftAt && Date.now() - this._leftAt < 90000;
              this.setInVoice(true);
              if (!this._announced) log(this, 'join', 'دخل ' + (this.target.channelName || 'الروم') + (this.target.guildName ? ' في ' + this.target.guildName : ''));
              else if (!quick) log(this, 'rejoin', 'رجع للروم بعد انقطاع');
              this._announced = true;
            }
          } else {
            const wasIn = this.inVoice;
            this.setInVoice(false);
            if (!this.running) return;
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
  if (settings.gate.roleId && !settings.gate.roles.some((r) => r.id === settings.gate.roleId)) {
    settings.gate.roles.push({ id: settings.gate.roleId, name: settings.gate.roleName || '', color: Number(settings.gate.roleColor) || 0 });
  }
  delete settings.gate.roleId; delete settings.gate.roleName; delete settings.gate.roleColor;
  if (!Array.isArray(settings.bans)) settings.bans = [];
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
    if (a.ws && a.ws.readyState === 1 && a.status === 'connected') a.joinVoice();
    else { a.status = 'connecting'; setTimeout(() => { if (a.running) a.connect(); }, (k++) * 6000); }
    save();
  }
}, 3000);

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
function isBanned(id) { return settings.bans.some((b) => b.id === String(id)); }
function enforceBan(id) {
  for (const [sid, s] of sessions) if (s.kind === 'member' && s.id === id) sessions.delete(sid);
  for (const [pid, pd] of pending) if (pd.id === id) pending.delete(pid);
  accounts.filter((a) => a.owner === id && a.running).forEach((a) => a.stop());
}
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
      return json(res, 200, { discordLogin: OAUTH_ON && settings.gate.roles.length > 0, roles: publicRole() });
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
      if (typeof password !== 'string' || !password || password.length > 200 || !safeEqual(password, SITE_PASSWORD)) {
        lb.n++; failGlobal();
        await sleep(400 + Math.random() * 400);
        return json(res, 401, { error: 'كلمة السر غلط (باقي ' + Math.max(0, 5 - lb.n) + ' محاولات)' });
      }
      lb.n = 0;
      const sid = newSid();
      sessions.set(sid, { kind: 'admin', id: 'admin', exp: Date.now() + SESSION_MS });
      log(null, 'info', 'دخول الأدمن من IP ' + clientIp(req), { name: 'الأدمن', webhook: true });
      return json(res, 200, { ok: true }, { 'Set-Cookie': ck('sid', sid, SESSION_MS / 1000) });
    }

    if (!p.startsWith('/api/')) { res.writeHead(404); return res.end(); }
    if (!sess) return json(res, 401, { error: 'unauthorized' });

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
      if (isAdmin) return json(res, 400, { error: 'كلمة سر الأدمن تتغير من متغير SITE_PASSWORD في الاستضافة' });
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
      return json(res, 200, { now: Date.now(), who: sess.kind + ':' + sess.id, accounts: visible().map((a) => a.view(isAdmin)) });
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
      webhook(w, { title: '🐉 DRACO', description: 'التنبيهات شغالة! بيوصلك هنا كل جديد عن حساباتك.', color: 0xe8b45a, timestamp: new Date().toISOString() });
      return json(res, 200, { ok: true });
    }

    // ---------- admin ----------
    if (p.startsWith('/api/admin/')) {
      if (!isAdmin) return json(res, 403, { error: 'للأدمن بس' });

      if (req.method === 'GET' && p === '/api/admin/settings') {
        return json(res, 200, {
          gate: { guildId: settings.gate.guildId, guildName: settings.gate.guildName, roles: settings.gate.roles.map((r) => ({ id: r.id, name: r.name, color: r.color, hex: roleHex(r.color) })) }, maxPerMember: settings.maxPerMember,
          oauth: OAUTH_ON, callback: baseUrl(req) + '/auth/callback', tz: TZ, weakPass: WEAK_ADMIN_PASS,
          sessions: sessions.size,
        });
      }
      if (req.method === 'POST' && p === '/api/admin/settings') {
        const b = await readBody(req);
        if (b.gate) {
          const g = b.gate;
          const list = Array.isArray(g.roles) ? g.roles : [];
          if ((g.guildId && !isId(g.guildId)) || list.length > 25 || list.some((r) => !r || !isId(r.id))) return json(res, 400, { error: 'الأرقام غير صحيحة' });
          if (list.length && !g.guildId) return json(res, 400, { error: 'لازم تحدد السيرفر' });
          const seen = new Set(), roles = [];
          for (const r of list) {
            if (seen.has(String(r.id))) continue;
            seen.add(String(r.id));
            roles.push({ id: String(r.id), name: String(r.name || '').slice(0, 100), color: Number(r.color) || 0 });
          }
          settings.gate = {
            guildId: roles.length ? String(g.guildId) : '',
            guildName: roles.length ? String(g.guildName || '').slice(0, 100) : '',
            roles,
          };
          members.forEach((m) => { m.lastCheck = 0; });
          log(null, 'role', roles.length ? 'تم تحديث رتب الدخول: ' + roles.map((r) => r.name || r.id).join('، ') : 'تم إلغاء رتب الدخول', { name: 'الأدمن', webhook: false });
        }
        if (b.maxPerMember !== undefined) settings.maxPerMember = Math.max(0, Math.min(50, parseInt(b.maxPerMember, 10) || 0));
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
        return json(res, 200, members.map((m) => ({
          id: m.id, username: m.username, avatar: m.avatar, lastLogin: m.lastLogin, revoked: !!m.revoked, banned: isBanned(m.id), hasPass: !!m.passHash,
          accounts: accounts.filter((a) => a.owner === m.id).length,
          live: accounts.filter((a) => a.owner === m.id && a.inVoice).length,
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
  console.log('DRACO running on port ' + PORT + (OAUTH_ON ? ' (Discord login ON)' : ' (Discord login OFF)'));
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
<meta name="theme-color" content="#060303">
<meta name="referrer" content="no-referrer">
<title>DRACO</title>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'%3E%3Cpath d='M8 50Q50 8 92 50Q50 92 8 50Z' fill='%23f5b041'/%3E%3Cpath d='M50 22Q58 50 50 78Q42 50 50 22Z' fill='%23100'/%3E%3C/svg%3E">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Cinzel+Decorative:wght@700;900&family=Cinzel:wght@500;700&family=Cairo:wght@400;600;700;800&display=swap" rel="stylesheet">
<style>
  @property --ang{syntax:'<angle>';inherits:false;initial-value:0deg}
  :root{
    --bg:#060303; --panel:rgba(20,9,8,.78); --panel2:rgba(10,5,4,.9);
    --line:rgba(214,162,74,.18); --line2:rgba(214,162,74,.42);
    --txt:#f7ecdb; --mut:#a8907c; --dim:#6d5748;
    --gold:#e8b45a; --gold2:#ffdc93; --ember:#ee5a24; --ember2:#ff8a3d; --blood:#7a0f0f;
    --ok:#46e08f; --warn:#ffb020; --bad:#ff4040;
    --r:16px;
  }
  *{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
  html{background:var(--bg)}
  body{margin:0;min-height:100vh;color:var(--txt);font-family:'Cairo',system-ui,sans-serif;overflow-x:hidden;
    background:
      radial-gradient(ellipse 70% 45% at 50% -8%, rgba(190,35,12,.42), transparent 70%),
      radial-gradient(ellipse 50% 35% at 85% 105%, rgba(150,25,10,.28), transparent 70%),
      radial-gradient(ellipse 50% 35% at 10% 100%, rgba(120,20,10,.22), transparent 70%),
      var(--bg);
    background-attachment:fixed}
  body:after{content:"";position:fixed;inset:0;pointer-events:none;z-index:0;
    background:radial-gradient(ellipse at center, transparent 55%, rgba(0,0,0,.65) 100%)}
  #embers{position:fixed;inset:0;pointer-events:none;z-index:0}
  .hide{display:none!important}

  /* ================= SPLASH ================= */
  #splash{position:fixed;inset:0;z-index:50;display:grid;place-items:center;background:#030101;
    transition:opacity .9s ease, visibility .9s}
  #splash.done{opacity:0;visibility:hidden}
  #splash .in{text-align:center}
  #splash .eye{width:130px;height:130px;animation:eyeOpen 1.3s cubic-bezier(.2,.9,.2,1) both;filter:drop-shadow(0 0 30px rgba(255,110,30,.7))}
  #splash .word{font-family:'Cinzel Decorative',serif;font-weight:900;font-size:54px;letter-spacing:12px;margin-top:10px;direction:ltr}
  #splash .word span{display:inline-block;opacity:0;transform:translateY(18px) scale(.9);filter:blur(6px);
    animation:letter .7s cubic-bezier(.2,.9,.2,1) forwards;
    background:linear-gradient(180deg,#fff4d2,var(--gold2) 35%,var(--gold) 60%,#8f5016);-webkit-background-clip:text;background-clip:text;color:transparent}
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
  .gtext{font-family:'Cinzel Decorative',serif;font-weight:900;
    background:linear-gradient(180deg,#fff3cf 0%,var(--gold2) 30%,var(--gold) 58%,#8f5016 100%);
    -webkit-background-clip:text;background-clip:text;color:transparent;filter:drop-shadow(0 0 16px rgba(232,130,40,.3))}

  .panel{position:relative;background:linear-gradient(160deg,var(--panel),var(--panel2));border:1px solid var(--line);
    border-radius:var(--r);padding:20px;box-shadow:0 14px 50px rgba(0,0,0,.6),inset 0 1px 0 rgba(255,210,140,.06);
    backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px)}
  .panel .crn{position:absolute;width:16px;height:16px;border:2px solid var(--gold);opacity:.75;pointer-events:none}
  .crn.a{top:-1px;right:-1px;border-left:0;border-bottom:0;border-top-right-radius:var(--r)}
  .crn.b{bottom:-1px;left:-1px;border-right:0;border-top:0;border-bottom-left-radius:var(--r)}
  .ptitle{display:flex;align-items:center;gap:10px;margin:0 0 14px;font-size:15px;font-weight:800;color:var(--gold)}
  .ptitle i{width:9px;height:9px;transform:rotate(45deg);background:linear-gradient(135deg,var(--gold2),var(--ember));box-shadow:0 0 10px var(--ember);flex:none}
  .ptitle small{margin-inline-start:auto;color:var(--dim);font-weight:600;font-size:12px}

  input[type=password],input[type=search],textarea{width:100%;padding:12px 14px;border-radius:12px;border:1px solid var(--line);
    background:rgba(0,0,0,.5);color:var(--txt);font-size:14px;font-family:inherit;outline:none;transition:.25s}
  input:focus,textarea:focus{border-color:var(--gold);box-shadow:0 0 0 3px rgba(232,180,90,.14),0 0 22px rgba(238,90,36,.18)}
  textarea{min-height:92px;resize:vertical;-webkit-text-security:disc}
  ::placeholder{color:#6f5a4b}

  .btn{position:relative;overflow:hidden;font-family:inherit;font-weight:800;color:#fff;border:1px solid rgba(255,200,120,.35);border-radius:12px;
    padding:10px 16px;font-size:14px;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:7px;
    background:linear-gradient(180deg,#f36a2e,#b0250d);box-shadow:0 6px 18px rgba(200,50,15,.35),inset 0 1px 0 rgba(255,255,255,.22);
    transition:transform .15s, box-shadow .25s, filter .25s}
  .btn:after{content:"";position:absolute;top:0;bottom:0;width:40%;left:-60%;transform:skewX(-20deg);
    background:linear-gradient(90deg,transparent,rgba(255,240,200,.35),transparent);transition:left .55s}
  .btn:hover:after{left:130%}
  .btn:hover{transform:translateY(-2px);filter:brightness(1.1);box-shadow:0 10px 26px rgba(230,70,20,.5),inset 0 1px 0 rgba(255,255,255,.25)}
  .btn:active{transform:translateY(0) scale(.98)}
  .btn.ghost{background:linear-gradient(180deg,rgba(50,30,24,.9),rgba(22,13,10,.95));border-color:var(--line);box-shadow:none;color:var(--txt)}
  .btn.ghost:hover{border-color:var(--gold);box-shadow:0 0 18px rgba(232,180,90,.18)}
  .btn.gold{background:linear-gradient(180deg,var(--gold2),#b9792a);color:#2a1406;border-color:#ffe6b0;box-shadow:0 6px 20px rgba(232,180,90,.35)}
  .btn.danger{background:linear-gradient(180deg,#c92222,#6a0b0b)}
  .btn.icon{padding:10px 12px}
  .btn:disabled{opacity:.38;cursor:default;transform:none;filter:none}
  .btn svg{width:16px;height:16px;flex:none}
  .w100{width:100%}
  .mt{margin-top:12px}

  /* ================= LOGIN ================= */
  #login{position:relative;z-index:2;min-height:100vh;display:grid;place-items:center;padding:20px}
  #login .panel{width:100%;max-width:410px;text-align:center;padding:34px 26px 28px;animation:rise .8s cubic-bezier(.2,.9,.2,1) both}
  #login .eye{width:110px;height:110px;margin:0 auto 4px;filter:drop-shadow(0 0 22px rgba(255,110,30,.6))}
  #login .gtext{font-size:46px;letter-spacing:9px;direction:ltr}
  #login .tag{font-family:'Cinzel',serif;font-size:11px;letter-spacing:5px;color:var(--mut);margin:6px 0 26px;direction:ltr}
  #login .ptitle{justify-content:center}
  .shake{animation:shake .45s}
  @keyframes shake{20%,60%{transform:translateX(-8px)}40%,80%{transform:translateX(8px)}}
  #flash{position:fixed;inset:0;z-index:40;pointer-events:none;opacity:0;
    background:radial-gradient(circle at center, rgba(255,170,60,.9), rgba(200,40,10,.6) 40%, transparent 75%)}
  #flash.go{animation:flash 1.1s ease-out}
  @keyframes flash{0%{opacity:0;transform:scale(.4)}25%{opacity:1}100%{opacity:0;transform:scale(1.6)}}

  /* ================= APP ================= */
  #app{position:relative;z-index:2;max-width:1180px;margin:auto;padding:18px 16px 30px}
  .top{display:flex;align-items:center;gap:16px;flex-wrap:wrap;padding:6px 0 22px;animation:drop .7s cubic-bezier(.2,.9,.2,1) both}
  .brand{display:flex;align-items:center;gap:14px}
  .brand .eye{width:60px;height:60px;filter:drop-shadow(0 0 14px rgba(255,110,30,.55))}
  .brand .gtext{font-size:32px;letter-spacing:6px;line-height:1;margin:0;direction:ltr}
  .brand .tag{font-family:'Cinzel',serif;font-size:10px;letter-spacing:4px;color:var(--mut);margin-top:6px;direction:ltr;text-align:right}
  .stats{display:flex;gap:10px;margin-inline-start:auto;flex-wrap:wrap}
  .stat{min-width:92px;padding:9px 14px;border-radius:14px;border:1px solid var(--line);background:linear-gradient(160deg,rgba(30,14,10,.8),rgba(10,5,4,.85));text-align:center}
  .stat b{display:block;font-family:'Cinzel',serif;font-size:22px;line-height:1.1;color:var(--gold2)}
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
  #list{display:grid;grid-template-columns:repeat(auto-fill,minmax(310px,1fr));gap:16px}
  .empty{grid-column:1/-1;text-align:center;padding:44px 20px;color:var(--mut)}
  .empty .eye{width:70px;height:70px;margin:0 auto 10px;opacity:.55}

  /* ---- account card ---- */
  .acard{position:relative;border-radius:var(--r);padding:1px;background:var(--line);
    animation:rise .6s cubic-bezier(.2,.9,.2,1) both;animation-delay:calc(var(--i,0) * 70ms);transition:transform .25s}
  .acard:hover{transform:translateY(-3px)}
  .acard.live{background:conic-gradient(from var(--ang), transparent 0deg, var(--ember) 60deg, var(--gold2) 110deg, transparent 170deg, transparent 190deg, var(--ember) 250deg, var(--gold2) 300deg, transparent 360deg);
    animation:rise .6s cubic-bezier(.2,.9,.2,1) both, spinb 4s linear infinite;box-shadow:0 0 30px rgba(238,90,36,.22)}
  @keyframes spinb{to{--ang:360deg}}
  .acard .in{position:relative;border-radius:calc(var(--r) - 1px);padding:16px;overflow:hidden;
    background:linear-gradient(165deg,rgba(26,11,9,.96),rgba(9,4,3,.98))}
  .acard .in:before{content:"";position:absolute;inset:0 0 auto 0;height:70px;opacity:.5;pointer-events:none;
    background:radial-gradient(ellipse 70% 100% at 80% 0%, rgba(238,90,36,.25), transparent 70%)}
  .acard.live .in:before{background:radial-gradient(ellipse 70% 100% at 80% 0%, rgba(70,224,143,.18), transparent 70%);opacity:.9}
  .head{position:relative;display:flex;align-items:center;gap:12px}
  .ring{position:relative;width:56px;height:56px;flex:none;border-radius:50%;padding:2px;background:linear-gradient(135deg,var(--gold2),#7a3e10)}
  .acard.live .ring{background:conic-gradient(from var(--ang),var(--ok),var(--gold2),var(--ok));animation:spinb 3s linear infinite}
  .av{width:100%;height:100%;border-radius:50%;overflow:hidden;display:grid;place-items:center;font-weight:800;font-size:20px;color:var(--gold2);
    background:radial-gradient(circle at 30% 30%,#5a2416,#160806);border:2px solid #0b0504}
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
  .tg.on{color:var(--txt);border-color:rgba(238,90,36,.5);background:linear-gradient(180deg,rgba(238,90,36,.16),rgba(0,0,0,.3))}
  .switch{position:relative;width:38px;height:20px}
  .switch input{position:absolute;opacity:0;width:0;height:0}
  .switch i{position:absolute;inset:0;background:#2a1a15;border:1px solid var(--line);border-radius:20px;transition:.25s}
  .switch i:before{content:"";position:absolute;width:14px;height:14px;top:2px;right:2px;background:#857062;border-radius:50%;transition:.25s cubic-bezier(.3,1.5,.6,1)}
  .switch input:checked+i{background:linear-gradient(90deg,#b0250d,#f36a2e);border-color:#ffb27a;box-shadow:0 0 12px rgba(243,106,46,.5)}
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
  .step em{font-style:normal;width:22px;height:22px;border-radius:50%;display:grid;place-items:center;font-size:12px;font-weight:800;background:#2a1a15;flex:none}
  .step.act{border-color:var(--gold);color:var(--txt);background:rgba(232,180,90,.07)}
  .step.act em{background:linear-gradient(180deg,var(--gold2),#b9792a);color:#2a1406}
  .step.dis{opacity:.45;pointer-events:none}
  .mbody{flex:1;min-height:0;overflow:auto;margin-top:10px;padding:2px}
  .mbody::-webkit-scrollbar{width:6px}.mbody::-webkit-scrollbar-thumb{background:var(--line2);border-radius:6px}
  .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:8px}
  .item{display:flex;align-items:center;gap:10px;padding:10px;border-radius:12px;background:rgba(0,0,0,.4);cursor:pointer;
    border:1px solid var(--line);font-size:14px;overflow:hidden;transition:.18s;animation:pop .35s cubic-bezier(.2,.9,.2,1) both;animation-delay:calc(var(--i,0) * 18ms)}
  .item:hover{border-color:var(--line2);background:rgba(70,22,10,.45);transform:translateY(-1px)}
  .item.sel{border-color:var(--gold);background:linear-gradient(135deg,rgba(238,90,36,.25),rgba(232,180,90,.12));box-shadow:0 0 16px rgba(238,90,36,.3)}
  .item img,.ph{width:34px;height:34px;border-radius:50%;flex:none;background:#2a1712;display:grid;place-items:center;font-size:13px;border:1px solid var(--line);object-fit:cover}
  .item span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .item .ci{width:18px;height:18px;color:var(--gold);flex:none}
  .cat{grid-column:1/-1;font-family:'Cinzel','Cairo',serif;font-size:11px;letter-spacing:1.5px;color:var(--gold);opacity:.75;margin:10px 4px 0;text-transform:uppercase}
  .loading{grid-column:1/-1;display:flex;justify-content:center;padding:36px}
  .loading .eye{width:54px;height:54px;animation:breathe 1.2s ease-in-out infinite}
  @keyframes breathe{50%{transform:scale(.85);opacity:.5}}
  .mfoot{display:flex;gap:8px;margin-top:14px;padding-top:14px;border-top:1px dashed var(--line)}
  .mfoot .btn:first-child{flex:1}

  /* ================= TOASTS ================= */
  #toasts{position:fixed;bottom:18px;left:50%;transform:translateX(-50%);z-index:60;display:flex;flex-direction:column;gap:8px;align-items:center;width:calc(100% - 32px);max-width:420px;pointer-events:none}
  .toast{display:flex;align-items:center;gap:10px;padding:11px 16px;border-radius:14px;border:1px solid var(--line2);font-size:14px;width:100%;
    background:linear-gradient(160deg,rgba(34,14,10,.97),rgba(12,6,5,.97));box-shadow:0 12px 34px rgba(0,0,0,.6);animation:tin .45s cubic-bezier(.2,.9,.2,1) both}
  .toast.out{animation:tout .35s forwards}
  .toast i{width:8px;height:8px;border-radius:50%;flex:none;background:var(--gold);box-shadow:0 0 10px var(--gold)}
  .toast.ok i{background:var(--ok);box-shadow:0 0 10px var(--ok)}
  .toast.bad i{background:var(--bad);box-shadow:0 0 10px var(--bad)}
  @keyframes tin{from{opacity:0;transform:translateY(20px) scale(.95)}}
  @keyframes tout{to{opacity:0;transform:translateY(10px) scale(.95)}}

  @keyframes rise{from{opacity:0;transform:translateY(22px)}}
  @keyframes drop{from{opacity:0;transform:translateY(-16px)}}
  @keyframes pop{from{opacity:0;transform:scale(.94)}}

  footer{text-align:center;font-family:'Cinzel',serif;font-size:11px;letter-spacing:4px;color:#4e3c31;padding:30px 0 4px;direction:ltr}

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
  .ring .pdot{position:absolute;bottom:0;left:0;width:15px;height:15px;border-radius:50%;border:3px solid #0d0605;background:#6d5748}
  .pdot.online{background:var(--ok)} .pdot.idle{background:var(--warn)} .pdot.dnd{background:var(--bad)} .pdot.invisible{background:#7d7d7d}
  .owner{display:inline-flex;align-items:center;gap:5px;font-size:11px;color:var(--gold2);background:rgba(232,180,90,.08);border:1px solid var(--line);padding:1px 8px;border-radius:20px;margin-top:4px;max-width:100%;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
  .owner img,.owner svg{width:12px;height:12px;border-radius:50%;flex:none}
  .av svg{width:55%;height:55%}
  .callout code{display:inline;padding:1px 6px;margin:0 2px}
  .acard{display:flex;flex-direction:column}
  .acard .in{flex:1}
  .up{display:grid;grid-template-columns:repeat(3,1fr);gap:6px;margin-top:10px}
  .up div{text-align:center;padding:7px 4px;border-radius:10px;background:rgba(0,0,0,.28);border:1px solid rgba(214,162,74,.1)}
  .up b{display:block;font-family:'Cairo',sans-serif;font-weight:800;font-size:14px;color:var(--gold2);unicode-bidi:plaintext}
  .up b.u1{direction:ltr;font-family:'Cinzel','Cairo',serif;letter-spacing:.5px}
  .up span{font-size:11px;color:var(--dim)}
  .acard.live .up div:first-child b{color:var(--ok);text-shadow:0 0 10px rgba(70,224,143,.45)}
  .chips{display:flex;gap:6px;flex-wrap:wrap;margin-top:10px}
  .chip{display:inline-flex;align-items:center;gap:6px;font-size:11.5px;padding:3px 9px;border-radius:20px;border:1px solid var(--line);color:var(--mut);background:rgba(0,0,0,.3)}
  .chip svg{width:13px;height:13px}
  .chip.gold{color:var(--gold2);border-color:rgba(232,180,90,.4)}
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
  .tab.act{color:#2a1406;background:linear-gradient(180deg,var(--gold2),#c08431);box-shadow:0 4px 16px rgba(232,180,90,.25)}
  .tab .badge{min-width:18px;height:18px;padding:0 5px;border-radius:9px;background:var(--ember);color:#fff;font-size:11px;display:grid;place-items:center}
  .view{animation:rise .45s cubic-bezier(.2,.9,.2,1) both}

  /* rows (log, members) */
  .rows{display:flex;flex-direction:column;gap:8px}
  .row{display:flex;align-items:center;gap:12px;padding:11px 14px;border-radius:12px;border:1px solid var(--line);background:linear-gradient(160deg,rgba(24,10,8,.85),rgba(10,5,4,.9));animation:pop .3s both;animation-delay:calc(var(--i,0) * 15ms)}
  .row .ic{width:34px;height:34px;border-radius:10px;display:grid;place-items:center;flex:none;font-size:16px;background:rgba(0,0,0,.4);border:1px solid var(--line)}
  .row .ic.join,.row .ic.rejoin{border-color:rgba(70,224,143,.4);box-shadow:inset 0 0 12px rgba(70,224,143,.15)}
  .row .ic.kick,.row .ic.token{border-color:rgba(255,64,64,.4);box-shadow:inset 0 0 12px rgba(255,64,64,.15)}
  .row .ic.moved{border-color:rgba(255,176,32,.4)}
  .row .ic.sched{border-color:rgba(232,180,90,.45)}
  .row .ic.role{border-color:rgba(238,90,36,.45)}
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
  input[type=text]:focus,input[type=url]:focus,input[type=number]:focus,input[type=time]:focus,select:focus{border-color:var(--gold);box-shadow:0 0 0 3px rgba(232,180,90,.14)}
  .two{display:grid;grid-template-columns:1fr 1fr;gap:10px}
  .emo{display:grid;grid-template-columns:70px 1fr;gap:10px}
  .emo input:first-child{text-align:center;font-size:18px}
  .seg{display:grid;grid-template-columns:repeat(4,1fr);gap:6px}
  .seg button{display:flex;flex-direction:column;align-items:center;gap:6px;padding:10px 4px;border-radius:12px;border:1px solid var(--line);background:rgba(0,0,0,.35);color:var(--mut);font-family:inherit;font-size:12px;font-weight:700;cursor:pointer;transition:.2s}
  .seg button i{width:12px;height:12px;border-radius:50%}
  .seg button.act{color:var(--txt);border-color:var(--gold);background:rgba(232,180,90,.08);box-shadow:0 0 14px rgba(232,180,90,.12)}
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
  .rolegrid .rolechip.sel{border-color:var(--gold);box-shadow:0 0 14px rgba(232,180,90,.25)}
  .settings-grid{display:grid;grid-template-columns:1fr 1fr;gap:16px;align-items:start}
  .settings-grid .wide{grid-column:1/-1}

  /* checklist (bulk step 0) */
  .chk{display:flex;align-items:center;gap:10px}
  .chk .box{width:20px;height:20px;border-radius:6px;border:1.5px solid var(--line2);flex:none;display:grid;place-items:center;transition:.2s}
  .item.sel .chk .box{background:linear-gradient(180deg,var(--gold2),#b9792a);border-color:var(--gold2)}
  .item.sel .chk .box:after{content:"✓";color:#2a1406;font-size:13px;font-weight:900}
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
    <symbol id="i-list" viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/></symbol>
    <symbol id="i-users" viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM23 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/></symbol>
    <symbol id="i-gear" viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z"/><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></symbol>
    <symbol id="i-clock" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2"/><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M12 7v5l3 2"/></symbol>
  </defs>
</svg>

<div id="splash">
  <div class="in">
    <svg class="eye" style="margin:auto"><use href="#dragonEye"/></svg>
    <div class="word"><span style="animation-delay:.55s">D</span><span style="animation-delay:.65s">R</span><span style="animation-delay:.75s">A</span><span style="animation-delay:.85s">C</span><span style="animation-delay:.95s">O</span></div>
    <div class="line"></div>
  </div>
</div>

<!-- ================= LOGIN ================= -->
<div id="login" class="hide">
  <div class="panel"><span class="crn a"></span><span class="crn b"></span>
    <!-- main gate -->
    <div id="lgMain">
      <svg class="eye"><use href="#dragonEye"/></svg>
      <div class="gtext">DRACO</div>
      <div class="tag">CLAN · AFK COMMAND</div>
      <div id="lgDiscord" class="hide">
        <a id="dBtn" href="/auth/discord" class="btn w100 dbtn">دخول بحساب ديسكورد</a>
        <div class="needrole"><span>الدخول للي عندهم رتبة</span><span id="lgRole"></span></div>
        <button class="linkbtn" id="toAdmin">دخول الأدمن</button>
      </div>
      <div id="lgAdmin">
        <div class="ptitle"><i></i>دخول الأدمن</div>
        <input id="pw" type="password" placeholder="كلمة سر الأدمن" autocomplete="current-password" maxlength="200">
        <button id="loginBtn" class="btn w100 mt">ادخل العرين</button>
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
      <svg class="eye"><use href="#dragonEye"/></svg>
      <h3>ممنوع الدخول</h3>
      <div class="note" id="dnText"></div>
      <div class="needrole"><span id="dnRole"></span></div>
      <a href="/" class="btn ghost w100 mt" style="text-decoration:none">رجوع</a>
    </div>
  </div>
</div>

<!-- ================= APP ================= -->
<div id="app" class="hide">
  <header class="top">
    <div class="brand">
      <svg class="eye"><use href="#dragonEye"/></svg>
      <div><h1 class="gtext">DRACO</h1><div class="tag">AFK COMMAND</div></div>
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

  <nav class="tabs" id="tabs">
    <button class="tab act" data-v="acc"><svg><use href="#i-pick"/></svg>المحاربون</button>
    <button class="tab" data-v="log"><svg><use href="#i-list"/></svg>السجل</button>
    <button class="tab adm" data-v="mem"><svg><use href="#i-users"/></svg>الأعضاء</button>
    <button class="tab" data-v="set"><svg><use href="#i-gear"/></svg>الإعدادات</button>
  </nav>

  <!-- ===== accounts view ===== -->
  <div class="view" id="v-acc">
    <div class="layout">
      <aside>
        <div class="panel"><span class="crn a"></span><span class="crn b"></span>
          <div class="ptitle"><i></i>استدعاء حسابات<small id="limitTxt"></small></div>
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
        <div class="sechead">المحاربون</div>
        <div id="list"></div>
      </section>
    </div>
  </div>

  <!-- ===== log view ===== -->
  <div class="view hide" id="v-log">
    <div class="panel"><span class="crn a"></span><span class="crn b"></span>
      <div class="ptitle"><i></i>سجل الأحداث<small>آخر 200 حدث</small></div>
      <div class="rows" id="logRows"></div>
    </div>
  </div>

  <!-- ===== members view (admin) ===== -->
  <div class="view hide" id="v-mem">
    <div class="panel"><span class="crn a"></span><span class="crn b"></span>
      <div class="ptitle"><i></i>أعضاء الكلان<small id="memCount"></small></div>
      <div class="rows" id="memRows"></div>
    </div>
    <div class="panel adm" style="margin-top:14px"><span class="crn a"></span><span class="crn b"></span>
      <div class="ptitle"><i></i>المحظورين<small id="banCount"></small></div>
      <div class="two"><input type="text" id="banId" placeholder="Discord ID للشخص" inputmode="numeric"><input type="text" id="banReason" placeholder="السبب (اختياري)" maxlength="200"></div>
      <button class="btn danger mt" id="banAdd">حظر</button>
      <div class="rows mt" id="banRows"></div>
    </div>
  </div>

  <!-- ===== settings view ===== -->
  <div class="view hide" id="v-set">
    <div class="settings-grid">
      <div class="panel adm wide" id="gatePanel"><span class="crn a"></span><span class="crn b"></span>
        <div class="ptitle"><i></i>بوابة الرتبة</div>
        <div id="oauthState"></div>
        <div class="field">
          <label class="lb">الرتب المطلوبة للدخول حالياً (يكفي وحدة منها، اضغط على الرتبة لإزالتها)</label>
          <div id="curRole"></div>
        </div>
        <div class="field">
          <label class="lb">اختيار الرتبة: اختر حساب من حساباتك داخل سيرفر الكلان</label>
          <div class="two"><select id="gAcc"></select><select id="gGuild" disabled><option>السيرفر</option></select></div>
        </div>
        <div class="field hide" id="gRolesWrap">
          <label class="lb">اضغط على الرتب اللي تبيها (تقدر تختار أكثر من وحدة، واضغط مرة ثانية للإزالة)</label>
          <div class="rolegrid" id="gRoles"></div>
        </div>
        <details>
          <summary>إدخال يدوي بالأرقام (ID)</summary>
          <div class="two mt"><input type="text" id="gGid" placeholder="Server ID" inputmode="numeric"><input type="text" id="gRid" placeholder="Role ID" inputmode="numeric"></div>
          <button class="btn ghost mt" id="gManual">إضافة الرتبة</button>
        </details>
        <div style="display:flex;gap:8px" class="mt">
          <button class="btn danger" id="gClear">إلغاء كل الرتب (قفل دخول الأعضاء)</button>
        </div>
        <div class="field">
          <label class="lb">أقصى عدد حسابات لكل عضو</label>
          <div style="display:flex;gap:8px"><input type="number" id="maxPer" min="0" max="50" style="max-width:120px"><button class="btn ghost" id="maxSave">حفظ</button></div>
        </div>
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
        <div id="weakWarn"></div>
        <div id="chPass" class="hide">
          <input type="password" id="cpOld" placeholder="كلمة السر الحالية" maxlength="200">
          <input type="password" id="cpNew" class="mt" placeholder="كلمة السر الجديدة (8 خانات أو أكثر)" maxlength="200">
          <button class="btn w100 mt" id="cpBtn">تغيير كلمة السر</button>
        </div>
        <button class="btn ghost w100 mt" id="logoutAll">تسجيل خروج من كل الأجهزة</button>
      </div>

      <div class="panel adm"><span class="crn a"></span><span class="crn b"></span>
        <div class="ptitle"><i></i>نسخة احتياطية</div>
        <div class="note">انسخ هذا النص وحطه في متغير <b>BACKUP</b> في Railway. لو انمسحت البيانات يرجع كل شي: الحسابات والأعضاء والإعدادات. فيه التوكنات، فلا تعطيه لأحد.</div>
        <div style="display:flex;gap:8px" class="mt">
          <button id="expBtn" class="btn ghost" style="flex:1">إظهار النص</button>
          <button id="cpyBtn" class="btn ghost hide">نسخ</button>
        </div>
        <code id="expOut" class="hide mt"></code>
      </div>
    </div>
  </div>
  <footer>⟡ DRACO CLAN ⟡</footer>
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
      <div class="ptitle"><i></i>الرجوع التلقائي</div>
      <label class="swrow"><span class="switch"><input type="checkbox" id="aAuto"><i></i></span>يرجع للروم إذا انطرد أو انسحب</label>
      <div class="field" id="aDelayWrap">
        <label class="lb">يرجع بعد</label>
        <div class="two"><input type="number" id="aDv" min="1" max="99999"><select id="aDu"><option value="s">ثواني</option><option value="m">دقائق</option><option value="h">ساعات</option><option value="d">أيام</option></select></div>
        <div class="chips" id="aPresets">
          <button class="chip" data-v="5" data-u="s">5 ثواني</button>
          <button class="chip" data-v="1" data-u="m">دقيقة</button>
          <button class="chip" data-v="10" data-u="m">10 دقائق</button>
          <button class="chip" data-v="1" data-u="h">ساعة</button>
          <button class="chip" data-v="1" data-u="d">يوم</button>
          <button class="chip" data-v="7" data-u="d">أسبوع</button>
          <button class="chip" data-v="30" data-u="d">شهر</button>
        </div>
        <div class="hint">أقل شي 5 ثواني وأكثر شي 62 يوم. إذا كانت المدة أكثر من دقيقتين يفصل الحساب أثناء الانتظار، عشان يوفر من رصيد الاستضافة.</div>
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
        <div class="emo"><input type="text" id="aEmoji" placeholder="🐉" maxlength="8"><input type="text" id="aText" placeholder="مثلاً: DRACO 🐉" maxlength="128"></div>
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
/* ================= EMBERS ================= */
(function(){
  const c = document.getElementById('embers'); const x = c.getContext('2d');
  let W, H, P = [], burst = [];
  const size = () => { W = c.width = innerWidth; H = c.height = innerHeight; };
  size(); addEventListener('resize', size);
  const N = Math.min(80, Math.floor(innerWidth / 13));
  const spawn = (init) => ({ x: Math.random()*W, y: init ? Math.random()*H : H + 10, r: Math.random()*2 + .5,
    vy: Math.random()*.6 + .2, vx: (Math.random()-.5)*.3, life: Math.random()*6.28, hue: 12 + Math.random()*32 });
  for (let i = 0; i < N; i++) P.push(spawn(true));
  window.emberBurst = function(cx, cy, n){
    for (let i = 0; i < (n||70); i++) { const a = Math.random()*6.28, s = Math.random()*7 + 2;
      burst.push({ x: cx, y: cy, vx: Math.cos(a)*s, vy: Math.sin(a)*s - 2, r: Math.random()*2.6 + .8, t: 1, hue: 15 + Math.random()*35 }); }
  };
  (function loop(){
    x.clearRect(0,0,W,H);
    for (const p of P) {
      p.y -= p.vy; p.life += .03; p.x += p.vx + Math.sin(p.life)*.3;
      if (p.y < -10) Object.assign(p, spawn(false));
      const a = Math.max(0, Math.min(1, p.y / H)) * (.55 + .45*Math.sin(p.life*2));
      x.beginPath(); x.arc(p.x, p.y, p.r, 0, 6.283);
      x.fillStyle = 'hsla(' + p.hue + ',100%,60%,' + a + ')';
      x.shadowColor = 'hsla(' + p.hue + ',100%,55%,1)'; x.shadowBlur = 8; x.fill();
    }
    for (let i = burst.length - 1; i >= 0; i--) { const b = burst[i];
      b.x += b.vx; b.y += b.vy; b.vx *= .96; b.vy = b.vy*.96 + .08; b.t -= .014;
      if (b.t <= 0) { burst.splice(i,1); continue; }
      x.beginPath(); x.arc(b.x, b.y, b.r*b.t + .3, 0, 6.283);
      x.fillStyle = 'hsla(' + b.hue + ',100%,62%,' + b.t + ')';
      x.shadowColor = 'hsla(' + b.hue + ',100%,55%,1)'; x.shadowBlur = 12; x.fill();
    }
    requestAnimationFrame(loop);
  })();
})();

/* ================= SOUND (generated, no files) ================= */
const SFX = (function(){
  let ctx = null, master = null, amb = null, muted = false, lastHover = 0;
  try { muted = localStorage.getItem('draco_mute') === '1'; } catch {}
  function ensure(){
    if (ctx) { if (ctx.state === 'suspended') ctx.resume(); return true; }
    const AC = window.AudioContext || window.webkitAudioContext; if (!AC) return false;
    ctx = new AC(); master = ctx.createGain(); master.gain.value = muted ? 0 : 1;
    const comp = ctx.createDynamicsCompressor(); master.connect(comp); comp.connect(ctx.destination);
    return true;
  }
  function noiseBuf(sec){
    const b = ctx.createBuffer(1, ctx.sampleRate*sec, ctx.sampleRate), d = b.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random()*2 - 1; return b;
  }
  function tone(f, t0, dur, type, vol, f2){
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.type = type || 'sine'; o.frequency.setValueAtTime(f, t0);
    if (f2) o.frequency.exponentialRampToValueAtTime(f2, t0 + dur);
    g.gain.setValueAtTime(0.0001, t0); g.gain.exponentialRampToValueAtTime(vol, t0 + .012);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    o.connect(g); g.connect(master); o.start(t0); o.stop(t0 + dur + .05);
  }
  function startAmbient(){
    if (amb || !ensure()) return;
    const t = ctx.currentTime, out = ctx.createGain(); out.gain.setValueAtTime(0, t); out.gain.linearRampToValueAtTime(.16, t + 4);
    out.connect(master);
    // deep drone
    const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 180; lp.Q.value = 6; lp.connect(out);
    const lfo = ctx.createOscillator(), lg = ctx.createGain(); lfo.frequency.value = .07; lg.gain.value = 70; lfo.connect(lg); lg.connect(lp.frequency); lfo.start();
    [36.7, 36.9, 55.1].forEach((f) => { const o = ctx.createOscillator(), g = ctx.createGain(); o.type = 'sawtooth'; o.frequency.value = f; g.gain.value = .33; o.connect(g); g.connect(lp); o.start(); });
    // fire bed
    const n = ctx.createBufferSource(); n.buffer = noiseBuf(4); n.loop = true;
    const bp = ctx.createBiquadFilter(); bp.type = 'lowpass'; bp.frequency.value = 900;
    const ng = ctx.createGain(); ng.gain.value = .07; n.connect(bp); bp.connect(ng); ng.connect(out); n.start();
    // crackles
    const crack = () => { if (!amb) return;
      if (!muted) { const tt = ctx.currentTime, s = ctx.createBufferSource(); s.buffer = noiseBuf(.05);
        const hp = ctx.createBiquadFilter(); hp.type = 'bandpass'; hp.frequency.value = 1500 + Math.random()*3500; hp.Q.value = 2;
        const g = ctx.createGain(); const v = .05 + Math.random()*.12; g.gain.setValueAtTime(v, tt); g.gain.exponentialRampToValueAtTime(.0001, tt + .04 + Math.random()*.05);
        s.connect(hp); hp.connect(g); g.connect(out); s.start(tt); }
      setTimeout(crack, 60 + Math.random()*500);
    };
    amb = out; crack();
  }
  const api = {
    get muted(){ return muted; },
    unlock(){ ensure(); },
    toggle(){
      muted = !muted; try { localStorage.setItem('draco_mute', muted ? '1' : '0'); } catch {}
      if (ensure()) { master.gain.setTargetAtTime(muted ? 0 : 1, ctx.currentTime, .08); if (!muted) startAmbient(); }
      return muted;
    },
    ambient(){ if (!muted) startAmbient(); },
    hover(){ if (muted || !ctx) return; const n = performance.now(); if (n - lastHover < 60) return; lastHover = n;
      tone(1900, ctx.currentTime, .05, 'sine', .025); },
    click(){ if (muted || !ensure()) return; const t = ctx.currentTime;
      tone(620, t, .25, 'triangle', .09); tone(1247, t, .18, 'sine', .04); tone(1873, t, .12, 'sine', .025); },
    toggleSw(on){ if (muted || !ensure()) return; const t = ctx.currentTime; tone(on ? 700 : 500, t, .08, 'square', .03, on ? 1200 : 300); },
    open(){ if (muted || !ensure()) return; const t = ctx.currentTime;
      const s = ctx.createBufferSource(); s.buffer = noiseBuf(.6); const f = ctx.createBiquadFilter(); f.type = 'bandpass'; f.Q.value = 1.2;
      f.frequency.setValueAtTime(300, t); f.frequency.exponentialRampToValueAtTime(2600, t + .35);
      const g = ctx.createGain(); g.gain.setValueAtTime(.0001, t); g.gain.exponentialRampToValueAtTime(.18, t + .12); g.gain.exponentialRampToValueAtTime(.0001, t + .5);
      s.connect(f); f.connect(g); g.connect(master); s.start(t); },
    success(){ if (muted || !ensure()) return; const t = ctx.currentTime;
      [293.7, 349.2, 440, 587.3].forEach((f, i) => { tone(f, t + i*.09, .9, 'triangle', .08); tone(f*2, t + i*.09, .5, 'sine', .025); }); },
    error(){ if (muted || !ensure()) return; const t = ctx.currentTime; tone(150, t, .35, 'sawtooth', .08, 70); tone(110, t + .1, .4, 'sine', .1, 55); },
    roar(){ if (muted || !ensure()) return; const t = ctx.currentTime;
      // growl body
      const o = ctx.createOscillator(); o.type = 'sawtooth'; o.frequency.setValueAtTime(95, t); o.frequency.linearRampToValueAtTime(140, t + .35); o.frequency.exponentialRampToValueAtTime(42, t + 2);
      const am = ctx.createOscillator(), amg = ctx.createGain(); am.frequency.value = 28; amg.gain.value = .5; am.connect(amg);
      const og = ctx.createGain(); og.gain.setValueAtTime(.0001, t); og.gain.exponentialRampToValueAtTime(.35, t + .25); og.gain.exponentialRampToValueAtTime(.0001, t + 2.1);
      amg.connect(og.gain);
      const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.setValueAtTime(600, t); lp.frequency.exponentialRampToValueAtTime(200, t + 2);
      o.connect(lp); lp.connect(og); og.connect(master); o.start(t); am.start(t); o.stop(t + 2.2); am.stop(t + 2.2);
      // breath / fire
      const s = ctx.createBufferSource(); s.buffer = noiseBuf(2.2);
      const bp = ctx.createBiquadFilter(); bp.type = 'bandpass'; bp.Q.value = .8; bp.frequency.setValueAtTime(1800, t); bp.frequency.exponentialRampToValueAtTime(350, t + 2);
      const sg = ctx.createGain(); sg.gain.setValueAtTime(.0001, t); sg.gain.exponentialRampToValueAtTime(.4, t + .3); sg.gain.exponentialRampToValueAtTime(.0001, t + 2.1);
      s.connect(bp); bp.connect(sg); sg.connect(master); s.start(t);
      // impact
      tone(70, t, .9, 'sine', .45, 30);
    },
  };
  return api;
})();


/* ================= HELPERS ================= */
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const ico = (n) => '<svg><use href="#i-' + n + '"/></svg>';
const safeImg = (u) => /^https:\\/\\/cdn\\.discordapp\\.com\\//.test(u || '') ? u : '';
const avHtml = (a) => safeImg(a && a.avatar) ? '<img src="' + esc(a.avatar) + '" alt="">' : esc(((a && a.username) || '?')[0].toUpperCase());
const roleChips = (rs) => rs && rs.length ? rs.map((r) => roleChip(r)).join(' ') : '<span class="muted">ما فيه رتبة محددة</span>';
const roleChip = (r) => r ? '<span class="rolechip"><i style="background:' + esc(r.color) + ';color:' + esc(r.color) + '"></i><span>' + esc(r.name) + '</span></span>' : '<span class="muted">ما فيه رتبة محددة</span>';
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
  ['lgMain','lgPass','lgDenied'].forEach(id => $(id).classList.toggle('hide', id !== which));
}
async function showLogin(){
  authed = false; ME = null;
  $('app').classList.add('hide'); $('login').classList.remove('hide');
  lgShow('lgMain');
  let pub = { discordLogin: false };
  try { pub = await call('/api/public'); } catch {}
  if (pub.discordLogin) {
    $('lgDiscord').classList.remove('hide'); $('lgAdmin').classList.add('hide'); $('toDiscord').classList.remove('hide');
    $('lgRole').innerHTML = roleChips(pub.roles);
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
  SFX.roar();
  $('flash').classList.remove('go'); void $('flash').offsetWidth; $('flash').classList.add('go');
  emberBurst(innerWidth/2, innerHeight/2, 120);
  setTimeout(() => { boot(true); SFX.ambient(); }, 450);
}
function shake(){ const p = document.querySelector('#login .panel'); p.classList.remove('shake'); void p.offsetWidth; p.classList.add('shake'); }

$('loginBtn').onclick = async () => {
  SFX.unlock(); const btn = $('loginBtn'); btn.disabled = true;
  try { await call('/api/login', { password: $('pw').value }); $('pw').value = ''; loginFx(); }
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
    : 'حسابك ما عنده أي رتبة من الرتب المطلوبة، أو إنك مو داخل سيرفر الكلان.';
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
  ['acc','log','mem','set'].forEach(x => $('v-' + x).classList.toggle('hide', x !== v));
  const el = $('v-' + v); el.classList.remove('view'); void el.offsetWidth; el.classList.add('view');
  if (v === 'log') loadLog();
  if (v === 'mem') loadMembers();
  if (v === 'set') loadSettings();
}

/* ================= ACCOUNTS ================= */
const ST = {
  connecting:['جاري الاتصال...','mid'], reconnecting:['يعيد الاتصال...','mid'], idle:['متوقف',''],
  left:['انطرد (الرجوع التلقائي مقفل)','err'], 'invalid token':['التوكن غير صالح','err'],
};
function statusOf(a){
  if (a.running && a.rejoinAt) return ['يرجع بعد ' + countdown(a.rejoinAt - (Date.now() + serverOff)), 'mid'];
  if (a.status === 'connected' && a.running) return a.inVoice ? ['في الروم','on'] : ['يدخل الروم...','mid'];
  if (a.status === 'connected') return ['متصل','on'];
  return ST[a.status] || [a.status, ''];
}
const UNIT_FORMS = { s: ['ثانية','ثانيتين','ثواني'], m: ['دقيقة','دقيقتين','دقائق'], h: ['ساعة','ساعتين','ساعات'], d: ['يوم','يومين','أيام'] };
function fmtDelay(d){ const f = UNIT_FORMS[d.u] || UNIT_FORMS.s; if (d.v === 1) return f[0]; if (d.v === 2) return f[1]; return d.v + ' ' + (d.v <= 10 ? f[2] : f[0]); }

async function refresh(){
  try {
    const r = await call('/api/accounts');
    // the browser shares one login across tabs: if another tab logged in as someone else, reload
    if (ME && r.who && ME.who && r.who !== ME.who) { location.reload(); return false; }
    accs = r.accounts; fetchedAt = Date.now(); serverOff = r.now - fetchedAt;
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
    list.innerHTML = '<div class="panel empty"><svg class="eye"><use href="#dragonEye"/></svg>العرين فاضي. استدعِ أول حساب من خانة الإضافة.</div>';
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
  });
  tick();
}

function buildCard(a){
  const el = document.createElement('div');
  el.className = 'acard'; el.dataset.id = a.id;
  el.innerHTML =
    '<div class="in">' +
      '<div class="head">' +
        '<div class="ring"><div class="av">' + avHtml(a) + '</div><span class="pdot"></span></div>' +
        '<div class="who"><b>' + esc(a.username) + '</b><div class="status"><span class="dot"></span><span class="st"></span></div><div class="cs"></div><div class="ownerw"></div></div>' +
        '<button class="del" title="حذف">' + ico('trash') + '</button>' +
      '</div>' +
      '<div class="room">' + ico('spk') + '<div class="txt"><div class="rn"></div><div class="gn"></div></div><div class="eq"><i></i><i></i><i></i></div></div>' +
      '<div class="up"><div><b class="u1">--:--:--</b><span>الحين</span></div><div><b class="u2">0د</b><span>اليوم</span></div><div><b class="u3">0د</b><span>المجموع</span></div></div>' +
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
function loading(){ $('mGrid').innerHTML = '<div class="loading"><svg class="eye"><use href="#dragonEye"/></svg></div>'; }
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
  $('aAuto').checked = a.autoRejoin; $('aDv').value = a.rejoinDelay.v; $('aDu').value = a.rejoinDelay.u;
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
$('aAuto').onchange = () => { SFX.toggleSw($('aAuto').checked); $('aDelayWrap').classList.toggle('hide', !$('aAuto').checked); };
$('aSch').onchange = () => { SFX.toggleSw($('aSch').checked); $('aSchWrap').classList.toggle('hide', !$('aSch').checked); };
$('aClose').onclick = $('aCancel').onclick = () => { SFX.click(); closeAcc(); };
document.querySelector('#amodal .bd').onclick = closeAcc;
$('aSave').onclick = async () => {
  if (!ac) return;
  const body = {
    autoRejoin: $('aAuto').checked,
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
const EV_ICON = { join: '🟢', rejoin: '🔁', kick: '🔴', token: '⛔', moved: '🟠', sched: '⏰', role: '🛡️', info: 'ℹ️' };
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
let curGate = { guildId: '', guildName: '', roles: [] };
function renderCurRoles(){
  const el = $('curRole');
  if (!curGate.roles.length) { el.innerHTML = '<span class="muted">ما فيه رتب، يعني دخول الأعضاء مقفل</span>'; return; }
  el.innerHTML = '';
  curGate.roles.forEach(r => {
    const tmp = document.createElement('div'); tmp.innerHTML = roleChip({ name: r.name || r.id, color: r.hex });
    const chip = tmp.firstChild; chip.title = 'اضغط للإزالة'; chip.style.cursor = 'pointer';
    chip.onclick = async () => {
      if (!confirm('تشيل الرتبة "' + (r.name || r.id) + '" من رتب الدخول؟')) return;
      await saveGate(curGate.roles.filter(x => x.id !== r.id), curGate.guildId, curGate.guildName);
    };
    el.appendChild(chip); el.appendChild(document.createTextNode(' '));
  });
  if (curGate.guildName) { const sp = document.createElement('span'); sp.className = 'muted'; sp.textContent = 'في ' + curGate.guildName; el.appendChild(sp); }
}
async function saveGate(roles, gid, gname){
  try {
    await call('/api/admin/settings', { gate: { guildId: gid, guildName: gname, roles: roles.map(r => ({ id: r.id, name: r.name, color: r.color })) } });
    const s = await call('/api/admin/settings'); curGate = s.gate; renderCurRoles();
    SFX.success(); toast('تم الحفظ', 'ok');
    return true;
  } catch (e) { if (e.message) toast(e.message, 'bad'); return false; }
}
async function loadSettings(){
  // webhook (everyone)
  try { const w = await call('/api/webhook'); $('whUrl').value = w.url || ''; } catch {}
  $('whNote').textContent = ME.kind === 'admin'
    ? 'هذا الويب هوك العام: يوصله تنبيه عن كل الحسابات وكل الأعضاء، ويوصله تنبيه لما أحد يدخل كأدمن.'
    : 'حط رابط Webhook من روم خاص فيك، ويوصلك تنبيه لما حساباتك تدخل أو تنطرد أو يخرب توكنها.';
  if (ME.kind !== 'admin') { $('weakWarn').innerHTML = ''; return; }
  try {
    const s = await call('/api/admin/settings');
    $('weakWarn').innerHTML = s.weakPass ? '<div class="callout">⚠️ كلمة سر الأدمن (SITE_PASSWORD) قصيرة. غيّرها في Railway لكلمة 12 خانة أو أكثر، فيها حروف وأرقام ورموز.</div>' : '<div class="callout ok">✓ كلمة سر الأدمن قوية.</div>';
    $('oauthState').innerHTML = s.oauth
      ? '<div class="callout ok">✓ دخول ديسكورد مفعّل.</div>'
      : '<div class="callout">دخول ديسكورد مو مفعّل للحين. لازم تضيف <code>DISCORD_CLIENT_ID</code> و <code>DISCORD_CLIENT_SECRET</code> في Railway، وتحط رابط الـ Redirect هذا في إعدادات تطبيقك في Discord Developer Portal:' +
        '<div class="copyline"><code id="cbUrl">' + esc(s.callback) + '</code><button class="btn ghost" id="cbCopy">نسخ</button></div></div>';
    const cb = $('cbCopy'); if (cb) cb.onclick = () => copyText(s.callback);
    curGate = s.gate; renderCurRoles();
    $('maxPer').value = s.maxPerMember;
    $('gGid').value = s.gate.guildId || ''; $('gRid').value = '';
    $('gAcc').innerHTML = '<option value="">اختر حساب</option>' + accs.filter(a => a.status !== 'invalid token').map(a => '<option value="' + esc(a.id) + '">' + esc(a.username) + '</option>').join('');
    $('gGuild').innerHTML = '<option>السيرفر</option>'; $('gGuild').disabled = true; $('gRolesWrap').classList.add('hide');
  } catch {}
}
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
      const c = document.createElement('span'); c.className = 'rolechip';
      c.innerHTML = '<i style="background:' + esc(r.hex) + ';color:' + esc(r.hex) + '"></i><span>' + esc(r.name) + '</span>';
      if (curGate.guildId === gid && curGate.roles.some(x => x.id === r.id)) c.classList.add('sel');
      c.onclick = async () => {
        const same = curGate.guildId === gid;
        const has = same && curGate.roles.some(x => x.id === r.id);
        let list;
        if (has) list = curGate.roles.filter(x => x.id !== r.id);
        else if (same) list = curGate.roles.concat([{ id: r.id, name: r.name, color: r.color }]);
        else {
          if (curGate.roles.length && !confirm('الرتب الحالية من سيرفر ثاني، تبي تستبدلها بهذي؟')) return;
          list = [{ id: r.id, name: r.name, color: r.color }];
        }
        if (await saveGate(list, gid, gname)) c.classList.toggle('sel', !has);
      };
      $('gRoles').appendChild(c);
    });
    if (!roles.length) $('gRoles').innerHTML = '<span class="muted">ما فيه رتب</span>';
  } catch (e) { $('gRoles').innerHTML = '<span class="muted">' + esc(e.message) + '</span>'; }
};
$('gManual').onclick = async () => {
  const gid = $('gGid').value.trim(), rid = $('gRid').value.trim();
  if (!/^\\d{5,25}$/.test(gid) || !/^\\d{5,25}$/.test(rid)) return toast('الأرقام غير صحيحة', 'bad');
  const same = curGate.guildId === gid;
  if (same && curGate.roles.some(x => x.id === rid)) return toast('الرتبة مضافة من قبل');
  if (!same && curGate.roles.length && !confirm('الرتب الحالية من سيرفر ثاني، تبي تستبدلها؟')) return;
  const base = same ? curGate.roles : [];
  if (await saveGate(base.concat([{ id: rid, name: 'رتبة ' + rid.slice(-4), color: 0 }]), gid, same ? curGate.guildName : '')) $('gRid').value = '';
};
$('gClear').onclick = async () => {
  if (!confirm('تلغي كل الرتب؟ ما راح يقدر أي عضو يدخل لين تحدد رتب جديدة.')) return;
  await saveGate([], '', '');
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

/* ================= BOOT ================= */
async function boot(afterLogin){
  try { ME = await call('/api/me'); } catch { return false; }
  showApp();
  if (afterLogin) setView('acc');
  await refresh();
  return true;
}
(async () => {
  const qs = new URLSearchParams(location.search);
  const minSplash = new Promise(r => setTimeout(r, 1900));
  let ok = false, mode = 'login';
  if (qs.get('step') === 'pass') mode = 'pass';
  else if (qs.get('denied')) mode = 'denied';
  else {
    try { ME = await (await fetch('/api/me', { credentials: 'same-origin' })).json(); ok = !!(ME && ME.kind); } catch {}
  }
  await minSplash;
  if (mode === 'pass') showPassStep();
  else if (mode === 'denied') showDenied(qs.get('denied'));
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
