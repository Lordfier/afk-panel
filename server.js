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
<meta name="theme-color" content="#060303">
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
  #modal{position:fixed;inset:0;z-index:30;display:grid;place-items:center;padding:16px;visibility:hidden}
  #modal.open{visibility:visible}
  #modal .bd{position:absolute;inset:0;background:rgba(0,0,0,.72);backdrop-filter:blur(5px);-webkit-backdrop-filter:blur(5px);opacity:0;transition:opacity .3s}
  #modal.open .bd{opacity:1}
  #modal .panel{width:100%;max-width:680px;max-height:calc(100vh - 32px);display:flex;flex-direction:column;
    transform:translateY(30px) scale(.96);opacity:0;transition:transform .4s cubic-bezier(.2,.9,.2,1), opacity .3s}
  #modal.open .panel{transform:none;opacity:1}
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
  </defs>
</svg>

<div id="splash">
  <div class="in">
    <svg class="eye" style="margin:auto"><use href="#dragonEye"/></svg>
    <div class="word"><span style="animation-delay:.55s">D</span><span style="animation-delay:.65s">R</span><span style="animation-delay:.75s">A</span><span style="animation-delay:.85s">C</span><span style="animation-delay:.95s">O</span></div>
    <div class="line"></div>
  </div>
</div>

<div id="login" class="hide">
  <div class="panel"><span class="crn a"></span><span class="crn b"></span>
    <svg class="eye"><use href="#dragonEye"/></svg>
    <div class="gtext">DRACO</div>
    <div class="tag">CLAN · AFK COMMAND</div>
    <div class="ptitle"><i></i>بوابة العرين</div>
    <input id="pw" type="password" placeholder="كلمة السر" autocomplete="current-password">
    <button id="loginBtn" class="btn w100 mt">ادخل العرين</button>
  </div>
</div>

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
    </div>
    <div class="tools">
      <button id="sndBtn" class="btn ghost icon" title="الصوت"><svg><use href="#i-vol"/></svg></button>
      <button id="logout" class="btn ghost icon" title="خروج"><svg><use href="#i-out"/></svg></button>
    </div>
  </header>

  <div class="layout">
    <aside>
      <div class="panel"><span class="crn a"></span><span class="crn b"></span>
        <div class="ptitle"><i></i>استدعاء حسابات</div>
        <textarea id="tk" placeholder="حط توكن، أو أكثر من توكن كل واحد في سطر"></textarea>
        <button id="addBtn" class="btn w100 mt"><svg><use href="#i-plus"/></svg>إضافة</button>
      </div>
      <div class="panel"><span class="crn a"></span><span class="crn b"></span>
        <div class="ptitle"><i></i>نسخة احتياطية</div>
        <div class="note">إذا الاستضافة مسحت البيانات بعد ريستارت، انسخ هذا النص وحطه في متغير <b>ACCOUNTS</b>. فيه التوكنات، فلا تعطيه لأحد.</div>
        <div style="display:flex;gap:8px" class="mt">
          <button id="expBtn" class="btn ghost" style="flex:1">إظهار النص</button>
          <button id="cpyBtn" class="btn ghost hide">نسخ</button>
        </div>
        <code id="expOut" class="hide mt"></code>
      </div>
    </aside>

    <section>
      <div class="sechead">المحاربون</div>
      <div id="list"></div>
    </section>
  </div>
  <footer>⟡ DRACO CLAN ⟡</footer>
</div>

<div id="modal">
  <div class="bd"></div>
  <div class="panel"><span class="crn a"></span><span class="crn b"></span>
    <div class="mhead">
      <div class="ring"><div class="av" id="mAv"></div></div>
      <div><b id="mName"></b><small>اختر السيرفر ثم الروم</small></div>
      <button class="btn ghost icon x" id="mClose"><svg><use href="#i-x"/></svg></button>
    </div>
    <div class="steps">
      <div class="step act" id="st1"><em>1</em><span id="st1t">السيرفر</span></div>
      <div class="step dis" id="st2"><em>2</em><span id="st2t">الروم</span></div>
    </div>
    <input type="search" id="mSearch" placeholder="ابحث...">
    <div class="mbody"><div class="grid" id="mGrid"></div></div>
    <div class="mfoot">
      <button class="btn" id="mJoin" disabled><svg><use href="#i-play"/></svg>ادخل الروم</button>
      <button class="btn ghost" id="mCancel">إلغاء</button>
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
const avHtml = (a) => a.avatar ? '<img src="' + esc(a.avatar) + '" alt="">' : esc((a.username || '?')[0].toUpperCase());

function toast(text, kind){
  const t = document.createElement('div'); t.className = 'toast ' + (kind || '');
  t.innerHTML = '<i></i><span>' + esc(text) + '</span>';
  $('toasts').appendChild(t);
  setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 400); }, 3400);
}

