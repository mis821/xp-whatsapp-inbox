// WhatsApp Web for the office number, in a browser on GitHub's computers, run by the
// "WhatsApp Web (cloud)" workflow. It does what WhatsApp Web on the office computer does (adds
// queued members to groups, one at a time and slowly; sends replies queued on the dashboard; passes
// new messages to the dashboard), so that work also happens while that computer is off.
//
//   node scripts/wa-web-runner.mjs check   → is there work waiting? (writes go=true|false for the workflow)
//   MODE=run  node scripts/wa-web-runner.mjs → open WhatsApp Web with the saved login, work, stop when done
//   MODE=pair node scripts/wa-web-runner.mjs → the same, but first link this browser to the office phone:
//                                              WhatsApp's QR code is shown on the dashboard (⚙️ Setup) to scan
//                                              (PAIR_METHOD=code: an 8-character code to type instead)
//
// The repository is public, so its logs are too: only counts and states are printed. Never names,
// numbers, message text, the pairing code, the dashboard address or its token.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

const DAY = 86400000;
const MODE = process.env.MODE === 'pair' ? 'pair' : 'run';
const PROFILE = process.env.PROFILE_DIR || 'wa-profile';
// Playwright's own headless Chromium by default: WA-JS finds WhatsApp's internals reliably there.
const CHROME = process.env.CHROME_PATH || undefined;
const MAX_MIN = Math.min(Number(process.env.MAX_MINUTES) || 320, 330);
const PAIR_MIN = Number(process.env.PAIR_MINUTES) || 60;
const PAIR_METHOD = process.env.PAIR_METHOD === 'code' ? 'code' : 'qr';
const KEEPALIVE_DAYS = 3;           // with nothing to do, still open once in this many days so the link stays fresh
const sleep = ms => new Promise(r => setTimeout(r, ms));
const sql = s => "'" + String(s).replace(/'/g, "''") + "'";
const log = s => console.log(new Date().toISOString().slice(11, 19) + ' ' + s);
const mask = v => { if (v) console.log('::add-mask::' + v); };
const output = (k, v) => { if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, k + '=' + v + '\n'); };

function d1(command) {
  const out = execFileSync('wrangler', ['d1', 'execute', 'xp_wa_inbox', '--remote', '--json', '--command', command], { encoding: 'utf8' });
  const j = JSON.parse(out.slice(out.indexOf('[')));
  return (Array.isArray(j) ? j[0] : j).results || [];
}
const getSetting = k => ((d1(`SELECT v FROM settings WHERE k = ${sql(k)}`)[0] || {}).v) || '';
const setSetting = (k, v) => d1(`INSERT INTO settings (k, v) VALUES (${sql(k)}, ${sql(v)}) ON CONFLICT(k) DO UPDATE SET v = excluded.v`);
function getJson(k) { try { return JSON.parse(getSetting(k) || 'null'); } catch (e) { return null; } }

// What waits for WhatsApp Web. Older than a day is never handed out (see outboxClaim), so not counted.
function waiting() {
  const r = d1("SELECT SUM(CASE WHEN id LIKE 'A:%' THEN 1 ELSE 0 END) AS adds, SUM(CASE WHEN id LIKE 'A:%' THEN 0 ELSE 1 END) AS other " +
    `FROM outbox WHERE status IN ('pending', 'sending') AND created > ${Date.now() - DAY}`)[0] || {};
  return { adds: Number(r.adds) || 0, other: Number(r.other) || 0 };
}

// The dashboard's state of this runner, shown on ⚙️ Setup: { state, at, run, added, refused, waiting }.
const tally = { added: 0, refused: 0, sent: 0, notSent: 0, codes: {} };
let okAt = 0;   // when a run last finished linked and well (kept across runs, for the keep-alive)
function state(s, extra) {
  const v = Object.assign({ state: s, at: Date.now(), okAt, run: process.env.GITHUB_RUN_ID || '', added: tally.added, refused: tally.refused,
    sent: tally.sent, notSent: tally.notSent }, extra || {});
  okAt = v.okAt;
  try { setSetting('wa_runner', JSON.stringify(v)); } catch (e) { log('could not record the state: ' + String(e.message).slice(0, 80)); }
  log('state: ' + s);
}

