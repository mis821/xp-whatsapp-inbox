// End-to-end tests: real SQL (node:sqlite standing in for D1), fake WaSender.
// Run: node test/run.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { makeD1 } from './d1.mjs';
import { makeWorker, dayKey, parseKaam, shortParty, briefText, flagReasons, ownerOf, taskKey, paymentChats, parseRecoTask, docKey, matchSupplierGroup, supplierCode,
  parseMgmtTask, checkMgmtTask, checkNewMgmtTasks, taskMsgInfo, buildTaskCards, inr, ddmmyyyy } from '../src/app.js';

const ROOT = new URL('..', import.meta.url).pathname;
const ME_PN = '919999900000', ME_LID = '123450000000001';
const sent = [];
globalThis.fetch = async (url, opts = {}) => {
  const path = String(url).replace('https://www.wasenderapi.com/api', '');
  const body = (d, status = 200) => new Response(JSON.stringify(d), { status });
  if (path === '/user') return body({ success: true, data: { id: ME_PN + ':12@s.whatsapp.net', lid: ME_LID + ':12@lid', name: 'XP Purchase' } });
  if (path === '/status') return body({ status: 'connected' });
  if (path === '/groups') return body({ success: true, data: [
    { id: 'G1@g.us', name: 'XPP | Jyoti Timbers | Orders & Bills' }, { id: 'G2@g.us', name: 'Internal Payment Request' },
    { id: 'G3@g.us', name: 'XP Store Ops' }, { id: 'G4@g.us', name: 'Vendor payment' }] });
  if (path.startsWith('/groups/') && path.endsWith('/metadata')) return body({ success: true, data: { subject: 'Fetched Group Name' } });
  if (path === '/contacts') return body({ success: true, data: [
    { id: '918888800000@s.whatsapp.net', lid: '777@lid', notify: 'Ramesh Jyoti' },
    { id: '917777700000@s.whatsapp.net', lid: null, notify: 'Mahesh Bhagwati' }] });
  if (path === '/send-message') { sent.push(JSON.parse(opts.body)); return body({ success: true, data: { msgId: 1 } }); }
  return body({ message: 'nope' }, 404);
};

const env = { DB: makeD1(ROOT + 'migrations'), WASENDER_API_KEY: 'k', DASHBOARD_PASSWORD: 'secret-pass' };
const worker = makeWorker('<html>INBOX</html>', fs.readFileSync(ROOT + 'src/wa-sync.user.js', 'utf8'), fs.readFileSync(ROOT + 'src/wa-core.js', 'utf8'));
const pending = [];
const ctx = { waitUntil: p => pending.push(p) };
const req = (path, init = {}) => worker.fetch(new Request('https://wa.example.workers.dev' + path, init), env, ctx);
const now = Date.now(), sec = Math.floor(now / 1000);

// ---------- login ----------
let r = await req('/');
assert.match(await r.text(), /type="password"/, 'login page when logged out');
r = await req('/api/rpc', { method: 'POST', body: JSON.stringify({ fn: 'getWaInbox', args: [2] }) });
assert.equal(r.status, 401, 'rpc needs login');
r = await req('/login', { method: 'POST', body: new URLSearchParams({ password: 'wrong' }) });
assert.equal(r.status, 401);
r = await req('/login', { method: 'POST', body: new URLSearchParams({ password: 'secret-pass' }) });
assert.equal(r.status, 303);
const cookie = r.headers.get('set-cookie').split(';')[0];
assert.ok(cookie.startsWith('xpwa='));
r = await req('/', { headers: { cookie } });
assert.equal(await r.text(), '<html>INBOX</html>');
assert.equal((await req('/', { headers: { cookie: 'xpwa=9999999999999.deadbeef' } })).status, 200);
assert.match(await (await req('/', { headers: { cookie: 'xpwa=9999999999999.deadbeef' } })).text(), /password/, 'forged cookie refused');

const rpc = async (fn, ...args) => {
  const res = await req('/api/rpc', { method: 'POST', headers: { cookie, 'content-type': 'application/json', origin: 'https://wa.example.workers.dev' }, body: JSON.stringify({ fn, args }) });
  const j = await res.json();
  if (j.error) throw new Error(j.error);
  return j.data;
};
assert.equal((await req('/api/rpc', { method: 'POST', headers: { cookie, origin: 'https://evil.example' }, body: '{}' })).status, 403, 'cross-origin refused');

// ---------- webhook ----------
const setup = await rpc('getWaSetup');
const hook = new URL(setup.webhookUrl).pathname + new URL(setup.webhookUrl).search;
assert.equal((await req('/webhook?token=nope', { method: 'POST', body: '{}' })).status, 401);
let n = 0;
const post = body => req(hook, { method: 'POST', body: JSON.stringify(body) });
const m = (chat, opts) => ({ event: 'messages.upsert', timestamp: sec, data: { messages: Object.assign({ key: Object.assign({ id: 'M' + (++n), fromMe: false, remoteJid: chat }, opts.key || {}) }, opts.msg) } });

// contacts first so ingest can name senders
await rpc('syncWaNames');
await post(m('G1@g.us', { key: { participant: '777@lid', cleanedParticipantPn: '918888800000' }, msg: { messageTimestamp: sec - 3 * 3600, messageBody: '@' + ME_LID + ' sir payment kab hoga?', message: { extendedTextMessage: { text: 'x', contextInfo: { mentionedJid: [ME_LID + '@lid'] } } } } }));
await post({ event: 'messages.received', data: { messages: { key: { id: 'M1', remoteJid: 'G1@g.us' }, messageBody: 'dup', message: { conversation: 'dup' } } } });
await post(m('G3@g.us', { key: { participant: '555@lid' }, msg: { pushName: 'Store Guy', messageTimestamp: String(sec - 7200), messageBody: 'material aa gaya', message: { conversation: 'material aa gaya' } } }));
await post(m('G3@g.us', { key: { fromMe: true }, msg: { messageTimestamp: sec - 1200, messageBody: 'ok', message: { conversation: 'ok' } } }));
await post(m('917777700000@s.whatsapp.net', { key: { cleanedSenderPn: '917777700000' }, msg: { messageTimestamp: sec - 3600, messageBody: 'Sir dispatch kal hoga', message: { conversation: 'Sir dispatch kal hoga' } } }));
await post(m('917777700000@s.whatsapp.net', { msg: { message: { reactionMessage: { text: '👍' } } } }));
await post(m('status@broadcast', { msg: { message: { conversation: 'status' } } }));
await post(m('G2@g.us', { key: { participant: '918888800000@s.whatsapp.net' }, msg: { messageTimestamp: sec - 1800, message: { ephemeralMessage: { message: { imageMessage: { caption: 'bill attached', contextInfo: { participant: ME_PN + '@s.whatsapp.net' } } } } } } }));
await post(m('G9@g.us', { key: { participant: '1@lid' }, msg: { messageTimestamp: sec - 100, messageBody: 'new group', message: { conversation: 'new group' } } }));
await post({ event: 'messages.upsert', data: { messages: { key: { id: 'K1', fromMe: true, remoteJid: ME_LID + '@lid' }, messageTimestamp: sec - 600, messageBody: '#kaam Jyoti Timbers: payment kal ho jayega', message: { conversation: '#kaam Jyoti Timbers: payment kal ho jayega' } } } });
await post({ event: 'messages.upsert', data: { messages: { key: { id: 'K2', fromMe: true, remoteJid: 'G4@g.us' }, messageTimestamp: sec - 500, messageBody: '#task material 15/10 tak bhejna', message: { conversation: '#task material 15/10 tak bhejna' } } } });
await post({ event: 'messages.upsert', data: { messages: { key: { id: 'K1', fromMe: true, remoteJid: ME_LID + '@lid' }, messageBody: '#kaam Jyoti Timbers: payment kal ho jayega', message: { conversation: 'x' } } } });
await post({ event: 'call', data: { call: { id: 'C1', from: '917777700000@s.whatsapp.net', date: new Date(now - 300000).toISOString(), status: 'offer' } } });
await post({ event: 'call', data: { call: [{ id: 'C1', from: '917777700000@s.whatsapp.net', status: 'timeout' }] } });
await post(m('G2@g.us', { key: { participant: 'x@lid' }, msg: { messageTimestamp: sec - 5 * 86400, messageBody: 'old', message: { conversation: 'old' } } }));
await Promise.all(pending);

const count = env.DB.raw.prepare('SELECT COUNT(*) c FROM messages').get().c;
console.log('messages stored:', count);
assert.equal(count, 10, 'dups, reactions, status skipped');

let d = await rpc('getWaInbox', 2);
const show = d => d.chats.map(c => `${c.name} [${c.cat}] unseen=${c.unseen} pending=${c.pending} calls=${c.calls} total=${c.total} lp=${c.lastPending ? c.lastPending.who + ':' + c.lastPending.text.slice(0, 22) : '-'}`).join('\n');
console.log(show(d));
const by = s => d.chats.find(c => c.name.indexOf(s) !== -1);
assert.equal(by('Jyoti').pending, 1, 'LID mention');
const jy = await rpc('getWaChat', by('Jyoti').jid, 2);
assert.equal(jy.msgs[0].who, 'Ramesh Jyoti', 'sender named from contacts');
assert.match(jy.msgs[0].text, /^@Aap /, 'mention shown as @Aap');
assert.equal(jy.msgs[0].pending, true);
assert.match(by('Jyoti').preview.text, /^@Aap /);
assert.equal(d.callsToday.length, 1);
assert.deepEqual(await rpc('searchWa', 'dispatch', 2), ['917777700000@s.whatsapp.net']);
assert.deepEqual(await rpc('searchWa', '100%', 2), []);
assert.equal(by('Store').unseen, 0, 'reply clears unseen');
assert.equal(by('Payment Request').pending, 1, 'reply-to-me tag');
assert.equal(by('Mahesh').calls, 1, 'call deduped');
assert.equal(by('Mahesh').pending, 2);
assert.equal(by('Fetched Group').total, 1, 'unknown group named via metadata');
assert.ok(!d.chats.some(c => c.jid.startsWith(ME_LID)), 'self chat hidden');
assert.equal(by('Payment Request').total, 1, 'old rows outside window');
assert.equal(d.tasks.length, 2, '#kaam captured once each');
const k1 = d.tasks.find(t => t.msgId === 'K1'), k2 = d.tasks.find(t => t.msgId === 'K2');
assert.deepEqual([k1.party, k1.type, k1.team, k1.due], ['Jyoti Timbers', 'Payment', 'Accounts', dayKey(now + 86400000)]);
assert.deepEqual([k2.party, k2.type], ['Vendor payment', 'Material']);
assert.ok(k2.due.endsWith('-10-15'));

// seen / clear / mute / category
await rpc('markWaChatsSeen', [{ jid: by('Jyoti').jid, t: by('Jyoti').lastT }]);
await rpc('clearWaChatTags', by('Mahesh').jid, by('Mahesh').lastT);
await rpc('setWaChatMuted', 'G3@g.us', true);
await rpc('setWaChatCategory', 'G4@g.us', 'Customer');
d = await rpc('getWaInbox', 2);
assert.equal(by('Jyoti').unseen, 0); assert.equal(by('Jyoti').pending, 1, 'seen keeps tag');
assert.equal(by('Mahesh').pending, 0); assert.equal(by('Store').muted, true);
assert.equal(by('Vendor').cat, 'Customer');

// tasks
let tasks = await rpc('addWaTask', { kaam: '=SUM(1) +91 wale ko call', party: 'Maruti', type: 'Reply', due: dayKey(now - 2 * 86400000), team: 'Self' });
const t3 = tasks.find(t => t.party === 'Maruti');
assert.equal(t3.kaam, '=SUM(1) +91 wale ko call');
tasks = await rpc('updateWaTask', t3.id, { status: 'Done', note: 'ho gaya' });
assert.equal(tasks.find(t => t.id === t3.id).status, 'Done');
const before = tasks.length;
tasks = await rpc('addWaTask', { kaam: 'pehla', msgId: 'M1', chat: 'G1@g.us' });
tasks = await rpc('addWaTask', { kaam: 'doosra', msgId: 'M1', chat: 'G1@g.us' });
assert.equal(tasks.length, before + 2, 'two tasks from one message both saved');
await assert.rejects(rpc('addWaTask', { kaam: ' ' }), /empty|describe/);
await assert.rejects(rpc('addWaTask', { kaam: 'x', due: '12/10' }), /due date/);
tasks = await rpc('sendWaTaskToTeam', k1.id, 'G2@g.us', 'Payment — Jyoti kal', 'Accounts');
assert.match(tasks.find(t => t.id === k1.id).notified, /Internal Payment Request/);
await assert.rejects(rpc('sendWaTaskToTeam', k1.id, '1@s.whatsapp.net', 'x', 'Accounts'), /group/);
await assert.rejects(rpc('sendWaTaskToTeam', 'nope', 'G2@g.us', 'x', 'Accounts'), /not found/);
assert.equal(sent.length, 1);
d = await rpc('getWaInbox', 2);
assert.equal(d.teamGroups.Accounts, 'G2@g.us');
await assert.rejects(rpc('nope'), /unknown/);

// briefs + cron
await rpc('sendWaBriefNow', 'evening');
assert.equal(sent[1].to, '+' + ME_PN);
console.log('\n--- evening brief ---\n' + sent[1].text);
await worker.scheduled({ cron: '0 4 * * *' }, env, ctx);
assert.equal(sent.length, 2, 'briefs off by default');
await rpc('setWaBriefs', true);
await worker.scheduled({ cron: '0 4 * * *' }, env, ctx);
assert.equal(sent.length, 3); console.log('\n--- morning brief ---\n' + sent[2].text);
env.DB.raw.prepare('UPDATE messages SET received_at = ? WHERE id = ?').run(now - 40 * 86400000, 'M2');
await worker.scheduled({ cron: '0 21 * * *' }, env, ctx);
assert.equal(env.DB.raw.prepare('SELECT COUNT(*) c FROM messages').get().c, 9, 'nightly prune');

console.log('\nsetup:', JSON.stringify(await rpc('getWaSetup')).replace(/token=\w+/, 'token=…'));
console.log('parse:', JSON.stringify(parseKaam('#todo Maruti Paper - rate confirm parso', now)), shortParty('XPP l AK Industries'));

