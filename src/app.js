/**
 * XpertPack — WhatsApp Inbox for the office number (XP Purchase), on Cloudflare Workers + D1.
 *
 *   POST /webhook?token=…   WaSender delivers every message / call here → stored in D1
 *   GET  /                  the dashboard (password or fingerprint sign-in; locks itself, see Login)
 *   POST /api/rpc           everything the dashboard asks for
 *   cron                    group names, morning / evening WhatsApp summary, nightly clean-up
 *
 * WaSender has no "fetch old messages" endpoint, so a message the webhook misses is gone — the
 * webhook path does as little as it can and never waits on WaSender's API.
 *
 * Times are stored as epoch ms. "Today" is always India's day (IST, UTC+5:30); the Worker
 * itself runs in UTC.
 */

const API = 'https://www.wasenderapi.com/api';
const IST = 19800000;
const DAY = 86400000;

export const KEEP_DAYS = 30;          // messages older than this are deleted nightly
const MAX_DAYS = 7;                   // longest window the Inbox loads
const MSGS_PER_CHAT = 60;             // newest N of an opened chat go to the browser
const TEXT_MAX = 700;                 // characters per message sent to the browser
const DONE_SHOWN_DAYS = 7;            // finished tasks stay visible this long
const SESSION_DAYS = 30;

const KEYWORDS = ['payment', 'pay', 'paisa', 'urgent', 'jaldi', 'asap', 'po', 'bill', 'invoice',
  'dispatch', 'material', 'maal', 'rate', 'delivery', 'pending', 'kab', 'cheque', 'neft', 'rtgs',
  'ledger', 'outstanding', 'advance', 'short', 'reject', 'damage', 'quality', 'vehicle', 'gaadi'];
const TASK_TYPES = ['Payment', 'Material', 'Follow-up', 'Reply', 'Other'];
const TEAMS = ['Self', 'Accounts', 'Store', 'Purchase', 'Production', 'Quality', 'Dispatch'];
const KAAM_RE = /^\s*#(kaam|task|todo)\b/i;

// When someone @mentions the office number in a `from` group, the message is forwarded to the `to`
// group, tagging the people there who follow it up. Groups are matched by name.
const FORWARD_RULES = [
  { from: 'PPC + PURCHASE', to: 'Purchase Team Internal', tag: ['917728803054', '918005905034'] }
];
const FORWARD_FRESH_MS = 15 * 60000;  // older messages are a page reload re-sending history, not news

// Festival greetings: a personal (not group) message wishing the office number for the festival gets
// one reply per person, quoting it, if the office number has not already wished them back itself.
// Only for messages sent between `from` and `until`. Sent by WhatsApp Web through the outbox.
export const GREETINGS = [
  { key: 'diwali-2026', from: Date.parse('2026-11-07T00:00:00+05:30'), until: Date.parse('2026-11-12T00:00:00+05:30'),
    re: /\b(diwali|divali|deewali|diwaali|dipawali|dipavali|deepawali|deepavali|deepawli)\b|दिवाली|दीवाली|दीपावली|दिपावली/i,
    reply: '🪔 Wishing you and your family a very Happy Diwali🪔' }
];

// What makes a message "zaroori". Checked on the text as sent (before @digits are turned into names).
// Neeraj in the spellings people actually type: Neeraj, Niraj, Neraj, Nieraj, Niiraj, Neeraaj …
const NEERAJ_RE = /\bn(?:ee|ii|ie|i|e)raa?j|नीरज|निरज|नीराज/i;
// A payment being asked about: the word in its usual spellings and typos, money-transfer terms,
// and the Hindi words. Deliberately not "amount", "due" or "invoice" alone — those turn up in
// every dispatch and quality message too.
const PAYMENT_RE = /\b(payments?|paymnt|paymt|pymt|pymnt|pmt|paiment|payement|pay|paise|paisa|outstanding|advance|neft|rtgs|imps|cheque|chq|ledger)\b|भुगतान|पेमेंट|पैसे/i;