async function call(path, body, method){
  const opt = body !== undefined ? {method: method || 'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(body)} : (method ? {method} : {});
  const r = await fetch(path, opt);
  const d = await r.json().catch(() => ({}));
  if (r.status === 401 && path !== '/api/login') { showLogin(); throw new Error(''); }
  if (!r.ok) throw new Error(d.error || 'خطأ');
  return d;
}

// sound on hover / click for interactive things
document.addEventListener('pointerover', (e) => { if (e.target.closest && e.target.closest('.btn,.item,.tg,.step,.del')) SFX.hover(); });
document.addEventListener('pointerdown', () => SFX.unlock(), { once: true });

/* ================= VIEWS ================= */
let authed = false;
function showLogin(){
  authed = false;
  $('app').classList.add('hide'); $('login').classList.remove('hide');
  setTimeout(() => $('pw').focus(), 50);
}
function showApp(){
  authed = true;
  $('login').classList.add('hide'); $('app').classList.remove('hide');
  updSndBtn();
}
function updSndBtn(){ $('sndBtn').innerHTML = ico(SFX.muted ? 'mute' : 'vol'); }

/* ================= ACCOUNTS ================= */
let accs = [];
const prev = {};

const ST = {
  connecting:['جاري الاتصال...','mid'], reconnecting:['يعيد الاتصال...','mid'], idle:['متوقف',''],
  left:['انطرد (الرجوع التلقائي مقفل)','err'], 'invalid token':['التوكن غير صالح','err'],
};
function statusOf(a){
  if (a.status === 'connected' && a.running) return a.inVoice ? ['في الروم','on'] : ['يدخل الروم...','mid'];
  if (a.status === 'connected') return ['متصل','on'];
  return ST[a.status] || [a.status, ''];
}

function render(){
  const list = $('list');
  $('sAcc').textContent = accs.length;
  $('sLive').textContent = accs.filter(a => a.inVoice).length;
  $('sRun').textContent = accs.filter(a => a.running).length;

  if (!accs.length) {
    list.innerHTML = '<div class="panel empty"><svg class="eye"><use href="#dragonEye"/></svg>العرين فاضي. استدعِ أول حساب من خانة الإضافة.</div>';
    return;
  }
  const emp = list.querySelector('.empty'); if (emp) emp.remove();
  const ids = new Set(accs.map(a => a.id));
  [...list.children].forEach(el => { if (!ids.has(el.dataset.id)) el.remove(); });
  accs.forEach((a, i) => {
    let el = list.querySelector('[data-id="' + a.id + '"]');
    if (!el) { el = buildCard(a); el.style.setProperty('--i', i); list.appendChild(el); }
    updateCard(el, a);
    // events -> sound + toast
    const p = prev[a.id];
    if (p) {
      if (!p.inVoice && a.inVoice) { SFX.success(); toast(a.username + ' دخل الروم', 'ok'); }
      if (p.status !== 'left' && a.status === 'left') { SFX.error(); toast(a.username + ' انطرد من الروم', 'bad'); }
      if (p.status !== 'invalid token' && a.status === 'invalid token') { SFX.error(); toast('توكن ' + a.username + ' صار غير صالح', 'bad'); }
    }
    prev[a.id] = { inVoice: a.inVoice, status: a.status };
  });
}

function buildCard(a){
  const el = document.createElement('div');
  el.className = 'acard'; el.dataset.id = a.id;
  el.innerHTML =
    '<div class="in">' +
      '<div class="head">' +
        '<div class="ring"><div class="av">' + avHtml(a) + '</div></div>' +
        '<div class="who"><b>' + esc(a.username) + '</b><div class="status"><span class="dot"></span><span class="st"></span></div></div>' +
        '<button class="del" title="حذف">' + ico('trash') + '</button>' +
      '</div>' +
      '<div class="room">' + ico('spk') + '<div class="txt"><div class="rn"></div><div class="gn"></div></div><div class="eq"><i></i><i></i><i></i></div></div>' +
      '<div class="toggles">' +
        '<label class="tg" data-k="autoRejoin"><span class="switch"><input type="checkbox"><i></i></span>رجوع تلقائي</label>' +
        '<label class="tg" data-k="mute"><span class="switch"><input type="checkbox"><i></i></span>ميوت</label>' +
        '<label class="tg" data-k="deaf"><span class="switch"><input type="checkbox"><i></i></span>ديفن</label>' +
      '</div>' +
      '<div class="actions">' +
        '<button class="btn ghost pick">' + ico('pick') + 'اختيار روم</button>' +
        '<button class="btn gold go hide">' + ico('play') + 'تشغيل</button>' +
        '<button class="btn danger stop hide">' + ico('stop') + 'إيقاف</button>' +
      '</div>' +
      '<div class="msg"></div>' +
    '</div>';
  const q = (s) => el.querySelector(s);
  const cur = () => accs.find(x => x.id === a.id) || a;

  el.querySelectorAll('.tg').forEach(tg => {
    const inp = tg.querySelector('input');
    inp.onchange = async () => {
      SFX.toggleSw(inp.checked); tg.classList.toggle('on', inp.checked);
      try { await call('/api/accounts/' + a.id + '/settings', { [tg.dataset.k]: inp.checked }); refresh(); }
      catch (e) { if (e.message) toast(e.message, 'bad'); }
    };
  });
  q('.pick').onclick = () => { SFX.open(); openPicker(cur()); };
  q('.go').onclick = async () => {
    const c = cur(); if (!c.target) return; SFX.click();
    try { await call('/api/accounts/' + a.id + '/join', c.target); toast('جاري إدخال ' + c.username + '...'); setTimeout(refresh, 1200); }
    catch (e) { SFX.error(); toast(e.message, 'bad'); }
  };
  q('.stop').onclick = async () => {
    SFX.click();
    try { await call('/api/accounts/' + a.id + '/leave', {}); toast('تم إيقاف ' + cur().username); setTimeout(refresh, 1200); } catch {}
  };
  q('.del').onclick = async () => {
    if (!confirm('تحذف الحساب ' + cur().username + ' من الموقع؟')) return;
    SFX.click();
    try { await call('/api/accounts/' + a.id, undefined, 'DELETE'); el.style.transition = '.35s'; el.style.opacity = 0; el.style.transform = 'scale(.92)';
      setTimeout(refresh, 350); toast('تم حذف الحساب'); } catch {}
  };
  return el;
}

function updateCard(el, a){
  const q = (s) => el.querySelector(s);
  const [txt, cls] = statusOf(a);
  el.classList.toggle('live', !!a.inVoice);
  q('.st').textContent = txt; q('.dot').className = 'dot ' + cls;
  q('.rn').textContent = a.target ? (a.target.channelName || a.target.channelId) : 'ما اخترت روم';
  q('.gn').textContent = a.target ? (a.target.guildName || '') : 'اضغط "اختيار روم"';
  el.querySelectorAll('.tg').forEach(tg => {
    const v = !!a[tg.dataset.k], inp = tg.querySelector('input');
    if (document.activeElement !== inp) inp.checked = v;
    tg.classList.toggle('on', v);
  });
  q('.stop').classList.toggle('hide', !a.running);
  q('.go').classList.toggle('hide', a.running || !a.target);
}

/* ================= PICKER MODAL ================= */
let pk = null; // {acc, step, guilds, channels, guild, channel}

function openPicker(acc){
  pk = { acc, step: 1, guilds: null, channels: null, guild: null, channel: null };
  $('mAv').innerHTML = avHtml(acc); $('mName').textContent = acc.username;
  $('st1t').textContent = 'السيرفر'; $('st2t').textContent = 'الروم';
  $('modal').classList.add('open'); $('mSearch').value = '';
  setStep(1); loadGuilds();
}
function closePicker(){ $('modal').classList.remove('open'); pk = null; }
function setStep(n){
  pk.step = n;
  $('st1').classList.toggle('act', n === 1);
  $('st2').classList.toggle('act', n === 2);
  $('st2').classList.toggle('dis', !pk.guild);
  $('mSearch').value = ''; $('mSearch').placeholder = n === 1 ? 'ابحث عن سيرفر...' : 'ابحث عن روم...';
  $('mJoin').disabled = !(pk.guild && pk.channel);
}
function loading(){ $('mGrid').innerHTML = '<div class="loading"><svg class="eye"><use href="#dragonEye"/></svg></div>'; }

async function loadGuilds(){
  if (pk.guilds) return drawGuilds();
  loading();
  const acc = pk.acc;
  try { const g = await call('/api/accounts/' + acc.id + '/guilds'); if (!pk || pk.acc !== acc) return; pk.guilds = g; drawGuilds(); }
  catch (e) { $('mGrid').innerHTML = '<div class="loading" style="color:#ff6b5b">' + esc(e.message) + '</div>'; }
}
function drawGuilds(){
  const f = $('mSearch').value.trim().toLowerCase();
  const g = pk.guilds.filter(x => !f || x.name.toLowerCase().includes(f));
  $('mGrid').innerHTML = g.length ? '' : '<div class="loading" style="color:var(--mut)">ما فيه نتائج</div>';
  g.forEach((x, i) => {
    const it = document.createElement('div');
    it.className = 'item' + (pk.guild && pk.guild.id === x.id ? ' sel' : ''); it.style.setProperty('--i', Math.min(i, 30));
    it.innerHTML = (x.icon ? '<img src="' + esc(x.icon) + '" alt="">' : '<div class="ph">' + esc(x.name[0] || '?') + '</div>') + '<span>' + esc(x.name) + '</span>';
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
  const acc = pk.acc, gid = pk.guild.id;
  try { const ch = await call('/api/accounts/' + acc.id + '/channels?guild=' + gid);
    if (!pk || pk.acc !== acc || !pk.guild || pk.guild.id !== gid) return; pk.channels = ch; drawChannels(); }
  catch (e) { $('mGrid').innerHTML = '<div class="loading" style="color:#ff6b5b">' + esc(e.message) + '</div>'; }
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
$('mSearch').oninput = () => { if (!pk) return; pk.step === 1 ? (pk.guilds && drawGuilds()) : (pk.channels && drawChannels()); };
$('st1').onclick = () => { if (!pk) return; SFX.click(); setStep(1); loadGuilds(); };
$('st2').onclick = () => { if (!pk || !pk.guild) return; SFX.click(); setStep(2); loadChannels(); };
$('mClose').onclick = $('mCancel').onclick = () => { SFX.click(); closePicker(); };
document.querySelector('#modal .bd').onclick = closePicker;
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && pk) closePicker(); });
$('mJoin').onclick = async () => {
  if (!pk || !pk.guild || !pk.channel) return;
  const acc = pk.acc, body = { guildId: pk.guild.id, guildName: pk.guild.name, channelId: pk.channel.id, channelName: pk.channel.name };
  $('mJoin').disabled = true;
  try {
    await call('/api/accounts/' + acc.id + '/join', body);
    SFX.click(); closePicker();
    const card = document.querySelector('[data-id="' + acc.id + '"]');
    if (card) { const r = card.getBoundingClientRect(); emberBurst(r.left + r.width/2, r.top + r.height/2, 50); }
    toast('جاري إدخال ' + acc.username + ' إلى ' + body.channelName + '...');
    setTimeout(refresh, 1200);
  } catch (e) { SFX.error(); toast(e.message, 'bad'); $('mJoin').disabled = false; }
};

/* ================= ACTIONS ================= */
async function refresh(){
  try { accs = await call('/api/accounts'); if (!authed) showApp(); render(); return true; } catch { return false; }
}

$('loginBtn').onclick = async () => {
  SFX.unlock();
  const btn = $('loginBtn'); btn.disabled = true;
  try {
    await call('/api/login', { password: $('pw').value });
    $('pw').value = '';
    SFX.roar();
    $('flash').classList.remove('go'); void $('flash').offsetWidth; $('flash').classList.add('go');
    emberBurst(innerWidth/2, innerHeight/2, 120);
    setTimeout(() => { refresh(); SFX.ambient(); }, 450);
  } catch (e) {
    SFX.error(); const p = document.querySelector('#login .panel');
    p.classList.remove('shake'); void p.offsetWidth; p.classList.add('shake');
    if (e.message) toast(e.message, 'bad');
  }
  btn.disabled = false;
};
$('pw').onkeydown = (e) => { if (e.key === 'Enter') $('loginBtn').click(); };
$('logout').onclick = async () => { SFX.click(); try { await call('/api/logout', {}); } catch {} showLogin(); };
$('sndBtn').onclick = () => { const m = SFX.toggle(); updSndBtn(); if (!m) { SFX.click(); toast('الصوت شغال'); } else toast('الصوت مقفل'); };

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
  } catch (e) { SFX.error(); toast(e.message, 'bad'); }
  btn.disabled = false;
};