// WhatsApp Web script: served only when logged in, with the endpoint filled in; its rows are stored.
assert.match(await (await req('/wa-sync.user.js')).text(), /password/, 'script needs login');
const us = await (await req('/wa-sync.user.js', { headers: { cookie } })).text();
assert.ok(us.includes(setup.webhookUrl) && !us.includes('__ENDPOINT__'), 'endpoint baked in');
const coreUrl = new URL(setup.webhookUrl.replace('/webhook?', '/wa-core.js?'));
assert.equal((await req('/wa-core.js?token=nope')).status, 401, 'core needs the token');
assert.match(await (await req(coreUrl.pathname + coreUrl.search)).text(), /WPP\.loader \|\| WPP\.webpack/, 'core served with token');
const before2 = env.DB.raw.prepare('SELECT COUNT(*) c FROM messages').get().c;
const webRows = [];
for (let i = 0; i < 450; i++) webRows.push({ id: 'W' + i, t: now - i * 60000, chat: 'G' + (100 + (i % 30)) + '@g.us', chat_name: 'Web Group ' + (i % 30),
  from_me: 0, sender: '777@lid', sender_phone: '', sender_name: '', type: 'text', text: i === 5 ? '@' + ME_LID + ' dekhiye' : 'web msg ' + i,
  mentions: i === 5 ? ME_LID + '@lid' : '', reply_to: '' });
webRows.push({ id: 'Wpers', t: now - 1000, chat: '917777700000@s.whatsapp.net', from_me: 0, sender: '917777700000@s.whatsapp.net', sender_phone: '917777700000', type: 'text', text: 'hello from web' });
webRows.push({ id: 'Wstatus', t: now, chat: 'status@broadcast', type: 'text', text: 'x' });
r = await post({ event: 'xp.rows', data: { rows: webRows } });
assert.equal(r.status, 200);
await post({ event: 'xp.rows', data: { rows: webRows } });   // re-sent on the next page load: no duplicates
assert.equal(env.DB.raw.prepare('SELECT COUNT(*) c FROM messages').get().c - before2, 451, '450 group + 1 personal, rows capped at 500, status skipped');
d = await rpc('getWaInbox', 2);
assert.equal(by('Web Group 5').pending, 1, 'LID mention from WhatsApp Web is a tag');
assert.equal(by('Web Group 5').preview.who, 'Ramesh Jyoti', 'sender named from contacts');
assert.equal(env.DB.raw.prepare("SELECT name FROM chats WHERE jid = 'G105@g.us'").get().name, 'Web Group 5');
assert.ok((await rpc('getWaSetup')).webSync > 0);