// The company's task system sends daily "'X' was due on 10 Oct. When will you close it?" reminders
// with a link to the task. Those go to the Task List tab, not Zaroori.
// In the management group the same task system writes "📌 *Task #448* for Neeraj — from Anant" (a task) and
// "✅ #33 …: closed by Anant." / "📅 #341 …: Neeraj will finish by 28 Nov." (notices: no list needs them).
const TASKSYS_RE = /tools\.xpertpack\.in\/tasks|\bwas due on\b[\s\S]*\bclose it\b|^\W{0,6}Task\s*#\d+\W{0,3}\s+for\s+Neeraj\b/i;
const TASKSYS_NOTICE_RE = /^[^\w#]{0,6}#\d+\s[^\n]*?:\s*(?:closed|cancell?ed|proof received|Neeraj (?:will finish|moved the date|says it'?s done))/i;

// The company's owners — every message from them gets its own tab. Matched on the last 10 digits.
export const OWNERS = [
  { name: 'Anant Sir', phones: ['8447731703'] },
  { name: 'Hitesh Sir', phones: ['8447731702'] },
  { name: 'Raj Kumar Sir', phones: ['8383828836', '8447731707'] }
];
export function ownerOf(phone) {
  const d = String(phone || '').replace(/\D/g, '').slice(-10);
  if (d.length < 10) return '';
  for (const o of OWNERS) if (o.phones.indexOf(d) !== -1) return o.name;
  return '';
}

// Reasons a message is kept for the dashboard ([] = it is not). Only other people's messages.
//   tasksys  a task-system reminder (Task List tab — and nothing else, even though it names Neeraj)
//   owner    sent by one of the owners (Owners tab)
//   tag / neeraj / payment   the Zaroori tab
// Automatic vehicle/GPS updates ("HR 47 G 9376 is still at Sona BLW — 4h 13m so far … maps link").
// Never shown anywhere on the dashboard, whoever's number sends them.
const GPS_RE = /\bis still at\b[\s\S]*\bso far\b|\btrip id in the gate app\b|maps\.google\.[a-z.]+\/\?q=-?\d|\bGPS\b/i;
export function isNoise(r) {
  return GPS_RE.test(r.text || '') || /\bGPS\b/i.test(r.chat_name || '');
}

export function flagReasons(r) {
  if (r.from_me || isNoise(r)) return [];
  if (TASKSYS_NOTICE_RE.test(String(r.text || '').replace(/[*~]+/g, ''))) return [];
  if (TASKSYS_RE.test(String(r.text || '').replace(/[*~]+/g, ''))) return ['tasksys'];
  const out = [];
  if (ownerOf(r.sender_phone)) out.push('owner');
  if (r.is_group && r.tag) out.push('tag');
  if (NEERAJ_RE.test(r.text || '')) out.push('neeraj');
  if (PAYMENT_RE.test(r.text || '')) out.push('payment');
  return out;
}

// ===================================================================
// Small helpers
// ===================================================================
export function dayKey(ms) { return new Date(ms + IST).toISOString().slice(0, 10); }
export function parseDay(key) { return Date.parse(key + 'T00:00:00Z') - IST; }
export function dayStart(ms) { return parseDay(dayKey(ms)); }

// "91987…:12@s.whatsapp.net" → "91987…@s.whatsapp.net" (drops the linked-device suffix)
export function bare(jid) {
  if (!jid) return '';
  const s = String(jid), at = s.indexOf('@');
  return at < 0 ? s : s.slice(0, at).split(':')[0] + s.slice(at);
}
function digits(jid) {
  if (!jid) return '';
  const s = String(jid);
  if (/@lid$/.test(s)) return '';            // a LID is not a phone number, whatever it looks like
  return s.split('@')[0].split(':')[0].replace(/\D/g, '');
}
function prettyJid(jid) {
  const s = String(jid || '');
  return /@s\.whatsapp\.net$/.test(s) ? '+' + s.split('@')[0] : 'Unknown …' + s.split('@')[0].slice(-4);
}
function randomHex(n) {
  const a = new Uint8Array(n);
  crypto.getRandomValues(a);
  return Array.from(a, b => b.toString(16).padStart(2, '0')).join('');
}
function safeEq(a, b) {
  a = String(a || ''); b = String(b || '');
  if (!a || a.length !== b.length) return false;
  let x = 0;
  for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return x === 0;
}
// Supplier groups are named "XPP | …" (and the odd XXP / "XPP l" / "XPP-"); everything else
// starts as Internal and can be relabelled from the dashboard.
export function autoCategory(name, isGroup) {
  if (!isGroup) return 'Personal';
  return /^\s*(XPP|XXP)\b/i.test(name || '') ? 'Supplier' : 'Internal';
}
// "XPP | Jyoti Timbers | Orders & Bills" → "Jyoti Timbers | Orders & Bills"
export function shortParty(name) {
  const s = String(name || '');
  return s.replace(/^\s*(?:XPP|XXP|XP)\s*(?:\||[lI\-](?=\s))?\s*/i, '').trim() || s;
}

// ===================================================================
// Settings (D1) and WaSender
// ===================================================================
async function getSetting(env, k) {
  const r = await env.DB.prepare('SELECT v FROM settings WHERE k = ?').bind(k).first();
  return r ? r.v : null;
}
async function setSetting(env, k, v) {
  await env.DB.prepare('INSERT INTO settings (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
    .bind(k, String(v)).run();
}
// A random value generated once and kept — the webhook token and the cookie-signing key.
async function secretSetting(env, k) {
  let v = await getSetting(env, k);
  if (v) return v;
  await env.DB.prepare('INSERT OR IGNORE INTO settings (k, v) VALUES (?, ?)').bind(k, randomHex(24)).run();
  return getSetting(env, k);
}

export async function wa(env, method, path, payload) {
  if (!env.WASENDER_API_KEY) throw new Error('WASENDER_API_KEY is not set on the Worker.');
  const headers = { Authorization: 'Bearer ' + env.WASENDER_API_KEY };
  if (payload) headers['Content-Type'] = 'application/json';
  const res = await fetch(API + path, { method, headers, body: payload ? JSON.stringify(payload) : undefined });
  const text = await res.text();
  let body = {};
  try { body = JSON.parse(text); } catch (e) { body = {}; }
  if (!res.ok || body.success === false) {
    throw new Error('WaSender ' + res.status + ': ' + (body.message || text.slice(0, 200)));
  }
  return body.data !== undefined ? body.data : body;
}

// {pn, lid, name} of the office number, fetched once.
async function getMe(env) {
  const raw = await getSetting(env, 'me');
  if (raw) return JSON.parse(raw);
  const d = await wa(env, 'GET', '/user') || {};
  const me = { pn: bare(d.id), lid: bare(d.lid), name: d.name || '' };
  if (me.pn || me.lid) await setSetting(env, 'me', JSON.stringify(me));
  return me;
}
function meIdsOf(me) {
  const ids = [me && me.pn, me && me.lid].filter(Boolean);
  return { ids, nums: ids.map(j => j.split('@')[0]) };
}

// ===================================================================
// Webhook: payload → rows
// ===================================================================
const KIND_BY_KEY = {
  conversation: 'text', extendedTextMessage: 'text', imageMessage: 'image', videoMessage: 'video',
  audioMessage: 'audio', documentMessage: 'document', stickerMessage: 'sticker',
  locationMessage: 'location', liveLocationMessage: 'location', contactMessage: 'contact',
  contactsArrayMessage: 'contact', pollCreationMessage: 'poll', pollCreationMessageV2: 'poll',
  pollCreationMessageV3: 'poll', buttonsResponseMessage: 'text', listResponseMessage: 'text',
  templateButtonReplyMessage: 'text'
};
// Reactions, edits, deletes and key-exchange stubs arrive as messages too; none is something a
// person said, and counting them would inflate every "new messages" badge.
const SKIP_KEYS = ['reactionMessage', 'protocolMessage', 'pollUpdateMessage',
  'senderKeyDistributionMessage', 'messageContextInfo', 'keepInChatMessage'];
const CALL_STATUS = { offer: 'received', ringing: 'received', timeout: 'missed', reject: 'declined', accept: 'answered' };

function unwrap(msg) {
  for (let depth = 0; depth < 4; depth++) {
    const inner = (msg.ephemeralMessage || msg.viewOnceMessage || msg.viewOnceMessageV2 ||
      msg.viewOnceMessageV2Extension || msg.documentWithCaptionMessage || msg.editedMessage || {}).message;
    if (!inner) break;
    msg = inner;
  }
  return msg;
}
function contentKind(content) {
  const keys = Object.keys(content);
  for (const k of keys) {
    if (KIND_BY_KEY[k]) {
      let type = KIND_BY_KEY[k];
      if (type === 'audio' && content[k] && content[k].ptt) type = 'voice';
      return { type, node: typeof content[k] === 'object' ? content[k] : null };
    }
  }
  for (const k of keys) if (SKIP_KEYS.indexOf(k) === -1) return { type: k.replace(/Message$/, '') };
  return { skip: true };
}
// messageTimestamp turns up as a number, a numeric string, or a protobuf Long {low, high}.
function msgTime(ts, fallback) {
  if (ts === undefined || ts === null || ts === '') return fallback;
  const n = typeof ts === 'object' ? Number(ts.low) + Number(ts.high || 0) * 4294967296 : Number(ts);
  if (!n || isNaN(n)) return fallback;
  return n < 1e12 ? n * 1000 : n;
}

// WaSender's docs show data.messages as an object in some events and an array in others.
export function rowsFrom(body, now) {
  const ev = String((body && body.event) || '');
  const data = (body && body.data) || {};
  const fallback = body && body.timestamp ? Number(body.timestamp) * 1000 : now;
  // From the Tampermonkey script on WhatsApp Web (see userscript.js): rows already flat.
  if (ev === 'xp.rows') {
    const list = Array.isArray(data.rows) ? data.rows.slice(0, 500) : [];
    return list.filter(r => r && r.id && r.chat && !/@(broadcast|newsletter)$/.test(String(r.chat))).map(r => ({
      id: String(r.id).slice(0, 120), received_at: now, t: Number(r.t) || now, event: 'wa-web',
      chat: String(r.chat), chat_name: String(r.chat_name || '').slice(0, 200),
      is_group: /@g\.us$/.test(String(r.chat)) ? 1 : 0, from_me: r.from_me ? 1 : 0,
      sender: String(r.sender || ''), sender_phone: String(r.sender_phone || '').replace(/\D/g, ''),
      sender_name: String(r.sender_name || '').slice(0, 100), type: String(r.type || 'text').slice(0, 20),
      text: String(r.text || '').slice(0, 3000), mentions: String(r.mentions || '').slice(0, 2000),
      reply_to: String(r.reply_to || '')
    }));
  }
  if (ev === 'call') {
    let calls = data.call || data.calls || [];
    if (!Array.isArray(calls)) calls = [calls];
    return calls.filter(c => c && c.from).map(c => ({
      id: 'call:' + (c.id || c.from + ':' + now), received_at: now,
      t: c.date ? (Date.parse(c.date) || now) : now, event: 'call', chat: String(c.from),
      is_group: c.isGroup ? 1 : 0, from_me: 0, sender: String(c.from),
      sender_phone: c.callerPn ? digits(c.callerPn) : digits(c.from), sender_name: '',
      type: c.isVideo ? 'video call' : 'call',
      text: (c.isVideo ? 'Video call ' : 'Call ') + (CALL_STATUS[c.status] || 'received'), mentions: '', reply_to: ''
    }));
  }
  let list = data.messages;
  if (!list) return [];
  if (!Array.isArray(list)) list = [list];
  const out = [];
  for (const m of list) {
    if (!m || !m.key || !m.key.id) continue;
    const key = m.key, chat = String(key.remoteJid || '');
    if (!chat || /@(broadcast|newsletter)$/.test(chat)) continue;   // status, channels, broadcast lists
    const kind = contentKind(unwrap(m.message || {}));
    if (kind.skip) continue;
    const isGroup = /@g\.us$/.test(chat), fromMe = !!key.fromMe;
    const node = kind.node || {}, ctx = node.contextInfo || {};
    const content = unwrap(m.message || {});
    const text = m.messageBody || content.conversation || node.text || node.caption || node.fileName || node.title || '';
    out.push({
      id: String(key.id), received_at: now, t: msgTime(m.messageTimestamp, fallback), event: ev, chat,
      is_group: isGroup ? 1 : 0, from_me: fromMe ? 1 : 0,
      sender: isGroup ? (key.participant || key.participantLid || key.participantPn || '')
                      : (fromMe ? '' : (key.senderLid || key.senderPn || chat)),
      sender_phone: isGroup ? (key.cleanedParticipantPn || digits(key.participantPn))
                            : (fromMe ? '' : (key.cleanedSenderPn || digits(key.senderPn) || digits(chat))),
      sender_name: m.pushName || m.verifiedBizName || '',
      type: kind.type, text: String(text).slice(0, 3000),
      mentions: (ctx.mentionedJid || []).join(','), reply_to: ctx.participant || ''
    });
  }
  return out;
}

// Tagged: an @mention of the office number (by phone or by LID), or a reply quoting one of its
// messages. In a 1:1 chat every incoming message counts.
export function isTag(r, me) {
  if (r.from_me) return false;
  if (!r.is_group) return true;
  if (r.reply_to && me.ids.indexOf(bare(r.reply_to)) !== -1) return true;
  return mentionsMe(r, me);
}
// An @mention of the office number, by phone or by LID.
function mentionsMe(r, { ids, nums }) {
  if (String(r.mentions || '').split(',').some(j => j && ids.indexOf(bare(j.trim())) !== -1)) return true;
  return nums.some(n => n && String(r.text || '').indexOf('@' + n) !== -1);
}

const MSG_COLS = ['id', 'received_at', 't', 'event', 'chat', 'is_group', 'from_me', 'sender', 'sender_phone',
  'sender_name', 'type', 'text', 'mentions', 'reply_to', 'tag'];

// A batch of any size is stored in a handful of queries: the rows travel as ONE JSON parameter and
// SQLite's json_each unpacks them. Workers Free allows 50 D1 queries per request and 100 bound
// parameters per query, so a statement per message would cap a WhatsApp Web backfill at a few
// dozen messages.
export async function ingest(env, rows, waitUntil) {
  let me = { ids: [], nums: [] };
  try { me = meIdsOf(await getMe(env)); } catch (e) { /* storing the message matters more than tagging it */ }
  for (const r of rows) r.tag = isTag(r, me) ? 1 : 0;
  // A LID sender is not a phone number; the contact list knows which phone it belongs to.
  const lids = [...new Set(rows.filter(r => !r.from_me && !r.sender_phone && /@lid$/.test(r.sender || '')).map(r => bare(r.sender)))];
  if (lids.length) {
    const pns = {};
    (await env.DB.prepare('SELECT jid, pn FROM contacts WHERE pn IS NOT NULL AND jid IN (SELECT value FROM json_each(?))')
      .bind(JSON.stringify(lids)).all()).results.forEach(c => { pns[c.jid] = c.pn; });
    rows.forEach(r => { if (!r.sender_phone && pns[bare(r.sender)]) r.sender_phone = pns[bare(r.sender)]; });
  }
  const data = JSON.stringify(rows.map(r => { const o = {}; MSG_COLS.forEach(c => { o[c] = r[c] === undefined ? null : r[c]; }); return o; }));

  // One row per chat seen in this batch (the "Message yourself" chat is notes, not a conversation).
  const chats = {};
  for (const r of rows) {
    if (me.ids.indexOf(bare(r.chat)) !== -1) continue;
    const c = chats[r.chat] || (chats[r.chat] = { jid: r.chat, name: '', kind: r.is_group ? 'group' : 'personal' });
    if (r.is_group && r.chat_name) c.name = r.chat_name;
    if (!r.is_group && !c.name) c.name = r.chat_name || (!r.from_me ? r.sender_name : '') || '';
  }

  const flags = [];
  const knownNames = {};
  (await env.DB.prepare('SELECT jid, name FROM chats WHERE jid IN (SELECT value FROM json_each(?))')
    .bind(JSON.stringify([...new Set(rows.map(r => r.chat))])).all()).results.forEach(c => { knownNames[c.jid] = c.name || ''; });
  for (const r of rows) {
    const why = flagReasons(Object.assign({}, r, { chat_name: r.chat_name || knownNames[r.chat] || '' }));
    if (why.length) flags.push({ msg_id: r.id, chat: r.chat, t: r.t, reasons: why.join(' ') });
  }

  await env.DB.batch([
    env.DB.prepare(
      "INSERT OR IGNORE INTO flags (msg_id, chat, t, reasons) SELECT json_extract(value, '$.msg_id'), " +
      "json_extract(value, '$.chat'), json_extract(value, '$.t'), json_extract(value, '$.reasons') FROM json_each(?)"
    ).bind(JSON.stringify(flags)),
    env.DB.prepare('INSERT OR IGNORE INTO messages (' + MSG_COLS.join(', ') + ') SELECT ' +
      MSG_COLS.map(c => "json_extract(value, '$." + c + "')").join(', ') + ' FROM json_each(?)').bind(data),
    // Senders the payload left nameless get their name from the contact list.
    env.DB.prepare(
      "UPDATE messages SET sender_name = (SELECT name FROM contacts WHERE contacts.jid = messages.sender " +
      "OR contacts.jid = messages.sender_phone || '@s.whatsapp.net' LIMIT 1) " +
      "WHERE id IN (SELECT json_extract(value, '$.id') FROM json_each(?)) AND from_me = 0 AND IFNULL(sender_name, '') = ''"
    ).bind(data),
    env.DB.prepare(
      "INSERT INTO chats (jid, name, kind) SELECT json_extract(value, '$.jid'), COALESCE(NULLIF(json_extract(value, '$.name'), ''), " +
      "(SELECT name FROM contacts WHERE contacts.jid = json_extract(value, '$.jid'))), " +
      "json_extract(value, '$.kind') FROM json_each(?) WHERE true ON CONFLICT(jid) DO UPDATE SET " +
      "name = CASE WHEN excluded.kind = 'group' THEN COALESCE(excluded.name, chats.name) ELSE COALESCE(chats.name, excluded.name) END"
    ).bind(JSON.stringify(Object.values(chats)))
  ]);

  await queueForwards(env, rows, me, knownNames);
  await queueGreetings(env, rows);

  // "#kaam …" from the office number → a task, once per message.
  for (const r of rows) {
    if (!r.from_me || !KAAM_RE.test(r.text || '')) continue;
    const self = me.ids.indexOf(bare(r.chat)) !== -1;
    const p = parseKaam(r.text, r.t);
    let party = p.party;
    if (!self && !party) {
      const c = await env.DB.prepare('SELECT name FROM chats WHERE jid = ?').bind(r.chat).first();
      party = c && c.name ? (r.is_group ? shortParty(c.name) : c.name) : '';
    }
    await insertTask(env, {
      created: r.t, source: 'WhatsApp #kaam', type: p.type, party, kaam: p.kaam, due: p.due, team: p.team,
      chat: self ? '' : r.chat, kaamMsgId: r.id, message: r.text
    });
  }

  // A group with no name yet: ask WaSender in the background, off the request's clock.
  const unnamed = Object.values(chats).filter(c => c.kind === 'group' && !c.name).map(c => c.jid).slice(0, 10);
  if (unnamed.length && waitUntil && env.WASENDER_API_KEY) {
    waitUntil((async () => {
      for (const jid of unnamed) {
        const c = await env.DB.prepare('SELECT name FROM chats WHERE jid = ?').bind(jid).first();
        if (c && c.name) continue;
        try {
          const meta = await wa(env, 'GET', '/groups/' + encodeURIComponent(jid) + '/metadata');
          const name = meta && (meta.subject || meta.name);
          if (name) await env.DB.prepare('UPDATE chats SET name = ? WHERE jid = ?').bind(name, jid).run();
        } catch (e) { /* the 6-hourly name sync will catch it */ }
      }
    })());
  }
}

export function parseKaam(text, atMs) {
  let body = String(text).replace(KAAM_RE, '').replace(/^[\s:\-–]+/, '').trim();
  let party = '';
  const cut = body.search(/:| - | – /);
  // A party name is short and has no digits — "payment 10:30 tak" is a time, not a supplier.
  if (cut > 0 && cut <= 40 && !/\d/.test(body.slice(0, cut))) {
    party = body.slice(0, cut).trim();
    body = body.slice(cut).replace(/^[\s:\-–]+/, '').trim() || body;
  }
  const low = ' ' + body.toLowerCase() + ' ';
  const base = dayStart(atMs || Date.now());
  let due = base;
  if (/\b(parso|parson|day after)\b/.test(low)) due = base + 2 * DAY;
  else if (/\b(kal|kl|tomorrow|tmrw)\b/.test(low)) due = base + DAY;
  const dm = low.match(/\b(\d{1,2})[\/\-.](\d{1,2})(?:[\/\-.](\d{2,4}))?\b/);
  if (dm && +dm[1] >= 1 && +dm[1] <= 31 && +dm[2] >= 1 && +dm[2] <= 12) {
    const pad = n => ('0' + n).slice(-2);
    let y = dm[3] ? Number(dm[3].length === 2 ? '20' + dm[3] : dm[3]) : Number(dayKey(base).slice(0, 4));
    let at = parseDay(y + '-' + pad(dm[2]) + '-' + pad(dm[1]));
    // "5/1" written in December means next January, not eleven months ago.
    if (!dm[3] && at < base - 60 * DAY) at = parseDay((y + 1) + '-' + pad(dm[2]) + '-' + pad(dm[1]));
    if (!isNaN(at)) due = at;
  }
  const type = /\b(payment|pay|paisa|paise|neft|rtgs|cheque|bill|advance|outstanding)\b/.test(low) ? 'Payment'
    : /\b(material|maal|dispatch|delivery|gaadi|vehicle|stock|sample)\b/.test(low) ? 'Material'
    : /\b(reply|jawab|call back|callback|batana)\b/.test(low) ? 'Reply' : 'Follow-up';
  const team = /\baccounts?\b/.test(low) ? 'Accounts' : /\bstore\b/.test(low) ? 'Store'
    : type === 'Payment' ? 'Accounts' : 'Self';
  return { kaam: body || String(text), party, due: dayKey(due), type, team };
}

// ===================================================================
// Inbox
// ===================================================================
// WhatsApp writes a mention as raw digits — a phone number or a LID. Show a name instead.
function niceMentions(text, names, nums) {
  return String(text || '').replace(/@(\d{6,})/g, (all, d) => {
    if (nums.indexOf(d) !== -1) return '@Aap';
    const nm = names[d + '@lid'] || names[d + '@s.whatsapp.net'];
    return nm ? '@' + nm : all;
  });
}

// Raw digits in @mentions that need a contact lookup.
async function mentionNames(env, rows, nums) {
  const wanted = new Set();
  for (const m of rows) {
    (String(m.text || '').match(/@(\d{6,})/g) || []).forEach(x => {
      const d = x.slice(1);
      if (nums.indexOf(d) === -1) { wanted.add(d + '@lid'); wanted.add(d + '@s.whatsapp.net'); }
    });
  }
  const names = {}, list = [...wanted].slice(0, 400);
  for (let i = 0; i < list.length; i += 90) {
    const part = list.slice(i, i + 90);
    const r = await env.DB.prepare('SELECT jid, name FROM contacts WHERE jid IN (' + part.map(() => '?').join(',') + ')').bind(...part).all();
    r.results.forEach(x => { names[x.jid] = x.name; });
  }
  return names;
}

// One message as the browser sees it. `st` carries the chat's seen / tag / reply marks.
function msgOut(m, st, names, nums, isGroup) {
  const meMsg = !!m.from_me;
  const text = niceMentions(m.text, names, nums);
  return {
    id: m.id, t: m.t, me: meMsg, type: m.type || '', call: m.type === 'call' || m.type === 'video call',
    who: meMsg ? 'Aap' : (m.sender_name || (m.sender_phone ? '+' + m.sender_phone : prettyJid(bare(m.sender)))),
    text: text.length > TEXT_MAX ? text.slice(0, TEXT_MAX) + '…' : text,
    tag: !!m.tag && isGroup,
    unseen: !meMsg && m.t > st.seen,
    pending: !!m.tag && m.t > st.lastOut && m.t > st.tags
  };
}

function windowStart(days) {
  days = Math.max(1, Math.min(MAX_DAYS, Number(days) || 2));
  return { days, since: dayStart(Date.now()) - (days - 1) * DAY };
}
async function selfFilter(env) {
  const me = await getMe(env).catch(() => ({ pn: '', lid: '', name: '' }));
  const { ids, nums } = meIdsOf(me);
  const list = ids.length ? ids : ['-'];
  return { me, nums, list, sql: 'chat NOT IN (' + list.map(() => '?').join(',') + ')' };
}

// The Inbox list: per-chat counts plus ONE preview line each. A chat's messages are fetched only
// when it is opened (getChat) — on a busy day the full set would be megabytes on a phone.
// Messages stored before the Zaroori list existed (or before a rule changed) get checked once.
// FLAGS_VERSION goes up whenever flagReasons changes, so old messages are re-checked against it.
const FLAGS_VERSION = '7';
async function backfillFlags(env) {
  if ((await getSetting(env, 'flags_version')) === FLAGS_VERSION) return;
  let me = { ids: [], nums: [] };
  try { me = meIdsOf(await getMe(env)); } catch (e) { /* tags already stored on each row */ }
  // Owners are recognised by phone; give LID senders theirs from the contact list (fetched now if
  // this is the first time the list carries phones).
  const havePn = await env.DB.prepare('SELECT 1 AS x FROM contacts WHERE pn IS NOT NULL LIMIT 1').first();
  if (!havePn && env.WASENDER_API_KEY) { try { await syncNames(env, true); } catch (e) { /* owners by phone only */ } }
  await env.DB.prepare(
    "UPDATE messages SET sender_phone = (SELECT pn FROM contacts WHERE contacts.jid = messages.sender) " +
    "WHERE IFNULL(sender_phone, '') = '' AND sender LIKE '%@lid' AND EXISTS (SELECT 1 FROM contacts WHERE contacts.jid = messages.sender AND pn IS NOT NULL)"
  ).run();
  const rows = (await env.DB.prepare(
    'SELECT m.id, m.chat, m.t, m.is_group, m.from_me, m.tag, m.text, m.sender_phone, c.name AS chat_name FROM messages m ' +
    'LEFT JOIN chats c ON c.jid = m.chat WHERE m.from_me = 0 AND m.received_at >= ?'
  ).bind(Date.now() - KEEP_DAYS * DAY).all()).results;
  const flags = [], drop = [];
  for (const r of rows) {
    if (me.ids.indexOf(bare(r.chat)) !== -1) continue;
    const why = flagReasons(r);
    if (why.length) flags.push({ msg_id: r.id, chat: r.chat, t: r.t, reasons: why.join(' ') });
    else drop.push(r.id);
  }
  // A rule that now says "not this one" takes it off the list (unless it was already ticked).
  for (let i = 0; i < drop.length; i += 2000) {
    await env.DB.prepare('DELETE FROM flags WHERE done_at IS NULL AND msg_id IN (SELECT value FROM json_each(?))')
      .bind(JSON.stringify(drop.slice(i, i + 2000))).run();
  }
  for (let i = 0; i < flags.length; i += 2000) {
    await env.DB.prepare(
      "INSERT INTO flags (msg_id, chat, t, reasons) SELECT json_extract(value, '$.msg_id'), " +
      "json_extract(value, '$.chat'), json_extract(value, '$.t'), json_extract(value, '$.reasons') FROM json_each(?) " +
      'WHERE true ON CONFLICT(msg_id) DO UPDATE SET reasons = excluded.reasons'
    ).bind(JSON.stringify(flags.slice(i, i + 2000))).run();
  }
  await setSetting(env, 'flags_version', FLAGS_VERSION);
}

async function getInbox(env, daysArg) {
  await backfillFlags(env);
  const { days, since } = windowStart(daysArg);
  const now = Date.now(), today = dayStart(now);
  const sf = await selfFilter(env);

  // Per-chat counts in one pass. "Replied" = the office number wrote in the chat later — replying
  // means you opened it and saw what was above, so that also counts as seen.
  const agg = await env.DB.prepare(
    'WITH w AS (SELECT * FROM messages WHERE t >= ? AND ' + sf.sql + '), ' +
    'lo AS (SELECT chat, MAX(t) AS last_out FROM w WHERE from_me = 1 GROUP BY chat) ' +
    'SELECT w.chat, COUNT(*) AS total, MAX(w.t) AS last_t, IFNULL(lo.last_out, 0) AS last_out, ' +
    'MAX(CASE WHEN w.from_me = 0 THEN w.t ELSE 0 END) AS last_in, ' +
    'SUM(CASE WHEN w.from_me = 0 AND w.t >= ? THEN 1 ELSE 0 END) AS today_in, ' +
    'SUM(CASE WHEN w.from_me = 0 AND w.t > MAX(IFNULL(c.seen_upto, 0), IFNULL(lo.last_out, 0)) THEN 1 ELSE 0 END) AS unseen, ' +
    'SUM(CASE WHEN w.tag = 1 AND w.t > IFNULL(lo.last_out, 0) AND w.t > IFNULL(c.tags_upto, 0) THEN 1 ELSE 0 END) AS pending, ' +
    "SUM(CASE WHEN w.type IN ('call', 'video call') THEN 1 ELSE 0 END) AS calls, " +
    'c.name, c.category, c.muted, c.seen_upto, c.tags_upto ' +
    'FROM w LEFT JOIN chats c ON c.jid = w.chat LEFT JOIN lo ON lo.chat = w.chat GROUP BY w.chat'
  ).bind(since, ...sf.list, today).all();

  const cols = 'id, t, chat, from_me, sender, sender_phone, sender_name, type, text, tag';
  const previews = await env.DB.prepare(
    'SELECT ' + cols + ' FROM (SELECT m.*, ROW_NUMBER() OVER (PARTITION BY chat ORDER BY t DESC) AS rn FROM messages m ' +
    'WHERE t >= ? AND ' + sf.sql + ') WHERE rn = 1').bind(since, ...sf.list).all();
  // Tags and calls are few; fetch them whole so the pinned list and the call log are exact.
  const tagged = await env.DB.prepare(
    'SELECT ' + cols + " FROM messages WHERE t >= ? AND (tag = 1 OR (type IN ('call', 'video call') AND t >= ?)) AND " + sf.sql + ' ORDER BY t'
  ).bind(since, today, ...sf.list).all();

  const names = await mentionNames(env, previews.results.concat(tagged.results), sf.nums);
  const byChat = {}, st = {};
  const chats = agg.results.map(a => {
    const isGroup = /@g\.us$/.test(a.chat);
    const name = a.name || (isGroup ? 'Group …' + a.chat.split('@')[0].slice(-6) : prettyJid(a.chat));
    st[a.chat] = { seen: Math.max(a.seen_upto || 0, a.last_out || 0), lastOut: a.last_out || 0, tags: a.tags_upto || 0, isGroup };
    return (byChat[a.chat] = {
      jid: a.chat, name, kind: isGroup ? 'group' : 'personal', cat: a.category || autoCategory(name, isGroup),
      muted: !!a.muted, unseen: a.unseen || 0, pending: a.pending || 0, calls: a.calls || 0, todayIn: a.today_in || 0,
      total: a.total, lastT: a.last_t, lastIn: a.last_in || 0, lastOut: a.last_out || 0, preview: null, lastPending: null
    });
  });
  for (const m of previews.results) {
    const c = byChat[m.chat];
    if (c) c.preview = msgOut(m, st[m.chat], names, sf.nums, st[m.chat].isGroup);
  }
  const callsToday = [];
  for (const m of tagged.results) {
    const c = byChat[m.chat];
    if (!c) continue;
    const o = msgOut(m, st[m.chat], names, sf.nums, st[m.chat].isGroup);
    if (o.pending) c.lastPending = { id: o.id, t: o.t, who: o.who, text: o.text.slice(0, 300), call: o.call };
    if (o.call && o.t >= today) callsToday.push({ jid: m.chat, id: o.id, t: o.t });
  }
  chats.sort((a, b) => b.lastT - a.lastT);

  const groups = (await env.DB.prepare("SELECT jid, name, category FROM chats WHERE kind = 'group' AND name IS NOT NULL").all())
    .results.map(g => ({ jid: g.jid, name: g.name, cat: g.category || autoCategory(g.name, true) }));
  groups.sort((a, b) => (a.cat === 'Internal' ? 0 : 1) - (b.cat === 'Internal' ? 0 : 1) || a.name.localeCompare(b.name));

  const last = await env.DB.prepare('SELECT MAX(received_at) AS r FROM messages').first();
  return {
    now, since, days, me: { name: sf.me.name }, lastArrival: (last && last.r) || 0, captured: 0,
    chats, callsToday, flags: await flagsOut(env, sf.nums, today), tasks: await tasksOut(env), groups,
    outbox: await outboxOut(env), webLive: await webLive(env),
    teamGroups: JSON.parse((await getSetting(env, 'team_groups')) || '{}'),
    keywords: KEYWORDS, types: TASK_TYPES, teams: TEAMS, owners: OWNERS.map(o => o.name)
  };
}

// Every open Zaroori item, whatever its age (up to the 30 days messages are kept), plus what was
// ticked off today so a mistaken tick can be undone.
async function flagsOut(env, nums, today) {
  const r = await env.DB.prepare(
    'SELECT f.msg_id, f.chat, f.t, f.reasons, f.done_at, m.from_me, m.sender, m.sender_phone, m.sender_name, m.type, m.text, ' +
    'c.name AS chat_name FROM flags f JOIN messages m ON m.id = f.msg_id LEFT JOIN chats c ON c.jid = f.chat ' +
    'WHERE f.done_at IS NULL OR f.done_at >= ? ORDER BY f.t DESC LIMIT 3000').bind(today).all();
  const names = await mentionNames(env, r.results, nums);
  return r.results.map(f => {
    const isGroup = /@g\.us$/.test(f.chat);
    const text = niceMentions(f.text, names, nums);
    return {
      id: f.msg_id, jid: f.chat, chat: f.chat_name || (isGroup ? 'Group …' + f.chat.split('@')[0].slice(-6) : prettyJid(f.chat)),
      group: isGroup, t: f.t, reasons: String(f.reasons).split(' ').filter(Boolean), done: f.done_at || 0,
      who: f.sender_name || (f.sender_phone ? '+' + f.sender_phone : prettyJid(bare(f.sender))),
      owner: ownerOf(f.sender_phone),
      type: f.type || '', text: text.length > TEXT_MAX ? text.slice(0, TEXT_MAX) + '…' : text
    };
  });
}

async function markFlags(env, ids, done) {
  const list = (Array.isArray(ids) ? ids : [ids]).map(String).filter(Boolean);
  if (!list.length) return true;
  await env.DB.prepare('UPDATE flags SET done_at = ? WHERE msg_id IN (SELECT value FROM json_each(?))')
    .bind(done ? Date.now() : null, JSON.stringify(list)).run();
  return true;
}

// The messages of one chat, newest MSGS_PER_CHAT within the window, oldest first.
async function getChat(env, jid, daysArg) {
  const { since } = windowStart(daysArg);
  const sf = await selfFilter(env);
  jid = String(jid);
  const c = await env.DB.prepare('SELECT seen_upto, tags_upto FROM chats WHERE jid = ?').bind(jid).first() || {};
  const lo = await env.DB.prepare('SELECT MAX(t) AS t, COUNT(*) AS n FROM messages WHERE chat = ? AND t >= ? AND from_me = 1').bind(jid, since).first();
  const all = await env.DB.prepare('SELECT COUNT(*) AS n FROM messages WHERE chat = ? AND t >= ?').bind(jid, since).first();
  const rows = (await env.DB.prepare(
    'SELECT id, t, chat, from_me, sender, sender_phone, sender_name, type, text, tag FROM messages ' +
    'WHERE chat = ? AND t >= ? ORDER BY t DESC LIMIT ?').bind(jid, since, MSGS_PER_CHAT).all()).results.reverse();
  const lastOut = (lo && lo.t) || 0;
  const s = { seen: Math.max(c.seen_upto || 0, lastOut), lastOut, tags: c.tags_upto || 0 };
  const names = await mentionNames(env, rows, sf.nums);
  const isGroup = /@g\.us$/.test(jid);
  return { jid, more: Math.max(0, ((all && all.n) || 0) - rows.length), msgs: rows.map(m => msgOut(m, s, names, sf.nums, isGroup)) };
}

// One message in full, with the conversation around it — the detail panel next to the cards.
async function getContext(env, msgId) {
  const sf = await selfFilter(env);
  const m = await env.DB.prepare('SELECT * FROM messages WHERE id = ?').bind(String(msgId)).first();
  if (!m) throw new Error('Message not found (it may be older than 30 days).');
  const cols = 'id, t, chat, from_me, sender, sender_phone, sender_name, type, text, tag';
  const before = (await env.DB.prepare('SELECT ' + cols + ' FROM messages WHERE chat = ? AND t < ? ORDER BY t DESC LIMIT 12')
    .bind(m.chat, m.t).all()).results.reverse();
  const after = (await env.DB.prepare('SELECT ' + cols + ' FROM messages WHERE chat = ? AND t > ? ORDER BY t LIMIT 8')
    .bind(m.chat, m.t).all()).results;
  const rows = before.concat([m], after);
  const names = await mentionNames(env, rows, sf.nums);
  const st = { seen: Infinity, lastOut: 0, tags: 0 };
  const isGroup = /@g\.us$/.test(m.chat);
  const full = r => Object.assign(msgOut(Object.assign({}, r, { tag: 0 }), st, names, sf.nums, isGroup),
    { text: niceMentions(r.text, names, sf.nums), owner: r.from_me ? '' : ownerOf(r.sender_phone), me: !!r.from_me });
  const chat = await env.DB.prepare('SELECT name FROM chats WHERE jid = ?').bind(m.chat).first();
  return { id: m.id, jid: m.chat, chat: (chat && chat.name) || prettyJid(m.chat), group: isGroup, msg: full(m),
           around: rows.map(r => Object.assign(full(r), { focus: r.id === m.id })) };
}

// Chats in the window with a message containing q — for the search box.
async function searchChats(env, q, daysArg) {
  q = String(q || '').trim();
  if (q.length < 2) return [];
  const { since } = windowStart(daysArg);
  const like = '%' + q.replace(/[\\%_]/g, c => '\\' + c) + '%';
  const r = await env.DB.prepare(
    "SELECT DISTINCT chat FROM messages WHERE t >= ? AND (text LIKE ? ESCAPE '\\' OR sender_name LIKE ? ESCAPE '\\') LIMIT 300"
  ).bind(since, like, like).all();
  return r.results.map(x => x.chat);
}

// items: [{jid, t}] — each chat seen up to t.
async function markSeen(env, items) {
  const list = (items || []).filter(it => it && it.jid).map(it => ({
    jid: String(it.jid), kind: /@g\.us$/.test(it.jid) ? 'group' : 'personal', t: Number(it.t) || Date.now() }));
  if (!list.length) return true;
  await env.DB.prepare(
    "INSERT INTO chats (jid, kind, seen_upto) SELECT json_extract(value, '$.jid'), json_extract(value, '$.kind'), " +
    "json_extract(value, '$.t') FROM json_each(?) WHERE true ON CONFLICT(jid) DO UPDATE SET seen_upto = MAX(chats.seen_upto, excluded.seen_upto)"
  ).bind(JSON.stringify(list)).run();
  return true;
}
async function clearTags(env, jid, t) {
  const at = Number(t) || Date.now();
  await env.DB.prepare(
    "INSERT INTO chats (jid, kind, seen_upto, tags_upto) VALUES (?, ?, ?, ?) ON CONFLICT(jid) DO UPDATE SET " +
    'seen_upto = MAX(chats.seen_upto, excluded.seen_upto), tags_upto = MAX(chats.tags_upto, excluded.tags_upto)'
  ).bind(String(jid), /@g\.us$/.test(jid) ? 'group' : 'personal', at, at).run();
  return true;
}
async function setMuted(env, jid, muted) {
  await env.DB.prepare("INSERT INTO chats (jid, kind, muted) VALUES (?, ?, ?) ON CONFLICT(jid) DO UPDATE SET muted = excluded.muted")
    .bind(String(jid), /@g\.us$/.test(jid) ? 'group' : 'personal', muted ? 1 : 0).run();
  return true;
}
async function setCategory(env, jid, category) {
  const cat = String(category || '').trim().slice(0, 30) || null;
  await env.DB.prepare("INSERT INTO chats (jid, kind, category) VALUES (?, ?, ?) ON CONFLICT(jid) DO UPDATE SET category = excluded.category")
    .bind(String(jid), /@g\.us$/.test(jid) ? 'group' : 'personal', cat).run();
  return true;
}

// ===================================================================
// Tasks
// ===================================================================
function taskOut(r) {
  return {
    id: r.id, created: r.created, source: r.source || '', type: r.type || '', party: r.party || '',
    kaam: r.kaam || '', due: r.due || '', team: r.team || '', status: r.status || 'Open', doneAt: r.done_at || 0,
    chat: r.chat || '', msgId: r.msg_id || r.src_msg || '', message: r.message || '', notified: r.notified || '', note: r.note || ''
  };
}
async function tasksOut(env) {
  const r = await env.DB.prepare(
    "SELECT * FROM tasks WHERE status = 'Open' OR (status = 'Done' AND done_at >= ?) ORDER BY due, created"
  ).bind(Date.now() - DONE_SHOWN_DAYS * DAY).all();
  return r.results.map(taskOut);
}
function newId() {
  return 'K' + dayKey(Date.now()).slice(2).replace(/-/g, '') + '-' + randomHex(3).toUpperCase();
}
const DUE_RE = /^\d{4}-\d{2}-\d{2}$/;

async function insertTask(env, t) {
  await env.DB.prepare(
    'INSERT OR IGNORE INTO tasks (id, created, source, type, party, kaam, due, team, status, chat, msg_id, src_msg, message, note) ' +
    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'Open', ?, ?, ?, ?, ?)"
  ).bind(newId(), t.created || Date.now(), t.source || 'Dashboard',
         TASK_TYPES.indexOf(t.type) !== -1 ? t.type : 'Other', String(t.party || '').trim().slice(0, 200),
         String(t.kaam).trim().slice(0, 2000), t.due || dayKey(Date.now()),
         TEAMS.indexOf(t.team) !== -1 ? t.team : 'Self', t.chat || null,
         t.kaamMsgId || null, t.msgId || null,
         String(t.message || '').slice(0, 2000), String(t.note || '').slice(0, 1000)).run();
}

async function addTask(env, t) {
  t = t || {};
  if (!String(t.kaam || '').trim()) throw new Error('Please describe the work.');
  if (t.due && !DUE_RE.test(String(t.due))) throw new Error('The due date is not valid.');
  await insertTask(env, Object.assign({}, t, { source: t.msgId ? 'Message' : 'Dashboard' }));
  return tasksOut(env);
}

async function updateTask(env, id, patch) {
  patch = patch || {};
  const cur = await env.DB.prepare('SELECT * FROM tasks WHERE id = ?').bind(String(id)).first();
  if (!cur) throw new Error('Item not found — please refresh the page.');
  const sets = [], vals = [];
  if (patch.status !== undefined) {
    const st = ['Open', 'Done', 'Cancelled'].indexOf(patch.status) !== -1 ? patch.status : 'Open';
    sets.push('status = ?', 'done_at = ?'); vals.push(st, st === 'Done' ? Date.now() : null);
  }
  if (patch.due !== undefined) {
    if (patch.due && !DUE_RE.test(String(patch.due))) throw new Error('The due date is not valid.');
    sets.push('due = ?'); vals.push(patch.due || null);
  }
  if (patch.kaam !== undefined) {
    if (!String(patch.kaam).trim()) throw new Error('The description cannot be empty.');
    sets.push('kaam = ?'); vals.push(String(patch.kaam).trim().slice(0, 2000));
  }
  if (patch.party !== undefined) { sets.push('party = ?'); vals.push(String(patch.party).trim().slice(0, 200)); }
  if (patch.type !== undefined && TASK_TYPES.indexOf(patch.type) !== -1) { sets.push('type = ?'); vals.push(patch.type); }
  if (patch.team !== undefined && TEAMS.indexOf(patch.team) !== -1) { sets.push('team = ?'); vals.push(patch.team); }
  if (patch.note !== undefined) { sets.push('note = ?'); vals.push(String(patch.note).slice(0, 1000)); }
  if (sets.length) await env.DB.prepare('UPDATE tasks SET ' + sets.join(', ') + ' WHERE id = ?').bind(...vals, String(id)).run();
  return tasksOut(env);
}

// Sends a task to a team's group from the office number. Only groups the inbox knows are accepted
// — this is not a general "send anywhere".
async function sendToTeam(env, id, groupJid, text, team) {
  groupJid = String(groupJid || ''); text = String(text || '').trim();
  if (!/@g\.us$/.test(groupJid)) throw new Error('Please choose a group.');
  if (!text) throw new Error('The message is empty.');
  const g = await env.DB.prepare('SELECT name FROM chats WHERE jid = ?').bind(groupJid).first();
  if (!g) throw new Error('This group is not in the list — use "Refresh group names" in Setup.');
  const task = await env.DB.prepare('SELECT id FROM tasks WHERE id = ?').bind(String(id)).first();
  if (!task) throw new Error('Item not found — please refresh the page.');
  await wa(env, 'POST', '/send-message', { to: groupJid, text });
  const stamp = new Date(Date.now() + IST).toISOString().replace(/^\d{4}-(\d\d)-(\d\d)T(\d\d:\d\d).*/, '$2-$1 $3') + ' → ' + (g.name || 'group');
  await env.DB.prepare('UPDATE tasks SET notified = ? WHERE id = ?').bind(stamp, String(id)).run();
  if (TEAMS.indexOf(team) !== -1 && team !== 'Self') {
    const map = JSON.parse((await getSetting(env, 'team_groups')) || '{}');
    map[team] = groupJid;
    await setSetting(env, 'team_groups', JSON.stringify(map));
  }
  return tasksOut(env);
}

// ===================================================================
// Replies from the dashboard
// ===================================================================
const WEB_LIVE_MS = 90000;     // WhatsApp Web counts as open if it asked for replies this recently

async function webLive(env) {
  return Date.now() - (Number(await getSetting(env, 'web_seen')) || 0) < WEB_LIVE_MS;
}

async function queueReply(env, o) {
  o = o || {};
  const chat = String(o.chat || ''), text = String(o.text || '').trim();
  if (!text) throw new Error('The reply is empty.');
  if (text.length > 4000) throw new Error('The reply is too long.');
  const known = await env.DB.prepare('SELECT 1 AS x FROM chats WHERE jid = ?').bind(chat).first();
  if (!known) throw new Error('This chat is not in the list — please refresh the page.');
  const id = 'R' + Date.now().toString(36) + randomHex(3);
  await env.DB.prepare('INSERT INTO outbox (id, created, chat, quote, text, flag_id, mark_done) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(id, Date.now(), chat, o.quote ? String(o.quote) : null, text, o.flagId ? String(o.flagId) : null, o.markDone ? 1 : 0).run();
  const live = await webLive(env);
  // WhatsApp Web closed (computer off, or replying from the phone): send it straight through WaSender.
  // It cannot quote; a chat known only by its LID stays queued for WhatsApp Web.
  let sent = false;
  if (!live && env.WASENDER_API_KEY && !/@lid$/.test(chat)) {
    try { sent = await sendReplyNow(env, id); } catch (e) { sent = false; }
  }
  return { id, webLive: live, sent };
}

// The fallback: straight through WaSender, no quote (WaSender can only quote what it sent itself).
async function sendReplyNow(env, id) {
  const o = await env.DB.prepare('SELECT * FROM outbox WHERE id = ?').bind(String(id)).first();
  if (!o) throw new Error('Reply not found.');
  if (o.status === 'sent') return true;
  if (o.status === 'sending' && Date.now() - (o.claimed_at || 0) < 120000) throw new Error('WhatsApp Web is sending it right now — please wait a moment.');
  let to = o.chat;
  if (/@s\.whatsapp\.net$/.test(to)) to = '+' + to.split('@')[0];
  else if (/@lid$/.test(to)) throw new Error('The phone number for this chat is unknown — please send it from WhatsApp Web.');
  await wa(env, 'POST', '/send-message', { to, text: o.text });
  await finishReply(env, o, true, 'wasender', '');
  return true;
}

async function finishReply(env, o, ok, via, error) {
  await env.DB.prepare('UPDATE outbox SET status = ?, via = ?, sent_at = ?, error = ? WHERE id = ?')
    .bind(ok ? 'sent' : 'failed', via || null, ok ? Date.now() : null, ok ? null : String(error || 'fail').slice(0, 300), o.id).run();
  if (ok && o.mark_done && o.flag_id) await markFlags(env, [o.flag_id], true);
}

// WhatsApp Web's side: hand out what is waiting (claimed so two tabs cannot both send it), and
// take back the result. Also its heartbeat, so the dashboard can say whether the tab is open.
async function outboxClaim(env, adds) {
  const now = Date.now();
  if (now - (Number(await getSetting(env, 'web_seen')) || 0) > 60000) await setSetting(env, 'web_seen', now);
  await env.DB.prepare("UPDATE outbox SET status = 'failed', error = 'WhatsApp Web did not respond' WHERE status = 'sending' AND claimed_at < ?")
    .bind(now - 120000).run();
  const r = await env.DB.prepare(
    "UPDATE outbox SET status = 'sending', claimed_at = ? WHERE id IN (SELECT id FROM outbox WHERE status = 'pending' AND created > ? " +
    "AND id NOT LIKE 'A:%' ORDER BY created LIMIT 5) RETURNING id, chat, quote, text, fwd_chat, fwd_msg, mentions, copy").bind(now, now - DAY).all();
  const items = r.results || [];
  // Adding a member to a group ("A:" items): one at a time, at most one every ADD_GAP_MS, because many
  // adds in a row get the number flagged by WhatsApp. WhatsApp Web does it as if a person clicked.
  // Only a WhatsApp Web script that knows how to add members asks for them (older ones would send the note as text).
  const gap = Math.min(Math.max(Number(await getSetting(env, 'add_gap_ms')) || ADD_GAP_MS, 15000), 600000);
  if (adds && now - (Number(await getSetting(env, 'add_last')) || 0) >= gap) {
    const a = await env.DB.prepare(
      "UPDATE outbox SET status = 'sending', claimed_at = ? WHERE id IN (SELECT id FROM outbox WHERE status = 'pending' AND created > ? " +
      "AND id LIKE 'A:%' ORDER BY created LIMIT 1) RETURNING id, chat, quote, text, fwd_chat, fwd_msg, mentions, copy").bind(now, now - DAY).all();
    if ((a.results || []).length) { await setSetting(env, 'add_last', now); items.push(a.results[0]); }
  }
  return items;
}
const ADD_GAP_MS = 2 * 60000;   // default; settings.add_gap_ms overrides it (15 s to 10 min)
async function outboxAck(env, body) {
  const o = await env.DB.prepare('SELECT * FROM outbox WHERE id = ?').bind(String((body && body.id) || '')).first();
  if (!o) return false;
  await finishReply(env, o, !!body.ok, 'web', body.error);
  return true;
}

async function outboxOut(env) {
  const r = await env.DB.prepare(
    "SELECT id, created, chat, quote, text, status, via, sent_at, error FROM outbox WHERE created > ? AND id NOT LIKE 'A:%' ORDER BY created DESC LIMIT 300"
  ).bind(Date.now() - 2 * DAY).all();
  return r.results.map(o => ({ id: o.id, created: o.created, chat: o.chat, quote: o.quote || '', text: o.text,
    status: o.status, via: o.via || '', sentAt: o.sent_at || 0, error: o.error || '' }));
}

// ===================================================================
// Automatic forwards (FORWARD_RULES)
// ===================================================================
// Queued in the outbox for WhatsApp Web, once per message: the outbox id is made from the message
// id, so a page reload sending the same message again changes nothing.
async function queueForwards(env, rows, me, knownNames) {
  const norm = s => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const fresh = Date.now() - FORWARD_FRESH_MS;
  for (const r of rows) {
    if (!r.is_group || r.from_me || !(r.t > fresh) || !mentionsMe(r, me)) continue;
    const fromName = r.chat_name || knownNames[r.chat] || '';
    const rule = FORWARD_RULES.find(f => norm(f.from) === norm(fromName));
    if (!rule) continue;
    const to = (await env.DB.prepare("SELECT jid FROM chats WHERE kind = 'group' AND LOWER(TRIM(name)) = ?")
      .bind(norm(rule.to)).all()).results;
    if (to.length !== 1) continue;   // the group is missing, or two groups share the name
    const who = r.sender_name || (r.sender_phone ? '+' + r.sender_phone : prettyJid(bare(r.sender)));
    const at = new Date(r.t + IST).toISOString().slice(11, 16);
    const tags = rule.tag.map(n => '@' + n).join(' ');
    const ask = 'Please reply in the *' + rule.from + '* group about this issue and get it resolved.';
    // The copy drops the raw "@<number>" of the office number itself; the forward shows it properly.
    const said = me.nums.reduce((s, n) => s.split('@' + n).join(''), String(r.text || '')).replace(/[ \t]{2,}/g, ' ').trim() ||
      '[' + (r.type || 'message') + ']';
    const note = tags + ' ' + who + ' tagged the office number in *' + rule.from + '* at ' + at + ' (message above). ' + ask;
    const copy = tags + ' ' + who + ' tagged the office number in *' + rule.from + '* at ' + at + ':\n\n' +
      said.split('\n').map(l => '> ' + l).join('\n') + '\n\n' + ask;
    await env.DB.prepare('INSERT OR IGNORE INTO outbox (id, created, chat, text, fwd_chat, fwd_msg, mentions, copy) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .bind('F' + r.id, Date.now(), to[0].jid, note, r.chat, r.id, rule.tag.join(','), copy).run();
  }
}

// Festival greeting replies (GREETINGS). The outbox id is made from the festival and the person, so
// each person is answered once however many wishes they send or however often history is re-sent.
export function greetingFor(r) {
  if (!r || r.is_group || r.from_me) return null;
  return GREETINGS.find(g => r.t >= g.from && r.t < g.until && g.re.test(String(r.text || ''))) || null;
}
async function queueGreetings(env, rows) {
  for (const r of rows) {
    const g = greetingFor(r);
    if (!g) continue;
    const person = r.sender_phone || bare(r.chat).split('@')[0];
    const id = 'G:' + g.key + ':' + person;
    if (await env.DB.prepare('SELECT 1 AS x FROM outbox WHERE id = ?').bind(id).first()) continue;
    // Already wished back by hand from the office number? Then nothing to send.
    const mine = (await env.DB.prepare('SELECT text FROM messages WHERE chat = ? AND from_me = 1 AND t >= ? ORDER BY t LIMIT 50')
      .bind(r.chat, r.t).all()).results;
    if (mine.some(m => g.re.test(String(m.text || '')))) continue;
    await env.DB.prepare('INSERT OR IGNORE INTO outbox (id, created, chat, quote, text) VALUES (?, ?, ?, ?, ?)')
      .bind(id, Date.now(), r.chat, r.id, g.reply).run();
  }
}

// When the computer is off: automatic messages WhatsApp Web has not taken within a few minutes go
// through WaSender instead (every 10 minutes, a few at a time) — a greeting reply to the person's
// number, an automatic forward as its plain copy (WaSender cannot forward). Replies written on the
// dashboard are left for the user, who can send them with the WaSender button.
const OUTBOX_FALLBACK_MS = 5 * 60000;
async function outboxFallback(env) {
  if (!env.WASENDER_API_KEY) return 0;
  const now = Date.now();
  const due = (await env.DB.prepare(
    "UPDATE outbox SET status = 'sending', claimed_at = ?, via = 'wasender' WHERE id IN (SELECT id FROM outbox " +
    "WHERE status IN ('pending', 'failed') AND IFNULL(via, '') <> 'wasender' AND created > ? AND created < ? " +
    "AND (id LIKE 'G:%' OR fwd_msg IS NOT NULL) ORDER BY created LIMIT 5) RETURNING *"
  ).bind(now, now - DAY, now - OUTBOX_FALLBACK_MS).all()).results || [];
  let n = 0;
  for (const o of due) {
    try {
      const to = o.id.startsWith('G:') ? '+' + o.id.split(':').pop().replace(/\D/g, '') : o.chat;
      await wa(env, 'POST', '/send-message', { to, text: o.fwd_msg ? (o.copy || o.text) : o.text });
      await finishReply(env, o, true, 'wasender', '');
      n++;
    } catch (e) {
      const msg = String(e.message || e).slice(0, 300);
      // WaSender's account protection allows one message every 5 seconds: try again on the next round.
      if (/ 429:/.test(msg)) await env.DB.prepare("UPDATE outbox SET status = 'pending', via = NULL, error = ? WHERE id = ?").bind(msg, o.id).run();
      else await finishReply(env, o, false, 'wasender', msg);
    }
    await new Promise(r => setTimeout(r, 6000));
  }
  return n;
}

// ===================================================================
// Deleted on WhatsApp → deleted here
// ===================================================================
// WhatsApp Web reports three kinds of deletion:
//   msgs  — a message deleted for everyone (live, or seen as "This message was deleted" on reload);
//   snaps — "what WhatsApp still has": for one chat, every message id between two times. Anything
//           stored here in that window that WhatsApp no longer has was deleted ("delete for me");
//   chats — a whole chat deleted.
// Removed messages leave every tab, the report and the export. A copy goes to `trash` for 30 days.
const SNAP_MAX_LOSS = 25;   // a single chat "losing" more than this at once is more likely a loading gap than deletions

// The chats the dashboard holds, for WhatsApp Web to compare against its own list. `web` = the chat
// id came from WhatsApp Web itself (only those are checked for whole-chat deletion, because
// WaSender can name the same person differently); `flagFrom` = it has listed items, so WhatsApp
// Web checks further back in it.
async function waCheck(env) {
  const since = Date.now() - KEEP_DAYS * DAY;
  const rows = (await env.DB.prepare(
    "SELECT m.chat, MAX(m.event = 'wa-web') AS web, MIN(CASE WHEN f.msg_id IS NOT NULL AND m.t > ? THEN m.t END) AS flagFrom " +
    'FROM messages m LEFT JOIN flags f ON f.msg_id = m.id ' +
    "WHERE COALESCE(m.type, '') NOT IN ('call', 'video call') GROUP BY m.chat").bind(since).all()).results;
  return { chats: rows.map(r => ({ chat: r.chat, web: r.web ? 1 : 0, flagFrom: r.flagFrom || 0 })) };
}

async function waDeletes(env, b) {
  b = b || {};
  const out = { revoked: 0, deleted: 0, chats: 0, skipped: 0 };
  const revoked = (Array.isArray(b.msgs) ? b.msgs : []).map(m => String((m && m.id) || '')).filter(Boolean).slice(0, 500);
  if (revoked.length) out.revoked = await purge(env, revoked, 'revoked');

  const snaps = (Array.isArray(b.snaps) ? b.snaps : []).slice(0, 60)
    .filter(s => s && s.chat && Array.isArray(s.ids) && s.ids.length && Number(s.after) > 0 && Number(s.upto) > Number(s.after))
    .map(s => ({ chat: String(s.chat), after: Number(s.after), upto: Number(s.upto), ids: s.ids.map(String) }));
  if (snaps.length) {
    const lost = (await env.DB.prepare(
      'SELECT m.id, m.chat FROM json_each(?) s JOIN messages m ON m.chat = json_extract(s.value, \'$.chat\') ' +
      "AND m.t > json_extract(s.value, '$.after') AND m.t <= json_extract(s.value, '$.upto') " +
      "WHERE m.id NOT IN (SELECT value FROM json_each(json_extract(s.value, '$.ids'))) " +
      "AND COALESCE(m.event, '') <> 'call' AND COALESCE(m.type, '') NOT IN ('call', 'video call')")
      .bind(JSON.stringify(snaps)).all()).results;
    const perChat = {};
    lost.forEach(r => { (perChat[r.chat] = perChat[r.chat] || []).push(r.id); });
    let ids = [];
    Object.keys(perChat).forEach(c => {
      if (perChat[c].length > SNAP_MAX_LOSS) out.skipped += perChat[c].length; else ids = ids.concat(perChat[c]);
    });
    if (ids.length) out.deleted = await purge(env, ids, 'deleted');
  }

  const chats = (Array.isArray(b.chats) ? b.chats : []).map(String).filter(Boolean).slice(0, 30);
  if (chats.length) {
    // Only chats WhatsApp Web itself has reported (see waCheck).
    const known = (await env.DB.prepare("SELECT DISTINCT chat FROM messages WHERE event = 'wa-web' AND chat IN (SELECT value FROM json_each(?))")
      .bind(JSON.stringify(chats)).all()).results.map(r => r.chat);
    if (known.length) {
      const ids = (await env.DB.prepare('SELECT id FROM messages WHERE chat IN (SELECT value FROM json_each(?))')
        .bind(JSON.stringify(known)).all()).results.map(r => r.id);
      await purge(env, ids, 'chat');
      const j = JSON.stringify(known);
      await env.DB.batch([
        env.DB.prepare('DELETE FROM flags WHERE chat IN (SELECT value FROM json_each(?))').bind(j),
        env.DB.prepare('DELETE FROM chats WHERE jid IN (SELECT value FROM json_each(?))').bind(j)
      ]);
      out.chats = known.length;
    }
  }
  return out;
}

// Removes messages (and their list entries) everywhere, keeping a 30-day copy in `trash`.
async function purge(env, ids, why) {
  if (!ids.length) return 0;
  const j = JSON.stringify(ids), now = Date.now();
  const res = await env.DB.batch([
    env.DB.prepare('INSERT OR REPLACE INTO trash (id, deleted_at, why, msg, flag) SELECT m.id, ?, ?, ' +
      "json_object('id', m.id, 'received_at', m.received_at, 't', m.t, 'event', m.event, 'chat', m.chat, 'is_group', m.is_group, " +
      "'from_me', m.from_me, 'sender', m.sender, 'sender_phone', m.sender_phone, 'sender_name', m.sender_name, 'type', m.type, " +
      "'text', m.text, 'mentions', m.mentions, 'reply_to', m.reply_to, 'tag', m.tag), " +
      "(SELECT json_object('chat', f.chat, 't', f.t, 'reasons', f.reasons, 'done_at', f.done_at) FROM flags f WHERE f.msg_id = m.id) " +
      'FROM messages m WHERE m.id IN (SELECT value FROM json_each(?))').bind(now, why, j),
    env.DB.prepare('DELETE FROM flags WHERE msg_id IN (SELECT value FROM json_each(?))').bind(j),
    env.DB.prepare('DELETE FROM messages WHERE id IN (SELECT value FROM json_each(?))').bind(j)
  ]);
  return (res[2] && res[2].meta && res[2].meta.changes) || (res[2] && res[2].changes) || 0;
}

// ===================================================================
// Requests for Claude (the 🤖 Claude tab)
// ===================================================================
// The dashboard only stores them. Every hour Claude reads new ones through the "Claude requests"
// GitHub workflow, asks for confirmation in the Claude conversation, and only then does the work;
// its progress and result are written back the same way.
export const CLAUDE_SESSION_URL = 'https://claude.ai/code/session_01633qPBih7qj2wrMfaYWGTn';
// The conversations a request can be sent to: [{id, title}], newest first. Refreshed by Claude.
async function claudeSessions(env) {
  let list = [];
  try { list = JSON.parse((await getSetting(env, 'claude_sessions')) || '[]'); } catch (e) { list = []; }
  const own = CLAUDE_SESSION_URL.split('/').pop();
  if (!list.some(x => x.id === own)) list.unshift({ id: own, title: 'WhatsApp Inbox (this dashboard)' });
  return list;
}
async function getRequests(env) {
  return { session: CLAUDE_SESSION_URL, sessions: await claudeSessions(env), items: (await env.DB.prepare(
    "SELECT id, created, text, status, reply, updated, session, session_title FROM requests WHERE status IN ('new', 'asked', 'working') OR created > ? " +
    'ORDER BY created DESC LIMIT 200').bind(Date.now() - 60 * DAY).all()).results };
}
async function addRequest(env, text, sessionId) {
  const sessions = await claudeSessions(env);
  const target = sessions.find(x => x.id === sessionId) || sessions.find(x => CLAUDE_SESSION_URL.endsWith(x.id));
  text = String(text || '').trim();
  if (!text) throw new Error('Please write what needs to be done.');
  if (text.length > 4000) throw new Error('Please keep a request under 4,000 characters.');
  const id = randomHex(4);
  await env.DB.prepare("INSERT INTO requests (id, created, text, status, session, session_title) VALUES (?, ?, ?, 'new', ?, ?)")
    .bind(id, Date.now(), text, target.id, target.title).run();
  return id;
}
async function cancelRequest(env, id) {
  const r = await env.DB.prepare("UPDATE requests SET status = 'cancelled', updated = ? WHERE id = ? AND status IN ('new', 'asked')")
    .bind(Date.now(), String(id || '')).run();
  if (!r.meta.changes) throw new Error('Claude has already started on this request, so it cannot be cancelled here.');
  return true;
}

// ===================================================================
// Reconciliation tasks (the 🧾 tab) and their ERP documents
// ===================================================================
// The task system assigns reconciliation work as one message per supplier:
//   Hi Neeraj, one task for you —
//   Shivani Steels: 5 debit notes not in their books (₹40,881), send and get them booked
//
//   Our debit notes missing in their ledger:
//   PRET262700031  18-Jun-26  ₹5,499  (their bill 864)
//   …
//   Their credit note CN/26-27/018 of 31-Jul-26, ₹99,768: we booked it on 23-Sep-26 (PRET-GJ-26270003), …
//
//   When can you finish it? Put a date on the link.
//   Close it there when done:
//   https://tools.xpertpack.in/tasks/t/NNAu7IN0nQuXqfa3
// The same messages also stay on the Task List; this tab lays the documents out as a table.
const RECO_HEAD_RE = /\bone task for you\b/i;
const RECO_ROW_RE = /^([A-Z][A-Z0-9]*(?:[-\/][A-Z0-9]+)*)\s+(\d{1,2}[-\/ .][A-Z]{3}[-\/ .]\d{2,4}|\d{1,2}[-\/.]\d{1,2}[-\/.]\d{2,4})\s+(?:₹|Rs\.?|INR)\s*(-?[\d,]+(?:\.\d+)?)\s*(?:\(([^)]*)\))?\s*$/i;
const RECO_SKIP_RE = /^(?:when can you finish it|put a date on the link|close it there when done)|https?:\/\//i;
const RECO_DONE_DAYS = 7;   // finished tasks stay on the tab (under "Done") this long

export function parseRecoTask(text) {
  const raw = String(text || '');
  if (!RECO_HEAD_RE.test(raw)) return null;
  const lines = raw.replace(/\r/g, '').split('\n').map(l => l.replace(/\s+/g, ' ').trim());
  let i = lines.findIndex(l => RECO_HEAD_RE.test(l));
  let head = lines[i].replace(/^.*?\bone task for you\b\s*[—–:,-]*\s*/i, '');
  if (!head) { i++; while (i < lines.length && !lines[i]) i++; head = lines[i] || ''; }
  const colon = head.indexOf(':');
  const rows = [], notes = [];
  let issue = '', inSection = 0;
  for (let k = i + 1; k < lines.length; k++) {
    const l = lines[k];
    if (!l) { if (inSection) { issue = ''; inSection = 0; } continue; }   // a blank line closes a heading's list
    if (RECO_SKIP_RE.test(l)) continue;
    const m = l.match(RECO_ROW_RE);
    if (m && /\d/.test(m[1])) {
      const paren = (m[4] || '').trim();
      const bill = (paren.match(/^their\s+(?:bill|invoice|inv)\b\.?\s*(?:no\.?|#)?\s*:?\s*(.+)$/i) || [])[1] || '';
      rows.push({ doc: m[1], date: m[2], amount: Number(m[3].replace(/,/g, '')), bill: bill.trim(), note: bill ? '' : paren, issue });
      inSection++;
    } else if (/:$/.test(l)) {
      issue = l.slice(0, -1).trim();          // a heading such as "Our debit notes missing in their ledger:"
      inSection = 0;
    } else {
      notes.push({ text: l, issue, docs: [] });
    }
  }
  // Our own document numbers named inside a note — "(PRET-GJ-26270003)" — can be downloaded too.
  const ours = new Set(['PRET'].concat(rows.map(r => (r.doc.match(/^[A-Z]+/i) || [''])[0].toUpperCase())));
  notes.forEach(n => {
    n.docs = [...new Set((n.text.match(/\b[A-Z][A-Z0-9]*(?:[-\/][A-Z0-9]+)+\b|\b[A-Z]{2,}\d{5,}\b/gi) || [])
      .filter(t => /\d/.test(t) && ours.has((t.match(/^[A-Z]+/i) || [''])[0].toUpperCase())))];
  });
  const url = ((raw.match(/https?:\/\/tools\.xpertpack\.in\/tasks\/\S+/i) || [])[0] || '').replace(/[).,]+$/, '');
  return { supplier: (colon > 0 ? head.slice(0, colon) : head).trim(), summary: colon > 0 ? head.slice(colon + 1).trim() : '',
           rows, notes, url };
}

// Every task-system task that came as "one task for you", newest first: open ones, and ones
// finished in the last RECO_DONE_DAYS. Open/done is the same as on the Task List — a task is open
// while any message about it (the task itself or a later reminder) is not marked done.
async function getReco(env) {
  const r = await env.DB.prepare(
    'SELECT f.msg_id, f.chat, f.t, f.done_at, m.text, c.name AS chat_name FROM flags f JOIN messages m ON m.id = f.msg_id ' +
    "LEFT JOIN chats c ON c.jid = f.chat WHERE f.reasons LIKE '%tasksys%' ORDER BY f.t DESC LIMIT 5000").all();
  const by = new Map();
  for (const f of r.results) {
    const key = taskKey(f.text) || f.msg_id;
    let g = by.get(key);
    if (!g) by.set(key, g = { key, ids: [], open: [], doneAt: 0, detail: null });
    g.ids.push(f.msg_id);
    if (f.done_at) g.doneAt = Math.max(g.doneAt, f.done_at); else g.open.push(f.msg_id);
    if (!g.detail) {
      const p = parseRecoTask(f.text);
      if (p) g.detail = Object.assign(p, { t: f.t, msgId: f.msg_id, chat: f.chat_name || prettyJid(f.chat) });
    }
  }
  const since = Date.now() - RECO_DONE_DAYS * DAY;
  const tasks = [...by.values()].filter(g => g.detail && (g.open.length || g.doneAt >= since)).map(g => Object.assign({
    key: g.key, open: g.open.length > 0, doneAt: g.open.length ? 0 : g.doneAt,
    openIds: g.open, doneIds: g.ids.filter(id => g.open.indexOf(id) === -1)
  }, g.detail));
  const sends = {};                                   // docKey(number) → when and where it was sent
  (await env.DB.prepare('SELECT doc, t, chat_name FROM doc_sent WHERE t > 0').all()).results
    .forEach(x => { sends[x.doc] = { t: x.t, chatName: x.chat_name }; });
  return { tasks, sends, erp: { connected: !!erpToken(env), base: ERP_BASE } };
}

// ERPNext, read with an API key (the PO Tracker uses the same instance and the same kind of key).
// Debit notes and other documents are looked up by the number written in the task message.
const ERP_BASE = 'https://xpertpack.frappe.cloud';
const ERP_TYPES = [
  { dt: 'Purchase Invoice', fields: ['name', 'supplier', 'supplier_name', 'posting_date', 'grand_total', 'docstatus', 'is_return', 'bill_no'] },
  { dt: 'Purchase Receipt', fields: ['name', 'supplier', 'supplier_name', 'posting_date', 'grand_total', 'docstatus', 'is_return'] },
  { dt: 'Journal Entry', fields: ['name', 'posting_date', 'docstatus', 'total_debit', 'voucher_type', 'title'] },
  { dt: 'Payment Entry', fields: ['name', 'party_type', 'party', 'party_name', 'posting_date', 'paid_amount', 'docstatus', 'reference_no'] }
];
const ERP_BATCH = 8;                                  // numbers per lookup — keeps each call well under the Worker's 50 sub-requests
const ERP_FOUND_MS = 6 * 3600000, ERP_MISS_MS = 3600000;
const ERP_NOT_SET = 'ERP is not connected yet. Add the GitHub secret ERP_API_TOKEN to the xp-whatsapp-inbox repository (the ERPNext API key and secret, written as key:secret) and run Deploy.';
const ERP_REFUSED = 'ERP refused the API key. Please check the ERP_API_TOKEN secret (key:secret) and that its ERP user can read Purchase Invoices.';
function erpToken(env) { return String(env.ERP_API_TOKEN || '').trim(); }
// Letters and digits only, upper case: "PRET262700031" and "PRET-2627-00031" are the same document.
export function docKey(s) { return String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); }

// order: needed when child-table fields are asked for — ERP's default "modified desc" is then ambiguous.
async function erpList(env, t, filters, limit, order) {
  const u = ERP_BASE + '/api/resource/' + encodeURIComponent(t.dt) + '?fields=' + encodeURIComponent(JSON.stringify(t.fields)) +
    '&filters=' + encodeURIComponent(JSON.stringify(filters)) + '&limit_page_length=' + limit +
    (order ? '&order_by=' + encodeURIComponent(order) : '');
  const res = await fetch(u, { headers: { Authorization: 'token ' + erpToken(env), Accept: 'application/json' } });
  if (res.status === 401 || res.status === 403) { const e = new Error(ERP_REFUSED); e.refused = true; throw e; }
  if (!res.ok) throw new Error('ERP did not answer (HTTP ' + res.status + '). Please try again in a minute.');
  const j = await res.json().catch(() => ({}));
  return Array.isArray(j.data) ? j.data : [];
}
// ERP's supplier names carry its code: "SHIVANI STEELS-S001477" → "SHIVANI STEELS".
function plainSupplier(s) { return String(s || '').replace(/\s*-\s*S\d{3,}\s*$/i, '').trim(); }
function erpInfo(t, d) {
  const party = d.supplier || d.party || d.title || '';
  return { doctype: t.dt, name: String(d.name), supplier: party, supplierName: plainSupplier(d.supplier_name || d.party_name || party), date: d.posting_date || '',
           amount: Number(d.grand_total != null ? d.grand_total : d.paid_amount != null ? d.paid_amount : d.total_debit) || 0,
           status: ['Draft', 'Submitted', 'Cancelled'][d.docstatus] || '', isReturn: !!d.is_return, bill: d.bill_no || '',
           ref: d.reference_no || '', partyType: d.party_type || (d.supplier ? 'Supplier' : '') };
}
// The ERP supplier code in a supplier's name: "MAA GAYATRI POWER & PNEUMATIC TOOLS-S001295" → "S001295".
export function supplierCode(s) { const m = String(s || '').match(/\bS{1,2}\d{6}\b/i); return m ? m[0].toUpperCase() : ''; }

// nos: document numbers as written in the messages → { number: info | null (not in ERP) }.
export async function findErpDocs(env, nos) {
  if (!erpToken(env)) throw new Error(ERP_NOT_SET);
  const list = [...new Set((Array.isArray(nos) ? nos : [nos]).map(s => String(s || '').trim().slice(0, 60)).filter(Boolean))].slice(0, ERP_BATCH);
  const out = {}, now = Date.now();
  if (!list.length) return out;
  const cached = await env.DB.prepare('SELECT q, found, info, checked FROM erp_docs WHERE q IN (SELECT value FROM json_each(?))')
    .bind(JSON.stringify(list)).all();
  for (const c of cached.results) if (now - c.checked < (c.found ? ERP_FOUND_MS : ERP_MISS_MS)) out[c.q] = c.found ? JSON.parse(c.info) : null;
  const ask = list.filter(q => !(q in out));
  if (!ask.length) return out;
  let asked = 0, refused = 0;
  const lookup = async (t, filters, limit) => {
    asked++;
    try { return await erpList(env, t, filters, limit); } catch (e) { if (e.refused) { refused++; return []; } throw e; }
  };
  // 1. The number exactly as written — one call per document type for the whole batch.
  let todo = ask.slice();
  for (const t of ERP_TYPES) {
    if (!todo.length) break;
    (await lookup(t, [['name', 'in', todo]], todo.length + 5)).forEach(d => {
      const q = todo.find(x => docKey(x) === docKey(d.name));
      if (q && !out[q]) out[q] = erpInfo(t, d);
    });
    todo = todo.filter(q => !out[q]);
  }
  // 2. Written without its dashes: any name with the same letters and digits in the same order.
  for (const q of todo) {
    const k = docKey(q);
    if (k.length < 5) continue;
    for (const t of ERP_TYPES) {
      const hit = (await lookup(t, [['name', 'like', k.split('').join('%')]], 50)).find(d => docKey(d.name) === k);
      if (hit) { out[q] = erpInfo(t, hit); break; }
    }
  }
  if (asked && refused === asked) throw new Error(ERP_REFUSED);
  await env.DB.batch(ask.map(q => env.DB.prepare('INSERT OR REPLACE INTO erp_docs (q, found, info, checked) VALUES (?, ?, ?, ?)')
    .bind(q, out[q] ? 1 : 0, out[q] ? JSON.stringify(out[q]) : null, now)));
  ask.forEach(q => { if (!out[q]) out[q] = null; });
  return out;
}

// GET /erp/pdf?no=PRET262700031 — the document's PDF in its default print format, as a download.
// The browser never talks to ERP itself; the key stays in the Worker.
function pdfFileName(d) {
  const clean = s => String(s || '').replace(/[\\\/:*?"<>|]/g, ' ').replace(/\s+/g, ' ').trim().replace(/[.\s]+$/, '');
  const sup = clean(plainSupplier(d.supplierName || d.supplier)).slice(0, 100);
  return clean(d.name).replace(/ /g, '-') + (sup ? ' - ' + sup : '') + '.pdf';
}
// The PDF in the document's default print format. A permission or print-format failure comes back
// as an HTML page, not a PDF, so the %PDF start is checked.
async function erpPdfBytes(env, d) {
  const res = await fetch(ERP_BASE + '/api/method/frappe.utils.print_format.download_pdf?doctype=' + encodeURIComponent(d.doctype) +
    '&name=' + encodeURIComponent(d.name) + '&no_letterhead=0', { headers: { Authorization: 'token ' + erpToken(env) } });
  const pdf = new Uint8Array(await res.arrayBuffer());
  if (!res.ok || pdf.length < 4 || pdf[0] !== 0x25 || pdf[1] !== 0x50 || pdf[2] !== 0x44 || pdf[3] !== 0x46) {
    throw new Error('ERP did not return a PDF for ' + d.name + (res.ok ? '' : ' (HTTP ' + res.status + ')') +
      '. Please check its print format and the API user\'s permissions.');
  }
  return pdf;
}
async function erpPdf(env, no) {
  const q = String(no || '').trim();
  if (!q) return json({ error: 'The document number is missing.' }, 400);
  if (!erpToken(env)) return json({ error: ERP_NOT_SET }, 503);
  let d;
  try { d = (await findErpDocs(env, [q]))[q]; } catch (e) { return json({ error: e.message }, 502); }
  if (!d) return json({ error: q + ' was not found in ERP (searched Purchase Invoices, Purchase Receipts, Journal Entries and Payment Entries).' }, 404);
  let pdf;
  try { pdf = await erpPdfBytes(env, d); } catch (e) { return json({ error: e.message }, 502); }
  const file = pdfFileName(d);
  return new Response(pdf, { headers: Object.assign({ 'Content-Type': 'application/pdf',
    'Content-Disposition': 'attachment; filename="' + file.replace(/[^\x20-\x7e]/g, '_') + '"; filename*=UTF-8\'\'' + encodeURIComponent(file) }, SEC_HEADERS) });
}

// Sending a document to the supplier's WhatsApp group ("XPP | Supplier"). The group is found from the
// supplier on the ERP document (the name in the task message is the fallback), shown to the user to
// confirm or change, and remembered per supplier. The PDF goes through WaSender: uploaded first (its
// media links last 24 hours), then sent to the group from the office number with a message.
const NAME_STOP = new Set(['xpp', 'xxp', 'xp', 'pvt', 'private', 'ltd', 'limited', 'llp', 'co', 'company', 'the', 'and', 'ms', 'messrs',
  'shri', 'shree', 'sri']);
function nameTokens(s) {
  return String(s || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim().split(' ')
    .filter(w => w.length > 1 && !NAME_STOP.has(w) && !/^s\d{3,}$/.test(w))   // "M/S", and "-S002511": ERP's supplier code
    .map(w => (w.length > 3 ? w.replace(/s$/, '') : w));               // Steels = Steel, Papers = Paper
}
function sameWord(a, b) {             // equal, or one letter apart in a longer word (Shanker / Shankar)
  if (a === b) return true;
  if (a.length < 5 || b.length < 5 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0, j = 0, edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (a.length > b.length) i++; else if (b.length > a.length) j++; else { i++; j++; }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}
// "XPP | Paper vantage - IMP paper (Reel)" → "Paper vantage"; "XPP | Jyoti Timbers | Orders & Bills" → "Jyoti Timbers"
function groupSupplier(name) {
  return String(name || '').replace(/^\s*(?:XPP|XXP)\s*(?:\||[lI\-](?=\s))?\s*/i, '').split(/\s+[|\-–]\s+|\s*\(|\s*\|/)[0];
}
// names: supplier names to try (ERP's, then the task's). One name must contain the other, word for
// word, starting with the same word — so "Ashish Papers" never lands in a group called just "Paper".
// → {jid, name, count} | null; count > 1 when several groups match equally well.
const GROUP_TOKENS = new Map();        // group name → its supplier words (worked out once per name)
export function matchSupplierGroup(names, groups) {
  const sources = (names || []).map(nameTokens).filter(t => t.length);
  let best = null, bestScore = 0, count = 0;
  for (const g of groups || []) {
    if (!/^\s*(XPP|XXP)\b/i.test(g.name || '')) continue;
    let gp = GROUP_TOKENS.get(g.name);
    if (!gp) { gp = nameTokens(groupSupplier(g.name)); if (GROUP_TOKENS.size < 5000) GROUP_TOKENS.set(g.name, gp); }
    if (!gp.length) continue;
    let score = 0;
    for (const src of sources) {
      const inName = gp.filter(w => src.some(x => sameWord(w, x))).length;
      const inGroup = src.filter(w => gp.some(x => sameWord(w, x))).length;
      if (inName !== gp.length && inGroup !== src.length) continue;
      if (!sameWord(gp[0], src[0])) continue;
      score = Math.max(score, Math.min(inName, inGroup) * 10 - Math.abs(gp.length - src.length));
    }
    if (score <= 0) continue;
    if (score > bestScore) { best = g; bestScore = score; count = 1; } else if (score === bestScore) count++;
  }
  return best ? { jid: best.jid, name: String(best.name).trim(), count } : null;
}
function supplierKey(d, supplier) { return String((d && d.supplier) || supplier || '').trim().toLowerCase(); }

// The group the purchase team listed for this supplier (migrations/0014, keyed by ERP supplier code),
// if that group is still in the chat list.
async function listedGroup(env, d) {
  const code = supplierCode(d && d.supplier);
  return code ? env.DB.prepare("SELECT s.jid, c.name FROM supplier_groups s JOIN chats c ON c.jid = s.jid AND c.kind = 'group' WHERE s.code = ?")
    .bind(code).first() : null;
}

async function docSendInfo(env, no, supplier) {
  no = String(no || '').trim();
  if (!erpToken(env)) throw new Error(ERP_NOT_SET);
  const d = (await findErpDocs(env, [no]))[no];
  if (!d) throw new Error(no + ' was not found in ERP.');
  const groups = (await env.DB.prepare("SELECT jid, name FROM chats WHERE kind = 'group' AND name IS NOT NULL").all()).results;
  let map = {};
  try { map = JSON.parse((await getSetting(env, 'reco_groups')) || '{}'); } catch (e) { map = {}; }
  const known = groups.find(g => g.jid === map[supplierKey(d, supplier)]);
  const listed = known ? null : await listedGroup(env, d);
  const group = known ? { jid: known.jid, name: String(known.name).trim(), count: 1, how: 'remembered' }
    : listed ? { jid: listed.jid, name: String(listed.name).trim(), count: 1, how: 'list' }
    : Object.assign(matchSupplierGroup([d.supplierName, d.supplier, supplier], groups) || {}, { how: 'matched' });
  const sent = await env.DB.prepare('SELECT t, chat_name FROM doc_sent WHERE doc = ? AND t > 0').bind(docKey(no)).first();
  return { doc: d, file: pdfFileName(d), group: group.jid ? group : null, sent: sent ? { t: sent.t, chatName: sent.chat_name } : null };
}

const SEND_CLAIM_MS = 3 * 60000;      // a send still unfinished after this long is taken to have failed
// WaSender allows about one message every 5 seconds; when it says "too many", wait and try again.
async function waRetry(fn) {
  for (let i = 0; ; i++) {
    try { return await fn(); } catch (e) {
      if (/ 429:/.test(e.message) && i < 2) { await new Promise(r => setTimeout(r, 6000)); continue; }
      throw e;
    }
  }
}
export async function waUpload(env, bytes, mime) {
  if (!env.WASENDER_API_KEY) throw new Error('WASENDER_API_KEY is not set.');
  const res = await fetch(API + '/upload', { method: 'POST', headers: { Authorization: 'Bearer ' + env.WASENDER_API_KEY, 'Content-Type': mime }, body: bytes });
  const text = await res.text();
  let body = {};
  try { body = JSON.parse(text); } catch (e) { body = {}; }
  const url = body.publicUrl || (body.data && body.data.publicUrl);
  if (!res.ok || body.success === false || !url) throw new Error('WaSender ' + res.status + ': ' + (body.message || text.slice(0, 200) || 'upload failed'));
  return url;
}

async function sendErpDoc(env, o) {
  o = o || {};
  const no = String(o.no || '').trim(), jid = String(o.jid || ''), caption = String(o.caption || '').trim();
  if (!no) throw new Error('The document number is missing.');
  if (!/@g\.us$/.test(jid)) throw new Error('Please choose the supplier\'s WhatsApp group.');
  if (caption.length > 1000) throw new Error('Please keep the message under 1,000 characters.');
  const g = await env.DB.prepare("SELECT name FROM chats WHERE jid = ? AND kind = 'group'").bind(jid).first();
  if (!g) throw new Error('This group is not in the list — use "Refresh group names" in Setup.');
  if (!erpToken(env)) throw new Error(ERP_NOT_SET);
  const d = (await findErpDocs(env, [no]))[no];
  if (!d) throw new Error(no + ' was not found in ERP.');
  if (d.status === 'Cancelled' || d.status === 'Draft') throw new Error(d.name + ' is ' + d.status.toLowerCase() + ' in ERP, so it was not sent.');
  if (d.doctype === 'Payment Entry' && d.partyType && d.partyType !== 'Supplier') {
    throw new Error(d.name + ' is a payment to ' + (d.partyType === 'Employee' ? 'an employee' : 'a ' + d.partyType.toLowerCase()) + ', not a supplier, so it was not sent.');
  }
  const chatName = String(g.name || '').trim(), doc = docKey(no), claimedAt = Date.now();
  // A document goes to a supplier once only. Claim it before sending, so two clicks or two devices
  // cannot both send it; a claim left by a send that never finished lapses after SEND_CLAIM_MS.
  const claim = await env.DB.prepare('INSERT INTO doc_sent (doc, t, claimed, chat_name) VALUES (?, 0, ?, ?) ' +
    'ON CONFLICT(doc) DO UPDATE SET claimed = excluded.claimed, chat_name = excluded.chat_name WHERE doc_sent.t = 0 AND doc_sent.claimed < ?')
    .bind(doc, claimedAt, chatName, claimedAt - SEND_CLAIM_MS).run();
  if (!claim.meta.changes) {
    const s = await env.DB.prepare('SELECT t, chat_name FROM doc_sent WHERE doc = ?').bind(doc).first();
    throw new Error(s && s.t ? no + ' was already sent to ' + s.chat_name + ' on ' + istTime(s.t) + ', so it was not sent again.'
      : no + ' is being sent right now — please wait a moment.');
  }
  const file = pdfFileName(d);
  try {
    const pdf = await erpPdfBytes(env, d);
    const url = await waRetry(() => waUpload(env, pdf, 'application/pdf'));
    await waRetry(() => wa(env, 'POST', '/send-message', Object.assign({ to: jid, documentUrl: url, fileName: file }, caption ? { text: caption } : {})));
  } catch (e) {
    await env.DB.prepare('DELETE FROM doc_sent WHERE doc = ? AND t = 0').bind(doc).run();   // not sent: it can be tried again
    throw e;
  }
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare('UPDATE doc_sent SET t = ?, chat_name = ? WHERE doc = ?').bind(now, chatName, doc),
    env.DB.prepare('INSERT INTO doc_sends (id, t, doc, erp_name, doctype, file, chat, chat_name, supplier, caption) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(randomHex(8), now, no, d.name, d.doctype, file, jid, chatName, d.supplier || String(o.supplier || ''), caption)]);
  const key = supplierKey(d, o.supplier);
  if (key) {
    let map = {};
    try { map = JSON.parse((await getSetting(env, 'reco_groups')) || '{}'); } catch (e) { map = {}; }
    map[key] = jid;
    await setSetting(env, 'reco_groups', JSON.stringify(map));
  }
  return { t: now, chat: jid, chatName, file };
}

// ===================================================================
// 💸 Payment Advices — supplier payments and debit notes from ERP
// ===================================================================
// The "Payment Advise-Xpertpack" and "Debit Note-…" mails from accounts@ are sent by ERP: their PDFs are
// ERP's Payment Entries (paid to a supplier) and Purchase Invoice returns. So the tab reads those documents
// straight from ERP — also the ones that were never mailed — and ERP's own mail log says which were mailed.
// The list is kept for PA_CACHE_MS; ↻ Refresh asks ERP again.
const PA_DAYS = [7, 30, 60, 90], PA_CACHE_MS = 10 * 60000;
const PA_PE = { dt: 'Payment Entry', fields: ['name', 'party', 'party_name', 'posting_date', 'paid_amount', 'reference_no', 'mode_of_payment'] };
const PA_DN = { dt: 'Purchase Invoice', fields: ['name', 'supplier', 'supplier_name', 'posting_date', 'grand_total', 'bill_no', 'return_against'] };
const PA_MAIL = { dt: 'Communication', fields: ['reference_doctype', 'reference_name', 'communication_date'] };

export async function getPaymentAdvices(env, days, fresh) {
  days = PA_DAYS.indexOf(Number(days)) !== -1 ? Number(days) : 30;
  const out = { days, erp: { connected: !!erpToken(env), base: ERP_BASE }, rows: [], sends: {}, groups: {}, error: '' };
  if (!out.erp.connected) { out.error = ERP_NOT_SET; return out; }
  const key = 'pay_advices_' + days;
  let cache = null;
  try { cache = JSON.parse((await getSetting(env, key)) || 'null'); } catch (e) { cache = null; }
  if (!fresh && cache && Date.now() - cache.t < PA_CACHE_MS) { out.rows = cache.rows; out.at = cache.t; }
  else {
    try {
      const since = dayKey(Date.now() - days * DAY);
      const [pe, dn] = await Promise.all([
        erpList(env, PA_PE, [['payment_type', '=', 'Pay'], ['party_type', '=', 'Supplier'], ['docstatus', '=', 1], ['posting_date', '>=', since]], 2000),
        erpList(env, PA_DN, [['is_return', '=', 1], ['docstatus', '=', 1], ['posting_date', '>=', since]], 2000)]);
      // ERP's mail log: the first time each document was mailed. Not every ERP user may read it.
      const mailed = {};
      try {
        (await erpList(env, PA_MAIL, [['sent_or_received', '=', 'Sent'], ['reference_doctype', 'in', ['Payment Entry', 'Purchase Invoice']],
          ['communication_date', '>=', since]], 5000)).forEach(c => {
          const at = String(c.communication_date || '').slice(0, 16);
          if (at && (!mailed[c.reference_name] || at < mailed[c.reference_name])) mailed[c.reference_name] = at;
        });
      } catch (e) { /* the mailed column stays empty */ }
      const row = (type, doctype, d, supplier, supplierName, amount, extra) => Object.assign({
        type, doctype, name: String(d.name), supplier, supplierName: plainSupplier(supplierName || supplier), code: supplierCode(supplier),
        date: d.posting_date || '', amount: Math.abs(Number(amount) || 0), mailed: mailed[d.name] || '' }, extra);
      out.rows = pe.map(d => row('Payment Advice', 'Payment Entry', d, d.party || '', d.party_name, d.paid_amount,
          { ref: d.reference_no || '', mode: d.mode_of_payment || '' }))
        .concat(dn.map(d => row('Debit Note', 'Purchase Invoice', d, d.supplier || '', d.supplier_name, d.grand_total,
          { bill: d.bill_no || '', against: d.return_against || '' })))
        .sort((a, b) => (b.date + b.name).localeCompare(a.date + a.name));
      out.at = Date.now();
      await setSetting(env, key, JSON.stringify({ t: out.at, rows: out.rows }));
    } catch (e) {
      out.error = e.message;
      if (cache) { out.rows = cache.rows; out.at = cache.t; }
    }
  }
  // The group each supplier's documents go to: the one chosen there before, else the purchase team's list,
  // else — only as a suggestion, checked in the send window — the group matched from the supplier name.
  // out.listed says which suppliers have a JID in the purchase team's list, so the rest can be shown and worked on.
  let map = {};
  try { map = JSON.parse((await getSetting(env, 'reco_groups')) || '{}'); } catch (e) { map = {}; }
  const names = {}, listed = {}, all = (await env.DB.prepare("SELECT jid, name FROM chats WHERE kind = 'group'").all()).results;
  all.forEach(g => { names[g.jid] = String(g.name || '').trim(); });
  (await env.DB.prepare('SELECT code, jid FROM supplier_groups').all()).results.forEach(x => { listed[x.code] = x.jid; });
  out.listed = {};
  out.rows.forEach(r => {
    if (r.supplier in out.groups) return;
    const mine = map[r.supplier.toLowerCase()], jid = names[mine] ? mine : names[listed[r.code]] ? listed[r.code] : '';
    let g = jid ? { jid, name: names[jid], how: jid === mine ? 'remembered' : 'list' } : null;
    if (!g) {
      const m = matchSupplierGroup([r.supplierName, r.supplier], all);
      if (m) g = { jid: m.jid, name: m.name, how: 'matched', count: m.count };
    }
    out.groups[r.supplier] = g;
    out.listed[r.supplier] = !!names[listed[r.code]];
  });
  (await env.DB.prepare('SELECT doc, t, chat_name FROM doc_sent WHERE t > 0').all()).results
    .forEach(x => { out.sends[x.doc] = { t: x.t, chatName: x.chat_name }; });
  return out;
}

// ===================================================================
// 🗂️ Mgmt Tasks — tasks from the two task numbers, checked against ERP
// ===================================================================
// Two numbers post tasks in the management group ("Neeraj Sharma X Mgmt"): 8447731710 brings Hitesh Sir's
// special tasks, 8383076593 runs the task management. Every message either sends there (or in a direct chat)
// is a task card on the 🗂️ Mgmt Tasks page, one sub-tab per number. The material requests (MREQ-…) and
// purchase orders (PO-…) a task names — and, on a line without a number, the supplier or item it names — are
// looked up in ERP: the request's items, its purchase orders (approved, or still awaiting approval), quotations,
// and the follow-up sheet's remarks on those orders. From that a reply is drafted, for Neeraj to check and send.
// New tasks are checked by the 10-minute cron, so the answer is usually ready before the page is opened.
export const MGMT_SOURCES = [
  { key: 'hitesh', phone: '8447731710', label: 'Hitesh Sir — special tasks', hello: 'Hitesh Sir, here is the status:' },
  { key: 'tasks', phone: '8383076593', label: 'Task system — all tasks, direct chat + group', hello: 'Status update:' }
];
const MGMT_GROUP_RE = /neeraj\s*sharma\s*x\s*mgmt/i;
const MGMT_DONE_DAYS = 7;                 // finished tasks stay on the page (under "Done") this long
const MGMT_CHECK_MS = 30 * 60000;         // an open task's ERP answer is asked again after this long
const MGMT_CRON_PER_RUN = 2;              // new tasks checked per 10-minute cron run
const MGMT_LOOKUPS = 3;                   // supplier names / item searches per message
const MR_RE = /\bMREQ[\s-]*(\d{4,6}(?:-\d{1,2})?)(?!\d)/gi;
const PO_RE = /\bPO[\s-]*((?:[A-Z]{1,3}-?)?\d{4,6}(?:-\d{1,2})?|[A-Z]{1,3}-?\d{3}(?:-\d{1,2})?)(?!\d)/gi;
const HINT_STOP = new Set(['po', 'pos', 'mreq', 'mr', 'sir', 'ji', 'please', 'pls', 'urgent', 'today', 'asap', 'status', 'date', 'delivery',
  'order', 'raise', 'approval', 'kindly', 'team', 'update', 'material', 'request', 'with', 'from', 'and', 'the', 'for', 'send', 'done']);
const MG_MR = { dt: 'Material Request', fields: ['name', 'status', 'per_ordered', 'per_received', 'transaction_date', 'schedule_date', 'docstatus', 'owner',
  '`tabMaterial Request Item`.item_name', '`tabMaterial Request Item`.qty', '`tabMaterial Request Item`.ordered_qty',
  '`tabMaterial Request Item`.received_qty', '`tabMaterial Request Item`.uom'] };
const MG_PO = { dt: 'Purchase Order', fields: ['name', 'supplier', 'transaction_date', 'schedule_date', 'status', 'docstatus', 'workflow_state',
  'per_received', 'grand_total', '`tabPurchase Order Item`.material_request', '`tabPurchase Order Item`.item_name', '`tabPurchase Order Item`.qty'] };
const MG_PO_HEAD = { dt: 'Purchase Order', fields: ['name', 'supplier', 'transaction_date', 'schedule_date', 'status', 'docstatus', 'workflow_state',
  'per_received', 'grand_total'] };
const MG_SQ = { dt: 'Supplier Quotation', fields: ['name', 'supplier', 'transaction_date', 'status', 'docstatus', 'grand_total',
  '`tabSupplier Quotation Item`.material_request'] };
const MG_SQ_HEAD = { dt: 'Supplier Quotation', fields: ['name', 'supplier', 'transaction_date', 'status', 'docstatus', 'grand_total'] };
const MG_SUP = { dt: 'Supplier', fields: ['name', 'supplier_name'] };
const MG_RANK = { missing: 5, todo: 4, wait: 3, check: 2, open: 1, done: 0 };   // the worst one colours a line

export function ddmmyyyy(d) { const m = String(d || '').match(/^(\d{4})-(\d{2})-(\d{2})/); return m ? m[3] + '-' + m[2] + '-' + m[1] : String(d || ''); }
export function inr(n) {
  const s = String(Math.round(Math.abs(Number(n) || 0))), head = s.slice(0, -3);
  return (Number(n) < 0 ? '-' : '') + (head ? head.replace(/\B(?=(\d{2})+(?!\d))/g, ',') + ',' : '') + s.slice(-3);
}
function qtyText(n) { return String(Math.round((Number(n) || 0) * 1000) / 1000); }
function refsIn(s) {
  const mrs = [], pos = [];
  for (const m of String(s || '').matchAll(MR_RE)) { const v = 'MREQ-' + m[1]; if (mrs.indexOf(v) === -1) mrs.push(v); }
  for (const m of String(s || '').matchAll(PO_RE)) { const v = 'PO-' + m[1].toUpperCase(); if (pos.indexOf(v) === -1) pos.push(v); }
  return { mrs, pos };
}
// A line without a number: "Dock lift – Gandhi Automation: Gomesh जी से बात करके PO raise करवाएं" →
// suppliers ["Gandhi Automation", "Gomesh"] (names in capitals), words ["dock", "lift"] (what is wanted, before the first dash).
function hintsIn(s) {
  const segs = String(s || '').split(/\s[–—-]\s|[:(),।|]/).map(x => x.trim()).filter(Boolean);
  const suppliers = [];
  segs.forEach(seg => (seg.match(/\b[A-Z][A-Za-z&.]+(?:\s+[A-Z][A-Za-z&.]+)+/g) || []).forEach(r => {
    if (!r.split(/\s+/).every(w => HINT_STOP.has(w.toLowerCase())) && suppliers.indexOf(r) === -1) suppliers.push(r);
  }));
  segs.slice(1).forEach(seg => (seg.match(/\b[A-Z][a-z]{4,}\b/g) || []).forEach(w => {
    if (!HINT_STOP.has(w.toLowerCase()) && !suppliers.some(x => x.split(/\s+/).indexOf(w) !== -1)) suppliers.push(w);
  }));
  const used = new Set(suppliers.join(' ').toLowerCase().split(/\s+/));
  const words = ((segs[0] || '').toLowerCase().match(/[a-z]{3,}/g) || []).filter(w => !HINT_STOP.has(w) && !used.has(w)).slice(0, 4);
  return { suppliers: suppliers.slice(0, MGMT_LOOKUPS), words };
}
// The English part of a line, for the reply: "Dock lift – Gandhi Automation: Gomesh जी से…" → "Dock lift – Gandhi Automation".
function lineLabel(s) {
  const t = String(s || '').split(/[:।]/)[0].split(/[ऀ-ॿ]/)[0];
  return t.replace(/[\s–—\-:,.]+$/, '').trim().slice(0, 90) || String(s || '').slice(0, 60);
}

// The task's lines to look up. A numbered list ("1. …", "2) …") gives one line per number; otherwise bullets, else
// every line that names an MREQ or PO number. A message that names no number and has no list has nothing to look up.
// A line about buying something: only those are searched in ERP when they carry no MREQ / PO number.
const BUY_RE = /\b(PO|POs|MREQ|quotation|quote|supplier|vendor|purchase)\b/i;
export function parseMgmtTask(text) {
  const raw = String(text || '').replace(/\r/g, '').replace(/[*~]+/g, '');      // WhatsApp *bold* and ~strike~ marks
  const lines = raw.split('\n').map(l => l.replace(/\s+/g, ' ').trim());
  const hasRef = t => { const r = refsIn(t); return r.mrs.length || r.pos.length; };
  const numbered = [], bullets = [];
  lines.forEach((l, idx) => {
    const m = l.match(/^(\d{1,2})\s*[.)]\s*(\S.*)$/), b = l.match(/^[•▪◦-]\s+(\S.*)$/);
    if (m) numbered.push({ idx, n: Number(m[1]), text: m[2] }); else if (b) bullets.push({ idx, text: b[1] });
  });
  // The list (numbered, else bullets) when it is about buying; plus any other line that names an MREQ or PO number
  // ("PO-HR1049 dated 30-Nov" above a bullet that only describes the item).
  let list = numbered.length ? numbered : bullets;
  if (!list.some(it => hasRef(it.text) || BUY_RE.test(it.text))) list = [];
  const extra = lines.map((text, idx) => ({ idx, text })).filter(x => x.text && hasRef(x.text) && !list.some(it => it.idx === x.idx));
  let items;
  if (list === numbered && numbered.length) {      // the list keeps its own numbers; other lines follow it
    let next = Math.max(...numbered.map(it => it.n));
    items = numbered.concat(extra.map(x => Object.assign(x, { n: ++next })));
  } else items = list.concat(extra).sort((a, b) => a.idx - b.idx).map((it, i) => Object.assign(it, { n: i + 1 }));
  items = items.map(({ n, text: t }) => ({ n, text: t })).map(it => {
    const r = refsIn(it.text), buy = BUY_RE.test(it.text);
    const h = r.mrs.length || r.pos.length || !buy ? { suppliers: [], words: [] } : hintsIn(it.text);
    return Object.assign(it, r, h, { buy });
  });
  // A list with no number and nothing about buying (a truck rate, a meeting) is not for ERP.
  return items.some(it => it.mrs.length || it.pos.length || it.buy) ? items : [];
}

function mgPo(d) {
  return { name: String(d.name), supplier: d.supplier || '', supplierName: plainSupplier(d.supplier), date: d.transaction_date || '',
           need: d.schedule_date || '', status: d.status || '', docstatus: Number(d.docstatus) || 0,
           approval: d.workflow_state || ['Draft', 'Approved', 'Cancelled'][Number(d.docstatus) || 0], received: Number(d.per_received) || 0,
           amount: Number(d.grand_total) || 0, lines: [] };
}
function groupPos(rows, into) {
  rows.forEach(d => {
    const p = into[d.name] || (into[d.name] = mgPo(d));
    if (d.item_name) p.lines.push({ mr: d.material_request || '', item: d.item_name, qty: Number(d.qty) || 0 });
  });
  return into;
}
function poShort(p, amount) { return p.name + ' dated ' + ddmmyyyy(p.date) + ' (' + p.supplierName + (amount ? ', ₹' + inr(p.amount) : '') + ')'; }
function poWhen(p) {
  if (p.received >= 100 || /^(Completed|Closed)$/i.test(p.status)) return 'received';
  if (p.followup && p.followup.expected) return 'expected by ' + p.followup.expected;
  return p.need ? 'delivery by ' + ddmmyyyy(p.need) : '';
}
function poVerdict(p) {
  if (p.docstatus === 0) return 'wait';
  if (p.docstatus === 2) return 'check';
  return poWhen(p) === 'received' ? 'done' : 'open';
}
const listText = a => a.length <= 1 ? a.join('') : a.slice(0, -1).join(', ') + ' and ' + a[a.length - 1];

// One material request: which of its items are ordered (on approved POs), awaiting approval (only on a draft PO) or not ordered.
function mrResult(no, mr, pos, quotes) {
  if (!mr) return { type: 'MR', no, found: false, v: 'missing', note: 'Not found in ERP', reply: no + ': not found in ERP — please check the number.' };
  const mine = Object.values(pos).filter(p => p.lines.some(l => l.mr === mr.name));
  const items = mr.items.map(it => {
    const on = mine.filter(p => p.lines.some(l => l.mr === mr.name && l.item === it.item));
    const ordered = it.qty > 0 && it.ordered >= it.qty;
    return Object.assign({}, it, { state: it.qty > 0 && it.received >= it.qty ? 'received' : ordered ? 'ordered'
      : on.some(p => p.docstatus === 0) ? 'awaiting' : 'none', pos: on.map(p => p.name) });
  });
  const desc = items.length === 1 ? items[0].item + ', ' + qtyText(items[0].qty) + ' ' + items[0].uom : items.length + ' items';
  const head = mr.name + ' (' + desc + '): ';
  const base = { type: 'MR', no, found: true, mr: Object.assign({}, mr, { items }), pos: mine.map(p => p.name),
                 quotes: quotes.filter(q => q.mrs.indexOf(mr.name) !== -1) };
  if (!items.length) return Object.assign(base, { v: 'check', note: 'No items in ERP', reply: mr.name + ': ERP shows no items on this request. [check]' });
  if (mr.docstatus === 2) return Object.assign(base, { v: 'check', note: 'Cancelled in ERP', reply: head + 'this request is cancelled in ERP.' });
  if (mr.docstatus === 0) return Object.assign(base, { v: 'todo', note: 'Still a draft in ERP', reply: head + 'the request is still a draft in ERP; it has to be submitted before a PO.' });
  if (/^(Stopped|Cancelled)$/i.test(mr.status)) return Object.assign(base, { v: 'check', note: mr.status + ' in ERP', reply: head + 'this request is ' + mr.status.toLowerCase() + ' in ERP.' });
  const approved = mine.filter(p => p.docstatus === 1), drafts = mine.filter(p => p.docstatus === 0);
  const notOrdered = items.filter(i => i.state === 'none'), awaiting = items.filter(i => i.state === 'awaiting');
  const done = items.filter(i => i.state === 'ordered' || i.state === 'received');
  const quoteText = base.quotes.length ? '; quotation from ' + listText([...new Set(base.quotes.map(q => q.supplierName))]) +
    ' received on ' + ddmmyyyy(base.quotes[base.quotes.length - 1].date) : '';
  const approvedText = approved.map(p => poShort(p) + (poWhen(p) ? ', ' + poWhen(p) : '')).join('; ') || 'a PO in ERP';
  const draftText = drafts.map(p => poShort(p, true) + (p.need ? ', delivery by ' + ddmmyyyy(p.need) : '')).join('; ');
  if (!notOrdered.length && !awaiting.length) {
    const all = items.every(i => i.state === 'received');
    return Object.assign(base, { v: all ? 'done' : 'open', note: all ? 'Material received' : 'PO approved — material pending',
      reply: head + (all ? 'material received (' + approvedText + ').' : 'ordered on ' + approvedText + '.') });
  }
  if (!notOrdered.length) {
    return Object.assign(base, { v: 'wait', note: 'PO awaiting approval',
      reply: head + (done.length ? done.length + ' of ' + items.length + ' items ordered on ' + approvedText + '; the rest are on ' : '') +
        draftText + ' — awaiting approval.' });
  }
  const parts = [];
  if (done.length) parts.push((items.length > 1 ? done.length + ' of ' + items.length + ' items ordered on ' : 'ordered on ') + approvedText);
  if (awaiting.length) parts.push(listText(awaiting.map(i => i.item)) + ' on ' + draftText + ', awaiting approval');
  const none = notOrdered.length === items.length ? 'no PO yet (requested on ' + ddmmyyyy(mr.date) + ')'
    : 'not ordered yet: ' + listText(notOrdered.map(i => i.item));
  return Object.assign(base, { v: 'todo', note: done.length || awaiting.length ? 'Partly ordered' : 'No PO yet',
    reply: head + parts.concat([none + quoteText]).join('; ') + '. PO by [date].' });
}
function poResult(no, p) {
  if (!p) return { type: 'PO', no, found: false, v: 'missing', note: 'Not found in ERP', reply: no + ': not found in ERP — please check the number.' };
  const v = poVerdict(p);
  const note = v === 'wait' ? (p.approval || 'Draft') + ' — awaiting approval' : v === 'check' ? 'Cancelled in ERP' : v === 'done' ? 'Material received' : 'Approved — material pending';
  const when = poWhen(p);
  return { type: 'PO', no, found: true, po: p.name, v, note,
    reply: poShort(p, true) + ': ' + (v === 'wait' ? 'awaiting approval' + (p.need ? ', delivery by ' + ddmmyyyy(p.need) : '')
      : v === 'check' ? 'cancelled in ERP' : v === 'done' ? 'material received' : 'approved' + (when ? ', ' + when : '')) + '.' };
}

// Look the task's lines up in ERP. Returns { checked, items: [{ n, text, v, refs, search, reply }] }.
export async function checkMgmtTask(env, text) {
  if (!erpToken(env)) throw new Error(ERP_NOT_SET);
  const items = parseMgmtTask(text);
  const out = { checked: Date.now(), items: [] };
  if (!items.length) return out;
  const since = dayKey(Date.now() - 180 * DAY);
  // 1. The material requests and their items. A number that is missing or cancelled is searched again with its
  //    amendment suffix: "MREQ-61698" written for "MREQ-61698-1".
  const askedMr = [...new Set(items.flatMap(i => i.mrs))].slice(0, 20);
  const mrRows = askedMr.length ? await erpList(env, MG_MR, [['name', 'in', askedMr]], 500, '`tabMaterial Request`.name asc') : [];
  for (const no of askedMr.filter(x => !mrRows.some(r => r.name === x && Number(r.docstatus) !== 2)).slice(0, 4)) {   // missing, or cancelled
    (await erpList(env, MG_MR, [['name', 'like', no + '-%']], 200, '`tabMaterial Request`.name asc')).forEach(r => mrRows.push(r));
  }
  const mrs = {};
  mrRows.forEach(d => {
    const m = mrs[d.name] || (mrs[d.name] = { name: d.name, status: d.status || '', date: d.transaction_date || '', need: d.schedule_date || '',
      docstatus: Number(d.docstatus) || 0, owner: String(d.owner || '').split('@')[0], ordered: Number(d.per_ordered) || 0, items: [] });
    if (d.item_name) m.items.push({ item: d.item_name, qty: Number(d.qty) || 0, ordered: Number(d.ordered_qty) || 0, received: Number(d.received_qty) || 0, uom: d.uom || '' });
  });
  // The request a number means: itself, unless it is cancelled and an amendment ("-1", "-2") is not.
  const mrOf = no => {
    const amended = Object.values(mrs).filter(m => m.name.indexOf(no + '-') === 0 && m.docstatus !== 2).sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }));
    return mrs[no] && (mrs[no].docstatus !== 2 || !amended.length) ? mrs[no] : amended.pop() || null;
  };
  // 2. Purchase orders for those requests (drafts too: those are the ones awaiting approval), and the ones named.
  const pos = {};
  const mrNames = Object.keys(mrs);
  if (mrNames.length) groupPos(await erpList(env, MG_PO, [['Purchase Order Item', 'material_request', 'in', mrNames], ['docstatus', '!=', 2]], 500, '`tabPurchase Order`.name asc'), pos);
  const askedPo = [...new Set(items.flatMap(i => i.pos))].slice(0, 20);
  if (askedPo.length) groupPos(await erpList(env, MG_PO, [['name', 'in', askedPo]], 500, '`tabPurchase Order`.name asc'), pos);
  for (const no of askedPo.filter(x => !pos[x]).slice(0, 4)) {
    groupPos(await erpList(env, MG_PO, [['name', 'like', no + '-%']], 200, '`tabPurchase Order`.name asc'), pos);
  }
  const poOf = no => pos[no] || Object.values(pos).filter(p => p.name.indexOf(no + '-') === 0 && p.docstatus !== 2).pop() || null;
  // 3. Quotations for requests that still have items without a purchase order.
  const quotes = [];
  const needQuote = mrNames.filter(n => mrs[n].items.some(i => i.ordered < i.qty));
  if (needQuote.length) {
    const qs = {};
    (await erpList(env, MG_SQ, [['Supplier Quotation Item', 'material_request', 'in', needQuote], ['docstatus', '!=', 2]], 200, '`tabSupplier Quotation`.name asc')).forEach(d => {
      const q = qs[d.name] || (qs[d.name] = { name: d.name, supplier: d.supplier, supplierName: plainSupplier(d.supplier), date: d.transaction_date || '',
        status: d.status || '', amount: Number(d.grand_total) || 0, mrs: [] });
      if (d.material_request && q.mrs.indexOf(d.material_request) === -1) q.mrs.push(d.material_request);
    });
    quotes.push(...Object.values(qs));
  }
  // 4. Lines without a number: the supplier they name (its orders and quotations of the last 6 months),
  //    and requests of the last 6 months with an item called what the line asks for.
  let lookups = 0;
  const searches = {};
  for (const it of items) {
    if (it.mrs.length || it.pos.length) continue;
    const s = { suppliers: [], requests: [] };
    for (const hint of it.suppliers) {
      if (lookups >= MGMT_LOOKUPS * 2) break;
      lookups++;
      const found = await erpList(env, MG_SUP, [['supplier_name', 'like', '%' + hint.split(/\s+/).join('%') + '%'], ['disabled', '=', 0]], 6);
      if (!found.length || found.length > 5) continue;           // nothing, or too common a word to mean one supplier
      const names = found.map(f => f.name);
      lookups++;
      const sp = groupPos(await erpList(env, MG_PO_HEAD, [['supplier', 'in', names], ['transaction_date', '>=', since], ['docstatus', '!=', 2]], 20, 'transaction_date desc'), {});
      const sq = await erpList(env, MG_SQ_HEAD, [['supplier', 'in', names], ['transaction_date', '>=', since], ['docstatus', '!=', 2]], 10, 'transaction_date desc');
      Object.assign(pos, sp);
      s.suppliers.push({ hint, matches: found.map(f => ({ name: f.name, supplierName: plainSupplier(f.supplier_name || f.name), code: supplierCode(f.name) })),
        pos: Object.keys(sp), quotes: sq.map(q => ({ name: q.name, supplierName: plainSupplier(q.supplier), date: q.transaction_date || '', amount: Number(q.grand_total) || 0, status: q.status || '' })) });
    }
    if (it.words.length && lookups < MGMT_LOOKUPS * 3) {
      lookups++;
      const rows = await erpList(env, MG_MR, [['Material Request Item', 'item_name', 'like', '%' + it.words.join('%') + '%'], ['docstatus', '=', 1],
        ['transaction_date', '>=', since]], 50, '`tabMaterial Request`.transaction_date desc');
      const seen = {};
      rows.forEach(d => {
        const m = seen[d.name] || (seen[d.name] = { name: d.name, status: d.status || '', date: d.transaction_date || '', ordered: Number(d.per_ordered) || 0, items: [] });
        m.items.push({ item: d.item_name, qty: Number(d.qty) || 0, uom: d.uom || '' });
      });
      s.requests = Object.values(seen).slice(0, 5);
    }
    searches[it.n + ':' + it.text] = s;
  }
  // 5. The follow-up sheet's remarks on every purchase order found.
  const poNames = Object.keys(pos);
  if (poNames.length) {
    (await env.DB.prepare('SELECT po, approval, expected, notes, updated FROM followup_notes WHERE po IN (SELECT value FROM json_each(?))')
      .bind(JSON.stringify(poNames)).all()).results.forEach(n => { if (pos[n.po]) pos[n.po].followup = { expected: n.expected || '', notes: n.notes || '', updated: n.updated || 0 }; });
  }
  out.items = items.map(it => {
    const refs = it.mrs.map(no => mrResult(no, mrOf(no), pos, quotes)).concat(it.pos.map(no => poResult(no, poOf(no))));
    const r = { n: it.n, text: it.text, refs, search: null, v: 'check', reply: '' };
    if (refs.length) {
      r.v = refs.reduce((w, x) => MG_RANK[x.v] > MG_RANK[w] ? x.v : w, 'done');
      r.reply = refs.map(x => x.reply).join(' ');
      return r;
    }
    const label = lineLabel(it.text);
    if (!it.buy) { r.reply = label + ': [update]'; r.note = 'Not a purchase line'; return r; }
    const s = searches[it.n + ':' + it.text] || { suppliers: [], requests: [] };
    r.search = Object.assign({ words: it.words, hints: it.suppliers }, s);
    const sup = s.suppliers.find(x => x.matches.length === 1) || s.suppliers[0];
    const latest = sup && sup.pos.length ? pos[sup.pos[0]] : null;
    if (latest) {
      r.v = poVerdict(latest);
      r.reply = label + ': ' + poShort(latest, true) + ' — ' + (latest.docstatus === 0 ? 'awaiting approval' : poWhen(latest) || 'approved') + '. [check that this is the right order]';
    } else if (sup) {
      const q = sup.quotes[0];
      r.v = 'todo';
      r.reply = label + ': no PO from ' + sup.matches[0].supplierName + ' in ERP yet' + (q ? '; quotation ' + q.name + ' of ' + ddmmyyyy(q.date) + ' (₹' + inr(q.amount) + ')' : '') + '. PO by [date].';
    } else if (s.requests.length) {
      const m = s.requests[0];
      r.v = m.ordered >= 100 ? 'open' : 'todo';
      r.reply = label + ': ' + m.name + ' of ' + ddmmyyyy(m.date) + ' (' + m.status + '). [check]';
    } else {
      r.reply = label + ': [update]';
    }
    return r;
  });
  out.pos = pos;
  return out;
}

// ---- The task system's messages, one card per task ----
// The task system (8383076593) sends each task twice: in its direct chat with Neeraj ("Hi Neeraj, one task for you — …"
// or "Krishan has given you a task — …", with the task's link) and in the management group ("📌 *Task #448* for Neeraj —
// from Anant", same minute, same title). Later come reminders in the direct chat ("this was due on 5 Nov … <link>") and
// notices in the group ("✅ #33 …: closed by Anant.", "✖ #254 …: cancelled by Hitesh.", "📅 #341 …: Neeraj will finish by 28 Nov.").
// All of them are put together into one card per task.
const TS_NOTICE_RE = /^[^\w#]{0,6}#(\d+)\s+(.+?):\s*((?:closed|cancell?ed|proof received|Neeraj\b)[^\n]*)$/i;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
// "5 Nov" → the ms of that day (IST), in the year that puts it nearest to now; 0 when it is not a date.
export function dueMs(s, now) {
  const m = String(s || '').match(/\b(\d{1,2})\s+([A-Za-z]{3})/);
  const mon = m ? MONTHS.indexOf(m[2].toLowerCase()) : -1;
  if (mon < 0) return 0;
  const y = new Date(now + IST).getUTCFullYear();
  return [y - 1, y, y + 1].map(yy => Date.UTC(yy, mon, Number(m[1])) - IST).sort((p, q) => Math.abs(p - now) - Math.abs(q - now))[0];
}
// The daily digest: "Hi Neeraj, 22 of your tasks need you today:\n\n1. Generator in chennai — was due 17 Nov, 14 days late\n<link>\n\n2. …"
function digestItems(t) {
  const out = [], re = /^\s*\d{1,2}\.\s+(.+?)\s*\n\s*https?:\/\/tools\.xpertpack\.in\/tasks\/t\/([A-Za-z0-9_-]+)/gm;
  let m;
  while ((m = re.exec(t))) {
    const line = m[1], who = line.match(/\((\w[\w ]{0,20}?)'s task\)/i);
    out.push({ key: m[2], title: line.split(/\s+—\s+/)[0].replace(/\s*\((\w[\w ]{0,20}?)'s task\)\s*$/i, '').replace(/…$/, '').trim(),
               from: who ? who[1] : '', due: ((line.match(/\bdue (\d{1,2} [A-Za-z]{3})/i) || [])[1] || '') });
  }
  return out;
}
export function taskMsgInfo(text) {
  const t = String(text || '').replace(/\r/g, '').replace(/[*~]+/g, '');
  const lines = t.split('\n').map(l => l.trim()).filter(Boolean);
  const out = { kind: 'other', key: taskKey(t), num: '', title: '', from: '', due: '', status: '', items: null };
  const who = ((t.match(/\((\w[\w ]{0,20}?)'s task\)/i) || [])[1] || '');
  let m = (lines[0] || '').match(/^\W{0,6}Task\s*#(\d+)\s+for\s+\S+?(?:\s*[—–-]\s*from\s+(.+))?$/i);
  if (m) return Object.assign(out, { kind: 'assign', num: m[1], from: (m[2] || '').trim(), title: lines[1] || '', due: ((t.match(/^Due:\s*(.+)$/mi) || [])[1] || '').trim() });
  if (/^Hi \w+, \d+ of your tasks? needs? you/i.test(lines[0] || '')) return Object.assign(out, { kind: 'digest', key: '', items: digestItems(t) });
  m = t.match(/\b(?:one task for you|([A-Z][\w .]{0,30}?) has given you a task)\s*[—–:-]*[ \t]*([^\n]*)/i);
  if (m) {
    const at = lines.findIndex(l => /one task for you|has given you a task/i.test(l));
    return Object.assign(out, { kind: 'assign', from: (m[1] || '').trim(), title: m[2].trim() || lines[at + 1] || '',
      due: ((t.match(/finish by ([^.\n]+)/i) || [])[1] || '').trim() });
  }
  // Reminders: with the task's link, or only "It was due 20 Nov. (Hitesh's task)" — then matched by due date and who gave it.
  if (/\bwas due\b|\bwhen will (?:you close it|it be done|you finish it)\b|\bwhen can you close it\b|\bstatus on this\b|\bdays? late now\b|\bput a date on this\b|\bdate is missing\b|\bno date on this\b/i.test(t)) {
    return Object.assign(out, { kind: 'remind', title: ((t.match(/'([^'\n]{3,160})'\s+was due on/i) || [])[1] || '').trim(), from: who,
      due: ((t.match(/was due(?: on)? (\d{1,2} [A-Za-z]{3})/i) || [])[1] || '').trim() });
  }
  m = (lines[0] || '').match(TS_NOTICE_RE);
  if (m) {
    return Object.assign(out, { kind: 'notice', num: m[1], title: m[2].replace(/…$/, '').trim(), status: m[3].trim(),
      due: ((m[3].match(/(?:finish by|moved the date to) (\d{1,2} [A-Za-z]{3})/i) || [])[1] || '') });
  }
  if (/\btask closed\b/i.test(lines[0] || '')) return Object.assign(out, { kind: 'closure', status: lines[0] });
  if (/^(?:done,?\s*)?thanks?\s+\w+(?:,\s*closed)?\W*$/i.test(lines.join(' '))) return Object.assign(out, { kind: 'ack', status: lines.join(' ') });
  if (/^(?:reminder: )?visitor (?:at the gate|still waiting)/i.test(lines[0] || '')) return Object.assign(out, { kind: 'visitor', key: '' });
  if (out.key) return Object.assign(out, { kind: 'assign', title: lines[0] || '', due: ((t.match(/finish by ([^.\n]+)/i) || [])[1] || '').trim() });
  return out;
}
const tsNorm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 40);
const isGroup = jid => /@g\.us$/.test(String(jid || ''));
const VISITOR_OPEN_MS = 12 * 3600000;     // a visitor at the gate is waiting today, not next week
// msgs: [{ id, t, chat, chatName, text, done, doneAt, checked, result }] → one card per task.
// marks: { 'task:<link id>': done time } — a task known only from the daily digest is ticked off under that id.
// A card is done when the task system closed or cancelled it, when it is no longer on the latest daily digest although
// it was due (overdue tasks are always on it), or when every message of it (not counting notices) was ticked off here;
// a new reminder reopens it.
export function buildTaskCards(msgs, marks, now) {
  marks = marks || {}; now = now || Date.now();
  const items = msgs.map(m => Object.assign({ m }, taskMsgInfo(m.text))).sort((a, b) => a.m.t - b.m.t);
  const cards = [];
  const card = () => { const c = { members: [], key: '', num: '', title: '', from: '', due: '', reminders: 0, lastReminder: 0, notices: [], listed: 0 }; cards.push(c); return c; };
  const add = (c, it) => {
    c.members.push(it);
    ['key', 'num', 'title', 'from'].forEach(f => { if (it[f] && !c[f]) c[f] = it[f]; });
    if (it.due) c.due = it.due;
  };
  const first = c => c.members.length ? c.members[0].m.t : 0;
  items.filter(i => i.kind === 'assign').forEach(it => {
    const c = cards.find(c => (it.key && c.key === it.key) || (it.num && c.num === it.num) ||
      // the other copy (link vs number) with the same title — the group's copy can come an hour or two later
      (!(it.key && c.key) && !(it.num && c.num) && tsNorm(it.title) && tsNorm(c.title) === tsNorm(it.title) && Math.abs(first(c) - it.m.t) <= 3 * DAY)) || card();
    add(c, it);
  });
  // The daily digests name every open task with its link: they give titles, and the latest one says which tasks are still open.
  const digests = items.filter(i => i.kind === 'digest');
  const latest = digests[digests.length - 1];
  digests.forEach(d => d.items.forEach(x => {
    let c = cards.find(c => c.key === x.key);
    if (!c && d === latest) { c = card(); c.key = x.key; }
    if (!c) return;
    if (!c.title) c.title = x.title;
    if (!c.from) c.from = x.from;
    if (x.due) c.due = x.due;
    if (d === latest) c.listed = d.m.t;
  }));
  items.filter(i => i.kind === 'remind').forEach(it => {
    let c = (it.key && cards.find(c => c.key === it.key)) || (it.title && cards.find(c => tsNorm(c.title) === tsNorm(it.title)));
    if (!c && !it.key && it.due) {                       // no link: the one task with this due date (and giver)
      const same = cards.filter(c => c.due && dueMs(c.due, now) === dueMs(it.due, now) && (!it.from || !c.from || c.from.toLowerCase() === it.from.toLowerCase()));
      if (same.length === 1) c = same[0];
    }
    if (!c && !it.key) { const n = card(); n.members.push(Object.assign({}, it, { kind: 'nudge' })); n.notices.push({ t: it.m.t, text: String(it.m.text).split('\n')[0] }); return; }
    if (!c) c = card();
    add(c, it);
    c.reminders++; c.lastReminder = Math.max(c.lastReminder, it.m.t);
  });
  items.filter(i => i.kind === 'notice').forEach(it => {
    const stem = tsNorm(it.title);
    const c = cards.find(c => c.num && c.num === it.num) ||
      (stem.length >= 8 && cards.filter(c => c.title && first(c) <= it.m.t && tsNorm(c.title).indexOf(stem) === 0).pop()) || card();
    c.members.push(it);
    if (!c.num) c.num = it.num;
    if (!c.title) c.title = it.title;
    if (it.due) c.due = it.due;
    c.notices.push({ t: it.m.t, text: it.status });
  });
  items.filter(i => ['closure', 'ack', 'visitor', 'other', 'digest'].indexOf(i.kind) !== -1).forEach(it => {
    const c = card();
    add(c, it);
    if (it.kind === 'closure' || it.kind === 'ack') c.notices.push({ t: it.m.t, text: it.status });
  });
  const INFO = ['notice', 'closure', 'ack', 'nudge', 'digest'];
  // A message of the same kind as a newer one ("Scrap rates still not filed — week of …") is replaced by it.
  const stem = it => tsNorm(String(it.m.text || '').split('\n').find(l => l.trim()).replace(/\d+/g, '')).slice(0, 15);
  const newest = {};
  cards.forEach(c => { const o = c.members.length === 1 && c.members[0].kind === 'other' ? c.members[0] : null;
    if (o && stem(o).length >= 10 && (!newest[stem(o)] || newest[stem(o)] < o.m.t)) newest[stem(o)] = o.m.t; });
  return cards.map(c => {
    const only = c.members.length === 1 && c.members[0].kind === 'other' ? c.members[0] : null;
    const replaced = !!(only && stem(only).length >= 10 && newest[stem(only)] > only.m.t);
    const vid = c.key ? 'task:' + c.key : '';
    const main = c.members.find(x => x.kind === 'assign' && x.key) || c.members.find(x => x.kind === 'assign') ||
      c.members.find(x => x.kind === 'remind') || c.members[0];
    const grp = c.members.slice().reverse().find(x => isGroup(x.m.chat) && x.kind === 'assign') || c.members.find(x => isGroup(x.m.chat)) || main;
    const work = c.members.filter(x => INFO.indexOf(x.kind) === -1 && !(x.kind === 'visitor' && now - x.m.t > VISITOR_OPEN_MS));
    c.notices.sort((a, b) => b.t - a.t);
    const shut = c.notices.find(n => /\b(closed|cancell?ed)\b/i.test(n.text));
    const latestShut = shut && c.notices[0] === shut;
    const last = c.members.length ? Math.max(...c.members.map(x => x.m.t)) : (c.listed || 0);
    // Off the latest digest: an overdue task always is on it, so one that is not was closed (or its date moved on).
    const due = dueMs(c.due, now);
    const dropped = !!(latest && c.key && !c.listed && last < latest.m.t && (!due || due < latest.m.t) && now - latest.m.t < 36 * 3600000);
    const ticked = vid && marks[vid] ? marks[vid] : 0;
    const userDone = work.length ? work.every(x => x.m.done) : !!ticked || !c.listed;
    const open = !latestShut && !dropped && !userDone && !replaced;
    const ts = c.members.map(x => x.m.t);
    const reco = main && main.kind === 'assign' && main.key ? parseRecoTask(main.m.text) : null;
    const auto = replaced ? 'Replaced by a newer message of the same kind'
      : latestShut ? 'Closed in the task system: ' + shut.text
      : dropped ? 'No longer on the task system\'s daily list of open tasks — closed there, or its date moved'
      : !work.length && !c.listed ? (c.members[0] && c.members[0].kind === 'nudge' ? 'A reminder without its task link — the task itself is on its own card'
        : c.members[0] && c.members[0].kind === 'visitor' ? 'A visitor at the gate (more than 12 hours ago)' : 'A notice from the task system — nothing to answer') : '';
    return { id: main ? main.m.id : vid, ids: c.members.map(x => x.m.id).concat(vid ? [vid] : []), t: ts.length ? Math.min(...ts) : c.listed, last,
      chat: grp ? grp.m.chat : '', quote: grp ? grp.m.id : '', chatName: grp ? grp.m.chatName : '',
      text: main ? String(main.m.text || '').slice(0, 4000) : '', kind: main ? main.kind : 'digest', num: c.num, key: c.key,
      url: c.key ? 'https://tools.xpertpack.in/tasks/t/' + c.key : '', title: c.title, from: c.from, due: c.due,
      reminders: c.reminders, lastReminder: c.lastReminder, notices: c.notices, listed: c.listed,
      where: [...new Set(c.members.map(x => isGroup(x.m.chat) ? x.m.chatName : 'direct chat'))].concat(c.listed && !c.members.length ? ['daily digest'] : []),
      reco: reco && (reco.rows.length || reco.notes.some(n => n.docs.length)) ? reco : null, noCheck: !main,
      done: !open, doneAt: open ? 0 : replaced ? newest[stem(only)] : latestShut ? shut.t : dropped ? latest.m.t : Math.max(0, ticked, ...work.map(x => x.m.doneAt || 0), ...c.notices.map(n => n.t), ...(work.length ? [] : ts)),
      auto, checked: main ? main.m.checked || 0 : 0, result: main ? main.m.result || null : null };
  });
}

async function mgmtGroups(env) {
  return (await env.DB.prepare("SELECT jid, name FROM chats WHERE kind = 'group' AND name IS NOT NULL").all()).results
    .filter(g => MGMT_GROUP_RE.test(g.name));
}
// rows: messages with done state, ERP answer and flag (see getMgmtTasks). Hitesh Sir's number: one card per message.
// The task number: its group and direct-chat messages and every task-system message (flag tasksys) as one card per task.
export function mgmtSources(rows, pns, names, now, marks) {
  const keep = now - MGMT_DONE_DAYS * DAY;
  const sources = MGMT_SOURCES.map(s => ({ key: s.key, phone: s.phone, label: s.label, hello: s.hello, tasks: [] }));
  const tsk = sources.find(s => s.key === 'tasks'), msgs = [];
  for (const r of rows) {
    // GPS messages (also "GPS offline" tasks) are never shown on the dashboard, whoever sends them.
    if (!String(r.text || '').trim() || isNoise({ text: r.text, chat_name: names[r.chat] || '' })) continue;
    const phone = (String(r.sender_phone || '').replace(/\D/g, '') || digits(r.sender) || pns[bare(r.sender)] || '').slice(-10);
    const src = /tasksys/.test(r.reasons || '') ? tsk : sources.find(s => s.phone === phone);
    if (!src) continue;
    let result = null;
    try { result = r.result ? JSON.parse(r.result) : null; } catch (e) { result = null; }
    const doneAt = Math.max(r.done_at || 0, r.flag_done || 0);
    const m = { id: r.id, t: r.t, chat: r.chat, chatName: names[r.chat] || (isGroup(r.chat) ? 'Group' : 'Direct chat'), text: String(r.text).slice(0, 4000),
                done: !!doneAt, doneAt, checked: r.checked || 0, result };
    if (src === tsk) msgs.push(m);
    else if (!m.done || m.doneAt >= keep) src.tasks.push(m);
  }
  tsk.tasks = buildTaskCards(msgs, marks || {}, now).filter(c => !c.done || c.doneAt >= keep).sort((a, b) => (b.last || b.listed) - (a.last || a.listed));
  return sources;
}
// The page: Hitesh Sir's tasks and the task system's tasks, newest first, with ERP's last answer. Done ones stay MGMT_DONE_DAYS.
export async function getMgmtTasks(env) {
  const groups = await mgmtGroups(env);
  const now = Date.now(), keep = now - MGMT_DONE_DAYS * DAY;
  // The two numbers' direct chats: by phone number, or by the LID the contact list ties to it.
  const lids = (await env.DB.prepare("SELECT jid FROM contacts WHERE jid LIKE '%@lid' AND (pn LIKE ? OR pn LIKE ?)")
    .bind('%' + MGMT_SOURCES[0].phone, '%' + MGMT_SOURCES[1].phone).all()).results.map(c => c.jid);
  const chats = groups.map(g => g.jid).concat(MGMT_SOURCES.map(s => '91' + s.phone + '@s.whatsapp.net'), lids);
  const rows = (await env.DB.prepare('SELECT m.id, m.t, m.chat, m.sender, m.sender_phone, m.text, k.done_at, k.checked, k.result, f.done_at AS flag_done, f.reasons ' +
    'FROM messages m LEFT JOIN mgmt_tasks k ON k.msg_id = m.id LEFT JOIN flags f ON f.msg_id = m.id WHERE m.from_me = 0 AND ' +
    "(m.chat IN (SELECT value FROM json_each(?)) OR (f.reasons LIKE '%tasksys%' AND (f.done_at IS NULL OR f.done_at > ?))) ORDER BY m.t DESC LIMIT 3000")
    .bind(JSON.stringify(chats), keep).all()).results;
  // A sender known only by its LID: the contact list knows its phone number.
  const senders = [...new Set(rows.filter(r => !r.sender_phone && /@lid$/.test(r.sender || '')).map(r => bare(r.sender)))];
  const pns = {};
  if (senders.length) {
    (await env.DB.prepare('SELECT jid, pn FROM contacts WHERE pn IS NOT NULL AND jid IN (SELECT value FROM json_each(?))').bind(JSON.stringify(senders)).all())
      .results.forEach(c => { pns[c.jid] = String(c.pn).replace(/\D/g, ''); });
  }
  const names = {};
  (await env.DB.prepare('SELECT jid, name FROM chats WHERE jid IN (SELECT value FROM json_each(?))').bind(JSON.stringify([...new Set(rows.map(r => r.chat))])).all())
    .results.forEach(c => { names[c.jid] = c.name || ''; });
  const marks = {};
  (await env.DB.prepare("SELECT msg_id, done_at FROM mgmt_tasks WHERE msg_id LIKE 'task:%' AND done_at IS NOT NULL").all()).results
    .forEach(x => { marks[x.msg_id] = x.done_at; });
  return { groups: groups.map(g => g.name), erp: { connected: !!erpToken(env), base: ERP_BASE }, checkMs: MGMT_CHECK_MS,
           sources: mgmtSources(rows, pns, names, now, marks) };
}

async function runMgmtCheck(env, id) {
  const m = await env.DB.prepare('SELECT id, text FROM messages WHERE id = ?').bind(String(id || '')).first();
  if (!m) throw new Error('This message is no longer on the dashboard — please refresh the page.');
  const result = await checkMgmtTask(env, m.text);
  await env.DB.prepare('INSERT INTO mgmt_tasks (msg_id, checked, result) VALUES (?, ?, ?) ' +
    'ON CONFLICT(msg_id) DO UPDATE SET checked = excluded.checked, result = excluded.result').bind(m.id, result.checked, JSON.stringify(result)).run();
  return result;
}
// A card's messages: done here, and — for the task system's messages — on the Priority / report lists too.
async function markMgmtTasks(env, ids, done) {
  const list = (Array.isArray(ids) ? ids : [ids]).map(String).filter(Boolean).slice(0, 200);
  if (!list.length) return 0;
  const at = done ? Date.now() : null;
  await env.DB.batch(list.map(id => env.DB.prepare('INSERT INTO mgmt_tasks (msg_id, done_at) VALUES (?, ?) ' +
    'ON CONFLICT(msg_id) DO UPDATE SET done_at = excluded.done_at').bind(id, at))
    .concat([env.DB.prepare('UPDATE flags SET done_at = ? WHERE msg_id IN (SELECT value FROM json_each(?))').bind(at, JSON.stringify(list))]));
  return list.length;
}
// Cron: new tasks get their ERP answer before anyone opens the page.
export async function checkNewMgmtTasks(env) {
  if (!erpToken(env)) return 0;
  const d = await getMgmtTasks(env);
  const fresh = d.sources.flatMap(s => s.tasks).filter(t => !t.done && !t.checked && !t.noCheck).slice(0, MGMT_CRON_PER_RUN);
  for (const t of fresh) { try { await runMgmtCheck(env, t.id); } catch (e) { /* asked again on the next run */ } }
  return fresh.length;
}

// ===================================================================
// Report for the directors — what came in, what was handled, how fast
// ===================================================================
function kindOf(reasons) {
  const r = String(reasons).split(' ');
  if (r.indexOf('tasksys') !== -1) return 'task';
  if (r.indexOf('owner') !== -1) return 'owner';
  return 'zaroori';
}

// month: 'yyyy-mm' (IST). Day-by-day counts plus totals and response times.
async function getReport(env, month) {
  if (!/^\d{4}-\d{2}$/.test(String(month || ''))) month = dayKey(Date.now()).slice(0, 7);
  const start = parseDay(month + '-01');
  const [y, m] = month.split('-').map(Number);
  const end = parseDay((m === 12 ? (y + 1) + '-01' : y + '-' + String(m + 1).padStart(2, '0')) + '-01');
  const flags = (await env.DB.prepare(
    'SELECT f.msg_id, f.t, f.reasons, f.done_at, m.text FROM flags f LEFT JOIN messages m ON m.id = f.msg_id ' +
    'WHERE (f.t >= ? AND f.t < ?) OR (f.done_at >= ? AND f.done_at < ?)').bind(start, end, start, end).all()).results;
  const tasks = (await env.DB.prepare(
    "SELECT created, done_at, status, due FROM tasks WHERE status != 'Cancelled' AND ((created >= ? AND created < ?) OR (done_at >= ? AND done_at < ?))"
  ).bind(start, end, start, end).all()).results;
  const replies = (await env.DB.prepare("SELECT sent_at FROM outbox WHERE status = 'sent' AND fwd_msg IS NULL AND sent_at >= ? AND sent_at < ?")
    .bind(start, end).all()).results;

  const days = {};
  const day = k => days[k] || (days[k] = { day: k, zIn: 0, zDone: 0, oIn: 0, oDone: 0, tIn: 0, tDone: 0, wIn: 0, wDone: 0, replies: 0 });
  const inRange = t => t >= start && t < end;
  const seenTask = {}, closeHours = [];
  // Task-system reminders repeat daily: count each task once, on the day its first reminder came.
  const firstReminder = {};
  flags.filter(f => kindOf(f.reasons) === 'task').forEach(f => {
    const k = taskKey(f.text) || f.msg_id;
    if (!firstReminder[k] || f.t < firstReminder[k].t) firstReminder[k] = f;
  });
  for (const f of flags) {
    const kind = kindOf(f.reasons);
    if (kind === 'task') {
      const k = taskKey(f.text) || f.msg_id;
      if (firstReminder[k] === f && inRange(f.t)) day(dayKey(f.t)).tIn++;
      if (f.done_at && inRange(f.done_at) && !seenTask[k]) { seenTask[k] = 1; day(dayKey(f.done_at)).tDone++; }
      continue;
    }
    const pre = kind === 'owner' ? 'o' : 'z';
    if (inRange(f.t)) day(dayKey(f.t))[pre + 'In']++;
    if (f.done_at && inRange(f.done_at)) {
      day(dayKey(f.done_at))[pre + 'Done']++;
      if (f.done_at >= f.t) closeHours.push((f.done_at - f.t) / 3600000);
    }
  }
  for (const t of tasks) {
    if (inRange(t.created)) day(dayKey(t.created)).wIn++;
    if (t.status === 'Done' && t.done_at && inRange(t.done_at)) day(dayKey(t.done_at)).wDone++;
  }
  for (const r of replies) day(dayKey(r.sent_at)).replies++;

  const list = Object.keys(days).sort().map(k => days[k]);
  const sum = key => list.reduce((a, d) => a + d[key], 0);
  closeHours.sort((a, b) => a - b);
  const median = closeHours.length ? closeHours[Math.floor(closeHours.length / 2)] : 0;
  const within = h => closeHours.filter(x => x <= h).length;

  // Open right now (not just this month): what is still waiting.
  const openNow = (await env.DB.prepare('SELECT reasons, text FROM flags f LEFT JOIN messages m ON m.id = f.msg_id WHERE f.done_at IS NULL').all()).results;
  const openTasks = new Set(openNow.filter(f => kindOf(f.reasons) === 'task').map(f => taskKey(f.text) || f.text));
  const wl = await env.DB.prepare("SELECT SUM(status = 'Open') AS open, SUM(status = 'Open' AND due < ?) AS overdue FROM tasks").bind(dayKey(Date.now())).first();
  return {
    month, days: list,
    totals: { zIn: sum('zIn'), zDone: sum('zDone'), oIn: sum('oIn'), oDone: sum('oDone'), tIn: sum('tIn'), tDone: sum('tDone'),
              wIn: sum('wIn'), wDone: sum('wDone'), replies: sum('replies') },
    speed: { handled: closeHours.length, medianHours: Math.round(median * 10) / 10, sameDay: within(24), within3Days: within(72) },
    openNow: { zaroori: openNow.filter(f => kindOf(f.reasons) === 'zaroori').length,
               owner: openNow.filter(f => kindOf(f.reasons) === 'owner').length, task: openTasks.size,
               workList: (wl && wl.open) || 0, workListOverdue: (wl && wl.overdue) || 0 }
  };
}

function csvCell(v) {
  const s = String(v === null || v === undefined ? '' : v);
  return /[",\n\r]/.test(s) || /^[=+\-@]/.test(s) ? '"' + (/^[=+\-@]/.test(s) ? "'" : '') + s.replace(/"/g, '""') + '"' : s;
}
function istTime(ms) { return ms ? new Date(ms + IST).toISOString().slice(0, 16).replace('T', ' ') : ''; }

// Everything that ever came onto a list, and the whole Work List — for Excel. BOM so Excel reads Hindi.
async function exportCsv(env, which) {
  let rows;
  if (which === 'worklist') {
    const r = (await env.DB.prepare('SELECT * FROM tasks ORDER BY created').all()).results;
    rows = [['Added', 'Source', 'Type', 'Party', 'Work', 'Due', 'Team', 'Status', 'Done at', 'Days taken', 'Sent to team', 'Note', 'From message']]
      .concat(r.map(t => [istTime(t.created), t.source, t.type, t.party, t.kaam, t.due, t.team, t.status, istTime(t.done_at),
        t.done_at ? Math.round((t.done_at - t.created) / 864e5 * 10) / 10 : '', t.notified, t.note, t.message]));
  } else {
    const r = (await env.DB.prepare(
      'SELECT f.msg_id, f.t, f.reasons, f.done_at, m.sender_name, m.sender_phone, m.text, c.name AS chat_name, f.chat ' +
      'FROM flags f LEFT JOIN messages m ON m.id = f.msg_id LEFT JOIN chats c ON c.jid = f.chat ORDER BY f.t').all()).results;
    const rep = {};
    (await env.DB.prepare("SELECT quote, sent_at, text FROM outbox WHERE status = 'sent'").all()).results
      .forEach(o => { if (o.quote) rep[o.quote] = o; });
    rows = [['Received', 'List', 'Why', 'Group / chat', 'From', 'Owner', 'Message', 'Task id', 'Marked done', 'Hours taken', 'Reply sent', 'Reply']]
      .concat(r.map(f => {
        const kind = kindOf(f.reasons);
        return [istTime(f.t), kind === 'task' ? 'Task List' : kind === 'owner' ? 'Owners' : 'Priority', f.reasons,
          f.chat_name || f.chat, f.sender_name || (f.sender_phone ? '+' + f.sender_phone : ''), ownerOf(f.sender_phone),
          f.text, kind === 'task' ? taskKey(f.text) : '', istTime(f.done_at),
          f.done_at && f.done_at >= f.t ? Math.round((f.done_at - f.t) / 36e5 * 10) / 10 : '',
          rep[f.msg_id] ? istTime(rep[f.msg_id].sent_at) : '', rep[f.msg_id] ? rep[f.msg_id].text : ''];
      }));
  }
  return '\ufeff' + rows.map(r => r.map(csvCell).join(',')).join('\r\n');
}

// One row per chat that still has an open Priority payment item; marking the items done drops the chat.
export function paymentChats(rows) {
  const by = {};
  rows.forEach(f => {
    const r = String(f.reasons || '').split(' ');
    if (f.done_at || r.indexOf('payment') === -1 || kindOf(f.reasons) !== 'zaroori') return;
    const group = /@g\.us$/.test(String(f.chat));
    let name;
    if (group) name = f.chat_name || 'Group …' + String(f.chat).split('@')[0].slice(-6);
    else {
      const phone = digits(f.chat) || (f.from_me ? '' : f.sender_phone) || '';
      const who = f.chat_name || (f.from_me ? '' : f.sender_name) || '';
      name = phone ? (who && who.replace(/\D/g, '') !== phone ? who + ' (+' + phone + ')' : '+' + phone) : (who || prettyJid(f.chat));
    }
    const c = by[f.chat] || (by[f.chat] = { name, type: group ? 'Group' : 'Direct', count: 0, latest: 0 });
    c.count++;
    if (f.t > c.latest) c.latest = f.t;
  });
  return Object.values(by).sort((a, b) => b.latest - a.latest);
}
async function exportPayments(env) {
  const r = (await env.DB.prepare(
    'SELECT f.chat, f.t, f.reasons, f.done_at, m.from_me, m.sender_name, m.sender_phone, c.name AS chat_name ' +
    'FROM flags f LEFT JOIN messages m ON m.id = f.msg_id LEFT JOIN chats c ON c.jid = f.chat WHERE f.done_at IS NULL').all()).results;
  const rows = [['Group / chat', 'Type', 'Pending payment messages', 'Latest message']]
    .concat(paymentChats(r).map(c => [c.name, c.type, c.count, istTime(c.latest)]));
  return '\ufeff' + rows.map(r => r.map(csvCell).join(',')).join('\r\n');
}

// ===================================================================
// Names sync (cron + button)
// ===================================================================
export async function syncNames(env, withContacts) {
  const groups = (await wa(env, 'GET', '/groups') || []).filter(g => g && g.id)
    .map(g => ({ jid: g.id, name: String(g.name || g.subject || '').trim() }));
  if (groups.length) {
    await env.DB.prepare(
      "INSERT INTO chats (jid, name, kind) SELECT json_extract(value, '$.jid'), NULLIF(json_extract(value, '$.name'), ''), 'group' " +
      "FROM json_each(?) WHERE true ON CONFLICT(jid) DO UPDATE SET name = COALESCE(excluded.name, chats.name)"
    ).bind(JSON.stringify(groups)).run();
  }
  if (withContacts) {
    const contacts = await wa(env, 'GET', '/contacts') || [];
    const list = [];
    contacts.forEach(c => {
      const nm = c && (c.name || c.verifiedName || c.notify);
      const pn = digits(c.id) || null;
      if (nm) [bare(c.id), bare(c.lid)].filter(Boolean).forEach(j => list.push({ jid: j, name: String(nm).slice(0, 100), pn }));
    });
    for (let i = 0; i < list.length; i += 1000) {
      await env.DB.prepare(
        "INSERT INTO contacts (jid, name, pn) SELECT json_extract(value, '$.jid'), json_extract(value, '$.name'), json_extract(value, '$.pn') " +
        'FROM json_each(?) WHERE true ON CONFLICT(jid) DO UPDATE SET name = excluded.name, pn = COALESCE(excluded.pn, contacts.pn)')
        .bind(JSON.stringify(list.slice(i, i + 1000))).run();
    }
    await env.DB.prepare(
      "UPDATE chats SET name = (SELECT name FROM contacts WHERE contacts.jid = chats.jid) " +
      "WHERE kind = 'personal' AND EXISTS (SELECT 1 FROM contacts WHERE contacts.jid = chats.jid)").run();
  }
  await setSetting(env, 'names_synced', Date.now());
  return groups.length;
}

// ===================================================================
// Morning / evening summary to the office number itself
// ===================================================================
// The task-system link's id: one reminder card per task, however many days it is repeated.
export function taskKey(text) {
  const m = String(text || '').match(/tools\.xpertpack\.in\/tasks\/t\/([A-Za-z0-9_-]+)/i);
  return m ? m[1] : '';
}

export function briefText(d, kind) {
  const today = dayKey(d.now), tomorrow = dayKey(d.now + DAY);
  const open = d.tasks.filter(t => t.status === 'Open');
  const overdue = open.filter(t => t.due && t.due < today);
  const dueToday = open.filter(t => !t.due || t.due === today);
  const dueTomorrow = open.filter(t => t.due === tomorrow);
  const doneToday = d.tasks.filter(t => t.status === 'Done' && t.doneAt && dayKey(t.doneAt) === today);
  const dm = key => key ? key.slice(8, 10) + '-' + key.slice(5, 7) : '';
  const taskLine = t => '• ' + (t.party ? '*' + t.party + '* — ' : '') + t.kaam.slice(0, 120) +
    (t.team && t.team !== 'Self' ? ' [' + t.team + ']' : '') + (t.due && t.due < today ? ' (due ' + dm(t.due) + ')' : '');
  const section = (title, items, fn, cap) => {
    if (!items.length) return [];
    const out = ['', title + ' (' + items.length + ')'];
    items.slice(0, cap).forEach(x => out.push(fn(x)));
    if (items.length > cap) out.push('…and ' + (items.length - cap) + ' more');
    return out;
  };
  const allOpen = (d.flags || []).filter(f => !f.done);
  const openFlags = allOpen.filter(f => f.reasons.indexOf('tasksys') === -1 && f.reasons.indexOf('owner') === -1 && f.reasons.length);
  const taskKeys = new Set(allOpen.filter(f => f.reasons.indexOf('tasksys') !== -1).map(f => taskKey(f.text) || f.id));
  const ownerOpen = allOpen.filter(f => f.reasons.indexOf('owner') !== -1);
  const fcount = k => openFlags.filter(f => f.reasons.indexOf(k) !== -1).length;
  const flagLine = f => '• *' + f.chat + '* — ' + f.who + ': "' + f.text.replace(/\s+/g, ' ').slice(0, 80) + '"';
  const zaroori = openFlags.length
    ? ['', '⭐ *Priority pending: ' + openFlags.length + '* (mentions ' + fcount('tag') + ' · Neeraj ' + fcount('neeraj') + ' · payment ' + fcount('payment') + ')']
        .concat(openFlags.slice(0, 12).map(flagLine), openFlags.length > 12 ? ['…and ' + (openFlags.length - 12) + ' more'] : [])
    : [];
  const extra = [];
  if (taskKeys.size) extra.push('📋 Open tasks: ' + taskKeys.size);
  if (ownerOpen.length) extra.push('👑 Owner messages pending: ' + ownerOpen.length);
  const extraLines = extra.length ? [''].concat(extra) : [];
  let L = [];
  if (kind === 'morning') {
    L.push('☀️ *Good morning — today\'s Work List* (' + dm(today) + ')');
    L = L.concat(extraLines, zaroori, section('⏰ *Overdue*', overdue, taskLine, 10), section('📌 *Due today*', dueToday, taskLine, 15));
    if (!overdue.length && !dueToday.length && !openFlags.length) L.push('', 'All clear ✅');
  } else {
    L.push('🌆 *Daily review* — ' + dm(today));
    L.push('✅ Completed today: ' + doneToday.length + '   📝 Work List open: ' + open.length);
    L = L.concat(extraLines, zaroori, section('⏰ *Overdue*', overdue, taskLine, 10), section('📌 *Still due today*', dueToday, taskLine, 10),
      section('🗓️ *Due tomorrow*', dueTomorrow, taskLine, 10));
  }
  return L.join('\n');
}

async function sendBrief(env, kind) {
  const d = await getInbox(env, kind === 'morning' ? 2 : 1);
  const me = await getMe(env);
  const num = String(me.pn || '').split('@')[0];
  if (!num) throw new Error('Office number not known yet.');
  await wa(env, 'POST', '/send-message', { to: '+' + num, text: briefText(d, kind) });
  return true;
}

// ===================================================================
// Setup panel
// ===================================================================
async function getSetup(env, origin) {
  const token = await secretSetting(env, 'webhook_token');
  let status = 'unknown';
  try { status = String((await wa(env, 'GET', '/status')).status || 'unknown'); } catch (e) { status = 'error: ' + e.message; }
  const counts = await env.DB.prepare(
    'SELECT (SELECT COUNT(*) FROM messages) AS msgs, (SELECT MAX(received_at) FROM messages) AS last, ' +
    "(SELECT COUNT(*) FROM chats WHERE kind = 'group') AS groups, (SELECT COUNT(*) FROM contacts) AS contacts").first();
  return {
    webhookUrl: origin + '/webhook?token=' + token, scriptUrl: origin + '/wa-sync.user.js', status,
    briefs: (await getSetting(env, 'briefs')) === 'on',
    webSync: (await env.DB.prepare("SELECT MAX(received_at) AS r FROM messages WHERE event = 'wa-web'").first()).r || 0,
    msgs: counts.msgs, lastArrival: counts.last || 0, groups: counts.groups, contacts: counts.contacts,
    namesSynced: Number(await getSetting(env, 'names_synced')) || 0,
    cloud: await cloudRunner(env)
  };
}

// WhatsApp Web on GitHub (scripts/wa-web-runner.mjs): its last state, and while it waits to be
// linked, the code to enter on the office phone (WhatsApp shows a code for a few minutes only).
export async function cloudRunner(env) {
  const read = async k => { try { return JSON.parse((await getSetting(env, k)) || 'null'); } catch (e) { return null; } };
  const r = await read('wa_runner');
  if (!r || !r.state) return null;
  const out = { state: String(r.state), at: Number(r.at) || 0, okAt: Number(r.okAt) || 0, added: Number(r.added) || 0,
    refused: Number(r.refused) || 0, sent: Number(r.sent) || 0, waiting: Number(r.waiting) || 0 };
  const pair = await read('wa_pair');
  if (out.state === 'pairing' && pair && pair.code && Date.now() - Number(pair.at) < 10 * 60000 && Date.now() - out.at < 10 * 60000) {
    out.code = String(pair.code);
    out.codeAt = Number(pair.at);
    out.tail = String(pair.tail || '');
  }
  // A QR code changes about every 20 seconds; one older than a minute no longer links anything.
  if (out.state === 'pairing' && pair && /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(String(pair.qr || '')) && Date.now() - Number(pair.at) < 60000) {
    out.qr = String(pair.qr);
    out.tail = String(pair.tail || '');
  }
  if (r.tail && !out.tail) out.tail = String(r.tail);
  return out;
}

// ===================================================================
// RPC — the dashboard's only door to the data
// ===================================================================
const RPC = {
  getWaInbox: (env, a) => getInbox(env, a[0]),
  markWaFlags: (env, a) => markFlags(env, a[0], a[1] !== false),
  queueWaReply: (env, a) => queueReply(env, a[0]),
  sendWaReplyNow: (env, a) => sendReplyNow(env, a[0]),
  getWaChat: (env, a) => getChat(env, a[0], a[1]),
  getWaContext: (env, a) => getContext(env, a[0]),
  getWaReport: (env, a) => getReport(env, a[0]),
  searchWa: (env, a) => searchChats(env, a[0], a[1]),
  markWaChatsSeen: (env, a) => markSeen(env, a[0]),
  clearWaChatTags: (env, a) => clearTags(env, a[0], a[1]),
  setWaChatMuted: (env, a) => setMuted(env, a[0], a[1]),
  setWaChatCategory: (env, a) => setCategory(env, a[0], a[1]),
  addWaTask: (env, a) => addTask(env, a[0]),
  updateWaTask: (env, a) => updateTask(env, a[0], a[1]),
  sendWaTaskToTeam: (env, a) => sendToTeam(env, a[0], a[1], a[2], a[3]),
  sendWaBriefNow: (env, a) => sendBrief(env, a[0] === 'morning' ? 'morning' : 'evening'),
  getWaSetup: (env, a, origin) => getSetup(env, origin),
  getWaCloud: (env) => cloudRunner(env),
  setWaBriefs: async (env, a) => { await setSetting(env, 'briefs', a[0] ? 'on' : 'off'); return true; },
  syncWaNames: (env) => syncNames(env, true),
  // Security: auto-lock time and fingerprint sign-in (see the Login section)
  getWaSecurity: (env) => getSecurity(env),
  setWaLockMinutes: async (env, a) => { await setSetting(env, 'lock_minutes', lockMinutes(a[0])); return lockMinutes(a[0]); },
  touchWa: () => true,
  getWaReco: (env) => getReco(env),
  findErpDocs: (env, a) => findErpDocs(env, a[0]),
  getDocSendInfo: (env, a) => docSendInfo(env, a[0], a[1]),
  sendErpDocToGroup: (env, a) => sendErpDoc(env, a[0]),
  getPaymentAdvices: (env, a) => getPaymentAdvices(env, a[0], a[1]),
  getMgmtTasks: (env) => getMgmtTasks(env),
  checkMgmtTask: (env, a) => runMgmtCheck(env, a[0]),
  markMgmtTasks: (env, a) => markMgmtTasks(env, a[0], a[1] !== false),
  getClaudeRequests: (env) => getRequests(env),
  addClaudeRequest: (env, a) => addRequest(env, a[0], a[1]),
  cancelClaudeRequest: (env, a) => cancelRequest(env, a[0]),
  passkeyRegOptions: (env, a, origin) => passkeyRegOptions(env, a[0], origin),
  passkeyRegister: (env, a, origin) => passkeyRegister(env, a[0], origin),
  removePasskey: async (env, a) => { await env.DB.prepare('DELETE FROM passkeys WHERE id = ?').bind(String(a[0] || '')).run(); return true; }
};

// ===================================================================
// Login
// ===================================================================
async function hmac(env, msg) {
  const secret = await secretSetting(env, 'session_secret');
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(msg));
  return Array.from(new Uint8Array(sig), b => b.toString(16).padStart(2, '0')).join('');
}

// Sessions. The cookie only names a row in `sessions`; the row is what makes it valid. Locking
// deletes the row, and a session nobody has used for the auto-lock time (plus a few minutes'
// grace for the browser's own timer) is refused here even if the browser never sent the lock.
export const LOCK_CHOICES = [5, 10, 15, 30, 60];
const LOCK_GRACE_MIN = 5;
function lockMinutes(v) { const n = Number(v); return LOCK_CHOICES.indexOf(n) !== -1 ? n : 15; }
function sessionCookie(value, maxAge) {
  return 'xpwa=' + value + '; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=' + maxAge;
}
async function newSession(env, via) {
  const id = randomHex(18), now = Date.now();
  await env.DB.prepare('INSERT INTO sessions (id, created, last_active, via) VALUES (?, ?, ?, ?)').bind(id, now, now, via).run();
  return sessionCookie(encodeURIComponent(id + '.' + await hmac(env, 'sess:' + id)), SESSION_DAYS * 86400);
}
async function getSession(req, env) {
  const m = (req.headers.get('cookie') || '').match(/(?:^|;\s*)xpwa=([^;]+)/);
  if (!m) return null;
  const [id, sig] = decodeURIComponent(m[1]).split('.');
  if (!id || !sig || !safeEq(sig, await hmac(env, 'sess:' + id))) return null;
  const s = await env.DB.prepare("SELECT id, created, last_active, (SELECT v FROM settings WHERE k = 'lock_minutes') AS lm " +
    'FROM sessions WHERE id = ?').bind(id).first();
  if (!s) return null;
  const now = Date.now();
  if (now - s.created > SESSION_DAYS * DAY || now - s.last_active > (lockMinutes(s.lm) + LOCK_GRACE_MIN) * 60000) {
    await env.DB.prepare('DELETE FROM sessions WHERE id = ?').bind(id).run();
    return null;
  }
  return s;
}
// The dashboard says when someone is really using it (mouse, keyboard, or Windows reporting the
// user active) — the three-minute auto-refresh on its own does not keep a session open.
async function touchSession(env, s) {
  const now = Date.now();
  if (now - s.last_active > 30000) await env.DB.prepare('UPDATE sessions SET last_active = ? WHERE id = ?').bind(now, s.id).run();
}
async function endSession(req, env) {
  const s = await getSession(req, env);
  if (s) await env.DB.prepare('DELETE FROM sessions WHERE id = ?').bind(s.id).run();
}

async function loginBlocked(env) {
  const fails = JSON.parse((await getSetting(env, 'login_fails')) || '{"n":0,"t":0}');
  return fails.n >= 10 && Date.now() - fails.t < 15 * 60000;
}
async function loginFailed(env) {
  const fails = JSON.parse((await getSetting(env, 'login_fails')) || '{"n":0,"t":0}');
  const n = Date.now() - fails.t < 15 * 60000 ? fails.n + 1 : 1;
  await setSetting(env, 'login_fails', JSON.stringify({ n, t: Date.now() }));
  await new Promise(r => setTimeout(r, 800));
}
const TOO_MANY = 'Too many failed attempts — please try again in 15 minutes.';

async function login(req, env) {
  if (await loginBlocked(env)) return loginPage(env, TOO_MANY, 429);
  const form = await req.formData();
  const pw = String(form.get('password') || '');
  if (!env.DASHBOARD_PASSWORD || !safeEq(pw, env.DASHBOARD_PASSWORD)) {
    await loginFailed(env);
    return loginPage(env, 'Incorrect password.', 401);
  }
  await setSetting(env, 'login_fails', JSON.stringify({ n: 0, t: 0 }));
  return new Response(null, { status: 303, headers: { Location: '/', 'Set-Cookie': await newSession(env, 'password') } });
}

// ===================================================================
// Fingerprint sign-in — WebAuthn passkeys on Windows Hello
// ===================================================================
// The laptop keeps the private key in its security chip and only uses it after Windows Hello has
// checked the fingerprint (or the Windows Hello PIN). The dashboard stores the public key and
// checks each sign-in's signature against it.
const PK_ALGS = {
  '-7': { imp: { name: 'ECDSA', namedCurve: 'P-256' }, ver: { name: 'ECDSA', hash: 'SHA-256' } },
  '-257': { imp: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, ver: { name: 'RSASSA-PKCS1-v1_5' } }
};
export function b64u(bytes) {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function unb64u(s) {
  s = String(s || '').replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const bin = atob(s), out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
async function sha256(bytes) { return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)); }
// WebAuthn sends ECDSA signatures DER-encoded; WebCrypto wants r and s side by side.
export function derToRaw(der) {
  const bad = () => { throw new Error('Unreadable signature.'); };
  if (der[0] !== 0x30) bad();
  let i = der[1] & 0x80 ? 2 + (der[1] & 0x7f) : 2;
  const out = new Uint8Array(64);
  for (let k = 0; k < 2; k++) {
    if (der[i] !== 0x02) bad();
    const len = der[i + 1];
    let v = der.subarray(i + 2, i + 2 + len);
    i += 2 + len;
    while (v.length > 32 && v[0] === 0) v = v.subarray(1);
    if (v.length > 32) bad();
    out.set(v, k * 32 + 32 - v.length);
  }
  return out;
}
async function newChallenge(env, kind) {
  const now = Date.now();
  await env.DB.prepare('DELETE FROM challenges WHERE exp < ?').bind(now).run();
  const live = await env.DB.prepare('SELECT COUNT(*) AS n FROM challenges').first();
  if (live.n > 50) throw new Error('Too many sign-in attempts — please wait two minutes.');
  const c = b64u(crypto.getRandomValues(new Uint8Array(32)));
  await env.DB.prepare('INSERT INTO challenges (c, kind, exp) VALUES (?, ?, ?)').bind(c, kind, now + 120000).run();
  return c;
}
// Checks what the browser signed: the right kind of request, from this dashboard, answering a
// challenge we issued (each one works once), and with the fingerprint actually verified.
async function checkCeremony(env, kind, clientDataB64, authDataB64, origin) {
  const clientData = unb64u(clientDataB64), authData = unb64u(authDataB64);
  let cd;
  try { cd = JSON.parse(new TextDecoder().decode(clientData)); } catch (e) { throw new Error('Unreadable sign-in data.'); }
  if (cd.type !== (kind === 'reg' ? 'webauthn.create' : 'webauthn.get')) throw new Error('Wrong kind of request.');
  if (cd.origin !== origin) throw new Error('This request did not come from the dashboard.');
  const used = await env.DB.prepare('DELETE FROM challenges WHERE c = ? AND kind = ? AND exp > ? RETURNING c')
    .bind(String(cd.challenge || ''), kind, Date.now()).first();
  if (!used) throw new Error('This request has expired — please try again.');
  if (authData.length < 37) throw new Error('Unreadable sign-in data.');
  const rpHash = await sha256(new TextEncoder().encode(new URL(origin).hostname));
  if (!rpHash.every((b, i) => b === authData[i])) throw new Error('This fingerprint belongs to a different website.');
  const flags = authData[32];
  if (!(flags & 1) || !(flags & 4)) throw new Error('Windows Hello did not verify the fingerprint.');
  return { clientData, authData, count: new DataView(authData.buffer, authData.byteOffset + 33, 4).getUint32(0) };
}

async function passkeyOptions(env, origin) {
  const ids = (await env.DB.prepare('SELECT id FROM passkeys').all()).results.map(r => r.id);
  if (!ids.length) throw new Error('No fingerprint has been set up yet — sign in with the password, then add it under Setup.');
  return { challenge: await newChallenge(env, 'login'), rpId: new URL(origin).hostname, ids };
}

async function passkeyLogin(req, env, origin) {
  if (await loginBlocked(env)) return json({ error: TOO_MANY }, 429);
  let b;
  try { b = await req.json(); } catch (e) { return json({ error: 'Unreadable sign-in data.' }, 400); }
  try {
    const pk = await env.DB.prepare('SELECT * FROM passkeys WHERE id = ?').bind(String(b.id || '')).first();
    if (!pk) throw new Error('This fingerprint is not registered for the dashboard.');
    const c = await checkCeremony(env, 'login', b.clientDataJSON, b.authenticatorData, origin);
    if (pk.sign_count && c.count <= pk.sign_count) throw new Error('This sign-in was refused (security counter mismatch).');
    const a = PK_ALGS[String(pk.alg)];
    const key = await crypto.subtle.importKey('spki', unb64u(pk.pk), a.imp, false, ['verify']);
    const data = new Uint8Array(c.authData.length + 32);
    data.set(c.authData);
    data.set(await sha256(c.clientData), c.authData.length);
    const sig = unb64u(b.signature);
    if (!(await crypto.subtle.verify(a.ver, key, pk.alg === -7 ? derToRaw(sig) : sig, data))) throw new Error('The fingerprint check failed.');
    await env.DB.prepare('UPDATE passkeys SET last_used = ?, sign_count = ? WHERE id = ?').bind(Date.now(), c.count, pk.id).run();
  } catch (e) {
    await loginFailed(env);
    return json({ error: e.message || String(e) }, 401);
  }
  await setSetting(env, 'login_fails', JSON.stringify({ n: 0, t: 0 }));
  return new Response(JSON.stringify({ ok: true }), { headers: Object.assign({ 'Content-Type': 'application/json',
    'Set-Cookie': await newSession(env, 'fingerprint') }, SEC_HEADERS) });
}

// Adding a fingerprint needs the dashboard password as well, so someone who finds the dashboard
// open cannot add their own way in.
function checkPassword(env, pw) {
  if (!env.DASHBOARD_PASSWORD || !safeEq(String(pw || ''), env.DASHBOARD_PASSWORD)) throw new Error('Incorrect password.');
}
async function passkeyRegOptions(env, pw, origin) {
  checkPassword(env, pw);
  const ids = (await env.DB.prepare('SELECT id FROM passkeys').all()).results.map(r => r.id);
  return { challenge: await newChallenge(env, 'reg'), rpId: new URL(origin).hostname, rpName: 'XP WhatsApp Inbox',
    userId: b64u(new TextEncoder().encode('xp-inbox-owner')), exclude: ids };
}
async function passkeyRegister(env, p, origin) {
  p = p || {};
  checkPassword(env, p.password);
  const c = await checkCeremony(env, 'reg', p.clientDataJSON, p.authenticatorData, origin);
  const a = PK_ALGS[String(Number(p.alg))];
  if (!a) throw new Error('This device uses a key type the dashboard does not support.');
  try { await crypto.subtle.importKey('spki', unb64u(p.publicKey), a.imp, false, ['verify']); } catch (e) { throw new Error('Unreadable public key.'); }
  const id = String(p.id || '');
  if (!/^[A-Za-z0-9_-]{16,1400}$/.test(id)) throw new Error('Unreadable credential id.');
  await env.DB.prepare('INSERT INTO passkeys (id, pk, alg, name, created, sign_count) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(id, String(p.publicKey), Number(p.alg), String(p.name || 'This laptop').slice(0, 60), Date.now(), c.count).run();
  return true;
}
async function getSecurity(env) {
  return {
    lockMin: lockMinutes(await getSetting(env, 'lock_minutes')), lockChoices: LOCK_CHOICES,
    passkeys: (await env.DB.prepare('SELECT id, name, created, last_used FROM passkeys ORDER BY created').all()).results
      .map(r => ({ id: r.id, name: r.name, created: r.created, lastUsed: r.last_used || 0 }))
  };
}

const SEC_HEADERS = { 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };

// The sign-in page, also shown as the lock screen. With a fingerprint registered, the big button
// signs in through Windows Hello; the password stays underneath as the fallback.
async function loginPage(env, err, status, locked) {
  const hasPasskey = !!(await env.DB.prepare('SELECT 1 AS x FROM passkeys LIMIT 1').first());
  const html = '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>WhatsApp Inbox</title><style>body{font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;background:#f4f5f7;margin:0;' +
    'display:flex;min-height:100vh;align-items:center;justify-content:center;color:#1a1a1a}main{background:#fff;border:1px solid #e3e5e9;' +
    'border-radius:14px;padding:24px;width:min(340px,calc(100vw - 32px))}h1{font-size:18px;margin:0 0 6px}.sub{font-size:13px;color:#6b7280;margin:0 0 14px}' +
    'input{width:100%;padding:10px;border:1px solid #d0d3d9;border-radius:8px;font-size:15px;box-sizing:border-box}button{margin-top:12px;width:100%;padding:10px;' +
    'border:0;border-radius:8px;background:#1e3a8a;color:#fff;font-weight:700;font-size:15px;cursor:pointer}button.fp{padding:14px;font-size:16px;margin:0}' +
    'button.alt{background:#fff;color:#1e3a8a;border:1px solid #d0d3d9}.or{text-align:center;font-size:12px;color:#6b7280;margin:14px 0 10px}' +
    '.e{color:#dc2626;font-size:13px;margin-top:10px}' +
    '@media (prefers-color-scheme:dark){body{background:#111214;color:#e8e8ea}main{background:#1b1c1f;border-color:#2d2f34}input{background:#111214;color:#e8e8ea;border-color:#2d2f34}' +
    'button.alt{background:#1b1c1f;color:#c7d2fe;border-color:#2d2f34}}</style></head><body><main>' +
    '<h1>' + (locked ? '🔒 Dashboard locked' : '📥 WhatsApp Inbox') + '</h1>' +
    '<p class="sub">' + (locked ? 'The dashboard was locked. Sign in again to continue.' : 'Sign in to continue.') + '</p>' +
    (hasPasskey ? '<button type="button" class="fp" id="fp" autofocus>👆 Sign in with fingerprint</button><div class="or">or use the password</div>' : '') +
    '<form method="post" action="/login"><input type="password" name="password" placeholder="Password" autocomplete="current-password"' +
    (hasPasskey ? '' : ' autofocus') + '><button type="submit"' + (hasPasskey ? ' class="alt"' : '') + '>Sign in</button></form>' +
    '<div class="e" id="err">' + (err || '') + '</div></main>' +
    (hasPasskey ? '<script>' + LOGIN_JS + '</script>' : '') + '</body></html>';
  return new Response(html, { status: status || 200, headers: Object.assign({ 'Content-Type': 'text/html; charset=utf-8' }, SEC_HEADERS) });
}
const LOGIN_JS = `
function b64u(b){var s='',a=new Uint8Array(b);for(var i=0;i<a.length;i++)s+=String.fromCharCode(a[i]);return btoa(s).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');}
function unb64u(s){s=s.replace(/-/g,'+').replace(/_/g,'/');while(s.length%4)s+='=';var b=atob(s),a=new Uint8Array(b.length);for(var i=0;i<b.length;i++)a[i]=b.charCodeAt(i);return a;}
var btn=document.getElementById('fp'),err=document.getElementById('err');
btn.addEventListener('click',async function(){
  err.textContent='';btn.disabled=true;
  try{
    if(!window.PublicKeyCredential)throw new Error('This browser does not support fingerprint sign-in. Please use the password.');
    var o=await (await fetch('/auth/passkey/options',{method:'POST'})).json();
    if(o.error)throw new Error(o.error);
    var cred=await navigator.credentials.get({publicKey:{challenge:unb64u(o.challenge),rpId:o.rpId,timeout:60000,userVerification:'required',
      allowCredentials:o.ids.map(function(id){return{type:'public-key',id:unb64u(id)};})}});
    var r=cred.response;
    var res=await fetch('/auth/passkey/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:b64u(cred.rawId),
      clientDataJSON:b64u(r.clientDataJSON),authenticatorData:b64u(r.authenticatorData),signature:b64u(r.signature)})});
    var j=await res.json();
    if(!j.ok)throw new Error(j.error||'Sign-in failed.');
    location.replace('/');
  }catch(e){
    err.textContent=e&&e.name==='NotAllowedError'?'Fingerprint sign-in was cancelled or timed out. Please try again.':(e&&e.message)||String(e);
    btn.disabled=false;
  }
});`;

function json(data, status) {
  return new Response(JSON.stringify(data), { status: status || 200, headers: Object.assign({ 'Content-Type': 'application/json' }, SEC_HEADERS) });
}

// ===================================================================
// Entry points
// ===================================================================
export function makeWorker(inboxHtml, userScript, coreScript) {
  return {
    async fetch(req, env, ctx) {
      const url = new URL(req.url);
      const p = url.pathname;
      try {
        if (p === '/webhook' && req.method === 'POST') {
          const token = await secretSetting(env, 'webhook_token');
          const given = url.searchParams.get('token') || req.headers.get('x-webhook-signature') || '';
          if (!safeEq(given, token)) return new Response('forbidden', { status: 401 });
          let body;
          try { body = await req.json(); } catch (e) { return new Response('bad json', { status: 400 }); }
          const rows = rowsFrom(body, Date.now());
          if (rows.length) await ingest(env, rows, ctx && ctx.waitUntil ? ctx.waitUntil.bind(ctx) : null);
          return new Response('ok');
        }
        if (p === '/health') return new Response('ok');
        // WhatsApp Web collects replies to send, and reports back. Same token as the webhook.
        if (p === '/wa-outbox' || p === '/wa-outbox-adds') {
          const token = await secretSetting(env, 'webhook_token');
          if (!safeEq(url.searchParams.get('token') || '', token)) return new Response('forbidden', { status: 401 });
          if (req.method === 'GET') return json({ items: await outboxClaim(env, p === '/wa-outbox-adds') });
          if (req.method === 'POST') return json({ ok: await outboxAck(env, await req.json()) });
        }
        // WhatsApp Web reports what was deleted there, and asks which chats to compare. Same token.
        if (p === '/wa-check' || p === '/wa-deletes') {
          const token = await secretSetting(env, 'webhook_token');
          if (!safeEq(url.searchParams.get('token') || '', token)) return new Response('forbidden', { status: 401 });
          if (p === '/wa-check' && req.method === 'GET') return json(await waCheck(env));
          if (p === '/wa-deletes' && req.method === 'POST') {
            let body;
            try { body = await req.json(); } catch (e) { return new Response('bad json', { status: 400 }); }
            return json(await waDeletes(env, body));
          }
        }
        // The in-page half of the WhatsApp Web script; the loader fetches it with the webhook token.
        if (p === '/wa-core.js' && req.method === 'GET') {
          const token = await secretSetting(env, 'webhook_token');
          if (!safeEq(url.searchParams.get('token') || '', token)) return new Response('forbidden', { status: 401 });
          return new Response(String(coreScript || ''), { headers: Object.assign({ 'Content-Type': 'text/javascript; charset=utf-8' }, SEC_HEADERS) });
        }
        if (p === '/favicon.ico') return new Response(null, { status: 204 });
        if (p === '/login' && req.method === 'POST') return login(req, env);
        // No origin check needed for fingerprint sign-in: the browser signs the page's origin into
        // the answer itself, and checkCeremony refuses any other.
        if (p === '/auth/passkey/options' && req.method === 'POST') {
          try { return json(await passkeyOptions(env, url.origin)); } catch (e) { return json({ error: e.message }, 200); }
        }
        if (p === '/auth/passkey/login' && req.method === 'POST') return passkeyLogin(req, env, url.origin);
        // Logout and lock both end the session on the server. GET (the Logout link) goes back to the
        // sign-in page; POST is what the dashboard sends when it locks itself.
        if (p === '/logout') {
          await endSession(req, env);
          const gone = sessionCookie('', 0);
          if (req.method === 'POST') return new Response(null, { status: 204, headers: { 'Set-Cookie': gone } });
          return new Response(null, { status: 303, headers: { Location: '/', 'Set-Cookie': gone } });
        }
        const session = await getSession(req, env);
        const authed = !!session;
        if (p === '/api/rpc' && req.method === 'POST') {
          if (!authed) return json({ error: 'login' }, 401);
          // Same-origin only: a page elsewhere cannot drive the inbox with the user's cookie.
          const origin = req.headers.get('origin');
          if (origin && origin !== url.origin) return json({ error: 'bad origin' }, 403);
          if (req.headers.get('x-xp-active') === '1') await touchSession(env, session);
          const { fn, args } = await req.json();
          if (!Object.prototype.hasOwnProperty.call(RPC, fn)) return json({ error: 'unknown call ' + fn }, 400);
          try {
            return json({ data: await RPC[fn](env, Array.isArray(args) ? args : [], url.origin) });
          } catch (e) {
            return json({ error: e.message || String(e) }, 200);
          }
        }
        // The Tampermonkey script, with this inbox's webhook URL (and so its token) baked in —
        // which is why it is only handed to a logged-in browser.
        if (p === '/wa-sync.user.js' && req.method === 'GET') {
          if (!authed) return loginPage(env, '');
          const token = await secretSetting(env, 'webhook_token');
          return new Response(String(userScript || '').replace('__ENDPOINT__', url.origin + '/webhook?token=' + token),
            { headers: Object.assign({ 'Content-Type': 'text/javascript; charset=utf-8' }, SEC_HEADERS) });
        }
        if (p === '/erp/pdf' && req.method === 'GET') {
          if (!authed) return json({ error: 'Please sign in again.' }, 401);
          return erpPdf(env, url.searchParams.get('no'));
        }
        if (p === '/export/payments.csv' && req.method === 'GET') {
          if (!authed) return loginPage(env, '');
          return new Response(await exportPayments(env), { headers: Object.assign({
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': 'attachment; filename="xp-payments-' + dayKey(Date.now()) + '.csv"' }, SEC_HEADERS) });
        }
        if ((p === '/export/items.csv' || p === '/export/worklist.csv') && req.method === 'GET') {
          if (!authed) return loginPage(env, '');
          const which = p.indexOf('worklist') !== -1 ? 'worklist' : 'items';
          return new Response(await exportCsv(env, which), { headers: Object.assign({
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': 'attachment; filename="xp-' + which + '-' + dayKey(Date.now()) + '.csv"' }, SEC_HEADERS) });
        }
        if (p === '/' && req.method === 'GET') {
          if (!authed) return loginPage(env, '', 200, url.searchParams.has('locked'));
          await touchSession(env, session);
          return new Response(inboxHtml, { headers: Object.assign({ 'Content-Type': 'text/html; charset=utf-8' }, SEC_HEADERS) });
        }
        return new Response('not found', { status: 404 });
      } catch (e) {
        return new Response('error: ' + (e && e.message), { status: 500 });
      }
    },

    // Crons are in UTC (see wrangler.toml): 04:00 = 9:30 IST, 13:30 = 19:00 IST, 21:00 = 2:30 IST.
    async scheduled(event, env, ctx) {
      const cron = event.cron;
      const briefsOn = (await getSetting(env, 'briefs')) === 'on';
      if (cron === '0 4 * * *' && briefsOn) await sendBrief(env, 'morning');
      else if (cron === '30 13 * * *' && briefsOn) await sendBrief(env, 'evening');
      else if (cron === '0 21 * * *') {
        const cut = Date.now() - KEEP_DAYS * DAY;
        // Only the everyday chatter goes. Every message that was ever on a list (Zaroori, Task List,
        // Owners, Mgmt Tasks) stays, with its flag, for good — that is the record the directors' report is built on.
        await env.DB.prepare('DELETE FROM messages WHERE received_at < ? AND id NOT IN (SELECT msg_id FROM flags) AND id NOT IN (SELECT msg_id FROM mgmt_tasks)').bind(cut).run();
        await env.DB.batch([env.DB.prepare('DELETE FROM sessions WHERE last_active < ?').bind(Date.now() - DAY),
          env.DB.prepare('DELETE FROM challenges WHERE exp < ?').bind(Date.now()),
          env.DB.prepare('DELETE FROM trash WHERE deleted_at < ?').bind(Date.now() - 30 * DAY)]);
        await syncNames(env, true);
      } else if (cron === '0 */6 * * *') {
        await syncNames(env, false);
      } else if (cron === '*/10 * * * *') {
        await outboxFallback(env);
        try { await checkNewMgmtTasks(env); } catch (e) { /* ERP down: the next run tries again */ }
      }
    }
  };
}