$('expBtn').onclick = async () => {
  SFX.click();
  const o = $('expOut');
  if (!o.classList.contains('hide')) { o.classList.add('hide'); o.textContent = ''; $('cpyBtn').classList.add('hide'); $('expBtn').textContent = 'إظهار النص'; return; }
  try { const r = await call('/api/export'); o.textContent = r.value; o.classList.remove('hide'); $('cpyBtn').classList.remove('hide'); $('expBtn').textContent = 'إخفاء'; } catch {}
};
$('cpyBtn').onclick = async () => {
  try { await navigator.clipboard.writeText($('expOut').textContent); SFX.success(); toast('تم النسخ', 'ok'); }
  catch { toast('ما قدرت أنسخ، ظلّل النص وانسخه يدوي', 'bad'); }
};

/* ================= BOOT ================= */
(async () => {
  const minSplash = new Promise(r => setTimeout(r, 1900));
  const ok = await refresh();
  await minSplash;
  if (!ok) showLogin();
  $('splash').classList.add('done');
  setTimeout(() => { const s = $('splash'); if (s) s.remove(); }, 1000);
  if (ok) {
    // ambient can only start after a user gesture
    document.addEventListener('pointerdown', () => SFX.ambient(), { once: true });
  }
  setInterval(() => { if (authed) refresh(); }, 4000);
})();
</script>
</body></html>`;