// WhatsApp Web on GitHub: its state on ⚙️ Setup; the linking code only while it waits and is fresh.
assert.equal((await rpc('getWaSetup')).cloud, null, 'not set up yet');
const setKv = (k, v) => env.DB.raw.prepare('INSERT INTO settings (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, v);
setKv('wa_runner', JSON.stringify({ state: 'pairing', at: Date.now(), added: 0 }));
setKv('wa_pair', JSON.stringify({ code: 'ABCD1234', at: Date.now(), tail: '0000' }));
let cloud = (await rpc('getWaSetup')).cloud;
assert.equal(cloud.state, 'pairing');
assert.equal(cloud.code, 'ABCD1234', 'code shown while waiting to be linked');
assert.equal(cloud.tail, '0000', 'with the last digits of the number it is for');
setKv('wa_pair', JSON.stringify({ code: 'ABCD1234', at: Date.now() - 11 * 60000 }));
assert.equal((await rpc('getWaSetup')).cloud.code, undefined, 'an old code is not shown');
const QR = 'data:image/png;base64,iVBORw0KGgo=';
setKv('wa_pair', JSON.stringify({ qr: QR, at: Date.now(), tail: '0000' }));
cloud = await rpc('getWaCloud');
assert.equal(cloud.qr, QR, 'QR code shown while waiting to be linked');
setKv('wa_pair', JSON.stringify({ qr: QR, at: Date.now() - 61000 }));
assert.equal((await rpc('getWaCloud')).qr, undefined, 'a QR code older than a minute is not shown');
setKv('wa_pair', JSON.stringify({ qr: 'javascript:alert(1)', at: Date.now() }));
assert.equal((await rpc('getWaCloud')).qr, undefined, 'only a PNG picture is shown');
setKv('wa_pair', JSON.stringify({ code: 'ABCD1234', at: Date.now() }));
setKv('wa_runner', JSON.stringify({ state: 'done', at: Date.now(), okAt: Date.now(), added: 5, refused: 1, sent: 2 }));
cloud = (await rpc('getWaSetup')).cloud;
assert.equal(cloud.code, undefined, 'no code once linked');
assert.deepEqual([cloud.state, cloud.added, cloud.refused, cloud.sent], ['done', 5, 1, 2]);
setKv('wa_runner', '');
setKv('wa_pair', '');

// Zaroori: tag in a group, "Neeraj" anywhere, payment asked — stays until ticked, whatever happens on WhatsApp.
assert.deepEqual(flagReasons({ is_group: 1, tag: 1, text: 'Neeraj ji payment kab?' }), ['tag', 'neeraj', 'payment']);
assert.deepEqual(flagReasons({ is_group: 0, tag: 1, text: 'hello' }), [], 'a 1:1 hello is not zaroori');
assert.deepEqual(flagReasons({ is_group: 1, tag: 0, text: 'pymt kara do sir' }), ['payment']);
assert.deepEqual(flagReasons({ is_group: 1, tag: 0, text: 'नीरज जी का भुगतान' }), ['neeraj', 'payment']);
for (const n of ['Niraj ji', 'niraj sir', 'Neraj bhai', 'NEERAJ', 'Nieraj', 'Neeraaj', 'निरज जी']) assert.deepEqual(flagReasons({ is_group: 0, tag: 0, text: n + ' dekh lo' }), ['neeraj'], n);
assert.deepEqual(flagReasons({ is_group: 0, tag: 0, text: 'Viraj aur Dhiraj aaye' }), [], 'other names');
assert.deepEqual(flagReasons({ is_group: 1, tag: 0, text: 'dispatch ho gaya, payment terms as per PO', from_me: 1 }), [], 'own messages never');
assert.deepEqual(flagReasons({ is_group: 1, tag: 0, text: 'gaadi gate pe hai' }), []);
// Messages stored before the list existed are checked once on the next load.
env.DB.raw.prepare("INSERT INTO messages (id, received_at, t, event, chat, is_group, from_me, text, tag) VALUES ('OLD1', ?, ?, 'x', 'G1@g.us', 1, 0, 'Neeraj ji ka payment', 0)").run(now, now - 90000);
env.DB.raw.prepare("DELETE FROM settings WHERE k = 'flags_version'").run();
d = await rpc('getWaInbox', 2);
assert.deepEqual(d.flags.find(f => f.id === 'OLD1').reasons, ['neeraj', 'payment'], 'backfilled');
await post({ event: 'xp.rows', data: { rows: [
  { id: 'Z1', t: now - 50000, chat: 'G1@g.us', sender: '777@lid', text: 'Sir 3 bill ka payment pending hai' },
  { id: 'Z2', t: now - 40000, chat: 'G3@g.us', sender: '555@lid', text: 'Neeraj sir se baat ho gayi' },
  { id: 'Z3', t: now - 30000, chat: 'G3@g.us', sender: '555@lid', text: 'material aa gaya' },
  { id: 'Z4', t: now - 20000, chat: 'G3@g.us', from_me: 1, text: 'ok thik hai payment kal' }] } });
d = await rpc('getWaInbox', 2);
const zf = id => d.flags.find(f => f.id === id);
assert.deepEqual(zf('Z1').reasons, ['payment']);
assert.deepEqual(zf('Z2').reasons, ['neeraj']);
assert.ok(!zf('Z3') && !zf('Z4'), 'plain and own messages are not flagged');
assert.ok(zf('M1') && zf('M1').reasons.indexOf('tag') !== -1, 'earlier group tag is on the list');
assert.equal(zf('Z2').done, 0, 'replying on WhatsApp (Z4) does not clear it');
await rpc('markWaFlags', ['Z1', 'Z2'], true);
d = await rpc('getWaInbox', 2);
assert.ok(zf('Z1').done > 0, 'ticked today stays visible as done');
await rpc('markWaFlags', ['Z2'], false);
d = await rpc('getWaInbox', 2);
assert.equal(zf('Z2').done, 0, 'undo');
// redelivery does not reopen a ticked item
await post({ event: 'xp.rows', data: { rows: [{ id: 'Z1', t: now - 50000, chat: 'G1@g.us', sender: '777@lid', text: 'Sir 3 bill ka payment pending hai' }] } });
d = await rpc('getWaInbox', 2);
assert.ok(zf('Z1').done > 0, 'redelivery keeps it done');
assert.match(briefText(d, 'evening'), /Priority pending/);
// nightly prune keeps old messages that are still open on the list
env.DB.raw.prepare("UPDATE messages SET received_at = ? WHERE id IN ('Z2', 'Z3')").run(now - 40 * 86400000);
await worker.scheduled({ cron: '0 21 * * *' }, env, ctx);
assert.ok(env.DB.raw.prepare("SELECT 1 FROM messages WHERE id = 'Z2'").get(), 'open flag kept');
assert.ok(!env.DB.raw.prepare("SELECT 1 FROM messages WHERE id = 'Z3'").get(), 'plain old message pruned');

// Task-system reminders → Task List only; owners → Owners tab.
const REM = "Neeraj, 'Debit note to Shakti Gum' was due on 10 Oct. When will you close it? If the date has moved, change it here: https://tools.xpertpack.in/tasks/t/k0tIhWwvjSbeNvSP";
assert.deepEqual(flagReasons({ is_group: 0, tag: 1, text: REM, sender_phone: '918447731703' }), ['tasksys'], 'reminder is a task, not Neeraj/owner');
assert.equal(taskKey(REM), 'k0tIhWwvjSbeNvSP');
assert.equal(ownerOf('+91 84477 31702'), 'Hitesh Sir');
assert.equal(ownerOf('918447731707'), 'Raj Kumar Sir');
assert.equal(ownerOf('919667799416'), '');
assert.equal(ownerOf('919999900000'), '');
assert.deepEqual(flagReasons({ is_group: 1, tag: 0, text: 'kal meeting hai', sender_phone: '918383828836' }), ['owner']);
// an owner in a LID group: phone found through the contact list
env.DB.raw.prepare("INSERT INTO contacts (jid, name, pn) VALUES ('999@lid', 'Anant Sir', '918447731703')").run();
await post({ event: 'xp.rows', data: { rows: [
  { id: 'O1', t: now - 5000, chat: 'G3@g.us', sender: '999@lid', text: 'Store ka stock check karo' },
  { id: 'R1', t: now - 90000, chat: '918447731703@s.whatsapp.net', sender: '918447731703@s.whatsapp.net', sender_phone: '918447731703', text: REM },
  { id: 'R2', t: now - 4000, chat: '918447731703@s.whatsapp.net', sender: '918447731703@s.whatsapp.net', sender_phone: '918447731703', text: REM }] } });
d = await rpc('getWaInbox', 2);
assert.deepEqual(zf('O1').reasons, ['owner']); assert.equal(zf('O1').owner, 'Anant Sir');
assert.deepEqual(zf('R1').reasons, ['tasksys']); assert.deepEqual(zf('R2').reasons, ['tasksys']);
assert.match(briefText(d, 'evening'), /Open tasks: 1/);
// rules changed after messages were stored: the version bump re-checks them (old flags get new reasons)
env.DB.raw.prepare("UPDATE flags SET reasons = 'neeraj' WHERE msg_id = 'R1'").run();
env.DB.raw.prepare("DELETE FROM settings WHERE k = 'flags_version'").run();
d = await rpc('getWaInbox', 2);
assert.deepEqual(zf('R1').reasons, ['tasksys'], 're-checked');

// GPS / vehicle updates never show, whoever sends them.
const GPS = '🔁 *HR 47 G 9376* is still at *Sona BLW* — *4h 13m* so far (arrived Sun 11 Oct 09:17). no trip ID in the gate app Still there. https://maps.google.com/?q=28.36630,76.93720';
assert.deepEqual(flagReasons({ is_group: 1, text: GPS, sender_phone: '918447731703' }), [], 'GPS from an owner is still noise');
assert.deepEqual(flagReasons({ is_group: 1, text: 'Neeraj payment', chat_name: 'X - GPS Data' }), [], 'nothing from a GPS group');
env.DB.raw.prepare("INSERT INTO chats (jid, name, kind) VALUES ('GPS@g.us', 'X - GPS Data', 'group')").run();
await post({ event: 'xp.rows', data: { rows: [{ id: 'GPS1', t: now - 3000, chat: 'GPS@g.us', sender: '918447731703@s.whatsapp.net', sender_phone: '918447731703', text: GPS }] } });
d = await rpc('getWaInbox', 2);
assert.ok(!zf('GPS1'), 'GPS not flagged');
// an old flag from before the rule is dropped by the re-check
env.DB.raw.prepare("INSERT INTO flags (msg_id, chat, t, reasons) VALUES ('GPS1', 'GPS@g.us', ?, 'owner')").run(now - 3000);
env.DB.raw.prepare("DELETE FROM settings WHERE k = 'flags_version'").run();
d = await rpc('getWaInbox', 2);
assert.ok(!zf('GPS1'), 'stale GPS flag dropped');

// Replies: queued on the dashboard, claimed + sent by WhatsApp Web, or sent by WaSender as fallback.
const ob = new URL(setup.webhookUrl.replace('/webhook?', '/wa-outbox?'));
const obUrl = ob.pathname + ob.search;
assert.equal((await req('/wa-outbox?token=nope')).status, 401);
d = await rpc('getWaInbox', 2);
assert.equal(d.webLive, false, 'no WhatsApp Web yet');
await assert.rejects(rpc('queueWaReply', { chat: 'G1@g.us', quote: 'M1', text: '  ' }), /empty|describe/);
await assert.rejects(rpc('queueWaReply', { chat: 'nope@g.us', text: 'x' }), /not in the list/);
// WhatsApp Web closed (computer off, replying from the phone): straight through WaSender.
{
  const before = sent.length;
  const q0 = await rpc('queueWaReply', { chat: '917777700000@s.whatsapp.net', quote: 'M4', text: 'Ji, abhi bhejta hoon' });
  assert.equal(q0.sent, true);
  assert.deepEqual(sent.slice(before), [{ to: '+917777700000', text: 'Ji, abhi bhejta hoon' }]);
  assert.equal((await (await req(obUrl)).json()).items.length, 0, 'nothing left for WhatsApp Web');
}
const q1 = await rpc('queueWaReply', { chat: 'G1@g.us', quote: 'M1', text: 'Ji sir, kal tak', flagId: 'M1', markDone: true });
assert.equal(q1.sent, false, 'WhatsApp Web is open now: it sends, with the quote');
let claim = await (await req(obUrl)).json();
assert.deepEqual(claim.items.map(i => [i.id, i.chat, i.quote, i.text]), [[q1.id, 'G1@g.us', 'M1', 'Ji sir, kal tak']]);
assert.equal((await (await req(obUrl)).json()).items.length, 0, 'claimed once only');
d = await rpc('getWaInbox', 2);
assert.equal(d.webLive, true, 'polling counts as live');
await req(obUrl, { method: 'POST', body: JSON.stringify({ id: q1.id, ok: true }) });
d = await rpc('getWaInbox', 2);
assert.equal(d.outbox.find(o => o.id === q1.id).status, 'sent');
assert.ok(zf('M1').done > 0, 'flag ticked after the reply went');
// a WhatsApp Web failure, then the WaSender fallback (personal chat: sent to the number)
const q2 = await rpc('queueWaReply', { chat: '917777700000@s.whatsapp.net', quote: 'M4', text: 'Ji' });
claim = await (await req(obUrl)).json();
await req(obUrl, { method: 'POST', body: JSON.stringify({ id: q2.id, ok: false, error: 'chat not found' }) });
const sentBefore = sent.length;
await rpc('sendWaReplyNow', q2.id);
assert.deepEqual(sent[sentBefore], { to: '+917777700000', text: 'Ji' });
d = await rpc('getWaInbox', 2);
assert.equal(d.outbox.find(o => o.id === q2.id).via, 'wasender');
// a claim nobody answers turns into a failure after 2 minutes
const q3 = await rpc('queueWaReply', { chat: 'G1@g.us', text: 'x' });
await req(obUrl);
env.DB.raw.prepare('UPDATE outbox SET claimed_at = ? WHERE id = ?').run(now - 5 * 60000, q3.id);
await req(obUrl);
d = await rpc('getWaInbox', 2);
assert.equal(d.outbox.find(o => o.id === q3.id).status, 'failed');

// Automatic forward: an @mention of the office number in PPC + PURCHASE goes to Purchase Team Internal, once.
{
  const P = (id, extra) => Object.assign({ id, t: Date.now() - 60000, chat: 'PPC@g.us', chat_name: 'PPC + PURCHASE', from_me: 0,
    sender: '918888800002@s.whatsapp.net', sender_phone: '918888800002', sender_name: 'Sunil PPC', type: 'text',
    text: '@' + ME_LID + ' reel stock short hai', mentions: ME_LID + '@lid', reply_to: '' }, extra);
  await post({ event: 'xp.rows', data: { rows: [
    { id: 'PTI0', t: Date.now() - 120000, chat: 'PTI@g.us', chat_name: 'Purchase Team Internal', from_me: 0,
      sender: '917728803054@s.whatsapp.net', sender_phone: '917728803054', type: 'text', text: 'ok' },
    P('PF1'),
    P('PF2', { text: 'no tag here', mentions: '' }),
    P('PF3', { t: Date.now() - 3600000 }),                        // an hour old: history re-sent on a page reload
    P('PF4', { chat: 'FWOTHER@g.us', chat_name: 'Forward Test Other' }),
    P('PF5', { from_me: 1 }),
    P('PF6', { mentions: '', reply_to: ME_LID + '@lid', text: 'replying to the office number' })] } });
  await post({ event: 'xp.rows', data: { rows: [P('PF1')] } });   // the same message again: still one forward
  const fw = (await (await req(obUrl)).json()).items.filter(i => i.fwd_msg);
  assert.deepEqual(fw.map(i => [i.id, i.chat, i.fwd_chat, i.fwd_msg, i.mentions]),
    [['FPF1', 'PTI@g.us', 'PPC@g.us', 'PF1', '917728803054,918005905034']], 'only a fresh @mention in that group, once');
  assert.match(fw[0].text, /^@917728803054 @918005905034 Sunil PPC tagged the office number in \*PPC \+ PURCHASE\* at \d\d:\d\d \(message above\)\. Please reply in the \*PPC \+ PURCHASE\* group about this issue and get it resolved\.$/);
  assert.match(fw[0].copy, /at \d\d:\d\d:\n\n> reel stock short hai\n\nPlease reply in the/);
  await req(obUrl, { method: 'POST', body: JSON.stringify({ id: 'FPF1', ok: true }) });
}

// Festival greeting: a personal Diwali wish gets one quoted reply per person; groups, own messages,
// other days and people already wished back by hand get none.
{
  const T = Date.parse('2026-11-08T10:00:00+05:30');
  const D = (id, extra) => Object.assign({ id, t: T, chat: '918888800071@s.whatsapp.net', from_me: 0,
    sender: '918888800071@s.whatsapp.net', sender_phone: '918888800071', sender_name: 'Ramesh', type: 'text',
    text: 'Happy Diwali sir 🪔', mentions: '', reply_to: '' }, extra);
  await post({ event: 'xp.rows', data: { rows: [
    D('GD1'),
    D('GD2', { text: 'Wish you a very happy Deepawali' }),                        // same person again: still one reply
    D('GD3', { chat: 'GRP7@g.us', chat_name: 'Some Group', text: 'Happy Diwali all' }),
    D('GD4', { chat: '918888800072@s.whatsapp.net', sender: '918888800072@s.whatsapp.net', sender_phone: '918888800072', from_me: 1 }),
    D('GD5', { chat: '918888800073@s.whatsapp.net', sender: '918888800073@s.whatsapp.net', sender_phone: '918888800073', t: Date.parse('2026-10-20T10:00:00+05:30') }),
    D('GD6', { chat: '918888800074@s.whatsapp.net', sender: '918888800074@s.whatsapp.net', sender_phone: '918888800074', text: 'दीपावली की हार्दिक शुभकामनाएं' }),
    D('GD7', { chat: '918888800075@s.whatsapp.net', sender: '918888800075@s.whatsapp.net', sender_phone: '918888800075' }),
    D('GD8', { chat: '918888800075@s.whatsapp.net', sender: '', sender_phone: '', from_me: 1, t: T + 60000, text: 'Happy Diwali to you too!' }),
    D('GD9', { chat: '918888800076@s.whatsapp.net', sender: '918888800076@s.whatsapp.net', sender_phone: '918888800076', text: 'payment kab tak aayega' })] } });
  await post({ event: 'xp.rows', data: { rows: [D('GD1')] } });
  const gr = env.DB.raw.prepare("SELECT id, chat, quote, text FROM outbox WHERE id LIKE 'G:%' ORDER BY id").all();
  assert.deepEqual(gr.map(o => [o.id, o.chat, o.quote]), [
    ['G:diwali-2026:918888800071', '918888800071@s.whatsapp.net', 'GD1'],
    ['G:diwali-2026:918888800074', '918888800074@s.whatsapp.net', 'GD6']], 'one reply per person who wished, quoting the wish');
  assert.equal(gr[0].text, '🪔 Wishing you and your family a very Happy Diwali🪔');
  // Computer off: after 5 minutes untaken, the 10-minute cron sends them through WaSender, once.
  env.DB.raw.prepare("UPDATE outbox SET created = ? WHERE id LIKE 'G:%'").run(Date.now() - 6 * 60000);
  env.DB.raw.prepare("INSERT INTO outbox (id, created, chat, text, fwd_chat, fwd_msg, mentions, copy) VALUES ('FX1', ?, 'PTI@g.us', 'note', 'PPC@g.us', 'PX1', '917728803054', 'the copy')")
    .run(Date.now() - 6 * 60000);
  env.DB.raw.prepare("INSERT INTO outbox (id, created, chat, text) VALUES ('RX1', ?, 'G1@g.us', 'a dashboard reply')").run(Date.now() - 6 * 60000);
  const before = sent.length;
  await worker.scheduled({ cron: '*/10 * * * *' }, env, ctx);
  assert.deepEqual(sent.slice(before).map(m => [m.to, m.text]), [
    ['+918888800071', '🪔 Wishing you and your family a very Happy Diwali🪔'],
    ['+918888800074', '🪔 Wishing you and your family a very Happy Diwali🪔'],
    ['PTI@g.us', 'the copy']], 'greetings to the number, forwards as the copy; dashboard replies wait');
  assert.deepEqual(env.DB.raw.prepare("SELECT status, via FROM outbox WHERE id IN ('G:diwali-2026:918888800071', 'FX1', 'RX1') ORDER BY id").all()
    .map(o => [o.status, o.via]), [['sent', 'wasender'], ['sent', 'wasender'], ['pending', null]]);
  await worker.scheduled({ cron: '*/10 * * * *' }, env, ctx);
  assert.equal(sent.length, before + 3, 'nothing sent twice');
  // WaSender says "too fast" (429): the item waits for the next round instead of failing.
  env.DB.raw.prepare("INSERT INTO outbox (id, created, chat, text) VALUES ('G:diwali-2026:918888800099', ?, '918888800099@s.whatsapp.net', 'hi')").run(Date.now() - 6 * 60000);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => String(url).endsWith('/send-message')
    ? new Response(JSON.stringify({ success: false, message: 'You can only send 1 message every 5 seconds.' }), { status: 429 }) : realFetch(url, opts);
  await worker.scheduled({ cron: '*/10 * * * *' }, env, ctx);
  globalThis.fetch = realFetch;
  assert.deepEqual({ ...env.DB.raw.prepare("SELECT status, via FROM outbox WHERE id = 'G:diwali-2026:918888800099'").get() }, { status: 'pending', via: null });
  env.DB.raw.prepare("DELETE FROM outbox WHERE id LIKE 'G:%' OR id IN ('FX1', 'RX1')").run();
}

// Adding a member through WhatsApp Web: one at a time, at most one every 2 minutes; not shown as replies.
{
  const t0 = Date.now();
  env.DB.raw.prepare("INSERT INTO outbox (id, created, chat, text, mentions) VALUES ('A:918383076593:G1@g.us', ?, 'G1@g.us', 'Add', '918383076593'), ('A:918383076593:G2@g.us', ?, 'G2@g.us', 'Add', '918383076593')").run(t0, t0 + 1);
  env.DB.raw.prepare("DELETE FROM settings WHERE k = 'add_last'").run();
  assert.equal((await (await req(obUrl)).json()).items.filter(i => i.id.startsWith('A:')).length, 0, 'an older WhatsApp Web script is never given adds');
  const addUrl = obUrl.replace('/wa-outbox?', '/wa-outbox-adds?');
  let c = (await (await req(addUrl)).json()).items.filter(i => i.id.startsWith('A:'));
  assert.deepEqual(c.map(i => [i.id, i.chat, i.mentions]), [['A:918383076593:G1@g.us', 'G1@g.us', '918383076593']], 'one add at a time');
  c = (await (await req(addUrl)).json()).items.filter(i => i.id.startsWith('A:'));
  assert.equal(c.length, 0, 'the next add waits 2 minutes');
  env.DB.raw.prepare("UPDATE settings SET v = ? WHERE k = 'add_last'").run(String(t0 - 3 * 60000));
  c = (await (await req(addUrl)).json()).items.filter(i => i.id.startsWith('A:'));
  assert.deepEqual(c.map(i => i.id), ['A:918383076593:G2@g.us']);
  d = await rpc('getWaInbox', 2);
  assert.ok(!d.outbox.some(o => o.id.startsWith('A:')), 'adds are not listed as replies');
  env.DB.raw.prepare("DELETE FROM outbox WHERE id LIKE 'A:%'").run();
}

// Detail panel: the message in full plus the conversation around it.
const cx = await rpc('getWaContext', 'Z2');
assert.equal(cx.msg.text, 'Neeraj sir se baat ho gayi');
assert.ok(cx.around.some(m => m.focus && m.id === 'Z2') && cx.around.length > 1);
await assert.rejects(rpc('getWaContext', 'nope'), /not found/);

// Report + export
const rp = await rpc('getWaReport', dayKey(now).slice(0, 7));
assert.ok(rp.totals.zIn > 0 && rp.totals.tIn === 1, 'zaroori counted, task reminders counted once per task: ' + JSON.stringify(rp.totals));
assert.ok(rp.totals.zDone > 0 && rp.speed.handled > 0);
assert.ok(rp.totals.replies >= 2 && rp.openNow.task === 1);
const csv = await (await req('/export/items.csv', { headers: { cookie } })).text();
assert.ok(csv.replace(/^\ufeff/, '').startsWith('Received,List,Why') && /Task List/.test(csv) && /Priority/.test(csv));
assert.ok(/"'=SUM/.test(await (await req('/export/worklist.csv', { headers: { cookie } })).text()), 'formula-looking text defused for Excel');
assert.match(await (await req('/export/items.csv')).text(), /password/, 'export needs login');
const pcsv = await (await req('/export/payments.csv', { headers: { cookie } })).text();
assert.ok(pcsv.replace(/^\ufeff/, '').startsWith('Group / chat,Type,Pending payment messages'));
assert.match(await (await req('/export/payments.csv')).text(), /password/, 'payment list needs login');
{
  const pc = paymentChats([
    { chat: 'A@g.us', chat_name: 'XPP | AJIT INDUSTRY', reasons: 'payment', t: 5 },
    { chat: 'A@g.us', chat_name: 'XPP | AJIT INDUSTRY', reasons: 'payment tag', t: 9 },
    { chat: 'B@g.us', chat_name: 'XPP | Done Co', reasons: 'payment', t: 7, done_at: 8 },
    { chat: 'C@g.us', chat_name: 'Owner chat', reasons: 'payment owner', t: 7 },
    { chat: 'D@g.us', chat_name: 'Mentions only', reasons: 'tag', t: 7 },
    { chat: '919811100000@s.whatsapp.net', sender_name: 'Ramesh', sender_phone: '919811100000', reasons: 'payment', t: 3 }]);
  assert.deepEqual(pc.map(c => [c.name, c.type, c.count]),
    [['XPP | AJIT INDUSTRY', 'Group', 2], ['Ramesh (+919811100000)', 'Direct', 1]], 'payment list: open Priority payments, one row per chat');
}
// nightly clean-up keeps every listed message, ticked or not
env.DB.raw.prepare("UPDATE messages SET received_at = ? WHERE id = 'Z1'").run(now - 60 * 86400000);
await worker.scheduled({ cron: '0 21 * * *' }, env, ctx);
assert.ok(env.DB.raw.prepare("SELECT 1 FROM messages WHERE id = 'Z1'").get(), 'ticked item kept for the record');

// ---------- deleted on WhatsApp → deleted here ----------
{
  const T = Date.now() - 3600000;
  const R = (id, chat, mins, text, extra = {}) => Object.assign({ id, t: T + mins * 60000, chat, chat_name: 'XPP | Delete Test', from_me: 0,
    sender: '918888800001@s.whatsapp.net', sender_phone: '918888800001', sender_name: 'Ravi Dutt', type: 'text', text, mentions: '', reply_to: '' }, extra);
  const rowsIn = rows => req(hook, { method: 'POST', body: JSON.stringify({ event: 'xp.rows', data: { rows } }) });
  await rowsIn([R('D1', 'DG@g.us', 1, 'Neeraj ji please check'), R('D2', 'DG@g.us', 2, 'when sitting again, Neeraj?'), R('D3', 'DG@g.us', 3, 'ok'),
    R('D4', 'DG@g.us', 4, 'payment kab hoga'), R('D5', 'DG@g.us', 5, 'later'),
    R('E1', '919000000001@s.whatsapp.net', 1, 'Neeraj sir hello', { chat_name: 'Someone' }), R('E2', '919000000001@s.whatsapp.net', 2, 'payment please', { chat_name: 'Someone' })]);
  const tok2 = new URL(setup.webhookUrl).searchParams.get('token');
  const del = async body => (await req('/wa-deletes?token=' + tok2, { method: 'POST', body: JSON.stringify(body) })).json();
  const has = id => !!env.DB.raw.prepare('SELECT 1 FROM messages WHERE id = ?').get(id);
  const flagged = id => !!env.DB.raw.prepare('SELECT 1 FROM flags WHERE msg_id = ?').get(id);
  assert.ok(flagged('D2') && flagged('D4'), 'test items listed');
  assert.equal((await req('/wa-deletes?token=nope', { method: 'POST', body: '{}' })).status, 401, 'needs the token');
  const chk = await (await req('/wa-check?token=' + tok2)).json();
  const dg = chk.chats.find(c => c.chat === 'DG@g.us');
  assert.ok(dg && dg.web === 1 && dg.flagFrom > 0, 'check lists the chat as WhatsApp Web’s, with listed items');
  // deleted for everyone
  assert.equal((await del({ msgs: [{ id: 'D2' }] })).revoked, 1);
  assert.ok(!has('D2') && !flagged('D2'), 'revoked message gone from messages and lists');
  assert.ok(!(await rpc('getWaInbox', 2)).flags.some(f => f.id === 'D2'), 'and from the Priority tab');
  assert.equal(JSON.parse(env.DB.raw.prepare("SELECT msg FROM trash WHERE id = 'D2'").get().msg).text, 'when sitting again, Neeraj?', '30-day copy kept');
  // deleted for me: WhatsApp still has D1, D3, D5 between minute 1 and 5 → D4 goes; nothing outside the window is touched
  let r2 = await del({ snaps: [{ chat: 'DG@g.us', after: T + 1 * 60000, upto: T + 5 * 60000, ids: ['D1', 'D3', 'D5'] }] });
  assert.equal(r2.deleted, 1);
  assert.ok(has('D1') && has('D3') && has('D5') && !has('D4') && !flagged('D4'));
  // the window's own edges: the oldest loaded message's second is not judged (another one may share it)
  r2 = await del({ snaps: [{ chat: 'DG@g.us', after: T + 1 * 60000, upto: T + 3 * 60000, ids: ['D3'] }] });
  assert.ok(has('D1') && has('D3') && has('D5'), 'only messages strictly inside the window are judged');
  // calls are never in WhatsApp's message list, so they are never removed this way
  await req(hook, { method: 'POST', body: JSON.stringify({ event: 'call', data: { call: { id: 'CD', from: 'DG@g.us', date: new Date(T + 150000).toISOString(), status: 'offer' } } }) });
  // a chat "losing" more than 25 at once is treated as a loading gap
  await rowsIn(Array.from({ length: 30 }, (_, i) => R('B' + i, 'BIG@g.us', 10 + i * 0.1, 'msg ' + i)));
  r2 = await del({ snaps: [{ chat: 'BIG@g.us', after: T + 9 * 60000, upto: T + 20 * 60000, ids: ['zzz'] }] });
  assert.equal(r2.deleted, 0); assert.equal(r2.skipped, 30);
  // empty or broken snapshots do nothing
  r2 = await del({ snaps: [{ chat: 'BIG@g.us', after: 0, upto: T + 20 * 60000, ids: ['x'] }, { chat: 'BIG@g.us', after: T, upto: T + 20 * 60000, ids: [] }] });
  assert.equal(r2.deleted, 0);
  assert.equal(env.DB.raw.prepare("SELECT COUNT(*) AS n FROM messages WHERE chat = 'BIG@g.us'").get().n, 30);
  // whole chat deleted — only chats WhatsApp Web itself reported (a WaSender-only id is left alone)
  const wsOnly = env.DB.raw.prepare("SELECT chat FROM messages GROUP BY chat HAVING MAX(event = 'wa-web') = 0 LIMIT 1").get().chat;
  r2 = await del({ chats: ['919000000001@s.whatsapp.net', wsOnly] });
  assert.equal(r2.chats, 1);
  assert.ok(!has('E1') && !has('E2') && !flagged('E1') && !flagged('E2'));
  assert.ok(env.DB.raw.prepare('SELECT COUNT(*) AS n FROM messages WHERE chat = ?').get(wsOnly).n > 0, 'WaSender-only chat untouched');
  assert.ok(!(await rpc('getWaInbox', 2)).chats.some(c => c.jid === '919000000001@s.whatsapp.net'), 'deleted chat gone from All Chats');
  // the nightly clean-up empties the trash after 30 days
  env.DB.raw.prepare('UPDATE trash SET deleted_at = ?').run(Date.now() - 31 * 86400000);
  await worker.scheduled({ cron: '0 21 * * *' }, env, ctx);
  assert.equal(env.DB.raw.prepare('SELECT COUNT(*) AS n FROM trash').get().n, 0);
}

// ---------- requests for Claude ----------
{
  await assert.rejects(rpc('addClaudeRequest', '  '), /write what/);
  const id = await rpc('addClaudeRequest', 'Add a supplier filter');
  let x = await rpc('getClaudeRequests');
  assert.equal(x.items.find(r => r.id === id).session, 'session_01633qPBih7qj2wrMfaYWGTn', 'defaults to this dashboard\'s conversation');
  env.DB.raw.prepare("INSERT INTO settings (k, v) VALUES ('claude_sessions', ?)").run(JSON.stringify([{ id: 'session_01LeM98ABWKcuv6AprZueCBc', title: 'ERP Purchase order Dashboard' }]));
  const idE = await rpc('addClaudeRequest', 'Fix the PO dashboard', 'session_01LeM98ABWKcuv6AprZueCBc');
  x = await rpc('getClaudeRequests');
  assert.equal(x.sessions.length, 2);
  assert.equal(x.items.find(r => r.id === idE).session_title, 'ERP Purchase order Dashboard');
  await rpc('cancelClaudeRequest', idE);
  x = await rpc('getClaudeRequests');
  assert.ok(x.session.startsWith('https://claude.ai/code/') && x.items.find(r => r.id === id).status === 'new');
  await rpc('cancelClaudeRequest', id);
  assert.equal((await rpc('getClaudeRequests')).items.find(r => r.id === id).status, 'cancelled');
  const id2 = await rpc('addClaudeRequest', 'Second');
  env.DB.raw.prepare("UPDATE requests SET status = 'working' WHERE id = ?").run(id2);
  await assert.rejects(rpc('cancelClaudeRequest', id2), /already started/);
}

// ---------- lock and fingerprint sign-in ----------
const ORIGIN = 'https://wa.example.workers.dev';
const sid = c => decodeURIComponent(c.split('=')[1]).split('.')[0];
const loginCookie = async () => (await req('/login', { method: 'POST', body: new URLSearchParams({ password: 'secret-pass' }) })).headers.get('set-cookie').split(';')[0];
const rpcAs = async (c, fn, args = [], extra = {}) => (await req('/api/rpc', { method: 'POST', headers: Object.assign({ cookie: c, origin: ORIGIN }, extra), body: JSON.stringify({ fn, args }) }));
// idle: the auto-refresh alone does not keep a session open; real use does
let c2 = await loginCookie();
assert.equal((await rpc('getWaSecurity')).lockMin, 15, 'auto-lock defaults to 15 minutes');
env.DB.raw.prepare('UPDATE sessions SET last_active = ? WHERE id = ?').run(Date.now() - 10 * 60000, sid(c2));
assert.equal((await rpcAs(c2, 'touchWa')).status, 200);
assert.ok(env.DB.raw.prepare('SELECT last_active FROM sessions WHERE id = ?').get(sid(c2)).last_active < Date.now() - 9 * 60000, 'background call does not count as use');
await rpcAs(c2, 'touchWa', [], { 'x-xp-active': '1' });
assert.ok(env.DB.raw.prepare('SELECT last_active FROM sessions WHERE id = ?').get(sid(c2)).last_active > Date.now() - 5000, 'real use keeps it open');
env.DB.raw.prepare('UPDATE sessions SET last_active = ? WHERE id = ?').run(Date.now() - 21 * 60000, sid(c2));
assert.equal((await rpcAs(c2, 'touchWa')).status, 401, 'idle past the lock time + grace → signed out on the server');
assert.match(await (await req('/?locked=1', { headers: { cookie: c2 } })).text(), /Dashboard locked/);
await rpc('setWaLockMinutes', 60);
assert.equal((await rpc('getWaSecurity')).lockMin, 60);
assert.equal(await rpc('setWaLockMinutes', 7), 15, 'only the offered lock times are accepted');
// lock (what the page sends on Windows+L): the session is gone, a reload shows the sign-in page
c2 = await loginCookie();
assert.equal((await req('/logout', { method: 'POST', headers: { cookie: c2, origin: 'null' } })).status, 204);
assert.equal((await rpcAs(c2, 'touchWa')).status, 401, 'locked session refused');
assert.match(await (await req('/', { headers: { cookie: c2 } })).text(), /type="password"/);
assert.doesNotMatch(await (await req('/')).text(), /Sign in with fingerprint/, 'no fingerprint button before one is added');
assert.match((await (await req('/auth/passkey/options', { method: 'POST' })).json()).error, /No fingerprint/);

// a pretend Windows Hello: real keys, the same bytes a browser would send
const enc = new TextEncoder();
const authData = async (count, flags = 0x05) => {
  const a = new Uint8Array(37);
  a.set(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode('wa.example.workers.dev'))));
  a[32] = flags; new DataView(a.buffer).setUint32(33, count);
  return a;
};
const toDer = raw => {
  const int = v => { let i = 0; while (i < v.length - 1 && v[i] === 0) i++; v = v.slice(i); if (v[0] & 0x80) v = Uint8Array.of(0, ...v); return [0x02, v.length, ...v]; };
  const body = [...int(raw.slice(0, 32)), ...int(raw.slice(32))];
  return Uint8Array.of(0x30, body.length, ...body);
};
const { b64u } = await import('../src/app.js');
async function device(alg) {
  const kp = alg === -7 ? await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
    : await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: Uint8Array.of(1, 0, 1), hash: 'SHA-256' }, true, ['sign', 'verify']);
  return { alg, kp, id: b64u(crypto.getRandomValues(new Uint8Array(32))), count: 0, spki: b64u(await crypto.subtle.exportKey('spki', kp.publicKey)) };
}
const cdj = (type, challenge, origin = ORIGIN) => enc.encode(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
async function register(dev, password = 'secret-pass', opts = {}) {
  const o = await rpc('passkeyRegOptions', password);
  assert.equal(o.rpId, 'wa.example.workers.dev');
  return rpc('passkeyRegister', { password, name: 'Office laptop', id: dev.id, publicKey: dev.spki, alg: dev.alg,
    clientDataJSON: b64u(cdj('webauthn.create', opts.challenge || o.challenge, opts.origin)), authenticatorData: b64u(await authData(0, opts.flags)) });
}
async function signIn(dev, opts = {}) {
  const o = await (await req('/auth/passkey/options', { method: 'POST' })).json();
  const cd = cdj('webauthn.get', opts.challenge || o.challenge, opts.origin);
  const ad = await authData(opts.count != null ? opts.count : ++dev.count, opts.flags);
  const msg = new Uint8Array([...ad, ...new Uint8Array(await crypto.subtle.digest('SHA-256', cd))]);
  let sig = new Uint8Array(await crypto.subtle.sign(dev.alg === -7 ? { name: 'ECDSA', hash: 'SHA-256' } : { name: 'RSASSA-PKCS1-v1_5' }, (opts.signer || dev).kp.privateKey, msg));
  if (dev.alg === -7) sig = toDer(sig);
  const body = { id: dev.id, clientDataJSON: b64u(cd), authenticatorData: b64u(ad), signature: b64u(sig) };
  const res = await req('/auth/passkey/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { res, j: await res.json(), body, o };
}
const ec = await device(-7), rsa = await device(-257);
await assert.rejects(rpc('passkeyRegOptions', 'wrong'), /Incorrect password/, 'adding a fingerprint needs the password');
await assert.rejects(register(ec, 'secret-pass', { origin: 'https://evil.example' }), /did not come from the dashboard/);
await assert.rejects(register(ec, 'secret-pass', { flags: 0x01 }), /did not verify/, 'fingerprint must actually be checked');
await assert.rejects(register(ec, 'secret-pass', { challenge: 'made-up' }), /expired/);
assert.equal(await register(ec), true);
assert.equal(await register(rsa), true);
assert.equal((await rpc('getWaSecurity')).passkeys.length, 2);
assert.match(await (await req('/?locked=1')).text(), /Sign in with fingerprint[\s\S]*navigator\.credentials\.get/, 'lock screen offers the fingerprint');
let si = await signIn(ec);
assert.equal(si.res.status, 200, JSON.stringify(si.j));
assert.deepEqual(si.o.ids.sort(), [ec.id, rsa.id].sort());
const c3 = si.res.headers.get('set-cookie').split(';')[0];
assert.equal((await rpcAs(c3, 'touchWa')).status, 200, 'fingerprint sign-in gives a working session');
assert.equal(env.DB.raw.prepare('SELECT via FROM sessions WHERE id = ?').get(sid(c3)).via, 'fingerprint');
assert.equal((await signIn(rsa)).res.status, 200, 'RS256 (TPM) keys work too');
// replay of the same signed answer, a wrong key, a wrong site, an old counter
const replay = await req('/auth/passkey/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(si.body) });
assert.equal(replay.status, 401, 'a challenge works once');
assert.equal((await signIn(ec, { signer: rsa.alg === ec.alg ? rsa : await device(-7) })).res.status, 401, 'signature from another key refused');
assert.match((await signIn(ec, { origin: 'https://evil.example' })).j.error, /did not come from the dashboard/);
assert.match((await signIn(ec, { count: 1 })).j.error, /counter/);
assert.match((await signIn(ec, { flags: 0x01 })).j.error, /did not verify/);
env.DB.raw.prepare("UPDATE settings SET v = '{\"n\":0,\"t\":0}' WHERE k = 'login_fails'").run();
assert.equal((await signIn(ec)).res.status, 200, 'still works after the refused attempts');
await rpc('removePasskey', rsa.id);
assert.equal((await signIn(rsa)).res.status, 401, 'removed fingerprint no longer signs in');
env.DB.raw.prepare("UPDATE settings SET v = '{\"n\":0,\"t\":0}' WHERE k = 'login_fails'").run();
await rpc('setWaLockMinutes', 15);

// ---------- 🧾 Reconciliation tasks and ERP documents ----------
{
  const SHANKER = 'Hi Neeraj, one task for you —\nShanker: 5 debit notes not in their books (₹1,74,517), and their CN/26-27/018 (₹99,768) missing in their own books\n\n' +
    'Our debit notes missing in their ledger:\nPRET-25-00168  22-Sep-25  ₹2,067  (their bill TI/25-26/01811)\nPRET-25-00226-1  13-Nov-25  ₹1,62,222  (their bill TI/25-26/02352)\n\n' +
    'Their credit note CN/26-27/018 of 31-Jul-26, ₹99,768: we booked it on 23-Sep-26 (PRET-GJ-26270003), it is not in their ledger.\n\n' +
    'When can you finish it? Put a date on the link.\nClose it there when done:\nhttps://tools.xpertpack.in/tasks/t/CX5IIOdhzdbjIgXb';
  const SHIVANI = 'Hi Neeraj, one task for you —\nShivani Steels: 3 debit notes not in their books (₹23,827), send and get them booked\n\n' +
    'Our debit notes missing in their ledger:\nPRET262700031  18-Jun-26  ₹5,499  (their bill 864)\nPRET262700087  06-Aug-26  ₹7,464  (their bill 1575)\n' +
    'PRET-HR-26270013  26-Aug-26  ₹10,864  (their bill 1834)\n\nWhen can you finish it? Put a date on the link.\nClose it there when done:\nhttps://tools.xpertpack.in/tasks/t/NNAu7IN0nQuXqfa3';
  const p = parseRecoTask(SHANKER);
  assert.equal(p.supplier, 'Shanker');
  assert.match(p.summary, /^5 debit notes not in their books/);
  assert.deepEqual(p.rows.map(x => [x.doc, x.date, x.amount, x.bill]),
    [['PRET-25-00168', '22-Sep-25', 2067, 'TI/25-26/01811'], ['PRET-25-00226-1', '13-Nov-25', 162222, 'TI/25-26/02352']]);
  assert.equal(p.rows[0].issue, 'Our debit notes missing in their ledger');
  assert.equal(p.notes.length, 1, 'the credit-note paragraph is a note, not a row');
  assert.equal(p.notes[0].issue, '', 'a blank line ends the heading above it');
  assert.deepEqual(p.notes[0].docs, ['PRET-GJ-26270003'], 'our number inside a note is picked up, their CN number is not');
  assert.equal(p.url, 'https://tools.xpertpack.in/tasks/t/CX5IIOdhzdbjIgXb');
  assert.equal(parseRecoTask('Hi Neeraj, one task for you — Jyoti Timbers: call about the rate list').supplier, 'Jyoti Timbers', 'heading on the same line');
  assert.equal(parseRecoTask("Neeraj, 'Debit note to Shakti Gum' was due on 10 Oct. When will you close it?"), null, 'a plain reminder is not a reconciliation task');
  assert.equal(docKey('PRET-2627-00031'), docKey('pret262700031'));

  const BOT = '919000000001@s.whatsapp.net';
  await post(m(BOT, { msg: { messageTimestamp: sec - 900, messageBody: SHANKER, message: { conversation: SHANKER } } }));
  await post(m(BOT, { msg: { messageTimestamp: sec - 800, messageBody: SHIVANI, message: { conversation: SHIVANI } } }));
  let rc = await rpc('getWaReco');
  assert.equal(rc.erp.connected, false);
  assert.deepEqual(rc.tasks.map(t => t.supplier), ['Shivani Steels', 'Shanker'], 'newest first');
  const shiv = rc.tasks[0];
  assert.equal(shiv.rows.length, 3);
  assert.equal(shiv.rows[1].doc, 'PRET262700087', 'a no-break space between columns is fine');
  assert.ok(shiv.open && shiv.openIds.length === 1 && !shiv.doneIds.length);
  d = await rpc('getWaInbox', 2);
  assert.equal(d.flags.filter(f => f.reasons.indexOf('tasksys') !== -1 && /one task for you/.test(f.text)).length, 2, 'the same messages stay on the Task List');
  await assert.rejects(rpc('findErpDocs', ['PRET262700031']), /ERP is not connected yet/);
  let pr = await req('/erp/pdf?no=PRET262700031', { headers: { cookie } });
  assert.equal(pr.status, 503);
  assert.match((await pr.json()).error, /ERP_API_TOKEN/);

  // A fake ERPNext: names as ERP has them, the list API with "in" / "like" filters, and the PDF method.
  const ERP = { 'Purchase Invoice': [{ name: 'PRET-2627-00031', supplier: 'Shivani Steels-S000123', supplier_name: 'Shivani Steels', posting_date: '2026-06-18', grand_total: 5499, docstatus: 1, is_return: 1, bill_no: '864' },
                                     { name: 'PRET-HR-26270013', supplier: 'Shivani Steels', posting_date: '2026-08-26', grand_total: 10864, docstatus: 2, is_return: 1, bill_no: '1834' },
                                     { name: 'PRET-25-00168', supplier: 'Shanker Traders Pvt. Ltd.-S001208', supplier_name: 'Shanker Traders Pvt. Ltd.-S001208', posting_date: '2025-09-22', grand_total: 2067, docstatus: 1, is_return: 1 }],
                'Purchase Receipt': [], 'Journal Entry': [{ name: 'PRET-GJ-26270003', posting_date: '2026-09-23', docstatus: 1, total_debit: 99768, voucher_type: 'Debit Note', title: 'Shanker' }] };
  const erpCalls = [], uploads = [];
  let erpDown = 0;
  const baseFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    if (String(url) === 'https://www.wasenderapi.com/api/upload') {
      uploads.push({ type: opts.headers['Content-Type'], body: Buffer.from(opts.body).toString() });
      return new Response(JSON.stringify({ success: true, publicUrl: 'https://wasenderapi.com/media/up' + uploads.length + '.pdf' }));
    }
    const u = new URL(String(url));
    if (u.origin !== 'https://xpertpack.frappe.cloud') return baseFetch(url, opts);
    erpCalls.push(u.pathname + u.search);
    assert.equal(opts.headers.Authorization, 'token api-key:api-secret', 'the key goes to ERP as a token header');
    if (erpDown) return new Response('{"exc_type":"AuthenticationError"}', { status: erpDown });
    if (u.pathname.startsWith('/api/resource/')) {
      const dt = decodeURIComponent(u.pathname.slice('/api/resource/'.length));
      const filters = JSON.parse(u.searchParams.get('filters'));
      // Rows with child-table fields are stored flat, one per child row, as ERP returns them; a child filter
      // ["Purchase Order Item", "material_request", "in", […]] is checked on that row.
      const ok = x => filters.every(f => {
        const [field, op, val] = f.length === 4 ? f.slice(1) : f;
        const v = x[field];
        if (op === 'in') return val.includes(v);
        if (op === 'like') return new RegExp('^' + val.split('%').map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i').test(v);
        if (op === '=') return v === val;
        if (op === '!=') return v !== val;
        if (op === '>=') return String(v) >= String(val);
        throw new Error('the fake ERP has no operator ' + op);
      });
      const fields = JSON.parse(u.searchParams.get('fields')).map(f => f.replace(/^`[^`]+`\./, ''));
      const order = u.searchParams.get('order_by') || '';
      if (fields.some(f => f !== 'name' && JSON.parse(u.searchParams.get('fields')).some(x => x.startsWith('`'))) && !/`tab/.test(order)) {
        return new Response('{"exception":"Column \'modified\' in ORDER BY is ambiguous"}', { status: 500 });
      }
      const data = (ERP[dt] || []).filter(ok).map(x => Object.fromEntries(fields.map(f => [f, x[f]])));
      return new Response(JSON.stringify({ data }));
    }
    if (u.pathname === '/api/method/frappe.utils.print_format.download_pdf') {
      if (u.searchParams.get('name') === 'PRET-25-00168') return new Response('<html>Not permitted</html>', { status: 200 });
      return new Response('%PDF-1.4 ' + u.searchParams.get('doctype') + ' ' + u.searchParams.get('name'), { headers: { 'content-type': 'application/pdf' } });
    }
    return new Response('{}', { status: 404 });
  };
  env.ERP_API_TOKEN = 'api-key:api-secret';
  rc = await rpc('getWaReco');
  assert.equal(rc.erp.connected, true);
  const found = await rpc('findErpDocs', ['PRET262700031', 'PRET262700087', 'PRET-HR-26270013', 'PRET-GJ-26270003']);
  assert.equal(found.PRET262700031.name, 'PRET-2627-00031', 'found although the message left out the dashes');
  assert.equal(found.PRET262700031.doctype, 'Purchase Invoice');
  assert.equal(found['PRET-HR-26270013'].status, 'Cancelled');
  assert.equal(found['PRET-GJ-26270003'].doctype, 'Journal Entry', 'other document types are searched too');
  assert.equal(found['PRET-GJ-26270003'].amount, 99768);
  assert.equal(found.PRET262700087, null, 'not in ERP');
  assert.ok(erpCalls.length <= 4 + 2 * 4, 'one exact call per type, then a pattern search only for numbers not found: ' + erpCalls.length);
  erpCalls.length = 0;
  await rpc('findErpDocs', ['PRET262700031', 'PRET262700087']);
  assert.equal(erpCalls.length, 0, 'answers are cached');
  assert.equal(Object.keys(await rpc('findErpDocs', Array.from({ length: 20 }, (_, i) => 'PRET-X-' + i))).length, 8, 'at most 8 numbers per call');

  pr = await req('/erp/pdf?no=PRET262700031');
  assert.equal(pr.status, 401, 'the PDF needs a signed-in session');
  pr = await req('/erp/pdf?no=PRET262700031', { headers: { cookie } });
  assert.equal(pr.status, 200);
  assert.equal(pr.headers.get('content-type'), 'application/pdf');
  assert.match(pr.headers.get('content-disposition'), /^attachment; filename="PRET-2627-00031 - Shivani Steels\.pdf"/);
  assert.equal(await pr.text(), '%PDF-1.4 Purchase Invoice PRET-2627-00031');
  pr = await req('/erp/pdf?no=PRET-GJ-26270003', { headers: { cookie } });
  assert.match(await pr.text(), /^%PDF-1\.4 Journal Entry PRET-GJ-26270003/);
  pr = await req('/erp/pdf?no=PRET262700087', { headers: { cookie } });
  assert.equal(pr.status, 404);
  assert.match((await pr.json()).error, /PRET262700087 was not found in ERP/);
  pr = await req('/erp/pdf?no=PRET-25-00168', { headers: { cookie } });
  assert.equal(pr.status, 502, 'an HTML page instead of a PDF is an error, not a broken download');
  assert.match((await pr.json()).error, /did not return a PDF for PRET-25-00168/);
  erpDown = 401;
  await assert.rejects(rpc('findErpDocs', ['PRET-NEW-1']), /ERP refused the API key/);
  assert.match((await (await req('/erp/pdf?no=PRET-NEW-2', { headers: { cookie } })).json()).error, /refused/);
  erpDown = 0;

  // 📤 Send to the supplier's group: the group comes from the ERP supplier name, is confirmed by the user, and is remembered.
  const REAL = ['XPP | Shivani Steel', 'XPP | Shanker International ', 'XPP | Paper vantage - IMP paper (Reel)', 'XPP | Ashish Paper - Paper',
    'XPP | Sohna Gum Industries', 'XPP | Jyoti Timbers | Orders & Bills', 'XPP | Paper', 'Internal Payment Request'].map((name, i) => ({ jid: 'R' + i + '@g.us', name }));
  const pickFor = (...names) => (matchSupplierGroup(names, REAL) || {}).name || null;
  assert.equal(pickFor('Shivani Steels'), 'XPP | Shivani Steel', 'plural / singular');
  assert.equal(pickFor('Shanker International Private Limited-S000456', 'Shanker'), 'XPP | Shanker International', 'legal name and supplier code');
  assert.equal(pickFor('Paper Vantage India Pvt Ltd'), 'XPP | Paper vantage - IMP paper (Reel)', 'the specific group beats a one-word "Paper" group');
  assert.equal(pickFor('Ashish Papers'), 'XPP | Ashish Paper - Paper');
  assert.equal(pickFor('Jyoti Timbers'), 'XPP | Jyoti Timbers | Orders & Bills');
  assert.equal(pickFor('Shankar International'), 'XPP | Shanker International', 'one letter apart');
  assert.equal(pickFor('Bhola Ram Papers'), null, 'sharing only a generic word is not a match');
  assert.equal(pickFor('Internal Payment'), null, 'only supplier (XPP) groups');
  assert.equal(matchSupplierGroup(['Shivani Steels'], REAL.concat([{ jid: 'R9@g.us', name: 'XPP | Shivani Steels' }])).count, 2, 'a tie is reported');

  env.DB.raw.prepare("INSERT INTO chats (jid, name, kind) VALUES ('GSS@g.us', 'XPP | Shivani Steel', 'group'), ('GPA@g.us', 'XPP | Paper', 'group')").run();
  let info = await rpc('getDocSendInfo', 'PRET262700031', 'Shivani Steels');
  assert.deepEqual([info.group.jid, info.group.how, info.sent], ['GSS@g.us', 'matched', null]);
  assert.equal(info.file, 'PRET-2627-00031 - Shivani Steels.pdf', 'the readable ERP supplier name, not its code');
  assert.equal(info.doc.supplierName, 'Shivani Steels');
  await assert.rejects(rpc('sendErpDocToGroup', { no: 'PRET262700031', jid: 'NOPE@g.us' }), /not in the list/);
  await assert.rejects(rpc('sendErpDocToGroup', { no: 'PRET262700031', jid: '919999@s.whatsapp.net' }), /choose the supplier's WhatsApp group/);
  await assert.rejects(rpc('sendErpDocToGroup', { no: 'PRET-HR-26270013', jid: 'GSS@g.us' }), /PRET-HR-26270013 is cancelled in ERP, so it was not sent/);
  await assert.rejects(rpc('sendErpDocToGroup', { no: 'PRET262700087', jid: 'GSS@g.us' }), /not found in ERP/);
  assert.equal(uploads.length, 0, 'nothing uploaded for a refused send');
  const sentBefore = sent.length;
  const res = await rpc('sendErpDocToGroup', { no: 'PRET262700031', jid: 'GSS@g.us', caption: 'Dear Sir/Madam,\nPlease find attached our debit note.', supplier: 'Shivani Steels' });
  assert.equal(res.chatName, 'XPP | Shivani Steel');
  assert.deepEqual(uploads, [{ type: 'application/pdf', body: '%PDF-1.4 Purchase Invoice PRET-2627-00031' }], 'the ERP PDF is uploaded to WaSender');
  assert.equal(sent.length, sentBefore + 1);
  assert.deepEqual(sent.at(-1), { to: 'GSS@g.us', documentUrl: 'https://wasenderapi.com/media/up1.pdf', fileName: 'PRET-2627-00031 - Shivani Steels.pdf',
    text: 'Dear Sir/Madam,\nPlease find attached our debit note.' });
  rc = await rpc('getWaReco');
  assert.equal(rc.sends.PRET262700031.chatName, 'XPP | Shivani Steel', 'the row shows it was sent');
  info = await rpc('getDocSendInfo', 'PRET262700031', 'Shivani Steels');
  assert.equal(info.group.how, 'remembered');
  assert.equal(info.sent.chatName, 'XPP | Shivani Steel', 'the send window knows it was sent');
  // Sent once = done: never again — also when the number is written with dashes, or asked from another device.
  const upBefore = uploads.length, sendBefore = sent.length;
  await assert.rejects(rpc('sendErpDocToGroup', { no: 'PRET262700031', jid: 'GPA@g.us', caption: 'again' }),
    /PRET262700031 was already sent to XPP \| Shivani Steel on \d{4}-\d\d-\d\d \d\d:\d\d, so it was not sent again/);
  await assert.rejects(rpc('sendErpDocToGroup', { no: 'PRET-2627-00031', jid: 'GSS@g.us', caption: 'again' }), /already sent/, 'the same document written with dashes');
  assert.deepEqual([uploads.length, sent.length], [upBefore, sendBefore], 'nothing went out the second time');
  // A send that fails leaves the document free to try again; a claim left by a send that never finished lapses.
  await assert.rejects(rpc('sendErpDocToGroup', { no: 'PRET-25-00168', jid: 'GSS@g.us' }), /did not return a PDF/);
  await assert.rejects(rpc('sendErpDocToGroup', { no: 'PRET-25-00168', jid: 'GSS@g.us' }), /did not return a PDF/, 'not stuck as "being sent"');
  env.DB.raw.prepare("INSERT INTO doc_sent (doc, t, claimed, chat_name) VALUES ('PRETGJ26270003', 0, ?, 'x')").run(Date.now());
  await assert.rejects(rpc('sendErpDocToGroup', { no: 'PRET-GJ-26270003', jid: 'GPA@g.us' }), /being sent right now/);
  env.DB.raw.prepare("UPDATE doc_sent SET claimed = ? WHERE doc = 'PRETGJ26270003'").run(Date.now() - 10 * 60000);
  assert.equal((await rpc('getDocSendInfo', 'PRET-GJ-26270003', 'Shanker')).group, null, 'no group for Shanker in this inbox');
  // The group the user picks for a supplier is remembered; an empty message sends the PDF alone.
  await rpc('sendErpDocToGroup', { no: 'PRET-GJ-26270003', jid: 'GPA@g.us', caption: '', supplier: 'Shanker' });
  assert.equal(sent.at(-1).text, undefined, 'an empty message sends the PDF alone');
  assert.equal(sent.at(-1).fileName, 'PRET-GJ-26270003 - Shanker.pdf');
  info = await rpc('getDocSendInfo', 'PRET-GJ-26270003', 'Shanker');
  assert.deepEqual([info.group.jid, info.group.how, info.sent.chatName], ['GPA@g.us', 'remembered', 'XPP | Paper']);
  rc = await rpc('getWaReco');
  assert.deepEqual(Object.keys(rc.sends).sort(), ['PRET262700031', 'PRETGJ26270003'], 'one entry per document sent; failed sends are not listed');
  info = await rpc('getDocSendInfo', 'PRET-25-00168', 'Shanker');
  assert.equal(info.file, 'PRET-25-00168 - Shanker Traders Pvt. Ltd.pdf', 'no supplier code or stray dot in the file name the supplier sees');
  assert.equal(info.doc.supplierName, 'Shanker Traders Pvt. Ltd.');

  // Done here = done on the Task List; a new reminder for the same task opens it again.
  await rpc('markWaFlags', shiv.openIds, true);
  rc = await rpc('getWaReco');
  const shivDone = rc.tasks.find(t => t.key === 'NNAu7IN0nQuXqfa3');
  assert.ok(!shivDone.open && shivDone.doneAt && shivDone.doneIds.length === 1, 'listed under Done');
  const REM = "Neeraj, 'Shivani Steels: 3 debit notes' was due on 20 Nov. When will you close it? https://tools.xpertpack.in/tasks/t/NNAu7IN0nQuXqfa3";
  await post(m(BOT, { msg: { messageTimestamp: sec - 60, messageBody: REM, message: { conversation: REM } } }));
  rc = await rpc('getWaReco');
  const again = rc.tasks.find(t => t.key === 'NNAu7IN0nQuXqfa3');
  assert.ok(again.open, 'reopened by the reminder');
  assert.equal(again.rows.length, 3, 'documents still come from the task message, not the reminder');
  await rpc('markWaFlags', again.openIds.concat(rc.tasks.find(t => t.supplier === 'Shanker').openIds), true);

  // 💸 Payment Advices: supplier payments and debit notes straight from ERP, with ERP's mail log.
  assert.equal(supplierCode('MAA GAYATRI POWER & PNEUMATIC TOOLS-S001295'), 'S001295');
  assert.equal(supplierCode('Arihant Gold Plast Pvt Ltd., Silvasa--S000017'), 'S000017');
  assert.equal(supplierCode('Yashraj Battery-SS002281'), 'SS002281');
  assert.equal(supplierCode('EMP-00340'), '');
  const ago = n => dayKey(Date.now() - n * 86400000);
  const MAA = 'MAA GAYATRI POWER & PNEUMATIC TOOLS-S001295';
  ERP['Payment Entry'] = [
    { name: 'PE-HR-261309', payment_type: 'Pay', party_type: 'Supplier', party: MAA, party_name: MAA, posting_date: ago(2), paid_amount: 1960, reference_no: 'YESMS63280138531', mode_of_payment: 'On-line/NEFT/RTGS/Transfer', docstatus: 1 },
    { name: 'PE-HR-261347', payment_type: 'Pay', party_type: 'Employee', party: 'EMP-00340', party_name: 'Bharat_Petty Cash', posting_date: ago(0), paid_amount: 19188, reference_no: 'Cash', docstatus: 1 },
    { name: 'PE-HR-261100', payment_type: 'Pay', party_type: 'Supplier', party: 'Tech Ovn Private Limited-S002654', party_name: 'Tech Ovn Private Limited-S002654', posting_date: ago(45), paid_amount: 500, docstatus: 1 },
    { name: 'PE-HR-261200', payment_type: 'Pay', party_type: 'Supplier', party: MAA, party_name: MAA, posting_date: ago(1), paid_amount: 900, docstatus: 2 },
    { name: 'PE-HR-261210', payment_type: 'Receive', party_type: 'Supplier', party: MAA, party_name: MAA, posting_date: ago(1), paid_amount: 50, docstatus: 1 },
    { name: 'PE-HR-261250', payment_type: 'Pay', party_type: 'Supplier', party: 'Shivani Steels-S009999', party_name: 'Shivani Steels-S009999', posting_date: ago(3), paid_amount: 700, docstatus: 1 }];
  ERP['Purchase Invoice'].push({ name: 'PRET-HR-26270073', supplier: 'SHREE SALASAR BIO FUEL UDHYOG-S001634', supplier_name: 'SHREE SALASAR BIO FUEL UDHYOG-S001634',
    posting_date: ago(1), grand_total: -67987.5, docstatus: 1, is_return: 1, bill_no: '26', return_against: 'PINV-HR-26272040' });
  ERP.Communication = [
    { sent_or_received: 'Sent', reference_doctype: 'Payment Entry', reference_name: 'PE-HR-261309', communication_date: ago(1) + ' 09:00:00.1' },
    { sent_or_received: 'Sent', reference_doctype: 'Payment Entry', reference_name: 'PE-HR-261309', communication_date: ago(2) + ' 13:05:36.271' },
    { sent_or_received: 'Received', reference_doctype: 'Purchase Invoice', reference_name: 'PRET-HR-26270073', communication_date: ago(1) + ' 10:00:00' }];
  env.DB.raw.prepare("INSERT INTO chats (jid, name, kind) VALUES ('120363391938907399@g.us', 'XPP l Maa Gayatri Power & Pneumatic', 'group')").run();
  erpCalls.length = 0;
  let pa = await rpc('getPaymentAdvices', 30);
  assert.equal(pa.days, 30);
  assert.deepEqual(pa.rows.map(x => x.name), ['PRET-HR-26270073', 'PE-HR-261309', 'PE-HR-261250'], 'supplier payments and debit notes of the period, newest first');
  assert.deepEqual([pa.rows[1].type, pa.rows[1].supplier, pa.rows[1].supplierName, pa.rows[1].code, pa.rows[1].amount, pa.rows[1].ref, pa.rows[1].mailed],
    ['Payment Advice', MAA, 'MAA GAYATRI POWER & PNEUMATIC TOOLS', 'S001295', 1960, 'YESMS63280138531', ago(2) + ' 13:05'], 'the first mail is shown');
  assert.deepEqual([pa.rows[0].type, pa.rows[0].amount, pa.rows[0].bill, pa.rows[0].mailed], ['Debit Note', 67987.5, '26', ''], 'a received mail is not a mailed document');
  assert.deepEqual(pa.groups[MAA], { jid: '120363391938907399@g.us', name: 'XPP l Maa Gayatri Power & Pneumatic', how: 'list' }, 'the group from the supplier list');
  assert.equal(pa.groups['SHREE SALASAR BIO FUEL UDHYOG-S001634'] && pa.groups['SHREE SALASAR BIO FUEL UDHYOG-S001634'].jid ? 'listed' : 'none', 'none', 'a listed group that is not in the chats is not offered');
  assert.deepEqual([pa.listed[MAA], pa.listed['SHREE SALASAR BIO FUEL UDHYOG-S001634'], pa.listed['Shivani Steels-S009999']], [true, false, false], 'which suppliers have a JID in the list');
  assert.deepEqual(pa.groups['Shivani Steels-S009999'], { jid: 'GSS@g.us', name: 'XPP | Shivani Steel', how: 'matched', count: 1 }, 'not in the list: a group suggested from the name');
  assert.equal(erpCalls.length, 3, 'payments, debit notes and the mail log: ' + erpCalls.join(' | '));
  erpCalls.length = 0;
  await rpc('getPaymentAdvices', 30);
  assert.equal(erpCalls.length, 0, 'the list is kept for a few minutes');
  assert.equal((await rpc('getPaymentAdvices', 12345)).days, 30, 'an unknown period falls back to 30 days');
  assert.deepEqual((await rpc('getPaymentAdvices', 90, true)).rows.map(x => x.name), ['PRET-HR-26270073', 'PE-HR-261309', 'PE-HR-261250', 'PE-HR-261100'], '90 days reaches further back');
  erpDown = 500;
  pa = await rpc('getPaymentAdvices', 30, true);
  assert.match(pa.error, /ERP did not answer/);
  assert.equal(pa.rows.length, 3, 'when ERP is down the last list is shown');
  erpDown = 0;
  info = await rpc('getDocSendInfo', 'PE-HR-261309', MAA);
  assert.deepEqual([info.doc.doctype, info.group.jid, info.group.how, info.file],
    ['Payment Entry', '120363391938907399@g.us', 'list', 'PE-HR-261309 - MAA GAYATRI POWER & PNEUMATIC TOOLS.pdf']);
  await assert.rejects(rpc('sendErpDocToGroup', { no: 'PE-HR-261347', jid: 'GSS@g.us' }), /PE-HR-261347 is a payment to an employee, not a supplier, so it was not sent/);
  await assert.rejects(rpc('sendErpDocToGroup', { no: 'PE-HR-261200', jid: 'GSS@g.us' }), /cancelled in ERP/);
  await rpc('sendErpDocToGroup', { no: 'PE-HR-261309', jid: '120363391938907399@g.us', caption: 'Dear Sir/Madam,\nPlease find attached our payment advice.', supplier: MAA });
  assert.deepEqual([sent.at(-1).to, sent.at(-1).fileName], ['120363391938907399@g.us', 'PE-HR-261309 - MAA GAYATRI POWER & PNEUMATIC TOOLS.pdf']);
  assert.equal(uploads.at(-1).body, '%PDF-1.4 Payment Entry PE-HR-261309', 'the Payment Entry PDF from ERP');
  pa = await rpc('getPaymentAdvices', 30);
  assert.equal(pa.sends.PEHR261309.chatName, 'XPP l Maa Gayatri Power & Pneumatic', 'the row shows ✓ Sent');
  assert.equal(pa.groups[MAA].how, 'remembered');
  await assert.rejects(rpc('sendErpDocToGroup', { no: 'PE-HR-261309', jid: '120363391938907399@g.us' }), /already sent/, 'once only');

  // 🗂️ Mgmt Tasks: tasks from 8447731710 (Hitesh Sir) and 8383076593 (task management) in the management group, checked in ERP.
  assert.equal(inr(245000), '2,45,000');
  assert.equal(inr(38114), '38,114');
  assert.equal(inr(999), '999');
  assert.equal(ddmmyyyy('2026-11-30'), '30-11-2026');
  const HITESH = 'नीरज जी, ये material requests आज ही आगे बढ़ाएं:\n' +
    '1. MREQ-64605 – Super refractory castable (high temp) × 50 – बहुत ज़रूरी। आज PO और delivery date बताएं।\n' +
    '2. MREQ-64157 – Randa machine double-pulley motor 7.5 kW – PO कब तक?\n' +
    '3. MREQ-63862 – Digital printer inks (C/M/B/Y) + cleaning solution – PO कब तक?\n' +
    '4. MREQ-60653 – Bosch grinder GWS 600 / drill GSB 600 armature, field coil, carbon brush + grease – 3 Oct से अधूरा है, इसके PO आप बनाएं।\n' +
    '5. Dock lift – Gandhi Automation: Gomesh जी से बात करके PO raise करवाएं।\n' +
    'हर एक का PO नंबर और date आज शाम तक भेजें।\n– Hitesh';
  const pt = parseMgmtTask(HITESH);
  assert.deepEqual(pt.map(i => [i.n, i.mrs, i.pos]), [[1, ['MREQ-64605'], []], [2, ['MREQ-64157'], []], [3, ['MREQ-63862'], []], [4, ['MREQ-60653'], []], [5, [], []]],
    'one line per number; the closing lines are not tasks');
  assert.deepEqual([pt[4].suppliers, pt[4].words], [['Gandhi Automation', 'Gomesh'], ['dock', 'lift']], 'a line without a number: supplier names and what is wanted');
  assert.deepEqual(parseMgmtTask('PO-HR0900 aur PO 17124 ka status? MREQ 61698').map(i => [i.mrs, i.pos]), [[['MREQ-61698'], ['PO-HR0900', 'PO-17124']]]);
  assert.deepEqual(parseMgmtTask('PO raise karo, delivery date batao'), [], 'no number and no list: nothing to look up');
  assert.deepEqual(parseMgmtTask('Neeraj, I need a truck rate: Bawal → Chennai.\n1. Rate per full truck\n2. Transit days'), [], 'a list with nothing about buying is not for ERP');
  assert.deepEqual(parseMgmtTask('What is the use and purpose of this? Which client is this used in?\nPO-HR1049 dated 30-Nov\n' +
    'Supplier: Tanishka Trading Company-S002435\n• Cast nylon sheet · 600 KG').map(i => [i.n, i.text, i.pos]), [[1, 'PO-HR1049 dated 30-Nov', ['PO-HR1049']]],
    'a PO number above a bullet that only describes the item');
  assert.deepEqual(parseMgmtTask('About PO-HR0900:\n1. MREQ-64605 status\n2. Dock lift quotation').map(i => [i.n, i.text]),
    [[1, 'MREQ-64605 status'], [2, 'Dock lift quotation'], [3, 'About PO-HR0900:']], 'a numbered list keeps its numbers; a line outside it comes after');
  const bold = parseMgmtTask('1. *MREQ-64605 – Super refractory castable × 50 – बहुत ज़रूरी।* आज PO बताएं\n2. *Dock lift – Gandhi Automation:* PO raise करवाएं\n3. *Die cost norm* — kab tak?');
  assert.deepEqual(bold.map(i => [i.mrs, i.suppliers, i.buy]), [[['MREQ-64605'], [], true], [[], ['Gandhi Automation'], true], [[], [], false]],
    "WhatsApp's *bold* marks are ignored; a line that is not about buying is not searched");
  assert.equal(bold[1].text, 'Dock lift – Gandhi Automation: PO raise करवाएं');
  // The task system sends each task twice (direct chat with its link, and "📌 Task #N" in the group), then reminders and notices.
  assert.deepEqual(['kind', 'num', 'from', 'title', 'due'].map(k => taskMsgInfo('📌 *Task #448* for Neeraj — from Anant\nGPS check: HR 47 E 3706\nThe tracker…\nDue: 1 Dec')[k]),
    ['assign', '448', 'Anant', 'GPS check: HR 47 E 3706', '1 Dec']);
  assert.deepEqual(['kind', 'key', 'from', 'title', 'due'].map(k => taskMsgInfo('Hi Neeraj, Krishan has given you a task —\nSupplier debit note for Aar Tee\n\nPlease finish by 2 Dec. If that…\nhttps://tools.xpertpack.in/tasks/t/EFkUcNXUZgjsEdCo')[k]),
    ['assign', 'EFkUcNXUZgjsEdCo', 'Krishan', 'Supplier debit note for Aar Tee', '2 Dec']);
  assert.deepEqual(['kind', 'key', 'from', 'due'].map(k => taskMsgInfo("Neeraj, this was due on 5 Nov. When will you close it? (Hitesh's task)\nhttps://tools.xpertpack.in/tasks/t/EVz0jSXZ")[k]),
    ['remind', 'EVz0jSXZ', 'Hitesh', '5 Nov']);
  assert.deepEqual(['kind', 'num', 'title', 'status'].map(k => taskMsgInfo('✖ #254 Get S R Mould quote: thermoforming…: cancelled by Hitesh.')[k]),
    ['notice', '254', 'Get S R Mould quote: thermoforming', 'cancelled by Hitesh.']);
  assert.equal(taskMsgInfo('*Scrap rates still not filed — week of 30 Nov*').kind, 'other');
  const D0 = Date.parse('2026-11-26T05:04:00Z');
  const tm = (id, mins, chat, text, done) => ({ id, t: D0 + mins * 60000, chat, chatName: chat === 'G@g.us' ? 'Neeraj Sharma X Mgmt' : 'Hermes', text, done: !!done, doneAt: done ? D0 : 0 });
  const cards = buildTaskCards([
    tm('d1', 0, 'H@lid', 'Hi Neeraj, one task for you —\nAlpack material: talk to Chaudhary Timber on moisture\n\nPlease finish by 26 Nov.\nhttps://tools.xpertpack.in/tasks/t/KEY360'),
    tm('g1', 0, 'G@g.us', '📌 *Task #360* for Neeraj — from Anant\nAlpack material: talk to Chaudhary Timber on moisture\nDue: 26 Nov'),
    tm('r1', 2000, 'H@lid', "Neeraj, this was due on 26 Nov. When will you close it? (Anant's task)\nhttps://tools.xpertpack.in/tasks/t/KEY360"),
    tm('n1', 2100, 'G@g.us', '📅 #360 Alpack material: talk to Chaudhary…: Neeraj will finish by 28 Nov.'),
    tm('d2', 10, 'H@lid', 'Hi Neeraj, one task for you —\nShanker: 5 debit notes not in their books\n\nOur debit notes missing in their ledger:\nPRET-25-00168  22-Sep-25  ₹2,067  (their bill TI/25-26/01811)\n\nhttps://tools.xpertpack.in/tasks/t/KEY340'),
    tm('g2', 10, 'G@g.us', '📌 *Task #340* for Neeraj — from Anant\nShanker: 5 debit notes not in their books\nDue: 30 Nov'),
    tm('n2', 3000, 'G@g.us', '✅ #340 Shanker: 5 debit notes not in…: closed by Anant.'),
    tm('g3', 20, 'G@g.us', '📌 *Task #88* for Neeraj — from Anant\nReplace the rip saw cutter blades\nDue: 27 Nov', true),
    tm('n3', 30, 'G@g.us', '✖ #254 Get S R Mould quote: thermoforming…: cancelled by Hitesh.'),
    tm('o1', 40, 'G@g.us', '*Scrap rates still not filed — week of 30 Nov*')]);
  const byNum = n => cards.find(c => c.num === n);
  assert.equal(cards.length, 5, 'one card per task: the direct copy, the group copy, its reminders and notices together');
  const c360 = byNum('360');
  assert.deepEqual([c360.id, c360.ids.sort().join(), c360.key, c360.title, c360.from, c360.reminders, c360.done, c360.chat, c360.quote, c360.where.join(' + ')],
    ['d1', 'd1,g1,n1,r1,task:KEY360', 'KEY360', 'Alpack material: talk to Chaudhary Timber on moisture', 'Anant', 1, false, 'G@g.us', 'g1', 'direct chat + Neeraj Sharma X Mgmt']);
  assert.equal(c360.notices[0].text, 'Neeraj will finish by 28 Nov.', 'a "will finish by" notice does not close it');
  assert.equal(c360.url, 'https://tools.xpertpack.in/tasks/t/KEY360');
  const c340 = byNum('340');
  assert.deepEqual([c340.done, c340.auto], [true, 'Closed in the task system: closed by Anant.'], 'closed by the task system');
  assert.deepEqual(c340.reco && c340.reco.rows.map(r => r.doc), ['PRET-25-00168'], 'a reconciliation task keeps its documents');
  assert.equal(byNum('88').done, true, 'ticked off here');
  assert.deepEqual([byNum('254').done, byNum('254').auto], [true, 'Closed in the task system: cancelled by Hitesh.'], 'a notice for a task not seen here');
  assert.equal(cards.find(c => c.id === 'o1').done, false, 'a reminder of another kind stays open');
  const reopened = buildTaskCards([tm('g9', 0, 'G@g.us', '📌 *Task #9* for Neeraj — from Anant\nX task\nDue: 1 Dec', true),
    tm('r9', 50, 'H@lid', "Neeraj, 'X task' was due on 1 Dec. When will you close it?\nhttps://tools.xpertpack.in/tasks/t/K9")]);
  assert.deepEqual([reopened.length, reopened[0].done, reopened[0].key], [1, false, 'K9'], 'a new reminder reopens a task ticked off here (joined by its title)');
  // The daily digest lists every open task with its link: it names tasks, and one that is overdue but no longer on it was closed.
  const N0 = Date.parse('2026-12-01T12:00:00Z');
  const tq = (id, h, chat, text) => ({ id, t: N0 - h * 3600000, chat, chatName: /g\.us$/.test(chat) ? 'Neeraj Sharma X Mgmt' : 'Hermes', text, done: false, doneAt: 0 });
  const DIG = "Hi Neeraj, 22 of your tasks need you today:\n\n1. Get quotes for VIG sheeter machine cutting… (Hitesh's task) — was due 5 Nov, 26 days late\n" +
    'https://tools.xpertpack.in/tasks/t/EVz0\n\n2. Generator in chennai — was due 17 Nov, 14 days late\nhttps://tools.xpertpack.in/tasks/t/LYTX\n\n' +
    "3. Taisheng TSV2-1628 spares: get 2 local quotes… (Hitesh's task) — was due 20 Nov, 11 days late\nhttps://tools.xpertpack.in/tasks/t/sGnW";
  const dc = buildTaskCards([tq('dg', 3, 'H@lid', DIG),
    tq('nd', 50, 'H@lid', "Neeraj, what's the status on this? It was due 20 Nov. (Hitesh's task)"),
    tq('nx', 51, 'H@lid', 'Neeraj, please put a date on this. When will it be done?'),
    tq('ol', 400, 'A@lid', "Neeraj, 'Old thing' was due on 1 Nov. When will you close it? https://tools.xpertpack.in/tasks/t/OLD1"),
    tq('nw', 1, 'H@lid', 'Get warm LED drop lighting for Dispatch\n\nPlease finish by 3 Dec.\nhttps://tools.xpertpack.in/tasks/t/LED1'),
    tq('pv1', 30, 'H@lid', 'Hi Neeraj, one task for you —\nPaper Vantage: 12 debit notes not in their books\n\nhttps://tools.xpertpack.in/tasks/t/PV1'),
    tq('pv2', 29, 'G@g.us', '📌 *Task #339* for Neeraj — from Anant\nPaper Vantage: 12 debit notes not in their books\nDue: 30 Nov'),
    tq('sc1', 60, 'G@g.us', '*Scrap rates still not filed — week of 23-29 Nov 2026*\n*1,200 kg* has gone out'),
    tq('sc2', 4, 'G@g.us', '*Scrap rates still not filed — week of 30 Nov - 06 Dec 2026*\n*0 kg* has gone out'),
    tq('sw1', 80, 'G@g.us', '*Scrap rates — week of 23-29 Nov 2026*\nLast filed …'), tq('sw2', 20, 'G@g.us', '*Scrap rates — week of 30 Nov - 06 Dec 2026*\nLast filed …'),
    tq('ak', 2, 'H@lid', 'Done, thanks Neeraj 👍'), tq('v1', 30, 'H@lid', 'Visitor at the gate — Bawal 379 Plant\nAyush Pradhan\nhttps://tools.xpertpack.in/visitors/a/TeX'),
    tq('v2', 1, 'H@lid', 'Visitor at the gate — Bawal 379 Plant\nRahul\nhttps://tools.xpertpack.in/visitors/a/ZOX')], { 'task:LYTX': N0 }, N0);
  const dk = k => dc.find(c => c.key === k);
  assert.deepEqual(dc.filter(c => !c.done).map(c => c.title || c.text.slice(0, 20)).sort(),
    ['*Scrap rates still n', '*Scrap rates — week ', 'Get quotes for VIG sheeter machine cutting', 'Get warm LED drop lighting for Dispatch',
     'Taisheng TSV2-1628 spares: get 2 local quotes', 'Visitor at the gate '],
    'open: the digest\'s tasks (one ticked off here), a new task, and today\'s visitor');
  assert.deepEqual([dk('sGnW').reminders, dk('sGnW').ids.sort().join(), dk('sGnW').from, dk('sGnW').noCheck],
    [1, 'nd,task:sGnW', 'Hitesh', false], 'a reminder without a link joins the one task with that due date and giver');
  assert.deepEqual([dk('EVz0').noCheck, dk('EVz0').where.join()], [true, 'daily digest'], 'known only from the digest: nothing to check in ERP');
  assert.deepEqual([dk('LYTX').done, dk('OLD1').done, dk('OLD1').auto.slice(0, 33)], [true, true, 'No longer on the task system\'s da']);
  assert.equal(dc.find(c => c.ids[0] === 'nx').auto, 'A reminder without its task link — the task itself is on its own card');
  assert.deepEqual(dc.find(c => c.num === '339').ids.sort(), ['pv1', 'pv2', 'task:PV1'], "the group's copy an hour later is the same task");
  assert.equal(dc.find(c => c.num === '339').done, true, 'overdue (30 Nov) and not on the latest digest: closed in the task system');
  assert.deepEqual([dc.find(c => c.ids[0] === 'sc1').auto, dc.find(c => c.ids[0] === 'sc2').done], ['Replaced by a newer message of the same kind', false],
    "last week's scrap-rate reminder gives way to this week's");
  assert.ok(dc.find(c => c.ids[0] === 'ak').done && dc.find(c => c.ids[0] === 'v1').done && dc.find(c => c.ids[0] === 'dg').done,
    'thanks, yesterday\'s visitor and the digest itself need nothing');
  assert.deepEqual(flagReasons({ text: '📌 *Task #435* for Neeraj — from Krishan\nSupplier debit note\nDue: 2 Dec', is_group: 1 }), ['tasksys'],
    "the group's copy of a task is a task-system message, not a Priority one");
  assert.deepEqual(flagReasons({ text: '📅 #341 Shivani Steels: Neeraj will finish by 28 Nov.', is_group: 1 }), [], 'its notices are not kept on any list');

  const ago2 = n => dayKey(Date.now() - n * 86400000);
  const MR = (name, extra, items) => items.map(it => Object.assign({ name, status: 'Pending', per_ordered: 0, per_received: 0, transaction_date: '2026-11-21',
    schedule_date: '2026-12-12', docstatus: 1, owner: 'gomesh@xpertpack.in' }, extra, it));
  ERP['Material Request'] = [].concat(
    MR('MREQ-64605', { transaction_date: '2026-11-27', schedule_date: '2026-12-10' }, [{ item_name: 'Super Refractory Castable high temp', qty: 50, ordered_qty: 0, received_qty: 0, uom: 'KGS' }]),
    MR('MREQ-64157', {}, [{ item_name: 'Randa machine double pully motor 7.5KW', qty: 1, ordered_qty: 0, received_qty: 0, uom: 'Nos' }]),
    MR('MREQ-63862', {}, [{ item_name: 'Digital Printer Ink_black', qty: 24, ordered_qty: 0, received_qty: 0, uom: 'Litre' },
      { item_name: 'Digital Printer Cleaning Solution', qty: 15, ordered_qty: 0, received_qty: 0, uom: 'Litre' }]),
    MR('MREQ-60653', { status: 'Partially Ordered', per_ordered: 50, transaction_date: '2026-10-03' }, [
      { item_name: 'Armature for Bosch Drill gsb 600', qty: 1, ordered_qty: 1, received_qty: 1, uom: 'Nos' },
      { item_name: 'GWS 600 Carbon Brush', qty: 1, ordered_qty: 0, received_qty: 0, uom: 'Nos' }]),
    MR('MREQ-61698', { docstatus: 2, status: 'Cancelled' }, [{ item_name: 'pinewood', qty: 800, ordered_qty: 0, received_qty: 0, uom: 'Nos' }]),
    MR('MREQ-61698-1', { status: 'Ordered', per_ordered: 100 }, [{ item_name: 'pinewood', qty: 800, ordered_qty: 800, received_qty: 0, uom: 'Nos' }]),
    MR('MREQ-62000', { transaction_date: ago2(20) }, [{ item_name: 'Dock lift hydraulic 2 ton', qty: 1, ordered_qty: 0, received_qty: 0, uom: 'Nos' }]));
  const PO = (name, extra, lines) => lines.map(l => Object.assign({ name, supplier: 'JMD Enterprises-S002571', transaction_date: '2026-11-30', schedule_date: '2026-12-10',
    status: 'Draft', docstatus: 0, workflow_state: 'Sent For Approval', per_received: 0, grand_total: 5546 }, extra, l));
  ERP['Purchase Order'] = [].concat(
    PO('PO-HR1045', {}, [{ material_request: 'MREQ-64605', item_name: 'Super Refractory Castable high temp', qty: 50 }]),
    PO('PO-HR1056', { supplier: 'Choudhary and Company-S002256', transaction_date: '2026-12-01', schedule_date: '2026-12-05', grand_total: 38114 },
      [{ material_request: 'MREQ-64157', item_name: 'Randa machine double pully motor 7.5KW', qty: 1 }]),
    PO('PO-HR0498', { supplier: 'Gupta Trading Company-S002207', transaction_date: '2026-10-05', schedule_date: '2026-10-09', status: 'Completed', docstatus: 1,
      workflow_state: 'Approved', per_received: 100, grand_total: 1204.78 }, [{ material_request: 'MREQ-60653', item_name: 'Armature for Bosch Drill gsb 600', qty: 1 }]),
    PO('PO-HR0900', { supplier: 'Jyoti Timber-Gandhidham-S000169', status: 'To Receive and Bill', docstatus: 1, workflow_state: 'Approved', grand_total: 90000,
      schedule_date: '2026-11-28' }, [{ material_request: 'MREQ-61698-1', item_name: 'pinewood', qty: 800 }]),
    PO('PO-HR0700', { docstatus: 2, status: 'Cancelled', workflow_state: 'Cancelled' }, [{ material_request: 'MREQ-63862', item_name: 'Digital Printer Ink_black', qty: 24 }]));
  ERP['Supplier Quotation'] = [
    { name: 'SQ-0091', supplier: 'Radhika Inks-S002300', transaction_date: '2026-11-25', status: 'Submitted', docstatus: 1, grand_total: 41000, material_request: 'MREQ-63862' },
    { name: 'SQ-0095', supplier: 'Gandhi Automations Pvt. Ltd.-S000463', transaction_date: ago2(3), status: 'Submitted', docstatus: 1, grand_total: 245000 }];
  ERP.Supplier = [{ name: 'Gandhi Automations Pvt. Ltd.-S000463', supplier_name: 'Gandhi Automations Pvt. Ltd.-S000463', disabled: 0 },
    { name: 'Gandhi Glass Indistries-S001890', supplier_name: 'Gandhi Glass Indistries-S001890', disabled: 0 }];

  let mg = await rpc('getMgmtTasks');
  assert.deepEqual([mg.groups, mg.sources[0].tasks.length], [[], 0], 'before the group is seen');
  assert.deepEqual(mg.sources[1].tasks.map(t => [t.title.slice(0, 20), t.ids.filter(i => !/^task:/.test(i)).length]),
    [['Debit note to Shakti', 2], ['Shivani Steels: 3 de', 2], ['Shanker: 5 debit not', 1]],
    "the task system's tasks from any chat are there already, one card per task (two reminders of one task: one card)");
  env.DB.raw.prepare("INSERT INTO chats (jid, name, kind) VALUES ('GMGMT@g.us', 'Neeraj Sharma X Mgmt', 'group')").run();
  env.DB.raw.prepare("INSERT INTO contacts (jid, name, pn) VALUES ('4242@lid', 'Hermes Tasks', '918383076593')").run();
  await post(m('GMGMT@g.us', { key: { participant: '9191@lid', cleanedParticipantPn: '918447731710' }, msg: { messageTimestamp: sec - 600, messageBody: HITESH, message: { conversation: HITESH } } }));
  const hId = 'M' + n;
  const REM2 = "Neeraj, 'PO-HR0900 pinewood delivery' was due on 28 Nov. When will you close it? https://tools.xpertpack.in/tasks/t/Zx81";
  await post(m('GMGMT@g.us', { key: { participant: '4242@lid' }, msg: { messageTimestamp: sec - 500, messageBody: REM2, message: { conversation: REM2 } } }));
  const remId = 'M' + n;
  await post(m('GMGMT@g.us', { key: { participant: '5151@lid', cleanedParticipantPn: '919812300000' }, msg: { messageTimestamp: sec - 400, messageBody: 'MREQ-64605 noted', message: { conversation: 'MREQ-64605 noted' } } }));
  await post(m('918383076593@s.whatsapp.net', { msg: { messageTimestamp: sec - 300, messageBody: 'MREQ 61698 ka status batao', message: { conversation: 'MREQ 61698 ka status batao' } } }));
  const dmId = 'M' + n;
  await post(m('GMGMT@g.us', { key: { participant: '4242@lid' }, msg: { messageTimestamp: sec - 200, messageBody: 'Good morning', message: { conversation: 'Good morning' } } }));
  await post(m('GMGMT@g.us', { key: { participant: '4242@lid' }, msg: { messageTimestamp: sec - 190, messageBody: '📌 *Task #88* for Neeraj — from Anant Replace the rip saw blades', message: { conversation: '📌 *Task #88* for Neeraj — from Anant Replace the rip saw blades' } } }));
  await post(m('GMGMT@g.us', { key: { participant: '4242@lid' }, msg: { messageTimestamp: sec - 180, messageBody: '✅ #88 Replace the rip saw cutter blades: closed by Anant.', message: { conversation: '✅ #88 Replace the rip saw cutter blades: closed by Anant.' } } }));
  mg = await rpc('getMgmtTasks');
  assert.deepEqual(mg.groups, ['Neeraj Sharma X Mgmt']);
  const hit = mg.sources.find(x => x.key === 'hitesh'), tsk = mg.sources.find(x => x.key === 'tasks');
  assert.deepEqual([hit.phone, hit.tasks.map(t => t.id)], ['8447731710', [hId]], "only 8447731710's message on Hitesh Sir's tab — not other members'");
  const tskMine = tsk.tasks.filter(t => t.chat === 'GMGMT@g.us' || t.chat === '918383076593@s.whatsapp.net');
  assert.equal(tskMine.length, 4, 'task number: by its LID in the group, and in its direct chat — #88 and its notice are one card');
  assert.deepEqual(tskMine.filter(t => t.done).map(t => [t.num, t.auto]), [['88', 'Closed in the task system: closed by Anant.']], 'the task its notice closed is done');
  assert.ok(tsk.tasks.some(t => t.reco && t.title.indexOf('Shivani Steels') === 0), "the task system's direct-chat tasks are on the same tab, with their documents");
  assert.deepEqual([hit.tasks[0].chatName, hit.tasks[0].checked, hit.tasks[0].result], ['Neeraj Sharma X Mgmt', 0, null]);

  erpCalls.length = 0;
  const hres = await rpc('checkMgmtTask', hId);
  assert.ok(erpCalls.length <= 16, 'a bounded number of ERP calls per task: ' + erpCalls.length);
  assert.deepEqual(hres.items.map(i => i.v), ['wait', 'wait', 'todo', 'todo', 'todo']);
  assert.equal(hres.items[0].reply, 'MREQ-64605 (Super Refractory Castable high temp, 50 KGS): PO-HR1045 dated 30-11-2026 (JMD Enterprises, ₹5,546), delivery by 10-12-2026 — awaiting approval.');
  assert.equal(hres.items[0].refs[0].note, 'PO awaiting approval');
  assert.equal(hres.items[1].reply, 'MREQ-64157 (Randa machine double pully motor 7.5KW, 1 Nos): PO-HR1056 dated 01-12-2026 (Choudhary and Company, ₹38,114), delivery by 05-12-2026 — awaiting approval.');
  assert.equal(hres.items[2].reply, 'MREQ-63862 (2 items): no PO yet (requested on 21-11-2026); quotation from Radhika Inks received on 25-11-2026. PO by [date].',
    'a cancelled PO does not count');
  assert.equal(hres.items[3].reply, 'MREQ-60653 (2 items): 1 of 2 items ordered on PO-HR0498 dated 05-10-2026 (Gupta Trading Company), received; not ordered yet: GWS 600 Carbon Brush. PO by [date].');
  assert.deepEqual(hres.items[3].refs[0].mr.items.map(i => i.state), ['received', 'none']);
  assert.equal(hres.items[4].reply, 'Dock lift – Gandhi Automation: no PO from Gandhi Automations Pvt. Ltd. in ERP yet; quotation SQ-0095 of ' + ddmmyyyy(ago2(3)) + ' (₹2,45,000). PO by [date].');
  assert.deepEqual(hres.items[4].search.suppliers.map(x => [x.hint, x.matches.map(y => y.code)]), [['Gandhi Automation', ['S000463']]], '"Gomesh" is not a supplier');
  assert.deepEqual(hres.items[4].search.requests.map(x => x.name), ['MREQ-62000'], 'requests with a dock lift item');
  assert.equal(hres.pos['PO-HR1045'].approval, 'Sent For Approval');
  mg = await rpc('getMgmtTasks');
  assert.ok(mg.sources[0].tasks[0].checked && mg.sources[0].tasks[0].result.items.length === 5, 'the answer is kept');

  // The follow-up sheet's remarks show on the POs, and its expected date goes into the reply.
  env.DB.raw.prepare("INSERT INTO followup_notes (po, mr, supplier, approval, expected, notes, updated) VALUES ('PO-HR0900', 'MREQ-61698-1', 'Jyoti Timber', 'Approved', '05-12-2026', '01-12-2026 11:33 · planning1: dispatch on 03-12-26', 1)").run();
  const rem = await rpc('checkMgmtTask', remId);
  assert.deepEqual([rem.items.length, rem.items[0].v, rem.items[0].reply],
    [1, 'open', 'PO-HR0900 dated 30-11-2026 (Jyoti Timber-Gandhidham, ₹90,000): approved, expected by 05-12-2026.']);
  assert.equal(rem.pos['PO-HR0900'].followup.notes, '01-12-2026 11:33 · planning1: dispatch on 03-12-26');
  const dm = await rpc('checkMgmtTask', dmId);
  assert.equal(dm.items[0].refs[0].mr.name, 'MREQ-61698-1', 'a cancelled request: its amendment is the one that counts');
  assert.equal(dm.items[0].reply, 'MREQ-61698-1 (pinewood, 800 Nos): ordered on PO-HR0900 dated 30-11-2026 (Jyoti Timber-Gandhidham), expected by 05-12-2026.');
  assert.equal(dm.items[0].v, 'open');
  const gm = tsk.tasks.find(t => t.text === 'Good morning');
  assert.deepEqual((await rpc('checkMgmtTask', gm.id)).items, [], 'nothing to look up');
  ERP['Material Request'].push(...MR('MREQ-99999', { docstatus: 0, status: 'Draft' }, [{ item_name: 'x', qty: 1, ordered_qty: 0, received_qty: 0, uom: 'Nos' }]));
  const odd = await checkMgmtTask(env, 'MREQ-99999 and MREQ-12345 please');
  assert.deepEqual(odd.items[0].refs.map(r => [r.no, r.v, r.note]), [['MREQ-99999', 'todo', 'Still a draft in ERP'], ['MREQ-12345', 'missing', 'Not found in ERP']]);
  assert.equal(odd.items[0].v, 'missing', 'the worst one colours the line');

  // ✓ Done, reopened; the cron checks new tasks by itself.
  await rpc('markMgmtTasks', [hId], true);
  mg = await rpc('getMgmtTasks');
  assert.ok(mg.sources[0].tasks[0].done && mg.sources[0].tasks[0].doneAt);
  await rpc('markMgmtTasks', [hId], false);
  assert.equal((await rpc('getMgmtTasks')).sources[0].tasks[0].done, false);
  const shakti = (await rpc('getMgmtTasks')).sources[1].tasks.find(t => t.title === 'Debit note to Shakti Gum');
  await rpc('markMgmtTasks', shakti.ids, true);
  assert.equal(env.DB.raw.prepare("SELECT COUNT(*) AS n FROM flags WHERE done_at IS NULL AND msg_id IN ('R1', 'R2')").get().n, 0,
    'a card marked done is done on the other lists too (all its messages)');
  assert.equal((await rpc('getMgmtTasks')).sources[1].tasks.find(t => t.title === 'Debit note to Shakti Gum').done, true);
  env.DB.raw.prepare('DELETE FROM mgmt_tasks').run();
  const wantChecked = (await rpc('getMgmtTasks')).sources.flatMap(x => x.tasks).filter(t => !t.done).length;
  let runs = 0, checkedN = 0, nn;
  while ((nn = await checkNewMgmtTasks(env))) { assert.ok(nn <= 2, 'at most two new tasks per cron run'); checkedN += nn; runs++; assert.ok(runs < 20); }
  assert.equal(checkedN, wantChecked, 'every open card checked once — notices and closed tasks are not asked about');
  erpDown = 500;
  await assert.rejects(rpc('checkMgmtTask', hId), /ERP did not answer/);
  erpDown = 0;
  assert.ok((await rpc('getMgmtTasks')).sources[0].tasks[0].result.items.length === 5, 'a failed re-check keeps the last answer');

  globalThis.fetch = baseFetch;
  delete env.ERP_API_TOKEN;
  assert.match((await rpc('getPaymentAdvices', 30)).error, /ERP_API_TOKEN/, 'without the key the tab says how to connect ERP');
  await assert.rejects(rpc('checkMgmtTask', hId), /ERP is not connected yet/);
  assert.equal((await rpc('getMgmtTasks')).erp.connected, false);
}

// speed: 30k messages over 260 chats, then one inbox load
const ins = env.DB.raw.prepare('INSERT INTO messages (id, received_at, t, event, chat, is_group, from_me, sender, sender_name, type, text, tag) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
env.DB.raw.exec('BEGIN');
for (let i = 0; i < 30000; i++) ins.run('P' + i, now, now - (i % 2880) * 60000, 'x', 'B' + (i % 260) + '@g.us', 1, i % 50 === 0 ? 1 : 0, 's', 'Someone', 'text', 'load test message number ' + i, i % 97 === 0 ? 1 : 0);
env.DB.raw.exec('COMMIT');
let t0 = performance.now();
d = await rpc('getWaInbox', 2);
const ms = performance.now() - t0;
console.log(`\nload test: ${d.chats.length} chats, inbox ${JSON.stringify(d).length / 1024 | 0} KB in ${ms | 0} ms`);
t0 = performance.now();
const one = await rpc('getWaChat', 'B5@g.us', 2);
console.log(`open one chat: ${one.msgs.length} msgs (+${one.more} older), ${JSON.stringify(one).length / 1024 | 0} KB in ${(performance.now() - t0) | 0} ms`);
console.log('\nALL TESTS PASSED');
