// Reads and updates the dashboard's 🤖 Claude requests in D1. Run by the "Claude requests" workflow.
//   ACTION=list                            → open requests (new / asked / working), as JSON
//   ACTION=update ID=… STATUS=… REPLY=…    → set a request's status and Claude's note
//   ACTION=sessions SESSIONS='[{"id","title","updated"}]' → the conversations offered on the dashboard
//   ACTION=groups                          → every WhatsApp group name, as JSON (read only)
//   ACTION=erplist NAME=doctype TEXT='{"fields":[…],"filters":[…],"order":"…","limit":N}'
//                                          → rows of one ERP doctype, as JSON (read only; for looking things up)
//   ACTION=suppliergroups NAME=replace|merge TEXT='[{"code":"S001295","supplier":"…","jid":"…@g.us","group":"…"},…]'
//                                          → load the purchase team's supplier → WhatsApp group list (📤 Send to group offers its
//                                            group first). replace: the list becomes exactly these rows; merge: these rows are added or updated.
//   ACTION=grouplist                       → every WhatsApp group with its JID, and ERP's supplier list (name and code),
//                                            for a supplier ↔ group sheet (read only; nothing is sent to anyone)
//   ACTION=rename GROUP=… NAME=…           → rename one WhatsApp group (exact current name) through WaSender
//   ACTION=addmember GROUP='["name",…]' PHONE=… [PAUSE=seconds or seconds/batch/break] → add one number to each listed group (exact names) through WaSender
//   ACTION=checkmember GROUP='["name",…]' PHONE=… → whether that number is in each listed group now (read only)
//   ACTION=queueadd GROUP='["name",…]' PHONE=… [PAUSE=seconds] → queue adding one number to each listed group; WhatsApp Web
//                                            does them one at a time, one every PAUSE seconds (default 120; failed ones, and ones
//                                            waiting over a day, are queued again). Also starts the cloud WhatsApp Web (wa-web.yml).
//   ACTION=removemember GROUP='["name",…]' PHONE=… [PAUSE=seconds or seconds/batch/break] → remove one number from each listed group
//   ACTION=admins GROUP='["name",…]'      → whether the office number is an admin of each listed group (read only)
//   ACTION=status                          → WaSender's own view of the WhatsApp session, and the cloud WhatsApp Web's state (read only)
//   ACTION=paircode TEXT=<public key, PEM>  → the cloud WhatsApp Web's current linking code, encrypted to that key (so the public
//                                            log shows nothing usable); "none" when it is not waiting to be linked
//   ACTION=groupadmins GROUP='["name",…]' [PAUSE=seconds] → the admins of each listed group, with number and saved name (read only)
//   ACTION=invitelinks GROUP='["name",…]' [PAUSE=seconds] → each listed group's invite link (read only; needs the office number to be admin)
//   ACTION=greet [ID=run]                  → festival wishes already received that GREETINGS would answer;
//                                            with ID=run, queue those replies in the outbox (WhatsApp Web sends them)
//   ACTION=send GROUP='["name",…]' | PHONE=… TEXT=… [NAME=image URL] [PAUSE=seconds or seconds/batch/break]
//                                          → send one message (or image + caption) to each listed group, or to one number;
//                                            with a batch, up to 300 groups in one run (send runs queue one after another)
//   ACTION=sendeach TEXT='{"template":"… {link} …","items":[["<jid>@g.us","https://…"],…]}' [PAUSE=min-max seconds]
//                                          → a different message to each group ({link} replaced by that group's link), one group
//                                            every 2-3 minutes by default; the public log shows positions and outcomes only
//   ACTION=notify TEXT='{"to":"<jid>@g.us","text":"… @919876543210 …","mentions":["919876543210"]}'
//                                          → one message to one group, @mentioning (tagging) each listed number; the text must
//                                            contain @<number> for each. TEXT is kept out of the log; the log shows the outcome only.
//   ACTION=mgmt                            → the 🗂️ Mgmt Tasks the dashboard sees (messages from 8447731710 / 8383076593 in the
//                                            management group), whether ERP has checked them, and the open POs they mention (read only)
//   ACTION=groupmsgs GROUP='["name",…]' [TEXT=regex] → the stored messages of the groups whose names contain those words (read only)
//   ACTION=xppdigest TEXT=<public key, PEM> [NAME=yyyy-mm-dd or yyyy-mm-dd..yyyy-mm-dd] [GROUP='["*"]' or '["<jid>",…]']
//                                          → one IST day (default yesterday, at most 8 days) of the XPP groups' messages (GROUP:
//                                            every group, or these groups as well), encrypted to that key; the public log shows counts only
//   ACTION=tasksources                     → which chats and numbers the task system's messages come from, with samples (read only)
//   ACTION=followups TEXT='[{"po","mr","supplier","approval","expected","notes"},…]'
//                                          → load the follow-up sheet's remarks per PO (replaces the earlier ones), shown on 🗂️ Mgmt Tasks
//   ACTION=erpcheck [TEXT=number,number]   → whether ERP accepts ERP_API_TOKEN, where the 🧾 Reconciliation tab's document
//                                            numbers (or the ones given) are found in ERP, which WhatsApp group each supplier's
//                                            documents would be offered for, and whether WaSender accepts a PDF upload (a blank
//                                            one-page PDF). Nothing is sent to anyone; the key is never printed.
//   ACTION=erpjid NAME=check|apply TEXT='["S001088",…]' → each listed supplier's WhatsApp group JID (as linked on the dashboard,
//                                            from the Supplier JID List) into ERP's Supplier field "WhatsApp JID". check only reads;
//                                            apply writes, but never over another group's JID or a phone number. The log shows ERP
//                                            codes and outcomes only, never a JID.
//   ACTION=erpjid NAME=contact TEXT='[["S001088","<mobile>","<email>"],…]' → as apply, and the supplier's Mobile No and Email ID
//                                            saved with the JID, each only where ERP has none (ERP refuses changes to a supplier
//                                            without them). TEXT is kept out of the log; the log never shows a mobile or email.
//                                            TEXT='{"items":[…],"key":"<PEM public key>"}' also prints ERP's refusal messages,
//                                            encrypted to that key (ERPJID_KEY/DATA/END, as xppdigest).
//   ACTION=wagroups [NAME=web]             → WhatsApp's own live group list (from WaSender, not the dashboard's copy) next to
//                                            the dashboard's: counts, every live JID, and names only for the groups the dashboard
//                                            lacks, has without a name, or has under another name (read only). Also the last
//                                            group count from the cloud WhatsApp Web, which lists every group and puts any the
//                                            dashboard lacks into its chat list. NAME=web asks it for that count now (starts it).
import { execFileSync } from 'node:child_process';
import { GREETINGS, greetingFor, parseRecoTask, findErpDocs, matchSupplierGroup, waUpload, MGMT_SOURCES, mgmtSources, isNoise } from '../src/app.js';
const MGMT_GROUP_TEST = /neeraj\s*sharma\s*x\s*mgmt/i;

