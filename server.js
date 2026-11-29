// Discord AFK Voice Panel - multi account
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
const DATA_FILE = path.join(process.env.DATA_DIR || __dirname, 'accounts.json');
const API = 'https://discord.com/api/v10';

// =============== Account (one gateway connection each) ===============
class Account {
  constructor(cfg) {
    this.id = cfg.id || crypto.randomBytes(6).toString('hex');
    this.token = cfg.token;
    this.username = cfg.username || '';
    this.avatar = cfg.avatar || null;
    this.target = cfg.target || null; // {guildId, channelId, guildName, channelName}
    this.mute = cfg.mute !== false;
    this.deaf = cfg.deaf !== false;
    this.autoRejoin = cfg.autoRejoin !== false;
    this.running = !!cfg.running;
    this.status = 'idle';
    this.inVoice = false;
    this.ws = null; this.hb = null; this.rt = null; this.seq = null; this.userId = null;
  }

  toJSON() { // what gets saved
    return {
      id: this.id, token: this.token, username: this.username, avatar: this.avatar,
      target: this.target, mute: this.mute, deaf: this.deaf,
      autoRejoin: this.autoRejoin, running: this.running,
    };
  }

  view() { // what the browser sees (no token)
    return {
      id: this.id, username: this.username, avatar: this.avatar, target: this.target,
      mute: this.mute, deaf: this.deaf, autoRejoin: this.autoRejoin,
      running: this.running, status: this.status, inVoice: this.inVoice,
    };
  }

  async api(p) {
    const r = await fetch(API + p, { headers: { Authorization: this.token } });
    if (!r.ok) throw new Error('Discord API error ' + r.status);
    return r.json();
  }

  send(op, d) {
    if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify({ op, d }));
  }

  joinVoice() {
    if (!this.target) return;
    this.send(4, {
      guild_id: this.target.guildId, channel_id: this.target.channelId,
      self_mute: this.mute, self_deaf: this.deaf,
    });
  }

  closeSocket() {
    clearInterval(this.hb); clearTimeout(this.rt);
    if (this.ws) {
      this.ws.onclose = null; this.ws.onmessage = null; this.ws.onerror = null;
      try { this.ws.close(); } catch {}
      this.ws = null;
    }
    this.inVoice = false;
  }

  start() {
    this.running = true;
    if (this.ws && this.ws.readyState === 1 && this.status === 'connected') this.joinVoice();
    else this.connect();
  }

  stop() {
    this.running = false;
    if (this.target) this.send(4, { guild_id: this.target.guildId, channel_id: null, self_mute: false, self_deaf: false });
    setTimeout(() => { if (!this.running) { this.closeSocket(); this.status = 'idle'; } }, 1000);
  }

  connect() {
    this.closeSocket();
    this.status = 'connecting';
    this.seq = null;
    const ws = new WebSocket('wss://gateway.discord.gg/?v=10&encoding=json');
    this.ws = ws;

    ws.onmessage = (ev) => {
      let p;
      try { p = JSON.parse(ev.data); } catch { return; }
      if (p.s) this.seq = p.s;

      if (p.op === 10) { // Hello
        clearInterval(this.hb);
        this.hb = setInterval(() => this.send(1, this.seq), p.d.heartbeat_interval);
        this.send(2, {
          token: this.token,
          properties: { os: 'Windows', browser: 'Chrome', device: '' },
          presence: { status: 'online', since: 0, activities: [], afk: false },
        });
      } else if (p.op === 7 || p.op === 9) { // reconnect / invalid session
        try { ws.close(); } catch {}
      } else if (p.op === 0) {
        if (p.t === 'READY') {
          this.userId = p.d.user.id;
          this.username = p.d.user.username;
          this.status = 'connected';
          this.joinVoice();
        } else if (p.t === 'VOICE_STATE_UPDATE' && p.d.user_id === this.userId && this.target) {
          const ch = p.d.channel_id;
          if (ch === this.target.channelId) {
            this.inVoice = true;
          } else {
            this.inVoice = false;
            if (!this.running) return;
            if (this.autoRejoin) {
              // kicked / disconnected / moved -> go back
              setTimeout(() => { if (this.running) this.joinVoice(); }, 5000);
            } else if (!ch) {
              // kicked and auto-rejoin is OFF -> stop this account
              this.running = false;
              this.status = 'left';
              save();
              setTimeout(() => { if (!this.running) this.closeSocket(); }, 500);
            }
          }
        }
      }
    };

    ws.onclose = (ev) => {
      clearInterval(this.hb);
      this.inVoice = false;
      if (ev.code === 4004) { this.status = 'invalid token'; this.running = false; save(); return; }
      if (this.running) {
        // network drop / Discord asked to reconnect -> always reconnect while running
        this.status = 'reconnecting';
        this.rt = setTimeout(() => this.connect(), 5000);
      } else if (this.status !== 'left') {
        this.status = 'idle';
      }
    };
    ws.onerror = () => {};
  }
}

