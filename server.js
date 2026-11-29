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
<title>AFK Panel</title>
<style>
  :root{--bg:#1e1f22;--card:#2b2d31;--line:#3f4147;--txt:#f2f3f5;--mut:#b5bac1;--acc:#5865f2;--ok:#23a55a;--warn:#f0b232;--bad:#f23f43}
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--txt);font-family:system-ui,Tahoma,sans-serif;padding:16px}
  .wrap{max-width:820px;margin:auto}
  h1{font-size:22px;margin:8px 0 16px}
  .card{background:var(--card);border-radius:12px;padding:16px;margin-bottom:14px}
  h2{font-size:15px;margin:0 0 12px;color:var(--mut)}
  input[type=password],textarea{width:100%;padding:11px;border-radius:8px;border:1px solid var(--line);background:var(--bg);color:var(--txt);font-size:14px;font-family:inherit}
  textarea{min-height:70px;resize:vertical;-webkit-text-security:disc}
  button{background:var(--acc);color:#fff;border:0;border-radius:8px;padding:9px 14px;font-size:14px;cursor:pointer}
  button.red{background:var(--bad)} button.gray{background:var(--line)} button.green{background:var(--ok)}
  button:disabled{opacity:.5;cursor:default}
  .mt{margin-top:10px}
  .acc{display:flex;gap:12px;align-items:center;flex-wrap:wrap}
  .av{width:44px;height:44px;border-radius:50%;background:var(--line);flex:none;display:grid;place-items:center;font-weight:bold;overflow:hidden}
  .av img{width:100%;height:100%}
  .meta{flex:1;min-width:160px}
  .meta b{display:block}
  .meta small{color:var(--mut)}
  .btns{display:flex;gap:6px;flex-wrap:wrap}
  .opts{display:flex;gap:18px;flex-wrap:wrap;margin-top:12px;padding-top:12px;border-top:1px solid var(--line);color:var(--mut);font-size:14px}
  .opts label{display:flex;align-items:center;gap:6px;cursor:pointer}
  .dot{display:inline-block;width:9px;height:9px;border-radius:50%;margin-left:5px;background:var(--mut)}
  .dot.on{background:var(--ok)} .dot.mid{background:var(--warn)} .dot.err{background:var(--bad)}
  .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:8px;max-height:300px;overflow:auto}
  .item{display:flex;align-items:center;gap:8px;padding:9px;border-radius:8px;background:var(--bg);cursor:pointer;border:2px solid transparent;font-size:14px;overflow:hidden}
  .item.sel{border-color:var(--acc)}
  .item img,.ph{width:30px;height:30px;border-radius:50%;flex:none;background:var(--line);display:grid;place-items:center;font-size:12px}
  .item span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .cat{grid-column:1/-1;font-size:12px;color:var(--mut);margin-top:6px}
  .err{color:var(--bad);font-size:14px;margin-top:8px;min-height:1em}
  .okm{color:var(--ok)}
  .hide{display:none!important}
  .top{display:flex;justify-content:space-between;align-items:center;gap:8px}
  .picker{margin-top:12px;padding-top:12px;border-top:1px solid var(--line)}
  .switch{position:relative;width:38px;height:22px;flex:none}
  .switch input{opacity:0;width:0;height:0}
  .switch i{position:absolute;inset:0;background:var(--line);border-radius:22px;transition:.2s}
  .switch i:before{content:"";position:absolute;width:16px;height:16px;top:3px;right:3px;background:#fff;border-radius:50%;transition:.2s}
  .switch input:checked+i{background:var(--ok)}
  .switch input:checked+i:before{transform:translateX(-16px)}
  code{word-break:break-all;font-size:12px;background:var(--bg);display:block;padding:8px;border-radius:6px;max-height:90px;overflow:auto}
</style>
</head>
<body><div class="wrap">
  <div class="top"><h1>🎧 AFK Panel</h1><button id="logout" class="gray hide">خروج</button></div>

  <div id="login" class="card hide">
    <h2>تسجيل الدخول</h2>
    <input id="pw" type="password" placeholder="كلمة سر الموقع">
    <button id="loginBtn" class="mt">دخول</button>
    <div id="loginErr" class="err"></div>
  </div>

  <div id="app" class="hide">
    <div class="card">
      <h2>إضافة حسابات</h2>
      <textarea id="tk" placeholder="حط توكن، أو أكثر من توكن كل واحد في سطر"></textarea>
      <button id="addBtn" class="mt">إضافة</button>
      <div id="addMsg" class="err"></div>
    </div>

    <div id="list"></div>

    <div class="card">
      <h2>نسخة احتياطية</h2>
      <div style="color:var(--mut);font-size:13px">إذا الاستضافة مسحت البيانات بعد ريستارت، انسخ هذا النص وحطه في متغير <b>ACCOUNTS</b> في إعدادات الاستضافة. فيه التوكنات، فلا تعطيه لأحد.</div>
      <button id="expBtn" class="gray mt">إظهار النص</button>
      <code id="expOut" class="hide mt"></code>
    </div>
  </div>
</div>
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