const STATUSES = ['asked', 'working', 'done', 'failed'];
const sql = s => "'" + String(s).replace(/'/g, "''") + "'";
function d1(command) {
  const out = execFileSync('wrangler', ['d1', 'execute', 'xp_wa_inbox', '--remote', '--json', '--command', command], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  const j = JSON.parse(out.slice(out.indexOf('[')));
  return (Array.isArray(j) ? j[0] : j).results || [];
}

async function wa(method, path, payload) {
  if (!process.env.WASENDER_API_KEY) throw new Error('WASENDER_API_KEY is not set');
  const res = await fetch('https://www.wasenderapi.com/api' + path, {
    method,
    headers: { Authorization: 'Bearer ' + process.env.WASENDER_API_KEY, 'Content-Type': 'application/json' },
    body: payload ? JSON.stringify(payload) : undefined,
  });
  const text = await res.text();
  let body = {};
  try { body = JSON.parse(text); } catch (e) { body = {}; }
  if (!res.ok || body.success === false) throw new Error('WaSender ' + res.status + ': ' + (body.message || text.slice(0, 300)));
  return body.data !== undefined ? body.data : body;
}

// Starts the cloud WhatsApp Web (.github/workflows/wa-web.yml) now instead of at its next hourly check.
// Needs the workflow's token (GH_TOKEN); without it the hourly check still picks the work up.
async function startCloudWeb() {
  const repo = process.env.GITHUB_REPOSITORY, token = process.env.GH_TOKEN;
  if (!repo || !token) return 'at the next hourly check';
  try {
    const res = await fetch('https://api.github.com/repos/' + repo + '/actions/workflows/wa-web.yml/dispatches', {
      method: 'POST', body: JSON.stringify({ ref: process.env.GITHUB_REF_NAME || 'main', inputs: { mode: 'run' } }),
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' }
    });
    return res.status === 204 ? 'started' : 'at the next hourly check (GitHub answered ' + res.status + ')';
  } catch (e) { return 'at the next hourly check'; }
}

// WaSender answers this when the WhatsApp session is logged out; every later call would fail the same way.
const offline = e => /not connected/i.test(e.message);

const { ACTION, ID = '', STATUS = '', REPLY = '' } = process.env;

// 🗂️ Mgmt Tasks as the dashboard sees them (read only): the same query and the same one-card-per-task rule as the page.
function mgmtTasks() {
  const groups = d1("SELECT jid, name FROM chats WHERE kind = 'group' AND name IS NOT NULL").filter(g => MGMT_GROUP_TEST.test(g.name));
  const now = Date.now(), keep = now - 7 * 86400000;
  const lids = d1("SELECT jid FROM contacts WHERE jid LIKE '%@lid' AND (" + MGMT_SOURCES.map(s => 'pn LIKE ' + sql('%' + s.phone)).join(' OR ') + ')').map(c => c.jid);
  const chats = groups.map(g => g.jid).concat(MGMT_SOURCES.map(s => '91' + s.phone + '@s.whatsapp.net'), lids);
  const rows = d1('SELECT m.id, m.t, m.chat, m.sender, m.sender_phone, m.text, k.done_at, k.checked, k.result, f.done_at AS flag_done, f.reasons ' +
    'FROM messages m LEFT JOIN mgmt_tasks k ON k.msg_id = m.id LEFT JOIN flags f ON f.msg_id = m.id WHERE m.from_me = 0 AND ' +
    '(m.chat IN (SELECT value FROM json_each(' + sql(JSON.stringify(chats)) + ")) OR (f.reasons LIKE '%tasksys%' AND (f.done_at IS NULL OR f.done_at > " + keep + '))) ' +
    'ORDER BY m.t DESC LIMIT 3000');
  const senders = [...new Set(rows.filter(r => !r.sender_phone && /@lid$/.test(r.sender || '')).map(r => String(r.sender)))];
  const pns = {}, names = {};
  if (senders.length) d1('SELECT jid, pn FROM contacts WHERE pn IS NOT NULL AND jid IN (SELECT value FROM json_each(' + sql(JSON.stringify(senders)) + '))')
    .forEach(c => { pns[c.jid] = String(c.pn).replace(/\D/g, ''); });
  d1('SELECT jid, name FROM chats WHERE jid IN (SELECT value FROM json_each(' + sql(JSON.stringify([...new Set(rows.map(r => r.chat))])) + '))')
    .forEach(c => { names[c.jid] = c.name || ''; });
  const ist = t => new Date(t + 19800000).toISOString().slice(0, 16).replace('T', ' ');
  const tasks = [], pos = new Set();
  const marks = {};
  d1("SELECT msg_id, done_at FROM mgmt_tasks WHERE msg_id LIKE 'task:%' AND done_at IS NOT NULL").forEach(x => { marks[x.msg_id] = x.done_at; });
  mgmtSources(rows, pns, names, now, marks).forEach(src => src.tasks.forEach(t => {
    tasks.push({ id: t.id, source: src.key, ist: ist(t.last || t.listed || t.t), done: t.done, auto: t.auto || '', checked: !!t.checked,
      lines: t.result ? t.result.items.length : null, n: t.ids ? t.ids.length : 1, num: t.num || '', text: String(t.title || t.text).replace(/\s+/g, ' ').slice(0, 160) });
    if (!t.done && t.result && t.result.pos) Object.values(t.result.pos).forEach(p => { if (p.docstatus === 1 && p.received < 100) pos.add(p.name); });
  }));
  tasks.sort((a, b) => b.ist.localeCompare(a.ist));
  const open = tasks.filter(t => !t.done);
  return { groups: groups.map(g => g.name), tasks, open, newest: tasks.length ? tasks[0].ist : '', pos: [...pos] };
}
if (ACTION === 'list') {
  const rows = d1("SELECT id, datetime(created/1000, 'unixepoch', '+330 minutes') AS created_ist, status, session, session_title, text, reply " +
    "FROM requests WHERE status IN ('new', 'asked', 'working') ORDER BY created");
  console.log('REQUESTS_JSON ' + JSON.stringify(rows));
  // For the hourly check: open 🗂️ Mgmt Tasks, and the approved, not yet received POs they mention —
  // the ones whose follow-up remarks are worth loading from the follow-up sheet.
  try { const m = mgmtTasks(); console.log('MGMT_JSON ' + JSON.stringify({ open: m.open.length, newest: m.newest, pos: m.pos })); }
  catch (e) { console.log('MGMT_JSON ' + JSON.stringify({ error: e.message.slice(0, 200) })); }
} else if (ACTION === 'mgmt') {
  const m = mgmtTasks();
  console.log('MGMT_GROUPS ' + JSON.stringify(m.groups));
  console.log('MGMT_TASKS ' + JSON.stringify(m.tasks.slice(0, 40)));
  // How the open cards start (digits as N), most common first — to see which kinds of message they are.
  const kinds = {};
  m.open.forEach(t => { const k = (t.num ? '#task ' : '') + t.text.slice(0, 32).replace(/\d+/g, 'N'); kinds[k] = (kinds[k] || 0) + 1; });
  console.log('MGMT_OPEN_KINDS ' + JSON.stringify(Object.entries(kinds).sort((a, b) => b[1] - a[1]).slice(0, 80)));
  console.log('MGMT_JSON ' + JSON.stringify({ open: m.open.length, newest: m.newest, pos: m.pos }));
} else if (ACTION === 'tasksources') {
  // Where the task system's messages come from (read only): every chat and sender of the last 30 days whose messages are
  // task-system messages (flag tasksys) or come from a task number, with counts and a few full samples.
  const since = Date.now() - 30 * 86400000;
  const rows = d1('SELECT m.id, m.t, m.chat, c.name AS chat_name, m.sender, m.sender_phone, m.text, f.reasons, f.done_at FROM messages m ' +
    'LEFT JOIN flags f ON f.msg_id = m.id LEFT JOIN chats c ON c.jid = m.chat WHERE m.t > ' + since + ' AND m.from_me = 0 AND (f.reasons LIKE \'%tasksys%\' ' +
    "OR m.sender_phone LIKE '%8383076593' OR m.sender_phone LIKE '%8447731710' OR m.text LIKE '%one task for you%' OR m.text LIKE '%Task #%') ORDER BY m.t DESC LIMIT 2000");
  const by = {};
  rows.forEach(r => {
    const k = r.chat + ' | ' + (r.sender_phone || r.sender || '');
    const g = by[k] || (by[k] = { chat: r.chat, name: r.chat_name || '', sender: r.sender_phone || r.sender || '', n: 0, tasksys: 0, open: 0, first: r.t, last: r.t, kinds: {}, samples: [] });
    g.n++; if (/tasksys/.test(r.reasons || '')) { g.tasksys++; if (!r.done_at) g.open++; }
    g.first = Math.min(g.first, r.t); g.last = Math.max(g.last, r.t);
    const t = String(r.text || '');
    const kind = /one task for you/i.test(t) ? 'one-task' : /Task\s*#\d+/.test(t.slice(0, 40)) ? 'task-#' : /was due on/i.test(t) ? 'due-reminder' : /^[^\w#]{0,6}#\d+/.test(t) ? 'notice-#' : 'other';
    g.kinds[kind] = (g.kinds[kind] || 0) + 1;
    if (g.samples.filter(x => x.kind === kind).length < 2) g.samples.push({ kind, ist: new Date(r.t + 19800000).toISOString().slice(0, 16), text: t.slice(0, 900) });
  });
  Object.values(by).sort((a, b) => b.n - a.n).forEach(g => console.log('TASKSRC_JSON ' + JSON.stringify(g)));
  // NAME: texts that start like this (comma-separated), up to 3 full samples each.
  (process.env.NAME || '').split('|').map(x => x.trim()).filter(Boolean).forEach(p => {
    const hits = rows.filter(r => String(r.text || '').replace(/[*]/g, '').toLowerCase().startsWith(p.toLowerCase())).slice(0, 3);
    console.log('TASKSRC_SAMPLE ' + JSON.stringify({ p, n: rows.filter(r => String(r.text || '').replace(/[*]/g, '').toLowerCase().startsWith(p.toLowerCase())).length,
      samples: hits.map(r => ({ chat: r.chat_name, ist: new Date(r.t + 19800000).toISOString().slice(0, 16), text: String(r.text).slice(0, 1500) })) }));
  });
} else if (ACTION === 'groupmsgs') {
  // Every stored message of the groups whose names contain the given words (read only). TEXT: optional regex filter.
  const want = JSON.parse(process.env.GROUP || '[]');
  if (!Array.isArray(want) || !want.length) throw new Error('GROUP must be a JSON list of group names (or parts of names)');
  const groups = d1("SELECT jid, name FROM chats WHERE kind = 'group' AND name IS NOT NULL")
    .filter(g => want.some(w => String(g.name).toLowerCase().indexOf(String(w).toLowerCase()) !== -1));
  console.log('GROUPMSGS_GROUPS ' + JSON.stringify(groups));
  const re = process.env.TEXT ? new RegExp(process.env.TEXT, 'i') : null;
  for (const g of groups) {
    const rows = d1('SELECT t, from_me, sender_name, sender_phone, type, text FROM messages WHERE chat = ' + sql(g.jid) + ' ORDER BY t');
    const keep = rows.filter(r => !re || re.test(String(r.text || '')));
    console.log('GROUPMSGS_JSON ' + JSON.stringify({ group: g.name, total: rows.length,
      first: rows.length ? new Date(rows[0].t + 19800000).toISOString().slice(0, 16) : '',
      msgs: keep.slice(-300).map(r => ({ ist: new Date(r.t + 19800000).toISOString().slice(0, 16).replace('T', ' '), me: !!r.from_me,
        who: r.sender_name || r.sender_phone || '', type: r.type, text: String(r.text || '').slice(0, 1500) })) }));
  }
} else if (ACTION === 'xppdigest') {
  // One IST day (or up to 8 days) of messages from the XPP supplier groups, for the daily points sheet (read only).
  // This log is public, so it shows counts only; the messages are encrypted to TEXT (a PEM public key):
  // AES-256-GCM over the gzipped JSON, with the AES key, IV and tag encrypted by RSA-OAEP (sha256).
  const { publicEncrypt, randomBytes, createCipheriv, constants } = await import('node:crypto');
  const { gzipSync } = await import('node:zlib');
  const key = String(process.env.TEXT || '').replace(/\\n/g, '\n');
  if (!/BEGIN PUBLIC KEY/.test(key)) throw new Error('TEXT must be a PEM public key');
  const IST = 19800000, dayMs = s => Date.parse(s + 'T00:00:00Z') - IST, isDay = s => /^\d{4}-\d{2}-\d{2}$/.test(s || '');
  const [a, b] = String(process.env.NAME || '').split('..').map(s => s.trim());
  const from = isDay(a) ? a : new Date(Date.now() + IST - 86400000).toISOString().slice(0, 10);
  const to = isDay(b) ? b : from;
  const start = dayMs(from), end = dayMs(to) + 86400000;
  if (!(end > start) || end - start > 8 * 86400000) throw new Error('NAME must be yyyy-mm-dd or yyyy-mm-dd..yyyy-mm-dd (at most 8 days)');
  // GROUP (optional): '["*"]' for every group, or a list of group JIDs to read besides the XPP groups.
  const extra = JSON.parse(process.env.GROUP || '[]').map(s => String(s).trim());
  const groups = d1("SELECT jid, name FROM chats WHERE kind = 'group' AND name IS NOT NULL")
    .filter(g => extra.includes('*') || /x[px]p/i.test(g.name) || extra.includes(g.jid));
  const names = Object.fromEntries(groups.map(g => [g.jid, String(g.name).trim()]));
  const rows = (groups.length ? d1('SELECT m.t, m.chat, m.from_me, m.sender_name, m.sender_phone, m.type, m.text, m.tag, f.reasons FROM messages m ' +
    'LEFT JOIN flags f ON f.msg_id = m.id WHERE m.t >= ' + start + ' AND m.t < ' + end +
    ' AND m.chat IN (SELECT value FROM json_each(' + sql(JSON.stringify(groups.map(g => g.jid))) + ')) ORDER BY m.t') : [])
    .filter(r => !isNoise(Object.assign({ chat_name: names[r.chat] }, r)));
  const byDay = {}, byHour = Array(24).fill(0);
  rows.forEach(r => { const d = new Date(r.t + IST); byDay[d.toISOString().slice(0, 10)] = (byDay[d.toISOString().slice(0, 10)] || 0) + 1; byHour[d.getUTCHours()]++; });
  console.log('XPPDIGEST_COUNTS ' + JSON.stringify({ from, to, groups: groups.length, active: new Set(rows.map(r => r.chat)).size, messages: rows.length, byDay, byHour }));
  const msgs = rows.map(r => ({ ist: new Date(r.t + IST).toISOString().slice(0, 16).replace('T', ' '), group: names[r.chat], me: !!r.from_me,
    who: r.from_me ? 'XP Purchase' : (r.sender_name || (r.sender_phone ? 'number ending ' + String(r.sender_phone).replace(/\D/g, '').slice(-4) : '')),
    type: r.type || '', text: String(r.text || '').slice(0, 2000), tag: !!r.tag, flags: r.reasons || '' }));
  const aesKey = randomBytes(32), iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', aesKey, iv);
  const data = Buffer.concat([cipher.update(gzipSync(Buffer.from(JSON.stringify({ from, to, msgs })))), cipher.final()]);
  const sealed = publicEncrypt({ key, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.concat([aesKey, iv, cipher.getAuthTag()]));
  console.log('XPPDIGEST_KEY ' + sealed.toString('base64'));
  const b64 = data.toString('base64');
  for (let i = 0; i < b64.length; i += 20000) console.log('XPPDIGEST_DATA ' + b64.slice(i, i + 20000));
  console.log('XPPDIGEST_END ' + b64.length);
} else if (ACTION === 'followups') {
  const rows = JSON.parse(process.env.TEXT || '[]');
  if (!Array.isArray(rows)) throw new Error('TEXT must be a JSON list of {po, mr, supplier, approval, expected, notes}');
  const clean = rows.filter(r => r && /^PO-[A-Z0-9-]{3,24}$/i.test(String(r.po || '').trim())).map(r => ({
    po: String(r.po).trim().toUpperCase(), mr: String(r.mr || '').slice(0, 60), supplier: String(r.supplier || '').slice(0, 120),
    approval: String(r.approval || '').slice(0, 40), expected: String(r.expected || '').slice(0, 20), notes: String(r.notes || '').slice(0, 600) }));
  if (!clean.length) throw new Error('No rows with a PO number');
  const before = Number((d1('SELECT COUNT(*) AS n FROM followup_notes')[0] || {}).n) || 0;
  d1('DELETE FROM followup_notes');
  d1('INSERT INTO followup_notes (po, mr, supplier, approval, expected, notes, updated) SELECT json_extract(value, \'$.po\'), json_extract(value, \'$.mr\'), ' +
    "json_extract(value, '$.supplier'), json_extract(value, '$.approval'), json_extract(value, '$.expected'), json_extract(value, '$.notes'), " + Date.now() +
    ' FROM json_each(' + sql(JSON.stringify(clean)) + ') WHERE true ON CONFLICT(po) DO UPDATE SET mr = excluded.mr, supplier = excluded.supplier, ' +
    'approval = excluded.approval, expected = excluded.expected, notes = excluded.notes, updated = excluded.updated');
  console.log('FOLLOWUPS_JSON ' + JSON.stringify({ before, after: Number((d1('SELECT COUNT(*) AS n FROM followup_notes')[0] || {}).n) || 0 }));
} else if (ACTION === 'update') {
  if (!/^[a-f0-9]{4,16}$/.test(ID)) throw new Error('Bad request id: ' + ID);
  if (!STATUSES.includes(STATUS)) throw new Error('Status must be one of ' + STATUSES.join(', '));
  if (REPLY.length > 8000) throw new Error('Reply too long');
  d1(`UPDATE requests SET status = ${sql(STATUS)}, reply = ${REPLY ? sql(REPLY) : 'reply'}, updated = ${Date.now()} WHERE id = ${sql(ID)}`);
  console.log('updated', ID, STATUS);
} else if (ACTION === 'sessions') {
  const list = JSON.parse(process.env.SESSIONS || '[]')
    .filter(x => x && /^session_[A-Za-z0-9]{10,60}$/.test(x.id) && x.title)
    .map(x => ({ id: x.id, title: String(x.title).slice(0, 80), updated: Date.parse(x.updated || '') || 0 })).slice(0, 60);
  if (!list.length) throw new Error('No conversations given');
  d1(`INSERT INTO settings (k, v) VALUES ('claude_sessions', ${sql(JSON.stringify(list))}) ON CONFLICT(k) DO UPDATE SET v = excluded.v`);
  console.log('sessions', list.length);
} else if (ACTION === 'groups') {
  const rows = d1("SELECT name FROM chats WHERE kind = 'group' AND name IS NOT NULL ORDER BY name COLLATE NOCASE");
  console.log('GROUPS_JSON ' + JSON.stringify(rows.map(r => r.name)));
} else if (ACTION === 'erplist') {
  const token = String(process.env.ERP_API_TOKEN || '').trim();
  if (!token) throw new Error('ERP_API_TOKEN is not set');
  const doctype = (process.env.NAME || '').trim(), q = JSON.parse(process.env.TEXT || '{}');
  if (!/^[A-Za-z ]{2,60}$/.test(doctype)) throw new Error('NAME must be an ERP doctype, e.g. Payment Entry');
  const url = 'https://xpertpack.frappe.cloud/api/resource/' + encodeURIComponent(doctype) +
    '?fields=' + encodeURIComponent(JSON.stringify(q.fields || ['name'])) + '&filters=' + encodeURIComponent(JSON.stringify(q.filters || [])) +
    '&order_by=' + encodeURIComponent(q.order || 'modified desc') + '&limit_page_length=' + Math.min(Math.max(Number(q.limit) || 20, 1), 500);
  const res = await fetch(url, { headers: { Authorization: 'token ' + token } });
  const body = await res.text();
  console.log('ERPLIST_JSON ' + (res.ok ? JSON.stringify((JSON.parse(body).data) || []) : JSON.stringify({ http: res.status, error: body.slice(0, 400) })));
} else if (ACTION === 'suppliergroups') {
  const mode = (process.env.NAME || 'merge').trim();
  if (mode !== 'replace' && mode !== 'merge') throw new Error('NAME must be replace or merge');
  const rows = JSON.parse(process.env.TEXT || '[]').map(r => ({ code: String(r.code || '').trim().toUpperCase(), supplier: String(r.supplier || '').trim(),
    jid: String(r.jid || '').trim(), group: String(r.group || '').trim() }));
  const bad = rows.filter(r => !/^S{1,2}\d{6}$/.test(r.code) || !/^[0-9-]{10,40}@g\.us$/.test(r.jid));
  if (!rows.length || bad.length) throw new Error('Every row needs an ERP supplier code (S001295) and a group JID (…@g.us); wrong: ' + JSON.stringify(bad.slice(0, 5)));
  if (new Set(rows.map(r => r.code)).size !== rows.length) throw new Error('A supplier code appears twice');
  const before = d1('SELECT code, jid FROM supplier_groups'), was = Object.fromEntries(before.map(x => [x.code, x.jid]));
  const known = new Set(d1("SELECT jid FROM chats WHERE kind = 'group'").map(x => x.jid));
  const values = rows.map(r => '(' + [r.code, r.supplier, r.jid, r.group].map(sql).join(', ') + ')').join(', ');
  d1((mode === 'replace' ? 'DELETE FROM supplier_groups; ' : '') +
    'INSERT INTO supplier_groups (code, supplier, jid, group_name) VALUES ' + values +
    ' ON CONFLICT(code) DO UPDATE SET supplier = excluded.supplier, jid = excluded.jid, group_name = excluded.group_name');
  const after = d1('SELECT COUNT(*) AS n FROM supplier_groups')[0].n, codes = new Set(rows.map(r => r.code));
  console.log('SUPPLIERGROUPS_JSON ' + JSON.stringify({ mode, before: before.length, after,
    added: rows.filter(r => !was[r.code]).map(r => r.code), changed: rows.filter(r => was[r.code] && was[r.code] !== r.jid).map(r => r.code),
    removed: mode === 'replace' ? before.filter(x => !codes.has(x.code)).map(x => x.code) : [],
    notInChats: rows.filter(r => !known.has(r.jid)).map(r => r.code + ' ' + r.group) }));
} else if (ACTION === 'grouplist') {
  const groups = d1("SELECT jid, name FROM chats WHERE kind = 'group' AND name IS NOT NULL ORDER BY name COLLATE NOCASE");
  for (let i = 0; i < groups.length; i += 100) console.log('GROUPLIST_JSON ' + JSON.stringify(groups.slice(i, i + 100).map(g => [g.jid, String(g.name).trim()])));
  let remembered = {};
  try { remembered = JSON.parse((d1("SELECT v FROM settings WHERE k = 'reco_groups'")[0] || {}).v || '{}'); } catch (e) { remembered = {}; }
  console.log('RECO_GROUPS_JSON ' + JSON.stringify(remembered));     // supplier → group chosen on 📤 Send to group
  const token = String(process.env.ERP_API_TOKEN || '').trim();
  if (!token) { console.log('ERP_SUPPLIERS {"key":"not set"}'); process.exit(0); }
  const res = await fetch('https://xpertpack.frappe.cloud/api/resource/Supplier?limit_page_length=0&fields=' +
    encodeURIComponent(JSON.stringify(['name', 'supplier_name', 'disabled', 'supplier_group'])), { headers: { Authorization: 'token ' + token } });
  if (!res.ok) { console.log('ERP_SUPPLIERS ' + JSON.stringify({ http: res.status })); process.exit(0); }
  const list = (await res.json()).data || [];
  console.log('ERP_SUPPLIER_COUNT ' + list.length);
  for (let i = 0; i < list.length; i += 200) {
    console.log('ERP_SUPPLIERS_JSON ' + JSON.stringify(list.slice(i, i + 200).map(x => [x.name, x.supplier_name || '', x.disabled ? 1 : 0, x.supplier_group || ''])));
  }
} else if (ACTION === 'rename') {
  const from = (process.env.GROUP || '').trim(), to = (process.env.NAME || '').trim();
  if (!from || !to) throw new Error('GROUP (current name) and NAME (new name) are both required');
  if (to.length > 100) throw new Error('A WhatsApp group name can be at most 100 characters');
  const hits = d1(`SELECT jid, name FROM chats WHERE kind = 'group' AND TRIM(name) = ${sql(from)}`);
  if (hits.length !== 1) throw new Error(`Expected exactly one group named "${from}", found ${hits.length}`);
  const { jid } = hits[0];
  await wa('PUT', '/groups/' + encodeURIComponent(jid) + '/settings', { subject: to });
  d1(`UPDATE chats SET name = ${sql(to)} WHERE jid = ${sql(jid)}`);
  console.log('RENAMED ' + JSON.stringify({ jid, from, to }));
} else if (ACTION === 'addmember') {
  const names = [...new Set(JSON.parse(process.env.GROUP || '[]').map(n => String(n).trim()).filter(Boolean))];
  const phone = (process.env.PHONE || '').replace(/\D/g, '');
  // PAUSE = seconds between groups (8-120), or "seconds/batch/break": a longer break (seconds) after every `batch` groups.
  const [gap, batch, brk] = String(process.env.PAUSE || '').split('/').map(Number);
  const every = batch > 0 ? batch : 0, rest = Math.min(Math.max(brk || 0, 60), 3600) * 1000;
  if (!names.length || names.length > (every ? 300 : 60)) throw new Error('GROUP must be a JSON list of group names (up to 60, or 300 with a batch in PAUSE)');
  if (!/^\d{10,15}$/.test(phone)) throw new Error('PHONE must be a number with country code, e.g. 919876543210');
  const pause = ms => new Promise(r => setTimeout(r, ms));
  const results = [];
  for (const name of names) {
    // Two groups can share a name (the same supplier twice); add to each of them.
    const hits = d1(`SELECT jid FROM chats WHERE kind = 'group' AND TRIM(name) = ${sql(name)}`);
    if (!hits.length) { results.push({ name, ok: false, note: 'no group with this name' }); continue; }
    for (const { jid } of hits) {
      const path = '/groups/' + encodeURIComponent(jid) + '/participants/add';
      let r;
      for (let attempt = 0; attempt < 3 && !r; attempt++) {
        try {
          const data = await wa('POST', path, { participants: [phone] });
          const status = String((Array.isArray(data) && data[0] && data[0].status) || '');
          r = { name, jid, ok: status === '200' || status === '', note: status };
        } catch (e) {
          if (/ 429:/.test(e.message) && attempt < 2) { await pause(30000); continue; }
          if (offline(e)) { console.log('ADDMEMBER_JSON ' + JSON.stringify(results)); throw new Error('Stopped at "' + name + '": ' + e.message); }
          r = { name, jid, ok: false, note: e.message.slice(0, 200) };
        }
      }
      results.push(r);
      console.log((r.ok ? 'ADDED ' : 'NOT ADDED ') + name + (r.ok ? '' : ': ' + r.note));
      // Go slowly: many adds in a row can get the number flagged by WhatsApp. PAUSE can slow it further.
      await pause(every && results.length % every === 0 ? rest : Math.min(Math.max(gap || 8, 8), 120) * 1000);
    }
  }
  console.log('ADDMEMBER_JSON ' + JSON.stringify(results));
} else if (ACTION === 'queueadd') {
  const names = [...new Set(JSON.parse(process.env.GROUP || '[]').map(n => String(n).trim()).filter(Boolean))];
  const phone = (process.env.PHONE || '').replace(/\D/g, '');
  if (!names.length || names.length > 300) throw new Error('GROUP must be a JSON list of 1 to 300 group names');
  if (!/^\d{10,15}$/.test(phone)) throw new Error('PHONE must be a number with country code, e.g. 919876543210');
  const now = Date.now(), out = { queued: 0, missing: [] };
  // PAUSE = seconds between adds (15 to 600); kept for later adds too.
  if (Number(process.env.PAUSE) > 0) {
    out.gapSeconds = Math.min(Math.max(Number(process.env.PAUSE), 15), 600);
    d1(`INSERT INTO settings (k, v) VALUES ('add_gap_ms', '${out.gapSeconds * 1000}') ON CONFLICT(k) DO UPDATE SET v = excluded.v`);
  }
  names.forEach((name, i) => {
    const hits = d1(`SELECT jid FROM chats WHERE kind = 'group' AND TRIM(name) = ${sql(name)}`);
    if (!hits.length) { out.missing.push(name); return; }
    for (const { jid } of hits) {
      d1(`INSERT INTO outbox (id, created, chat, text, mentions) VALUES (${sql('A:' + phone + ':' + jid)}, ${now + i}, ${sql(jid)}, ${sql('Add +' + phone + ' to ' + name)}, ${sql(phone)}) ` +
        // Failed ones again, and ones still waiting after a day (WhatsApp Web only takes the last day's).
        `ON CONFLICT(id) DO UPDATE SET status = 'pending', created = excluded.created, error = NULL ` +
        `WHERE outbox.status = 'failed' OR (outbox.status = 'pending' AND outbox.created < ${now - 86400000})`);
      out.queued++;
    }
  });
  out.cloud = await startCloudWeb();
  console.log('QUEUEADD_JSON ' + JSON.stringify(out));
} else if (ACTION === 'removemember') {
  const names = [...new Set(JSON.parse(process.env.GROUP || '[]').map(n => String(n).trim()).filter(Boolean))];
  const phone = (process.env.PHONE || '').replace(/\D/g, '');
  const [gap, batch, brk] = String(process.env.PAUSE || '').split('/').map(Number);
  const wait = Math.min(Math.max(gap || 20, 10), 120) * 1000, every = batch > 0 ? batch : 0, rest = Math.min(Math.max(brk || 0, 60), 900) * 1000;
  if (!names.length || names.length > (every ? 300 : 20)) throw new Error('GROUP must be a JSON list of group names (up to 20, or 300 with a batch in PAUSE)');
  if (!/^\d{10,15}$/.test(phone)) throw new Error('PHONE must be a number with country code, e.g. 919876543210');
  const pause = ms => new Promise(r => setTimeout(r, ms));
  const results = [];
  for (const name of names) {
    const hits = d1(`SELECT jid FROM chats WHERE kind = 'group' AND TRIM(name) = ${sql(name)}`);
    if (!hits.length) { results.push({ name, ok: false, note: 'no group with this name' }); continue; }
    for (const { jid } of hits) {
      let r;
      for (let attempt = 0; attempt < 4 && !r; attempt++) {
        try {
          const data = await wa('POST', '/groups/' + encodeURIComponent(jid) + '/participants/remove', { participants: [phone] });
          const status = String((Array.isArray(data) && data[0] && data[0].status) || '');
          r = { name, jid, ok: status === '200' || status === '', note: status };
        } catch (e) {
          if (/ 429:/.test(e.message) && attempt < 3) { await pause(15000); continue; }
          if (offline(e)) { console.log('REMOVE_JSON ' + JSON.stringify(results)); throw new Error('Stopped at "' + name + '": ' + e.message); }
          r = { name, jid, ok: false, note: e.message.slice(0, 200) };
        }
      }
      results.push(r);
      console.log((r.ok ? 'REMOVED ' : 'NOT REMOVED ') + name + (r.ok ? '' : ': ' + r.note));
      await pause(every && results.length % every === 0 ? rest : wait);
    }
  }
  console.log('REMOVE_JSON ' + JSON.stringify(results));
} else if (ACTION === 'checkmember') {
  const names = JSON.parse(process.env.GROUP || '[]').map(n => String(n).trim()).filter(Boolean);
  const phone = (process.env.PHONE || '').replace(/\D/g, '');
  const results = [];
  for (const name of names) {
    const hits = d1(`SELECT jid FROM chats WHERE kind = 'group' AND TRIM(name) = ${sql(name)}`);
    if (hits.length !== 1) { results.push({ name, found: hits.length }); continue; }
    try {
      const meta = await wa('GET', '/groups/' + encodeURIComponent(hits[0].jid) + '/metadata');
      const people = (meta && meta.participants) || [];
      const alt = (process.env.NAME || '').trim(); // optional second id to match, e.g. the person's @lid
      const me = people.find(p => { const t = JSON.stringify(p); return t.includes(phone) || (alt && t.includes(alt)); });
      results.push({ name, jid: hits[0].jid, subject: meta && meta.subject, members: people.length, inGroup: !!me, entry: me || null });
    } catch (e) {
      results.push({ name, jid: hits[0].jid, error: e.message });
    }
    await new Promise(r => setTimeout(r, 6000));
  }
  console.log('CHECKMEMBER_JSON ' + JSON.stringify(results));
} else if (ACTION === 'send') {
  const names = [...new Set(JSON.parse(process.env.GROUP || '[]').map(n => String(n).trim()).filter(Boolean))];
  const text = (process.env.TEXT || '').trim();
  const phone = (process.env.PHONE || '').replace(/\D/g, '');   // or one person, for a test
  // PAUSE = seconds between groups, or "seconds/batch/break": a longer break (seconds) after every `batch` groups.
  const [gap, batch, brk] = String(process.env.PAUSE || '').split('/').map(Number);
  const wait = Math.min(Math.max(gap || 20, 10), 120) * 1000, every = batch > 0 ? batch : 0, rest = Math.min(Math.max(brk || 0, 60), 900) * 1000;
  const most = every ? 300 : 20;
  if (phone ? !/^\d{10,15}$/.test(phone) : (!names.length || names.length > most)) throw new Error('GROUP must be a JSON list of 1 to ' + most + ' group names, or PHONE one number with country code');
  const image = (process.env.NAME || '').trim();   // optional: public https URL of an image; TEXT becomes its caption
  if (image && !/^https:\/\/\S+$/.test(image)) throw new Error('NAME (image URL) must be a public https address');
  if ((!text && !image) || text.length > 4000) throw new Error('TEXT must be 1 to 4000 characters (it may be empty only when an image is sent)');
  const pause = ms => new Promise(r => setTimeout(r, ms));
  const results = [];
  const targets = phone ? [{ name: '+' + phone, hits: [{ jid: '+' + phone }] }]
    : names.map(name => ({ name, hits: d1(`SELECT jid FROM chats WHERE kind = 'group' AND TRIM(name) = ${sql(name)}`) }));
  for (const { name, hits } of targets) {
    if (!hits.length) { results.push({ name, ok: false, note: 'no group with this name' }); continue; }
    for (const { jid } of hits) {
      try {
        // WaSender's account protection allows one message every 5 seconds; wait and try again when it says so.
        for (let attempt = 0; ; attempt++) {
          try { await wa('POST', '/send-message', image ? (text ? { to: jid, text, imageUrl: image } : { to: jid, imageUrl: image }) : { to: jid, text }); break; }
          catch (e) { if (/ 429:/.test(e.message) && attempt < 4) { await pause(8000); continue; } throw e; }
        }
        results.push({ name, jid, ok: true });
        console.log('SENT ' + name);
      } catch (e) {
        if (offline(e)) { console.log('SEND_JSON ' + JSON.stringify(results)); throw new Error('Stopped at "' + name + '": ' + e.message); }
        results.push({ name, jid, ok: false, note: e.message.slice(0, 200) });
        console.log('FAILED ' + name + ': ' + e.message.slice(0, 200));
      }
      await pause(every && results.length % every === 0 ? rest : wait);
    }
  }
  console.log('SEND_JSON ' + JSON.stringify(results));
} else if (ACTION === 'sendeach') {
  // A different message to each group (e.g. each supplier's own upload link), one group every 2-3 minutes.
  // TEXT='{"template":"… {link} …","items":[["<jid>@g.us","https://…"],…]}'  PAUSE='min-max' seconds (default 120-180).
  // The workflow keeps TEXT out of this step's env and masks it, and this log shows only each item's position and
  // outcome, never a group, a JID, a link or the text (the repository is public).
  const { readFileSync } = await import('node:fs');
  let raw = process.env.TEXT || '';
  if (!raw && process.env.GITHUB_EVENT_PATH) raw = String((JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')).inputs || {}).text || '');
  let spec;
  try { spec = JSON.parse(raw); } catch (e) { throw new Error('TEXT must be JSON: {"template","items"}'); }
  const template = String(spec.template || '');
  const items = Array.isArray(spec.items) ? spec.items : [];
  if (!template.includes('{link}') || template.length > 3000) throw new Error('The template must contain {link} and be at most 3000 characters');
  if (!items.length || items.length > 150) throw new Error('items must list 1 to 150 groups');
  items.forEach((it, i) => {
    if (!Array.isArray(it) || !/^[\d-]+@g\.us$/.test(String(it[0]))) throw new Error('Item ' + (i + 1) + ' is not a group JID');
    if (!/^https:\/\/\S+$/.test(String(it[1]))) throw new Error('Item ' + (i + 1) + ': the link must be an https address');
  });
  if (new Set(items.map(it => it[0])).size !== items.length) throw new Error('A group is listed twice');
  const [lo, hi] = String(process.env.PAUSE || '').split('-').map(Number);
  const min = Math.min(Math.max(lo || 120, 60), 600), max = Math.min(Math.max(hi || lo || 180, min), 600);
  if (items.length * (min + max) / 2 > 320 * 60) throw new Error('Too many groups for one run at this pause; split the list');
  const pause = ms => new Promise(r => setTimeout(r, ms));
  const scrub = s => String(s).replace(/https?:\/\/\S+/g, '<link>').replace(/\S+@\S+/g, '<id>').replace(/\d{7,}/g, '<id>').slice(0, 120);
  const ok = [], failed = [];
  console.log('SENDEACH ' + items.length + ' groups, ' + min + '-' + max + ' seconds apart');
  for (let i = 0; i < items.length; i++) {
    const [jid, link] = items[i], n = i + 1;
    try {
      // WaSender's account protection allows one message every 5 seconds; wait and try again when it says so.
      for (let attempt = 0; ; attempt++) {
        try { await wa('POST', '/send-message', { to: jid, text: template.split('{link}').join(link) }); break; }
        catch (e) { if (/ 429:/.test(e.message) && attempt < 4) { await pause(8000); continue; } throw e; }
      }
      ok.push(n);
      console.log(n + '/' + items.length + ' sent');
    } catch (e) {
      if (offline(e)) { console.log('SENDEACH_JSON ' + JSON.stringify({ ok, failed, stoppedAt: n })); throw new Error('WhatsApp is not connected; stopped at item ' + n); }
      failed.push(n);
      console.log(n + '/' + items.length + ' failed: ' + scrub(e.message));
    }
    if (n < items.length) await pause((min + Math.random() * (max - min)) * 1000);
  }
  console.log('SENDEACH_JSON ' + JSON.stringify({ ok, failed }));
} else if (ACTION === 'notify') {
  // One message to one group, tagging people in it (e.g. a daily reminder to a colleague in a team group).
  // TEXT='{"to":"<jid>@g.us","text":"… @919876543210 …","mentions":["919876543210"]}'. The workflow keeps TEXT out of
  // this step's env and masks it; this log shows only the outcome, never the group, a number or the text (public repository).
  const { readFileSync } = await import('node:fs');
  let raw = process.env.TEXT || '';
  if (!raw && process.env.GITHUB_EVENT_PATH) raw = String((JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')).inputs || {}).text || '');
  let spec;
  try { spec = JSON.parse(raw); } catch (e) { throw new Error('TEXT must be JSON: {"to","text","mentions"}'); }
  const to = String(spec.to || '').trim();
  const text = String(spec.text || '').trim();
  const mentions = [...new Set((Array.isArray(spec.mentions) ? spec.mentions : []).map(m => String(m).replace(/\D/g, '')))];
  if (!/^[\d-]+@g\.us$/.test(to)) throw new Error('"to" must be a group JID');
  if (!text || text.length > 4000) throw new Error('"text" must be 1 to 4000 characters');
  if (mentions.some(m => !/^\d{10,15}$/.test(m))) throw new Error('Each mention must be a phone number with country code');
  if (mentions.some(m => !text.includes('@' + m))) throw new Error('The text must contain @<number> for each mention, or WhatsApp does not show the tag');
  // WaSender: mentions are the members' JIDs; the @number in the text is what WhatsApp shows as the tag.
  const payload = mentions.length ? { to, text, mentions: mentions.map(m => m + '@s.whatsapp.net') } : { to, text };
  const scrub = s => String(s).replace(/https?:\/\/\S+/g, '<link>').replace(/\S+@\S+/g, '<id>').replace(/\d{7,}/g, '<id>').slice(0, 160);
  for (let attempt = 0; ; attempt++) {
    try { await wa('POST', '/send-message', payload); break; }
    catch (e) {
      // WaSender's account protection allows one message every 5 seconds; wait and try again when it says so.
      if (/ 429:/.test(e.message) && attempt < 4) { await new Promise(r => setTimeout(r, 8000)); continue; }
      console.log('NOTIFY_JSON ' + JSON.stringify({ ok: false, error: scrub(e.message) }));
      throw new Error('The message was not sent: ' + scrub(e.message));
    }
  }
  console.log('NOTIFY_JSON ' + JSON.stringify({ ok: true, mentions: mentions.length, chars: text.length }));
} else if (ACTION === 'greet') {
  const from = Math.min(...GREETINGS.map(g => g.from)), until = Math.max(...GREETINGS.map(g => g.until));
  const rows = d1(`SELECT id, t, chat, is_group, from_me, sender_phone, sender_name, text FROM messages WHERE is_group = 0 AND from_me = 0 AND t >= ${from} AND t < ${until} AND IFNULL(text, '') <> '' ORDER BY t`);
  const seen = new Set(), todo = [];
  for (const r of rows) {
    const g = greetingFor(r);
    if (!g) continue;
    const person = r.sender_phone || String(r.chat).split('@')[0];
    const id = 'G:' + g.key + ':' + person;
    if (seen.has(id)) continue;
    seen.add(id);
    if (d1(`SELECT 1 AS x FROM outbox WHERE id = ${sql(id)}`).length) continue;
    const mine = d1(`SELECT text FROM messages WHERE chat = ${sql(r.chat)} AND from_me = 1 AND t >= ${r.t} ORDER BY t LIMIT 50`);
    if (mine.some(m => g.re.test(String(m.text || '')))) continue;
    todo.push({ id, chat: r.chat, quote: r.id, reply: g.reply, name: r.sender_name || '', phone: r.sender_phone || '', said: String(r.text).slice(0, 80) });
  }
  if (ID === 'run') {
    const now = Date.now();
    // replies WaSender refused for sending too fast get another try
    d1("UPDATE outbox SET status = 'pending', via = NULL, created = " + now + " WHERE id LIKE 'G:%' AND status = 'failed' AND error LIKE '%429%'");
    for (const o of todo) d1(`INSERT OR IGNORE INTO outbox (id, created, chat, quote, text) VALUES (${sql(o.id)}, ${now}, ${sql(o.chat)}, ${sql(o.quote)}, ${sql(o.reply)})`);
  }
  console.log('GREET_JSON ' + JSON.stringify({ queued: ID === 'run', items: todo }));
} else if (ACTION === 'groupadmins') {
  const names = [...new Set(JSON.parse(process.env.GROUP || '[]').map(n => String(n).trim()).filter(Boolean))];
  if (!names.length || names.length > 60) throw new Error('GROUP must be a JSON list of 1 to 60 group names');
  const wait = Math.min(Math.max(Number(process.env.PAUSE) || 15, 8), 120) * 1000;
  const results = [];
  for (const name of names) {
    const hits = d1(`SELECT jid FROM chats WHERE kind = 'group' AND TRIM(name) = ${sql(name)}`);
    if (!hits.length) { results.push({ name, error: 'no group with this name' }); continue; }
    for (const { jid } of hits) {
      try {
        const meta = await wa('GET', '/groups/' + encodeURIComponent(jid) + '/metadata');
        const admins = ((meta && meta.participants) || []).filter(p => p && p.admin).map(p => {
          const ids = [p.id, p.jid, p.lid, p.phoneNumber].filter(Boolean).map(String);
          const known = d1(`SELECT name, pn FROM contacts WHERE jid IN (${ids.map(sql).join(', ')}) LIMIT 1`)[0] || {};
          const pnId = ids.find(x => /@s\.whatsapp\.net$/.test(x)) || (p.phoneNumber ? String(p.phoneNumber) : '');
          const phone = (pnId ? pnId.split('@')[0].split(':')[0] : '') || String(known.pn || '').split('@')[0];
          return { role: p.admin, phone: phone.replace(/\D/g, ''), saved: known.name || '', id: ids[0] || '' };
        });
        results.push({ name, admins });
      } catch (e) {
        if (offline(e)) { console.log('ADMINLIST_JSON ' + JSON.stringify(results)); throw new Error('Stopped at "' + name + '": ' + e.message); }
        results.push({ name, error: e.message.slice(0, 200) });
      }
      await new Promise(r => setTimeout(r, wait));
    }
  }
  console.log('ADMINLIST_JSON ' + JSON.stringify(results));
} else if (ACTION === 'invitelinks') {
  const names = [...new Set(JSON.parse(process.env.GROUP || '[]').map(n => String(n).trim()).filter(Boolean))];
  if (!names.length || names.length > 150) throw new Error('GROUP must be a JSON list of 1 to 150 group names');
  const wait = Math.min(Math.max(Number(process.env.PAUSE) || 15, 8), 120) * 1000;
  const results = [];
  for (const name of names) {
    const hits = d1(`SELECT jid FROM chats WHERE kind = 'group' AND TRIM(name) = ${sql(name)}`);
    if (!hits.length) { results.push({ name, error: 'no group with this name' }); continue; }
    for (const { jid } of hits) {
      try {
        const d = await wa('GET', '/groups/' + encodeURIComponent(jid) + '/invite-link');
        const link = (d && (d.inviteUrl || d.inviteLink || d.link || d.url)) || (d && d.code ? 'https://chat.whatsapp.com/' + d.code : '') || (typeof d === 'string' ? d : '');
        results.push(link ? { name, link } : { name, raw: JSON.stringify(d).slice(0, 300) });
      } catch (e) {
        if (offline(e)) { console.log('INVITES_JSON ' + JSON.stringify(results)); throw new Error('Stopped at "' + name + '": ' + e.message); }
        results.push({ name, error: e.message.slice(0, 200) });
      }
      await new Promise(r => setTimeout(r, wait));
    }
  }
  console.log('INVITES_JSON ' + JSON.stringify(results));
} else if (ACTION === 'status') {
  let out;
  try { out = await wa('GET', '/status'); } catch (e) { out = { error: e.message }; }
  // Where messages are arriving from (WhatsApp Web = the computer; anything else = the WaSender webhook).
  out.sources = d1(`SELECT IFNULL(event, '') AS event, COUNT(*) AS n, MAX(received_at) AS last FROM messages WHERE received_at > ${Date.now() - 86400000} GROUP BY event`)
    .map(r => ({ event: r.event, n: r.n, last: new Date(r.last).toISOString() }));
  out.outbox = d1(`SELECT status, IFNULL(via, '') AS via, COUNT(*) AS n, MAX(IFNULL(error, '')) AS error FROM outbox WHERE created > ${Date.now() - 86400000} AND id NOT LIKE 'A:%' GROUP BY status, via`);
  out.adds = d1(`SELECT status, COUNT(*) AS n, MAX(IFNULL(error, '')) AS error, MAX(IFNULL(sent_at, 0)) AS last FROM outbox WHERE id LIKE 'A:%' GROUP BY status`);
  out.addFailed = d1(`SELECT text, error FROM outbox WHERE id LIKE 'A:%' AND status = 'failed' ORDER BY created LIMIT 30`);
  out.addRecent = d1(`SELECT text, status, claimed_at, sent_at, IFNULL(error, '') AS error FROM outbox WHERE id LIKE 'A:%' AND claimed_at IS NOT NULL ORDER BY claimed_at DESC LIMIT 12`)
    .map(r => ({ group: String(r.text).replace(/^Add \+\d+ to /, ''), status: r.status, claimed: r.claimed_at ? new Date(r.claimed_at).toISOString().slice(11, 19) : '', sent: r.sent_at ? new Date(r.sent_at).toISOString().slice(11, 19) : '', error: r.error }));
  out.webSeen = new Date(Number((d1("SELECT v FROM settings WHERE k = 'web_seen'")[0] || {}).v) || 0).toISOString();
  try {
    const c = JSON.parse((d1("SELECT v FROM settings WHERE k = 'wa_runner'")[0] || {}).v || 'null');
    out.cloud = c && { state: c.state, at: new Date(Number(c.at) || 0).toISOString(), okAt: c.okAt ? new Date(Number(c.okAt)).toISOString() : '',
      added: c.added, refused: c.refused, sent: c.sent, waiting: c.waiting, codes: c.codes, run: c.run, error: c.error };
  } catch (e) { out.cloud = null; }
  console.log('STATUS_JSON ' + JSON.stringify(out));
} else if (ACTION === 'paircode') {
  // Encrypted, because this log is public; only the holder of the private key can read it.
  const { publicEncrypt, constants } = await import('node:crypto');
  let pair = null;
  try { pair = JSON.parse((d1("SELECT v FROM settings WHERE k = 'wa_pair'")[0] || {}).v || 'null'); } catch (e) { pair = null; }
  const fresh = pair && pair.code && Date.now() - Number(pair.at) < 10 * 60000;
  if (!fresh) console.log('PAIRCODE_ENC none');
  else {
    const key = String(process.env.TEXT || '').replace(/\\n/g, '\n');
    if (!/BEGIN PUBLIC KEY/.test(key)) throw new Error('TEXT must be a PEM public key');
    const enc = publicEncrypt({ key, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
      Buffer.from(JSON.stringify({ code: pair.code, at: pair.at, tail: pair.tail || '' })));
    console.log('PAIRCODE_ENC ' + enc.toString('base64'));
  }
} else if (ACTION === 'admins') {
  const names = [...new Set(JSON.parse(process.env.GROUP || '[]').map(n => String(n).trim()).filter(Boolean))];
  if (!names.length || names.length > 300) throw new Error('GROUP must be a JSON list of 1 to 300 group names');
  const u = await wa('GET', '/user') || {};
  const mine = [u.id, u.lid].filter(Boolean).map(x => String(x).split('@')[0].split(':')[0]);
  if (!mine.length) throw new Error('WaSender did not return the office number');
  const results = [];
  for (const name of names) {
    const hits = d1(`SELECT jid FROM chats WHERE kind = 'group' AND TRIM(name) = ${sql(name)}`);
    if (!hits.length) { results.push({ name, error: 'no group with this name' }); continue; }
    for (const { jid } of hits) {
      try {
        const meta = await wa('GET', '/groups/' + encodeURIComponent(jid) + '/metadata');
        const people = (meta && meta.participants) || [];
        const me = people.find(p => { const t = JSON.stringify(p); return mine.some(m => t.includes(m)); });
        results.push({ name, jid, subject: meta && meta.subject, member: !!me, role: (me && me.admin) || null });
      } catch (e) {
        if (offline(e)) { console.log('ADMINS_JSON ' + JSON.stringify(results)); throw new Error('Stopped at "' + name + '": ' + e.message); }
        results.push({ name, jid, error: e.message.slice(0, 200) });
      }
      await new Promise(r => setTimeout(r, 4000));
    }
  }
  console.log('ADMINS_JSON ' + JSON.stringify(results));
} else if (ACTION === 'erpcheck') {
  const token = String(process.env.ERP_API_TOKEN || '').trim();
  const tasks = d1("SELECT m.text FROM flags f JOIN messages m ON m.id = f.msg_id WHERE f.reasons LIKE '%tasksys%' " +
    "AND m.text LIKE '%one task for you%' ORDER BY f.t DESC LIMIT 50").map(r => parseRecoTask(r.text)).filter(Boolean);
  console.log('RECO_TASKS ' + JSON.stringify(tasks.map(t => ({ supplier: t.supplier, rows: t.rows.length, notes: t.notes.length }))));
  if (!token) { console.log('ERP_CHECK {"key":"not set"}'); process.exit(0); }
  if (!/^[^:\s]+:[^:\s]+$/.test(token)) console.log('ERP_CHECK {"warning":"the key is not written as key:secret"}');
  const who = await fetch('https://xpertpack.frappe.cloud/api/method/frappe.auth.get_logged_user', { headers: { Authorization: 'token ' + token } });
  console.log('ERP_CHECK ' + JSON.stringify({ key: who.ok ? 'accepted' : 'refused', http: who.status }));
  if (!who.ok) process.exit(0);
  const given = (process.env.TEXT || '').split(/[\s,]+/).filter(Boolean);
  const nos = given.length ? given : [...new Set(tasks.flatMap(t => t.rows.map(r => r.doc).concat(t.notes.flatMap(n => n.docs))))];
  // findErpDocs keeps a cache in D1; here a no-op stand-in, so every number is really asked.
  const DB = { prepare: () => ({ bind: () => ({ all: async () => ({ results: [] }) }) }), batch: async () => [] };
  const out = {};
  for (let i = 0; i < nos.length && i < 40; i += 8) Object.assign(out, await findErpDocs({ DB, ERP_API_TOKEN: token }, nos.slice(i, i + 8)));
  console.log('ERP_DOCS ' + JSON.stringify(Object.entries(out).map(([q, d]) => d ? { q, doctype: d.doctype, name: d.name, status: d.status } : { q, found: false })));
  // The same PDF call the dashboard's ⬇ PDF button makes (default print format), for the first document found.
  const first = Object.values(out).find(Boolean);
  if (first) {
    const res = await fetch('https://xpertpack.frappe.cloud/api/method/frappe.utils.print_format.download_pdf?doctype=' + encodeURIComponent(first.doctype) +
      '&name=' + encodeURIComponent(first.name) + '&no_letterhead=0', { headers: { Authorization: 'token ' + token } });
    const b = new Uint8Array(await res.arrayBuffer());
    console.log('ERP_PDF ' + JSON.stringify({ name: first.name, http: res.status, bytes: b.length, pdf: b.length > 4 && String.fromCharCode(...b.slice(0, 4)) === '%PDF' }));
  }
  // The group "📤 Send to group" would offer for each task's supplier (from the ERP supplier name, then the task's).
  const groups = d1("SELECT jid, name FROM chats WHERE kind = 'group' AND name IS NOT NULL");
  console.log('ERP_GROUPS ' + JSON.stringify(tasks.map(t => {
    const d = t.rows.map(r => out[r.doc]).concat(t.notes.flatMap(n => n.docs.map(x => out[x]))).find(Boolean);
    const m = matchSupplierGroup([d && d.supplierName, d && d.supplier, t.supplier], groups);
    return { task: t.supplier.slice(0, 40), erp: d ? d.supplierName || d.supplier : null, group: m ? m.name : null, ties: m ? m.count : 0 };
  }).filter(x => x.erp)));
  const blank = new TextEncoder().encode('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj ' +
    '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 72 72]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF');
  try { console.log('WA_UPLOAD ' + JSON.stringify({ ok: true, host: new URL(await waUpload(process.env, blank, 'application/pdf')).host })); }
  catch (e) { console.log('WA_UPLOAD ' + JSON.stringify({ ok: false, error: e.message.slice(0, 200) })); }
} else if (ACTION === 'erpjid') {
  // One group can serve several suppliers (same owner, several sites), so the same JID may go to several suppliers.
  // contact: ERP refuses any change to a supplier without Mobile No and Email ID, so this mode saves the supplier's
  // mobile and email (from the Supplier JID List) together with the JID, each only where ERP has none; ERP then makes
  // the supplier's primary contact from them. The repository is public: the workflow keeps that TEXT out of this
  // step's env and masks it, and this log shows ERP codes, which fields were set and outcomes, never a value.
  const token = String(process.env.ERP_API_TOKEN || '').trim();
  if (!token) throw new Error('ERP_API_TOKEN is not set');
  const mode = (process.env.NAME || 'check').trim();
  if (mode !== 'check' && mode !== 'apply' && mode !== 'contact') throw new Error('NAME must be check, apply or contact');
  let raw = process.env.TEXT || '';
  if (!raw && process.env.GITHUB_EVENT_PATH) {
    const { readFileSync } = await import('node:fs');
    raw = String((JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')).inputs || {}).text || '');
  }
  let list;
  try { list = JSON.parse(raw || '[]'); } catch (e) { throw new Error('TEXT must be JSON'); }
  // contact can also take {"items": [...], "key": "<PEM public key>"}: ERP's full refusal messages (they name the supplier)
  // are then printed encrypted to that key, as xppdigest does, so the reason can be read without showing it here.
  let pem = '';
  if (mode === 'contact' && list && !Array.isArray(list) && typeof list === 'object') {
    pem = String(list.key || '').replace(/\\n/g, '\n');
    if (!/BEGIN PUBLIC KEY/.test(pem)) throw new Error('key must be a PEM public key');
    list = list.items;
  }
  if (!Array.isArray(list)) throw new Error('TEXT must be a JSON list');
  const contact = {}, refusals = [];
  if (mode === 'contact') {
    list = list.map((it, i) => {
      if (!Array.isArray(it) || it.length !== 3) throw new Error('Item ' + (i + 1) + ' must be [code, mobile, email]');
      const [c, m, e] = it.map(x => String(x == null ? '' : x).trim());
      if (!/^\+?\d[\d ()-]{5,18}\d$/.test(m) || m.replace(/\D/g, '').length < 8) throw new Error('Item ' + (i + 1) + ': the mobile number is not valid');
      if (!/^[^\s@,;]+@[^\s@,;]+\.[A-Za-z]{2,}$/.test(e)) throw new Error('Item ' + (i + 1) + ': the email is not valid');
      contact[c.toUpperCase()] = { mobile: m, email: e };
      return c;
    });
  }
  const codes = [...new Set(list.map(c => String(c).trim().toUpperCase()))];
  if (!codes.length || codes.length > 250 || codes.some(c => !/^S{1,2}\d{6}$/.test(c))) throw new Error('TEXT must list 1 to 250 ERP supplier codes, such as ["S001295"]');
  const linked = Object.fromEntries(d1('SELECT code, supplier, jid FROM supplier_groups WHERE code IN (' + codes.map(sql).join(', ') + ')').map(r => [r.code, r]));
  const ERP = 'https://xpertpack.frappe.cloud/api/resource/Supplier';
  const headers = { Authorization: 'token ' + token, 'Content-Type': 'application/json', Accept: 'application/json' };
  const tail = jid => '…' + String(jid).replace(/@g\.us$/, '').slice(-4);
  const digits = s => String(s || '').replace(/\D/g, '');
  const results = [];
  for (const code of codes) {
    const g = linked[code];
    if (!g) { results.push({ code, result: 'not linked on the dashboard' }); continue; }
    try {
      // The supplier's ERP record: by its full name, else the one supplier whose name ends in the code.
      let name = g.supplier, doc = null;
      const res = await fetch(ERP + '/' + encodeURIComponent(name), { headers });
      if (res.ok) doc = (await res.json()).data;
      else {
        const q = await fetch(ERP + '?fields=' + encodeURIComponent('["name"]') + '&filters=' + encodeURIComponent(JSON.stringify([['name', 'like', '%' + code]])) +
          '&limit_page_length=3', { headers });
        const hits = q.ok ? (await q.json()).data || [] : [];
        if (hits.length === 1) {
          name = hits[0].name;
          const again = await fetch(ERP + '/' + encodeURIComponent(name), { headers });
          if (again.ok) doc = (await again.json()).data;
        }
        if (!doc) { results.push({ code, result: hits.length > 1 ? 'more than one ERP supplier ends in this code' : 'not found in ERP' }); continue; }
      }
      const old = String(doc.custom_whatsapp_jid || '').trim();
      const was = !old ? 'empty' : old === g.jid ? 'same' : /@g\.us$/.test(old) ? 'another group' : old.replace(/\D/g, '').length >= 10 ? 'a phone number' : 'a placeholder';
      const row = { code, was, jid: tail(g.jid) };
      const body = {};
      if (was === 'empty' || was === 'a placeholder') body.custom_whatsapp_jid = g.jid;
      if (mode === 'contact' && 'custom_whatsapp_jid' in body) {
        if (!String(doc.mobile_no || '').trim()) body.mobile_no = contact[code].mobile;
        if (!String(doc.email_id || '').trim()) body.email_id = contact[code].email;
      }
      const set = Object.keys(body).map(k => ({ custom_whatsapp_jid: 'jid', mobile_no: 'mobile', email_id: 'email' })[k]);
      if (was === 'same') row.result = 'already set';
      else if (was === 'another group' || was === 'a phone number') row.result = 'left alone';
      else if (mode === 'check') row.result = 'would set';
      else {
        row.set = set;
        const put = await fetch(ERP + '/' + encodeURIComponent(name), { method: 'PUT', headers, body: JSON.stringify(body) });
        const text = await put.text();
        if (put.ok) {
          let now = {};
          try { now = JSON.parse(text).data || {}; } catch (e) { now = {}; }
          const ok = String(now.custom_whatsapp_jid || '') === g.jid &&
            (!body.mobile_no || digits(now.mobile_no) === digits(body.mobile_no)) &&
            (!body.email_id || String(now.email_id || '').toLowerCase() === body.email_id.toLowerCase());
          row.result = ok ? 'set' : 'saved, but ERP shows another value';
          if (mode === 'contact') row.primaryContact = !!now.supplier_primary_contact;
        } else {
          // ERP's message names the supplier ("[Supplier, <name>]: mobile_no, email_id") and the log is public, so only the
          // error type and, for a missing mandatory field, the field names are kept.
          let why = text;
          try { const j = JSON.parse(text); why = j.exception || j._server_messages || j.message || text; } catch (e) { why = text; }
          why = String(why).replace(/<[^>]*>/g, '').replace(/\s+/g, ' ');
          const type = (why.match(/frappe\.exceptions\.(\w+)/) || [])[1] || 'error';
          const fields = (why.match(/\]:\s*([a-z0-9_]+(?:\s*,\s*[a-z0-9_]+)*)\s*$/) || [])[1] || '';
          row.result = 'refused (' + put.status + '): ' + type + (fields ? ' (' + fields.replace(/\s+/g, '') + ')' : '');
          if (pem) {
            let full = text;
            try { const j = JSON.parse(text); full = [j.exception, j._server_messages, j.message].filter(Boolean).join(' | '); } catch (e) { full = text; }
            refusals.push({ code, message: String(full).replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').slice(0, 2000) });
          }
        }
        await new Promise(r => setTimeout(r, 500));
      }
      results.push(row);
    } catch (e) {
      // A dropped connection to ERP stops only this supplier; running the same list again skips the ones already set.
      results.push({ code, result: 'ERP did not answer; run again' });
    }
  }
  console.log('ERPJID_JSON ' + JSON.stringify(results));
  if (pem && refusals.length) {
    // The same sealing as xppdigest: AES-256-GCM over the gzipped JSON; key, IV and tag encrypted by RSA-OAEP (sha256).
    const { publicEncrypt, randomBytes, createCipheriv, constants } = await import('node:crypto');
    const { gzipSync } = await import('node:zlib');
    const aesKey = randomBytes(32), iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', aesKey, iv);
    const data = Buffer.concat([cipher.update(gzipSync(Buffer.from(JSON.stringify(refusals)))), cipher.final()]);
    const sealed = publicEncrypt({ key: pem, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.concat([aesKey, iv, cipher.getAuthTag()]));
    console.log('ERPJID_KEY ' + sealed.toString('base64'));
    const b64 = data.toString('base64');
    for (let i = 0; i < b64.length; i += 20000) console.log('ERPJID_DATA ' + b64.slice(i, i + 20000));
    console.log('ERPJID_END ' + b64.length);
  }
} else if (ACTION === 'wagroups') {
  const live = (await wa('GET', '/groups') || []).filter(g => g && g.id)
    .map(g => ({ jid: String(g.id), name: String(g.name || g.subject || '').trim() }));
  const dash = Object.fromEntries(d1("SELECT jid, name FROM chats WHERE kind = 'group'").map(c => [c.jid, c.name == null ? '' : String(c.name).trim()]));
  const liveSet = new Set(live.map(g => g.jid));
  console.log('WAGROUPS_JSON ' + JSON.stringify({
    live: live.length, dashboard: Object.keys(dash).length, dashboardNamed: Object.values(dash).filter(Boolean).length,
    notOnDashboard: live.filter(g => !(g.jid in dash)).map(g => [g.jid, g.name]),
    unnamedOnDashboard: live.filter(g => g.jid in dash && !dash[g.jid]).map(g => [g.jid, g.name]),
    renamed: live.filter(g => dash[g.jid] && g.name && dash[g.jid] !== g.name).map(g => [g.jid, dash[g.jid], g.name]),
    notInWhatsApp: Object.keys(dash).filter(j => !liveSet.has(j)).length,
  }));
  for (let i = 0; i < live.length; i += 150) console.log('WAGROUPS_JIDS ' + JSON.stringify(live.slice(i, i + 150).map(g => g.jid)));
  let web = null;
  try { web = JSON.parse((d1("SELECT v FROM settings WHERE k = 'web_groups'")[0] || {}).v || 'null'); } catch (e) { web = null; }
  console.log('WEB_GROUPS_JSON ' + JSON.stringify(web ? { at: new Date(web.at).toISOString(), total: web.total, left: web.left || [], added: web.added || [] } : null));
  if ((process.env.NAME || '').trim() === 'web') {
    d1("INSERT INTO settings (k, v) VALUES ('web_groups_wanted', " + sql(String(Date.now())) + ") ON CONFLICT(k) DO UPDATE SET v = excluded.v");
    console.log('WEB_GROUPS_REQUESTED ' + JSON.stringify({ cloud: await startCloudWeb() }));
  }
} else {
  throw new Error('ACTION must be list, update, sessions, mgmt, tasksources, groupmsgs, xppdigest, followups, groups, grouplist, erplist, suppliergroups, rename, addmember, queueadd, removemember, checkmember, admins, groupadmins, invitelinks, status, send, greet, erpcheck, erpjid or wagroups');
}