// ---------- check: is it worth starting a browser? ----------
if (process.argv[2] === 'check') {
  const w = waiting(), prev = getJson('wa_runner') || {};
  let go = false, why = 'nothing waiting';
  if (MODE === 'pair') { go = true; why = 'pairing requested'; }
  else if (prev.state === 'needs-pairing' || prev.state === 'logged-out') why = 'not linked to the office phone (run with mode pair)';
  else if (!prev.state) why = 'never linked (run with mode pair)';
  else if (w.adds || w.other) { go = true; why = 'work waiting'; }
  else if (getSetting('web_groups_wanted')) { go = true; why = 'group list requested'; }
  else if (Date.now() - (Number(prev.okAt) || 0) > KEEPALIVE_DAYS * DAY && Date.now() - (Number(prev.at) || 0) > DAY) {
    go = true; why = 'keep-alive'; output('keepalive', 'true');
  }
  log(`waiting: ${w.adds} adds, ${w.other} other; last state ${prev.state || 'none'}; ${go ? 'starting' : 'not starting'} (${why})`);
  output('go', go ? 'true' : 'false');
  process.exit(0);
}

// ---------- the dashboard's address and the WhatsApp Web script's token ----------
okAt = Number((getJson('wa_runner') || {}).okAt) || 0;
const TOKEN = getSetting('webhook_token');
if (!TOKEN) { console.log('::error::The dashboard has no webhook token yet. Open ⚙️ Setup on the dashboard once.'); process.exit(1); }
mask(TOKEN);
async function dashboardBase() {
  if (process.env.DASHBOARD_URL) return process.env.DASHBOARD_URL.replace(/\/+$/, '');
  const name = (fs.readFileSync('wrangler.toml', 'utf8').match(/^name\s*=\s*"([^"]+)"/m) || [])[1] || 'xp-whatsapp-inbox';
  const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${process.env.CLOUDFLARE_ACCOUNT_ID}/workers/subdomain`,
    { headers: { Authorization: 'Bearer ' + process.env.CLOUDFLARE_API_TOKEN } });
  const sub = ((await r.json().catch(() => ({}))).result || {}).subdomain;
  if (!sub) throw new Error('Cloudflare did not return the workers.dev address (HTTP ' + r.status + ')');
  mask(sub);
  return 'https://' + name + '.' + sub + '.workers.dev';
}
const BASE = await dashboardBase();
mask(BASE);

// ---------- the bridge: the page asks, this process calls the dashboard ----------
// Same rules as the Tampermonkey loader (src/wa-sync.user.js): only the dashboard's own /wa-… paths,
// always with the token. Two differences: this copy of WhatsApp Web was linked recently and may not
// hold the whole history, so it never reports deletions (/wa-check and /wa-deletes are answered
// empty), and it keeps count of the adds and replies it hands back, for the log and the dashboard.
const claimed = new Set();
let rowsSent = 0;
async function bridgeFetch(detail) {
  let q;
  try { q = JSON.parse(detail); } catch (e) { return JSON.stringify({ id: 0, status: 400, body: '' }); }
  const reply = (status, body) => JSON.stringify({ id: q.id, status, body: body || '' });
  const path = String(q.path || '');
  if (!/^\/wa-[a-z-]+$/.test(path)) return reply(400);
  if (path === '/wa-check' || path === '/wa-deletes') return reply(204);
  try {
    const res = await fetch(BASE + path + '?token=' + encodeURIComponent(TOKEN), {
      method: q.method === 'POST' ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' },
      body: q.method === 'POST' && q.body ? JSON.stringify(q.body) : undefined, signal: AbortSignal.timeout(30000)
    });
    const body = await res.text();
    if (path === '/wa-outbox-adds' || path === '/wa-outbox') {
      if (q.method === 'POST' && q.body && q.body.id) {
        const id = String(q.body.id), add = id.startsWith('A:');
        claimed.delete(id);
        if (q.body.ok) add ? tally.added++ : tally.sent++;
        else {
          add ? tally.refused++ : tally.notSent++;
          const code = (String(q.body.error || '').match(/\((\d{3})\)/) || [])[1] || 'other';
          tally.codes[code] = (tally.codes[code] || 0) + 1;
        }
        log(add ? (q.body.ok ? 'add: done' : 'add: refused (' + ((String(q.body.error || '').match(/\((\d{3})\)/) || [])[1] || 'no code') + ')')
                : (q.body.ok ? 'reply: sent' : 'reply: not sent'));
      } else if (res.status === 200) {
        try { (JSON.parse(body).items || []).forEach(it => claimed.add(String(it.id))); } catch (e) { /* nothing handed out */ }
      }
    }
    return reply(res.status, body);
  } catch (e) {
    return reply(0);
  }
}
let rowQueue = [], rowSending = false;
async function flushRows() {
  if (rowSending || !rowQueue.length) return;
  rowSending = true;
  while (rowQueue.length) {
    const batch = rowQueue.splice(0, 200);
    try {
      const res = await fetch(BASE + '/webhook?token=' + encodeURIComponent(TOKEN), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event: 'xp.rows', data: { rows: batch } }), signal: AbortSignal.timeout(30000)
      });
      if (res.status !== 200) throw new Error('HTTP ' + res.status);
      rowsSent += batch.length;
    } catch (e) {
      rowQueue = batch.concat(rowQueue);
      await sleep(20000);
    }
  }
  rowSending = false;
}

// ---------- the browser ----------
const { chromium } = await import('playwright-core');
// An ordinary Chrome user agent of the same version: WhatsApp Web turns "HeadlessChrome" away.
const probe = await chromium.launch({ executablePath: CHROME, headless: true });
const chromeVersion = (probe.version().match(/^(\d+)\./) || [])[1] || '140';
await probe.close();
const UA = `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVersion}.0.0.0 Safari/537.36`;
const WAJS = fs.readFileSync(process.env.WAJS_FILE || 'node_modules/@wppconnect/wa-js/dist/wppconnect-wa.js', 'utf8');

let exitCode = 0, loggedIn = false;
fs.mkdirSync(PROFILE, { recursive: true });
const ctx = await chromium.launchPersistentContext(PROFILE, {
  executablePath: CHROME, headless: true, userAgent: UA, locale: 'en-US', bypassCSP: true,
  viewport: { width: 1280, height: 900 },
  args: ['--no-first-run', '--no-default-browser-check', '--disable-dev-shm-usage', '--disable-blink-features=AutomationControlled']
});
const link = { code: '', expired: false };
await ctx.exposeBinding('__xpwa', async (_src, kind, detail) => {
  if (kind === 'fetch') return bridgeFetch(detail);
  if (kind === 'rows') { try { rowQueue.push(...JSON.parse(detail)); } catch (e) { /* ignore */ } flushRows(); return ''; }
  if (kind === 'code') { link.code = String(detail || ''); link.expired = false; return ''; }
  if (kind === 'expired') { link.expired = true; return ''; }
  if (kind === 'linkerror') { log('WhatsApp did not accept the linking request'); link.expired = true; return ''; }
  return '';
});
// Registered on every page load, before WhatsApp's own scripts: the DOM events wa-core.js speaks.
await ctx.addInitScript(() => {
  document.addEventListener('xpwa-rows', e => { window.__xpwa('rows', e.detail); });
  document.addEventListener('xpwa-fetch', e => {
    window.__xpwa('fetch', e.detail).then(res => document.dispatchEvent(new CustomEvent('xpwa-fetch-done', { detail: res })));
  });
});
const page = ctx.pages()[0] || await ctx.newPage();

const wppReady = () => page.evaluate(() => !!(window.WPP && WPP.isReady && WPP.conn)).catch(() => false);
async function injectWpp() {
  if (!(await page.evaluate(() => !!window.WPP).catch(() => false))) await page.addScriptTag({ content: WAJS });
  for (let i = 0; i < 180; i++) { if (await wppReady()) return true; await sleep(1000); }
  return false;
}
async function loadWhatsApp() {
  await page.goto('https://web.whatsapp.com/', { waitUntil: 'domcontentloaded', timeout: 120000 });
  await page.waitForSelector('#app', { timeout: 120000 });
  await sleep(4000);
  return injectWpp();
}
const authed = () => page.evaluate(() => { try { return !!WPP.conn.isAuthenticated(); } catch (e) { return false; } }).catch(() => false);
// One failed look is not enough to say the phone removed this device: WhatsApp Web may be
// reloading itself. Look for a minute, loading WA-JS again if the page lost it.
async function stillLinked() {
  for (let i = 0; i < 6; i++) {
    if (await wppReady() && await authed()) return true;
    await sleep(10000);
    if (!(await wppReady())) await injectWpp().catch(() => false);
  }
  return false;
}

// The office number as the dashboard knows it (settings.me, from WaSender): phone and LID digits.
function officeIds() {
  const me = getJson('me') || {};
  return [me.pn, me.lid].filter(Boolean).map(x => String(x).split('@')[0].split(':')[0]).filter(x => /^\d{8,}$/.test(x));
}
const officeTail = () => { const me = getJson('me') || {}; return /@s\.whatsapp\.net$/.test(String(me.pn || '')) ? String(me.pn).split('@')[0].split(':')[0].slice(-4) : ''; };

// Linking by QR code: WhatsApp's own QR, photographed from the page whenever it changes (about
// every 20 seconds) and shown on the dashboard. When WhatsApp stops changing it and offers to
// reload it, the reload is pressed.
async function pairQr() {
  const tail = officeTail(), until = Date.now() + PAIR_MIN * 60000;
  let lastRef = '';
  while (Date.now() < until) {
    if (!(await wppReady())) { await sleep(3000); await injectWpp().catch(() => false); }
    if (await authed()) {
      setSetting('wa_pair', '');
      state('linked');
      return true;
    }
    await page.evaluate(() => {
      const b = [...document.querySelectorAll('button, [role=button]')].find(x => /reload|refresh/i.test((x.textContent || '') + ' ' + (x.getAttribute('aria-label') || '')));
      if (b && !document.querySelector('[data-ref] canvas')) b.click();
    }).catch(() => {});
    const ref = await page.evaluate(() => { const e = document.querySelector('[data-ref]'); return e ? e.getAttribute('data-ref') || '' : ''; }).catch(() => '');
    if (ref && ref !== lastRef) {
      const png = await page.locator('[data-ref] canvas').first().screenshot({ timeout: 10000 }).catch(() => null);
      if (png) {
        lastRef = ref;
        setSetting('wa_pair', JSON.stringify({ qr: 'data:image/png;base64,' + png.toString('base64'), at: Date.now(), tail }));
        state('pairing');
      }
    }
    await sleep(1500);
  }
  setSetting('wa_pair', '');
  return false;
}

// After linking: it must be the office number, or this browser would add people and pass on
// messages as someone else. A different number is unlinked again straight away.
async function rightNumber() {
  const want = officeIds();
  if (!want.length) return true;
  const mine = await page.evaluate(() => {
    const out = [];
    for (const f of ['getMyUserWid', 'getMyUserLid', 'getMyUserId']) {
      try { const w = WPP.conn[f] && WPP.conn[f](); if (w) out.push(String(w._serialized || w.toString())); } catch (e) { /* not in this version */ }
    }
    return out;
  }).catch(() => []);
  const nums = mine.map(x => x.split('@')[0].split(':')[0]).filter(Boolean);
  if (!nums.length) return true;   // cannot tell: carry on
  return nums.some(n => want.includes(n));
}

async function pair() {
  if (PAIR_METHOD === 'qr') return pairQr();
  // The office number: the one the dashboard knows as its own (settings.me), else the number
  // WaSender is linked to.
  let phone = String(process.env.PAIR_PHONE || '').replace(/\D/g, '');
  if (!phone) {
    const me = getJson('me') || {};
    if (/@s\.whatsapp\.net$/.test(String(me.pn || ''))) phone = String(me.pn).split('@')[0].split(':')[0].replace(/\D/g, '');
  }
  if (!phone) {
    const res = await fetch('https://www.wasenderapi.com/api/user', { headers: { Authorization: 'Bearer ' + process.env.WASENDER_API_KEY } });
    const u = ((await res.json().catch(() => ({}))).data) || {};
    phone = String(u.id || '').split('@')[0].split(':')[0].replace(/\D/g, '');
  }
  if (!/^\d{10,15}$/.test(phone)) throw new Error('could not find the office number (set it with the phone input)');
  mask(phone);
  const listen = () => page.evaluate(() => {
    WPP.on('conn.link_code_change', c => window.__xpwa('code', String(c)));
    WPP.on('conn.link_code_expired', () => window.__xpwa('expired', ''));
    WPP.on('conn.link_code_error', () => window.__xpwa('linkerror', ''));
    // "Stay logged in" must stay ticked, or WhatsApp forgets the link when the browser closes.
    try {
      const label = [...document.querySelectorAll('label, div, span')].find(el => /^\s*Stay logged in/i.test(el.textContent || '') && el.querySelector('input[type=checkbox]'));
      const box = label && label.querySelector('input[type=checkbox]');
      if (box && !box.checked) box.click();
    } catch (e) { /* WhatsApp's default is ticked */ }
  });
  await listen();
  // Newer WA-JS keeps one code until WhatsApp replaces it (and says so); older WA-JS needs a new
  // code asked for every few minutes.
  const managed = await page.evaluate(() => typeof WPP.conn.startLinkDeviceCodeForPhoneNumber === 'function');
  const ask = () => page.evaluate(p => (WPP.conn.startLinkDeviceCodeForPhoneNumber
    ? WPP.conn.startLinkDeviceCodeForPhoneNumber(p, true) : WPP.conn.genLinkDeviceCodeForPhoneNumber(p, true)), phone);
  const refresh = () => page.evaluate(() => (WPP.conn.refreshLinkDeviceCode ? WPP.conn.refreshLinkDeviceCode() : null));
  // Every new code also goes into link.code, so an older one from an event can never come back.
  let code = String(await ask()), shown = '', at = 0;
  link.code = code;
  const until = Date.now() + PAIR_MIN * 60000;
  while (Date.now() < until) {
    if (!(await wppReady())) {
      // WhatsApp Web reloaded itself (it does once the code is accepted): load WA-JS again, and if it
      // is still not linked, start the code again.
      await sleep(5000);
      if (!(await injectWpp().catch(() => false))) continue;
      if (!(await authed())) { try { await listen(); code = link.code = String(await ask()); } catch (e) { /* next round */ } }
    }
    if (await authed()) {
      setSetting('wa_pair', '');
      state('linked');
      return true;
    }
    if (link.code && link.code !== code) code = link.code;
    if (link.expired || (!managed && Date.now() - at > 170000)) {
      link.expired = false;
      try { code = link.code = String((managed && await refresh()) || await ask()); }
      catch (e) { log('could not get a new code; trying again shortly'); await sleep(10000); continue; }
    }
    if (code && code !== shown) {
      mask(code);
      shown = code; at = Date.now();
      setSetting('wa_pair', JSON.stringify({ code, at, tail: phone.slice(-4) }));
      state('pairing');
    }
    await sleep(3000);
  }
  setSetting('wa_pair', '');
  return false;
}

async function startCore() {
  // Linked and loaded: wait until WhatsApp has its chat list, then hand over to the same in-page
  // script the office computer runs (fetched from the dashboard, as the loader does).
  for (let i = 0; i < 120; i++) {
    if (!(await wppReady())) await injectWpp().catch(() => false);
    const ok = await page.evaluate(async () => {
      try { return WPP.conn.isMainReady() && (await WPP.chat.list()).length >= 20; } catch (e) { return false; }
    }).catch(() => false);
    if (ok) break;
    await sleep(5000);
  }
  const res = await fetch(BASE + '/wa-core.js?token=' + encodeURIComponent(TOKEN), { signal: AbortSignal.timeout(30000) });
  const core = await res.text();
  if (res.status !== 200 || core.length < 500) throw new Error('the dashboard did not return wa-core.js (HTTP ' + res.status + ')');
  await page.evaluate(() => { document.documentElement.setAttribute('data-xpwa-bridge', '1'); window.__xpwaCloud = 1; });
  await page.addScriptTag({ content: core });
}

// Every group WhatsApp Web has for the office number goes into the dashboard's chat list, so that list
// (and the Supplier sheet built from it) misses none: WaSender only lists groups active since it was
// last linked. Read only on WhatsApp's side. The log shows counts only.
async function groupCensus() {
  try { setSetting('web_groups_wanted', ''); } catch (e) { /* asked once; a failure here only means one more start */ }
  try {
    const list = await page.evaluate(async () => {
      const id = w => !w ? '' : String(typeof w === 'string' ? w : (w._serialized || (w.toString ? w.toString() : '')));
      let chats = [];
      try { chats = await WPP.chat.list({ onlyGroups: true }); } catch (e) { chats = []; }
      return chats.map(c => ({ jid: id(c.id), left: !!c.isReadOnly,
        name: String(c.formattedTitle || c.name || (c.groupMetadata && c.groupMetadata.subject) || '').trim().slice(0, 200) }))
        .filter(g => /@g\.us$/.test(g.jid));
    });
    if (!list.length) { log('groups: WhatsApp Web listed none'); return; }
    const before = new Set(d1("SELECT jid FROM chats WHERE kind = 'group'").map(r => r.jid));
    const named = list.filter(g => g.name);
    for (let i = 0; i < named.length; i += 100) {
      d1('INSERT INTO chats (jid, name, kind) VALUES ' + named.slice(i, i + 100).map(g => `(${sql(g.jid)}, ${sql(g.name)}, 'group')`).join(', ') +
        ' ON CONFLICT(jid) DO UPDATE SET name = excluded.name');
    }
    setSetting('web_groups', JSON.stringify({ at: Date.now(), total: list.length, left: list.filter(g => g.left).map(g => g.jid),
      added: list.filter(g => !before.has(g.jid)).map(g => g.jid) }));
    log(`groups: ${list.length} in WhatsApp Web, ${list.filter(g => !before.has(g.jid)).length} new to the dashboard, ${list.filter(g => g.left).length} no longer a member`);
  } catch (e) { log('groups: not listed (' + String(e && e.message || e).replace(/\d{6,}/g, '…').slice(0, 80) + ')'); }
}

try {
  state('starting');
  if (!(await loadWhatsApp())) throw new Error('WA-JS did not start in WhatsApp Web');
  // A restored login takes a moment to be recognised.
  let linked = false;
  for (let i = 0; i < 20 && !(linked = await authed()); i++) await sleep(3000);
  if (!linked) {
    if (MODE !== 'pair') {
      state('needs-pairing');
      console.log('::warning::This browser is not linked to the office phone. Run the workflow with mode "pair".');
    } else if (await pair()) {
      linked = await stillLinked();
    } else {
      state('needs-pairing');
      console.log('::warning::The code was not entered on the office phone in time.');
    }
  }
  if (linked && !(await rightNumber())) {
    linked = false;
    state('wrong-number', { tail: officeTail() });
    console.log('::warning::This browser was linked to a different WhatsApp number than the office number, so it was unlinked again.');
    await page.evaluate(() => WPP.conn.logout()).catch(() => {});
    await sleep(5000);
  }
  if (linked) {
    loggedIn = true;
    state('working');
    await startCore();
    await groupCensus();
    const started = Date.now();
    const keepalive = process.env.KEEPALIVE === 'true';
    let idle = 0, last = '';
    while (Date.now() - started < MAX_MIN * 60000) {
      await sleep(60000);
      if (!(await stillLinked())) { loggedIn = false; state('logged-out'); console.log('::warning::The office phone removed this linked device.'); break; }
      if (!(await page.evaluate(() => !!window.__xpwaCloud).catch(() => false))) {
        // WhatsApp Web reloaded itself: start the in-page script again.
        log('page reloaded; starting again');
        await startCore();
      }
      const w = waiting();
      const line = `adds: ${tally.added} done, ${tally.refused} refused, ${w.adds} waiting · replies: ${tally.sent} sent, ${tally.notSent} not sent, ${w.other} waiting · messages passed on: ${rowsSent}`;
      if (line !== last) { log(line); last = line; }
      state('working', { waiting: w.adds + w.other });
      const busy = w.adds || w.other || claimed.size;
      const minStay = keepalive ? 5 * 60000 : 3 * 60000;
      if (!busy && Date.now() - started > minStay) { if (++idle >= 2) break; } else idle = 0;
    }
    // Let anything handed out be finished and reported before closing.
    for (let i = 0; i < 30 && claimed.size; i++) await sleep(5000);
    for (let i = 0; i < 12 && (rowQueue.length || rowSending); i++) await sleep(5000);
    if (loggedIn) state('done', { okAt: Date.now(), codes: tally.codes });
  }
} catch (e) {
  exitCode = 1;
  state('error', { error: String(e && e.message || e).replace(/\d{6,}/g, '…').slice(0, 160) });
  console.log('::error::' + String(e && e.message || e).replace(/\d{6,}/g, '…').slice(0, 300));
} finally {
  await ctx.close().catch(() => {});
  log(`finished: ${tally.added} added, ${tally.refused} refused ${JSON.stringify(tally.codes)}, ${tally.sent} replies sent, ${rowsSent} messages passed on`);
  output('logged_in', loggedIn ? 'true' : 'false');
}
process.exit(exitCode);