// =============== Storage ===============
let accounts = [];

function save() {
  try { fs.writeFileSync(DATA_FILE, JSON.stringify(accounts.map((a) => a.toJSON()))); } catch {}
}

function load() {
  let list = [];
  try { list = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch {}
  if (!list.length && process.env.ACCOUNTS) {
    // backup from env var (base64 JSON from the "export" button)
    try { list = JSON.parse(Buffer.from(process.env.ACCOUNTS, 'base64').toString('utf8')); } catch {
      console.error('ACCOUNTS env var is not valid');
    }
  }
  accounts = list.filter((c) => c && c.token).map((c) => new Account(c));
  // start running ones, staggered to avoid rate limits
  accounts.filter((a) => a.running).forEach((a, i) => setTimeout(() => a.connect(), i * 6000));
}

const find = (id) => accounts.find((a) => a.id === id);

// =============== HTTP helpers ===============
const sessions = new Set();
let loginFails = 0;

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch { resolve({}); } });
  });
}
function cookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach((c) => {
    const i = c.indexOf('=');
    if (i > 0) out[c.slice(0, i).trim()] = decodeURIComponent(c.slice(i + 1).trim());
  });
  return out;
}
function json(res, code, obj, headers = {}) {
  res.writeHead(code, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(obj));
}
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}
const isId = (s) => /^\d{5,25}$/.test(String(s || ''));

async function checkToken(t) {
  const r = await fetch(API + '/users/@me', { headers: { Authorization: t } });
  if (!r.ok) return null;
  return r.json();
}

// =============== Server ===============
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const authed = sessions.has(cookies(req).sid);

  if (req.method === 'GET' && p === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(PAGE);
  }
  if (p === '/health') { res.writeHead(200); return res.end('ok'); }

  if (req.method === 'POST' && p === '/api/login') {
    if (loginFails >= 5) return json(res, 429, { error: 'محاولات كثيرة، انتظر دقيقة' });
    const { password } = await readBody(req);
    if (!password || !safeEqual(password, SITE_PASSWORD)) {
      loginFails++; setTimeout(() => loginFails--, 60000);
      return json(res, 401, { error: 'كلمة السر غلط' });
    }
    const sid = crypto.randomBytes(32).toString('hex');
    sessions.add(sid);
    return json(res, 200, { ok: true }, {
      'Set-Cookie': `sid=${sid}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000`,
    });
  }

  if (!p.startsWith('/api/')) { res.writeHead(404); return res.end(); }
  if (!authed) return json(res, 401, { error: 'unauthorized' });

  try {
    if (req.method === 'POST' && p === '/api/logout') {
      sessions.delete(cookies(req).sid);
      return json(res, 200, { ok: true }, { 'Set-Cookie': 'sid=; Path=/; Max-Age=0' });
    }

    if (req.method === 'GET' && p === '/api/accounts') {
      return json(res, 200, accounts.map((a) => a.view()));
    }

    // add account(s): one token, or many separated by new lines
    if (req.method === 'POST' && p === '/api/accounts') {
      const b = await readBody(req);
      const tokens = String(b.tokens || '').split(/[\r\n]+/).map((t) => t.trim().replace(/^"|"$/g, '')).filter(Boolean);
      if (!tokens.length) return json(res, 400, { error: 'حط توكن واحد على الأقل' });
      const added = [], failed = [];
      for (const t of tokens) {
        if (accounts.some((a) => a.token === t)) { failed.push('مكرر'); continue; }
        const me = await checkToken(t);
        if (!me) { failed.push(t.slice(0, 6) + '...'); continue; }
        if (accounts.some((a) => a.userId === me.id || a.username === me.username)) { failed.push(me.username + ' (موجود)'); continue; }
        const acc = new Account({
          token: t, username: me.username,
          avatar: me.avatar ? `https://cdn.discordapp.com/avatars/${me.id}/${me.avatar}.png?size=64` : null,
        });
        acc.userId = me.id;
        accounts.push(acc);
        added.push(me.username);
      }
      save();
      return json(res, 200, { added, failed });
    }

    // backup string for the ACCOUNTS env var
    if (req.method === 'GET' && p === '/api/export') {
      const s = Buffer.from(JSON.stringify(accounts.map((a) => a.toJSON()))).toString('base64');
      return json(res, 200, { value: s });
    }

    const m = p.match(/^\/api\/accounts\/([a-f0-9]+)(\/[a-z]+)?$/);
    if (!m) return json(res, 404, { error: 'not found' });
    const acc = find(m[1]);
    if (!acc) return json(res, 404, { error: 'الحساب غير موجود' });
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
      return json(res, 200, g.map((x) => ({
        id: x.id, name: x.name,
        icon: x.icon ? `https://cdn.discordapp.com/icons/${x.id}/${x.icon}.png?size=64` : null,
      })));
    }

    if (req.method === 'GET' && action === '/channels') {
      const gid = url.searchParams.get('guild');
      if (!isId(gid)) return json(res, 400, { error: 'bad guild' });
      const ch = await acc.api(`/guilds/${gid}/channels`);
      const cats = Object.fromEntries(ch.filter((c) => c.type === 4).map((c) => [c.id, { name: c.name, pos: c.position }]));
      return json(res, 200, ch
        .filter((c) => c.type === 2 || c.type === 13)
        .sort((a, b) => ((cats[a.parent_id]?.pos ?? -1) - (cats[b.parent_id]?.pos ?? -1)) || a.position - b.position)
        .map((c) => ({ id: c.id, name: c.name, category: cats[c.parent_id]?.name || '', stage: c.type === 13 })));
    }

    // update settings: autoRejoin / mute / deaf (applies live)
    if (req.method === 'POST' && action === '/settings') {
      const b = await readBody(req);
      if (typeof b.autoRejoin === 'boolean') acc.autoRejoin = b.autoRejoin;
      let voiceChanged = false;
      if (typeof b.mute === 'boolean' && b.mute !== acc.mute) { acc.mute = b.mute; voiceChanged = true; }
      if (typeof b.deaf === 'boolean' && b.deaf !== acc.deaf) { acc.deaf = b.deaf; voiceChanged = true; }
      if (voiceChanged && acc.running && acc.status === 'connected') acc.joinVoice();
      save();
      return json(res, 200, acc.view());
    }

    if (req.method === 'POST' && action === '/join') {
      const b = await readBody(req);
      if (!isId(b.guildId) || !isId(b.channelId)) return json(res, 400, { error: 'اختر سيرفر وروم' });
      acc.target = {
        guildId: b.guildId, channelId: b.channelId,
        guildName: String(b.guildName || '').slice(0, 100), channelName: String(b.channelName || '').slice(0, 100),
      };
      if (acc.status === 'left') acc.status = 'idle';
      acc.start();
      save();
      return json(res, 200, { ok: true });
    }

    if (req.method === 'POST' && action === '/leave') {
      acc.stop(); save();
      return json(res, 200, { ok: true });
    }

    json(res, 404, { error: 'not found' });
  } catch (e) {
    json(res, 500, { error: e.message });
  }
});

server.listen(PORT, () => {
  console.log('Running on port ' + PORT);
  load();
});

// =============== Page ===============
const PAGE = `<!doctype html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="#0a0505">
<title>DRACO</title>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'%3E%3Cpath d='M8 50Q50 8 92 50Q50 92 8 50Z' fill='%23f5b041'/%3E%3Cpath d='M50 22Q58 50 50 78Q42 50 50 22Z' fill='%23100'/%3E%3C/svg%3E">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Cinzel+Decorative:wght@700;900&family=Cinzel:wght@500;700&family=Cairo:wght@400;600;800&display=swap" rel="stylesheet">
<style>
  :root{
    --bg:#070404; --card:rgba(22,10,10,.72); --card2:rgba(12,6,6,.85);
    --line:rgba(212,160,70,.22); --line2:rgba(212,160,70,.45);
    --txt:#f6ead7; --mut:#b39a85;
    --gold:#e8b45a; --gold2:#ffd98a; --ember:#e2471d; --blood:#8e1414;
    --ok:#3ddc84; --warn:#ffb020; --bad:#ff3b3b; --acc:var(--ember);
  }
  *{box-sizing:border-box}
  html{background:var(--bg)}
  body{margin:0;min-height:100vh;color:var(--txt);font-family:'Cairo',system-ui,sans-serif;padding:16px;
    background:
      radial-gradient(ellipse 80% 50% at 50% -10%, rgba(180,30,10,.45), transparent 70%),
      radial-gradient(ellipse 60% 40% at 50% 110%, rgba(140,20,10,.35), transparent 70%),
      var(--bg);
    background-attachment:fixed; overflow-x:hidden}
  #embers{position:fixed;inset:0;pointer-events:none;z-index:0}
  .wrap{position:relative;z-index:1;max-width:860px;margin:auto}

  /* ---------- header ---------- */
  .top{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:10px 0 22px}
  .brand{display:flex;align-items:center;gap:14px}
  .eye{width:58px;height:58px;flex:none;filter:drop-shadow(0 0 14px rgba(255,120,30,.55))}
  .eye .pupil{transform-origin:50px 50px;animation:blink 7s infinite}
  @keyframes blink{0%,94%,100%{transform:scaleX(1)}96%{transform:scaleX(.25)}}
  .title{font-family:'Cinzel Decorative',serif;font-weight:900;font-size:34px;letter-spacing:6px;line-height:1;margin:0;
    background:linear-gradient(180deg,#fff3cf 0%,var(--gold2) 30%,var(--gold) 55%,#9a5a1a 100%);
    -webkit-background-clip:text;background-clip:text;color:transparent;
    filter:drop-shadow(0 0 18px rgba(232,140,40,.35))}
  .sub{font-family:'Cinzel',serif;font-size:11px;letter-spacing:4px;color:var(--mut);margin-top:6px;direction:ltr;text-align:right}

  /* ---------- cards ---------- */
  .card{position:relative;background:linear-gradient(160deg,var(--card),var(--card2));
    border:1px solid var(--line);border-radius:14px;padding:18px;margin-bottom:16px;
    box-shadow:0 10px 40px rgba(0,0,0,.55), inset 0 1px 0 rgba(255,210,140,.06);
    backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);transition:border-color .3s, box-shadow .3s}
  .card:hover{border-color:var(--line2);box-shadow:0 10px 40px rgba(0,0,0,.6),0 0 24px rgba(226,71,29,.12)}
  .card:before,.card:after{content:"";position:absolute;width:14px;height:14px;border:2px solid var(--gold);opacity:.7;pointer-events:none}
  .card:before{top:-1px;right:-1px;border-left:0;border-bottom:0;border-top-right-radius:14px}
  .card:after{bottom:-1px;left:-1px;border-right:0;border-top:0;border-bottom-left-radius:14px}
  h2{font-size:14px;margin:0 0 14px;color:var(--gold);font-weight:800;display:flex;align-items:center;gap:8px;letter-spacing:.5px}
  h2:before{content:"";width:8px;height:8px;transform:rotate(45deg);background:linear-gradient(135deg,var(--gold2),var(--ember));box-shadow:0 0 8px var(--ember)}

  /* ---------- inputs & buttons ---------- */
  input[type=password],textarea{width:100%;padding:12px 14px;border-radius:10px;border:1px solid var(--line);
    background:rgba(0,0,0,.45);color:var(--txt);font-size:14px;font-family:inherit;outline:none;transition:.25s}
  input[type=password]:focus,textarea:focus{border-color:var(--gold);box-shadow:0 0 0 3px rgba(232,180,90,.15),0 0 18px rgba(226,71,29,.2)}
  textarea{min-height:76px;resize:vertical;-webkit-text-security:disc}
  ::placeholder{color:#7d6656}
  button{font-family:inherit;font-weight:700;color:#fff;border:1px solid rgba(255,200,120,.35);border-radius:10px;padding:9px 16px;font-size:14px;cursor:pointer;
    background:linear-gradient(180deg,#f0632a,#b3260e);box-shadow:0 4px 14px rgba(200,50,15,.35),inset 0 1px 0 rgba(255,255,255,.2);
    transition:transform .15s, box-shadow .2s, filter .2s}
  button:hover{transform:translateY(-1px);filter:brightness(1.12);box-shadow:0 6px 20px rgba(230,70,20,.5),inset 0 1px 0 rgba(255,255,255,.25)}
  button:active{transform:translateY(0)}
  button.gray{background:linear-gradient(180deg,#2c1d18,#180f0c);border-color:var(--line);box-shadow:none;color:var(--txt)}
  button.gray:hover{border-color:var(--gold);box-shadow:0 0 14px rgba(232,180,90,.2)}
  button.green{background:linear-gradient(180deg,var(--gold2),#b9792a);color:#2a1406;border-color:#ffe2a8;box-shadow:0 4px 16px rgba(232,180,90,.35)}
  button.red{background:linear-gradient(180deg,#c21d1d,#6e0b0b)}
  button:disabled{opacity:.4;cursor:default;transform:none;filter:none}
  .mt{margin-top:12px}

  /* ---------- account card ---------- */
  .acc{display:flex;gap:14px;align-items:center;flex-wrap:wrap}
  .av{width:50px;height:50px;border-radius:50%;flex:none;display:grid;place-items:center;font-weight:800;overflow:hidden;
    background:radial-gradient(circle at 30% 30%,#5a2416,#1a0a07);border:2px solid var(--gold);
    box-shadow:0 0 0 3px rgba(0,0,0,.6),0 0 16px rgba(232,140,40,.35);color:var(--gold2);font-size:18px}
  .av img{width:100%;height:100%}
  .meta{flex:1;min-width:160px}
  .meta b{display:block;font-size:16px;letter-spacing:.3px}
  .meta small{color:var(--mut);font-size:13px}
  .btns{display:flex;gap:6px;flex-wrap:wrap}
  .opts{display:flex;gap:20px;flex-wrap:wrap;margin-top:14px;padding-top:14px;border-top:1px dashed var(--line);color:var(--mut);font-size:14px}
  .opts label{display:flex;align-items:center;gap:8px;cursor:pointer}
  .dot{display:inline-block;width:9px;height:9px;border-radius:50%;margin-left:6px;background:#6b5a4e;vertical-align:middle}
  .dot.on{background:var(--ok);box-shadow:0 0 10px var(--ok);animation:pulse 2s infinite}
  .dot.mid{background:var(--warn);box-shadow:0 0 10px var(--warn)}
  .dot.err{background:var(--bad);box-shadow:0 0 10px var(--bad)}
  @keyframes pulse{50%{box-shadow:0 0 2px var(--ok)}}

  /* ---------- server / channel picker ---------- */
  .picker{margin-top:14px;padding-top:14px;border-top:1px dashed var(--line)}
  .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:8px;max-height:300px;overflow:auto;padding:2px}
  .grid::-webkit-scrollbar{width:6px}.grid::-webkit-scrollbar-thumb{background:var(--line2);border-radius:6px}
  .item{display:flex;align-items:center;gap:8px;padding:9px;border-radius:10px;background:rgba(0,0,0,.4);cursor:pointer;
    border:1px solid var(--line);font-size:14px;overflow:hidden;transition:.2s}
  .item:hover{border-color:var(--line2);background:rgba(60,20,10,.45)}
  .item.sel{border-color:var(--gold);background:linear-gradient(135deg,rgba(226,71,29,.25),rgba(232,180,90,.12));box-shadow:0 0 14px rgba(226,71,29,.3)}
  .item img,.ph{width:30px;height:30px;border-radius:50%;flex:none;background:#2a1712;display:grid;place-items:center;font-size:12px;border:1px solid var(--line)}
  .item span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .cat{grid-column:1/-1;font-family:'Cinzel','Cairo',serif;font-size:11px;letter-spacing:1px;color:var(--gold);opacity:.8;margin-top:8px;text-transform:uppercase}

  /* ---------- switch ---------- */
  .switch{position:relative;width:40px;height:22px;flex:none}
  .switch input{opacity:0;width:0;height:0}
  .switch i{position:absolute;inset:0;background:#2a1a15;border:1px solid var(--line);border-radius:22px;transition:.25s}
  .switch i:before{content:"";position:absolute;width:16px;height:16px;top:2px;right:2px;background:#8a7466;border-radius:50%;transition:.25s}
  .switch input:checked+i{background:linear-gradient(90deg,#b3260e,#f0632a);border-color:#ffb27a;box-shadow:0 0 12px rgba(240,99,42,.5)}
  .switch input:checked+i:before{transform:translateX(-18px);background:#fff3d6}

  /* ---------- misc ---------- */
  .err{color:#ff6b5b;font-size:14px;margin-top:8px;min-height:1em}
  .okm{color:var(--ok)}
  .hide{display:none!important}
  code{word-break:break-all;font-size:12px;background:rgba(0,0,0,.5);border:1px solid var(--line);display:block;padding:10px;border-radius:8px;max-height:90px;overflow:auto;color:var(--gold2)}
  .note{color:var(--mut);font-size:13px;line-height:1.8}

  /* ---------- login ---------- */
  #login{max-width:400px;margin:8vh auto 0;text-align:center;padding:30px 24px}
  #login .eye{width:96px;height:96px;margin:0 auto 6px;display:block}
  #login .title{font-size:42px}
  #login .sub{text-align:center;margin-bottom:22px}
  #login h2{justify-content:center}
  #login button{width:100%}
  body.locked .top{display:none}
  footer{text-align:center;font-family:'Cinzel',serif;font-size:11px;letter-spacing:3px;color:#5e4a3e;padding:18px 0 6px}

  @media (max-width:520px){.title{font-size:26px;letter-spacing:4px}.eye{width:46px;height:46px}.btns{width:100%}.btns button{flex:1}.btns .del{flex:0 0 auto;padding:9px 14px}}
  @media (prefers-reduced-motion:reduce){*{animation:none!important}#embers{display:none}}
</style>
</head>
<body class="locked">
<canvas id="embers"></canvas>
<svg width="0" height="0" style="position:absolute">
  <defs>
    <radialGradient id="iris" cx="50%" cy="50%" r="55%">
      <stop offset="0%" stop-color="#fff2b0"/><stop offset="35%" stop-color="#ffc341"/>
      <stop offset="75%" stop-color="#e2541d"/><stop offset="100%" stop-color="#5a0d06"/>
    </radialGradient>
    <linearGradient id="rim" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#ffe6a8"/><stop offset="100%" stop-color="#8a4a14"/>
    </linearGradient>
    <symbol id="dragonEye" viewBox="0 0 100 100">
      <path d="M50 4 L57 16 L70 9 L71 23 L85 21 L80 34 L94 38 L84 48 L94 58 L80 63 L85 77 L71 75 L70 89 L57 83 L50 96 L43 83 L30 89 L29 75 L15 77 L20 63 L6 58 L16 48 L6 38 L20 34 L15 21 L29 23 L30 9 L43 16 Z" fill="#1a0806" stroke="url(#rim)" stroke-width="2"/>
      <path d="M14 50 Q50 14 86 50 Q50 86 14 50 Z" fill="url(#iris)" stroke="#2a0a04" stroke-width="2.5"/>
      <g class="pupil"><path d="M50 26 Q58 50 50 74 Q42 50 50 26 Z" fill="#120302"/></g>
      <ellipse cx="40" cy="40" rx="5" ry="3" fill="#fff" opacity=".55"/>
    </symbol>
  </defs>
</svg>
<div class="wrap">
  <div class="top">
    <div class="brand">
      <svg class="eye"><use href="#dragonEye"/></svg>
      <div><h1 class="title">DRACO</h1><div class="sub">AFK COMMAND</div></div>
    </div>
    <button id="logout" class="gray hide">خروج</button>
  </div>

  <div id="login" class="card hide">
    <svg class="eye"><use href="#dragonEye"/></svg>
    <div class="title">DRACO</div>
    <div class="sub">CLAN · AFK COMMAND</div>
    <h2>بوابة الكلان</h2>
    <input id="pw" type="password" placeholder="كلمة السر">
    <button id="loginBtn" class="mt">ادخل العرين</button>
    <div id="loginErr" class="err"></div>
  </div>

  <div id="app" class="hide">
    <div class="card">
      <h2>استدعاء حسابات</h2>
      <textarea id="tk" placeholder="حط توكن، أو أكثر من توكن كل واحد في سطر"></textarea>
      <button id="addBtn" class="mt">إضافة</button>
      <div id="addMsg" class="err"></div>
    </div>

    <div id="list"></div>

    <div class="card">
      <h2>نسخة احتياطية</h2>
      <div class="note">إذا الاستضافة مسحت البيانات بعد ريستارت، انسخ هذا النص وحطه في متغير <b style="color:var(--gold2)">ACCOUNTS</b> في إعدادات الاستضافة. فيه التوكنات، فلا تعطيه لأحد.</div>
      <button id="expBtn" class="gray mt">إظهار النص</button>
      <code id="expOut" class="hide mt"></code>
    </div>
  </div>
  <footer>⟡ DRACO CLAN ⟡</footer>
</div>
<script>
// floating embers background
(function(){
  const c = document.getElementById('embers'); if (!c) return;
  const x = c.getContext('2d'); let W, H, P = [];
  const size = () => { W = c.width = innerWidth; H = c.height = innerHeight; };
  size(); addEventListener('resize', size);
  const N = Math.min(70, Math.floor(innerWidth / 14));
  const spawn = (init) => ({ x: Math.random()*W, y: init ? Math.random()*H : H + 10, r: Math.random()*2 + .6,
    vy: Math.random()*.6 + .25, vx: (Math.random()-.5)*.3, life: Math.random()*Math.PI*2, hue: 15 + Math.random()*30 });
  for (let i = 0; i < N; i++) P.push(spawn(true));
  (function loop(){
    x.clearRect(0,0,W,H);
    for (const p of P) {
      p.y -= p.vy; p.life += .03; p.x += p.vx + Math.sin(p.life)*.3;
      if (p.y < -10) Object.assign(p, spawn(false));
      const a = Math.max(0, Math.min(1, p.y / H)) * (.6 + .4*Math.sin(p.life*2));
      x.beginPath(); x.arc(p.x, p.y, p.r, 0, 6.283);
      x.fillStyle = 'hsla(' + p.hue + ',100%,60%,' + a + ')';
      x.shadowColor = 'hsla(' + p.hue + ',100%,55%,1)'; x.shadowBlur = 8; x.fill();
    }
    requestAnimationFrame(loop);
  })();
})();
</script>
<script>
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
let accs = [];
const open = {};   // accountId -> {guildId, guildName, channelId, channelName}

async function call(path, body, method){
  const opt = body !== undefined ? {method: method || 'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)} : (method ? {method} : {});
  const r = await fetch(path, opt);
  const d = await r.json().catch(()=>({}));
  if (r.status === 401 && path !== '/api/login') { show(false); throw new Error(''); }
  if (!r.ok) throw new Error(d.error || 'خطأ');
  return d;
}
function show(authed){
  document.body.classList.toggle('locked', !authed);
  $('login').classList.toggle('hide', authed);
  $('app').classList.toggle('hide', !authed);
  $('logout').classList.toggle('hide', !authed);
}

const ST = {
  connected:['متصل','on'], connecting:['جاري الاتصال...','mid'], reconnecting:['يعيد الاتصال...','mid'],
  idle:['متوقف',''], left:['انطرد من الروم (الرجوع التلقائي مقفل)','err'], 'invalid token':['التوكن غير صالح','err'],
};

function statusText(a){
  if (a.status === 'connected' && a.running) return a.inVoice ? ['في الروم ✓','on'] : ['متصل، يحاول يدخل الروم...','mid'];
  return ST[a.status] || [a.status,''];
}

function render(){
  const list = $('list');
  if (!accs.length) { list.innerHTML = '<div class="card" style="color:var(--mut)">ما فيه حسابات. أضف توكن من فوق.</div>'; return; }
  // keep existing cards (so open pickers don't reset), create missing ones
  const ids = new Set(accs.map(a=>a.id));
  [...list.children].forEach(el => { if (!ids.has(el.dataset.id)) el.remove(); });
  accs.forEach(a => {
    let el = list.querySelector('[data-id="'+a.id+'"]');
    if (!el) { el = buildCard(a); list.appendChild(el); }
    updateCard(el, a);
  });
}

function buildCard(a){
  const el = document.createElement('div');
  el.className = 'card'; el.dataset.id = a.id;
  el.innerHTML =
    '<div class="acc">' +
      '<div class="av">' + (a.avatar ? '<img src="'+esc(a.avatar)+'">' : esc((a.username||'?')[0])) + '</div>' +
      '<div class="meta"><b>'+esc(a.username)+'</b><small><span class="dot"></span><span class="st"></span></small><br><small class="room"></small></div>' +
      '<div class="btns">' +
        '<button class="pick gray">اختيار روم</button>' +
        '<button class="go green hide">تشغيل</button>' +
        '<button class="stop red hide">إيقاف</button>' +
        '<button class="del gray" title="حذف">🗑</button>' +
      '</div>' +
    '</div>' +
    '<div class="opts">' +
      '<label><span class="switch"><input type="checkbox" class="auto"><i></i></span> رجوع تلقائي</label>' +
      '<label><span class="switch"><input type="checkbox" class="mute"><i></i></span> ميوت</label>' +
      '<label><span class="switch"><input type="checkbox" class="deaf"><i></i></span> ديفن</label>' +
    '</div>' +
    '<div class="picker hide">' +
      '<h2>السيرفرات</h2><div class="grid guilds"></div>' +
      '<h2 class="mt">الرومات الصوتية</h2><div class="grid channels"><div style="color:var(--mut)">اختر سيرفر</div></div>' +
      '<button class="join mt" disabled>ادخل الروم</button>' +
    '</div>' +
    '<div class="err msg"></div>';

  const q = (s) => el.querySelector(s);
  const setting = async (key, val) => {
    try { await call('/api/accounts/'+a.id+'/settings', {[key]: val}); refresh(); }
    catch(e){ q('.msg').textContent = e.message; }
  };
  q('.auto').onchange = (e) => setting('autoRejoin', e.target.checked);
  q('.mute').onchange = (e) => setting('mute', e.target.checked);
  q('.deaf').onchange = (e) => setting('deaf', e.target.checked);

  q('.pick').onclick = () => {
    const pk = q('.picker');
    pk.classList.toggle('hide');
    if (!pk.classList.contains('hide') && !pk.dataset.loaded) { pk.dataset.loaded = 1; loadGuilds(a.id, el); }
  };
  q('.join').onclick = async () => {
    q('.msg').textContent = '';
    try { await call('/api/accounts/'+a.id+'/join', open[a.id]); q('.picker').classList.add('hide'); setTimeout(refresh, 1200); }
    catch(e){ q('.msg').textContent = e.message; }
  };
  q('.go').onclick = async () => {
    const acc = accs.find(x=>x.id===a.id);
    if (!acc || !acc.target) return;
    try { await call('/api/accounts/'+a.id+'/join', acc.target); setTimeout(refresh, 1200); }
    catch(e){ q('.msg').textContent = e.message; }
  };
  q('.stop').onclick = async () => { await call('/api/accounts/'+a.id+'/leave', {}); setTimeout(refresh, 1200); };
  q('.del').onclick = async () => {
    if (!confirm('تحذف الحساب '+a.username+' من الموقع؟')) return;
    await call('/api/accounts/'+a.id, undefined, 'DELETE'); refresh();
  };
  return el;
}

function updateCard(el, a){
  const q = (s) => el.querySelector(s);
  const [txt, cls] = statusText(a);
  q('.st').textContent = txt;
  q('.dot').className = 'dot ' + cls;
  q('.room').textContent = a.target ? '🔊 ' + (a.target.channelName || a.target.channelId) + (a.target.guildName ? ' — ' + a.target.guildName : '') : 'ما اخترت روم';
  q('.auto').checked = a.autoRejoin;
  q('.mute').checked = a.mute;
  q('.deaf').checked = a.deaf;
  q('.stop').classList.toggle('hide', !a.running);
  q('.go').classList.toggle('hide', a.running || !a.target);
}

async function loadGuilds(accId, el){
  const box = el.querySelector('.guilds');
  box.innerHTML = '<div style="color:var(--mut)">جاري التحميل...</div>';
  try{
    const g = await call('/api/accounts/'+accId+'/guilds');
    box.innerHTML = '';
    g.forEach(x => {
      const it = document.createElement('div');
      it.className = 'item';
      it.innerHTML = (x.icon ? '<img src="'+esc(x.icon)+'">' : '<div class="ph">'+esc(x.name[0]||'?')+'</div>') + '<span>'+esc(x.name)+'</span>';
      it.onclick = () => {
        box.querySelectorAll('.item').forEach(i=>i.classList.remove('sel'));
        it.classList.add('sel');
        open[accId] = { guildId:x.id, guildName:x.name };
        el.querySelector('.join').disabled = true;
        loadChannels(accId, x.id, el);
      };
      box.appendChild(it);
    });
  }catch(e){ box.innerHTML = '<div class="err">'+esc(e.message)+'</div>'; }
}

async function loadChannels(accId, gid, el){
  const box = el.querySelector('.channels');
  box.innerHTML = '<div style="color:var(--mut)">جاري التحميل...</div>';
  try{
    const ch = await call('/api/accounts/'+accId+'/channels?guild='+gid);
    box.innerHTML = ch.length ? '' : '<div style="color:var(--mut)">ما فيه رومات صوتية</div>';
    let last = null;
    ch.forEach(c => {
      if (c.category !== last) {
        last = c.category;
        if (c.category) { const h = document.createElement('div'); h.className='cat'; h.textContent = c.category; box.appendChild(h); }
      }
      const it = document.createElement('div');
      it.className = 'item';
      it.innerHTML = '<span>'+(c.stage?'🎙️ ':'🔊 ')+esc(c.name)+'</span>';
      it.onclick = () => {
        box.querySelectorAll('.item').forEach(i=>i.classList.remove('sel'));
        it.classList.add('sel');
        open[accId].channelId = c.id; open[accId].channelName = c.name;
        el.querySelector('.join').disabled = false;
      };
      box.appendChild(it);
    });
  }catch(e){ box.innerHTML = '<div class="err">'+esc(e.message)+'</div>'; }
}

async function refresh(){
  try { accs = await call('/api/accounts'); show(true); render(); } catch {}
}

$('loginBtn').onclick = async () => {
  $('loginErr').textContent = '';
  try{ await call('/api/login', {password:$('pw').value}); $('pw').value=''; refresh(); }
  catch(e){ $('loginErr').textContent = e.message; }
};
$('pw').onkeydown = (e) => { if (e.key==='Enter') $('loginBtn').click(); };
$('logout').onclick = async () => { await call('/api/logout', {}); show(false); };

$('addBtn').onclick = async () => {
  const m = $('addMsg'); m.className = 'err'; m.textContent = 'جاري الفحص...';
  $('addBtn').disabled = true;
  try{
    const r = await call('/api/accounts', {tokens:$('tk').value});
    $('tk').value = '';
    let t = '';
    if (r.added.length) t += 'تمت إضافة: ' + r.added.join('، ') + '. ';
    if (r.failed.length) t += 'فشل: ' + r.failed.join('، ');
    m.textContent = t; if (!r.failed.length) m.className = 'err okm';
    refresh();
  }catch(e){ m.textContent = e.message; }
  $('addBtn').disabled = false;
};

$('expBtn').onclick = async () => {
  const o = $('expOut');
  if (!o.classList.contains('hide')) { o.classList.add('hide'); o.textContent=''; return; }
  const r = await call('/api/export'); o.textContent = r.value; o.classList.remove('hide');
};

refresh().then(() => { if ($('app').classList.contains('hide')) show(false); });
setInterval(refresh, 4000);
</script>
</body></html>`;
