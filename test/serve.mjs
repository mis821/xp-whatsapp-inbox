// Local server: the real Worker over node:sqlite, seeded with sample (made-up) messages. For UI tests.
import http from 'node:http';
import fs from 'node:fs';
import { makeD1 } from './d1.mjs';
import { makeWorker } from '../src/app.js';
const ROOT = new URL('..', import.meta.url).pathname;
const ME_LID = '123450000000001', ME_PN = '919999900000';
const groups = [['G1@g.us', 'XPP | Jyoti Timbers | Orders & Bills'], ['G2@g.us', 'Internal Payment Request'], ['G3@g.us', 'XP Store Ops'],
  ['G4@g.us', 'XPP | Maruti Paper'], ['G6@g.us', 'XPP | Shivani Steel'], ['G7@g.us', 'Daily holding vehicles update'],
  ['G8@g.us', 'XPP | Bhagwati Kripa paper (Reel)'], ['G9@g.us', 'Vendor payment'], ['120363360991267943@g.us', 'XPP | Shivani Steel '], ['120363315899792261@g.us', 'XPP | Maruti Paper'],
  ['120363316794743142@g.us', 'XPP | Bhagwati Kripa paper (Reel) ']];
// A made-up ERPNext for the 🧾 Reconciliation and 💸 Payment Advices tabs: a few documents, and a one-page PDF.
const ago = n => new Date(Date.now() - n * 86400000 + 19800000).toISOString().slice(0, 10);
const dn = name => ({ name, supplier: (name.startsWith('PRET-25') ? 'Maruti Paper Mills Pvt Ltd' : 'Shivani Steels') + '-S000123',
  supplier_name: name.startsWith('PRET-25') ? 'Maruti Paper Mills Pvt Ltd' : 'Shivani Steels', posting_date: '2026-06-18', grand_total: 5499, total_debit: 5499,
  is_return: 1, docstatus: name.includes('HR') ? 2 : 1 });
const pe = (name, party, days, amt, ref, type = 'Supplier') => ({ name, payment_type: 'Pay', party_type: type, party, party_name: party, posting_date: ago(days),
  paid_amount: amt, reference_no: ref, mode_of_payment: ref === 'Cash' ? 'Cash' : 'On-line/NEFT/RTGS/Transfer', docstatus: 1 });
const ERP = {
  'Purchase Invoice': ['PRET-2627-00031', 'PRET-HR-26270013', 'PRET-25-00168', 'PRET-25-00170'].map(dn).concat([
    { name: 'PRET-HR-26270073', supplier: 'Bhagwati kripa paper mills private Limited-S001287', supplier_name: 'Bhagwati kripa paper mills private Limited-S001287',
      posting_date: ago(0), grand_total: -67987.5, is_return: 1, docstatus: 1, bill_no: '26', return_against: 'PINV-HR-26272040' }]),
  'Purchase Receipt': [], 'Journal Entry': [{ name: 'PRET-GJ-26270003', posting_date: '2026-09-23', total_debit: 99768, title: 'Shanker', docstatus: 1 }],
  'Payment Entry': [pe('PE-HR-261309', 'Maruti Paper Limited-S001374', 1, 1960, 'YESMS63280138531'), pe('PE-HR-261310', 'SHIVANI STEELS-S001477', 2, 245000, 'YESMS63280138999'),
    pe('PE-HR-261298', 'Tech Ovn Private Limited-S002654', 4, 18500.5, 'YESMS63280137000'), pe('PE-HR-261280', 'Jyoti Timbers-S009998', 5, 42000, 'YESMS63280136000'), pe('PE-HR-261347', 'Bharat_Petty Cash', 0, 19188, 'Cash', 'Employee')],
  Communication: [{ sent_or_received: 'Sent', reference_doctype: 'Payment Entry', reference_name: 'PE-HR-261309', communication_date: ago(1) + ' 13:05:36.2' },
    { sent_or_received: 'Sent', reference_doctype: 'Payment Entry', reference_name: 'PE-HR-261298', communication_date: ago(3) + ' 11:40:01.0' },
    { sent_or_received: 'Sent', reference_doctype: 'Purchase Invoice', reference_name: 'PRET-HR-26270073', communication_date: ago(0) + ' 18:13:47.7' }] };
// 🗂️ Mgmt Tasks: material requests, POs (one row per item, as ERP returns them with child fields), quotations, suppliers.
const MRr = (name, extra, items) => items.map(it => Object.assign({ name, status: 'Pending', per_ordered: 0, per_received: 0, transaction_date: '2026-11-21',
  schedule_date: '2026-12-12', docstatus: 1, owner: 'gomesh@xpertpack.in', ordered_qty: 0, received_qty: 0 }, extra, it));
ERP['Material Request'] = [].concat(
  MRr('MREQ-64605', { transaction_date: '2026-11-27', schedule_date: '2026-12-10' }, [{ item_name: 'Super Refractory Castable high temp', qty: 50, uom: 'KGS' }]),
  MRr('MREQ-64157', { transaction_date: '2026-11-24', schedule_date: '2026-12-05' }, [{ item_name: 'Randa machine double pully motor 7.5KW', qty: 1, uom: 'Nos' }]),
  MRr('MREQ-63862', {}, [['Digital Printer water base pigment Ink_black', 24, 'Litre'], ['Digital Printer water base pigment Ink_cyne', 8, 'Litre'],
    ['Digital Printer water base pigment Ink_majenta', 15, 'Litre'], ['Digital Printer water base pigment Ink_yellow', 15, 'Litre'],
    ['Digital printer filter and jointer', 10, 'Nos'], ['Digital Printer Sponge Pad', 5, 'Nos'], ['DIgital Printer Cleaning Solution', 15, 'Litre']]
    .map(([item_name, qty, uom]) => ({ item_name, qty, uom }))),
  MRr('MREQ-60653', { status: 'Partially Ordered', per_ordered: 33.3, transaction_date: '2026-10-03', schedule_date: '2026-10-09' }, [
    { item_name: 'Armature for Bosch Drill gsb 600', qty: 1, ordered_qty: 1, received_qty: 1, uom: 'Nos' }, { item_name: 'GWS 600 Field Coil', qty: 1, uom: 'Nos' },
    { item_name: 'GWS 600 Carbon Brush', qty: 1, uom: 'Nos' }, { item_name: 'Armature GWS 600', qty: 1, uom: 'Nos' }, { item_name: 'Grease general purpose EP2', qty: 1, uom: 'KGS' },
    { item_name: 'Field coil for Bosch Drill gsb 600', qty: 1, ordered_qty: 1, received_qty: 1, uom: 'Nos' }]),
  MRr('MREQ-60029', { status: 'Ordered', per_ordered: 100, transaction_date: '2026-09-20' }, [{ item_name: 'Servo drive 2 kW', qty: 1, ordered_qty: 1, uom: 'Nos' }]));
const POr = (name, extra, lines) => lines.map(l => Object.assign({ name, supplier: 'JMD Enterprises-S002571', transaction_date: '2026-11-30', schedule_date: '2026-12-10',
  status: 'Draft', docstatus: 0, workflow_state: 'Sent For Approval', per_received: 0, grand_total: 5546 }, extra, l));
ERP['Purchase Order'] = [].concat(
  POr('PO-HR1045', {}, [{ material_request: 'MREQ-64605', item_name: 'Super Refractory Castable high temp', qty: 50 }]),
  POr('PO-HR1056', { supplier: 'Choudhary and Company-S002256', transaction_date: '2026-12-01', schedule_date: '2026-12-05', grand_total: 38114 },
    [{ material_request: 'MREQ-64157', item_name: 'Randa machine double pully motor 7.5KW', qty: 1 }]),
  POr('PO-HR0498', { supplier: 'Gupta Trading Company-S002207', transaction_date: '2026-10-05', schedule_date: '2026-10-09', status: 'Completed', docstatus: 1,
    workflow_state: 'Approved', per_received: 100, grand_total: 1204.78 }, [{ material_request: 'MREQ-60653', item_name: 'Armature for Bosch Drill gsb 600', qty: 1 },
    { material_request: 'MREQ-60653', item_name: 'Field coil for Bosch Drill gsb 600', qty: 1 }]),
  POr('PO-HR0485', { supplier: 'Tac Automation Private Limited-S001922', transaction_date: '2026-10-03', schedule_date: '2026-09-26', status: 'To Receive and Bill', docstatus: 1,
    workflow_state: 'Approved', grand_total: 61950 }, [{ material_request: 'MREQ-60029', item_name: 'Servo drive 2 kW', qty: 1 }]));
ERP['Supplier Quotation'] = [];
ERP.Supplier = [{ name: 'Gandhi Automations Pvt. Ltd.-S000463', supplier_name: 'Gandhi Automations Pvt. Ltd.-S000463', disabled: 0 }];
const PDF = '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj 3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 144]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF';
function fakeErp(u) {
  if (u.pathname.startsWith('/api/resource/')) {
    const dt = decodeURIComponent(u.pathname.slice(14)), filters = JSON.parse(u.searchParams.get('filters'));
    const ok = x => filters.every(fl => { const [f, op, val] = fl.length === 4 ? fl.slice(1) : fl;
      return op === 'in' ? val.includes(x[f]) : op === '=' ? x[f] === val : op === '!=' ? x[f] !== val : op === '>=' ? String(x[f]) >= String(val)
      : new RegExp('^' + String(val).split('%').map(y => y.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i').test(x[f]); });
    return new Response(JSON.stringify({ data: (ERP[dt] || []).filter(ok) }));
  }
  return new Response(PDF, { headers: { 'content-type': 'application/pdf' } });
}
globalThis.fetch = async (url, opts = {}) => {
  if (String(url).startsWith('https://xpertpack.frappe.cloud')) return fakeErp(new URL(String(url)));
  const path = String(url).replace('https://www.wasenderapi.com/api', '');
  const j = d => new Response(JSON.stringify(d));
  if (path === '/upload') return j({ success: true, publicUrl: 'https://wasenderapi.com/media/demo.pdf' });
  if (path === '/user') return j({ data: { id: ME_PN + ':1@s.whatsapp.net', lid: ME_LID + ':1@lid', name: 'XP Purchase' } });
  if (path === '/status') return j({ status: 'connected' });
  if (path === '/groups') return j({ data: groups.map(g => ({ id: g[0], name: g[1] })) });
  if (path === '/contacts') return j({ data: [{ id: '918888800001@s.whatsapp.net', lid: '701@lid', notify: 'Ramesh (Jyoti)' },
    { id: '918888800002@s.whatsapp.net', lid: '702@lid', notify: 'Sunil Store' }, { id: '918888800003@s.whatsapp.net', lid: '703@lid', notify: 'Accounts - Pooja' },
    { id: '918888800004@s.whatsapp.net', lid: '704@lid', notify: 'Vikas Maruti' }, { id: '918888800005@s.whatsapp.net', lid: '705@lid', notify: 'Anil Shivani Steel' },
    { id: '917777700000@s.whatsapp.net', lid: null, notify: 'Mahesh Bhagwati' }] });
  return j({ success: true, data: {} });
};
const env = { DB: makeD1(ROOT + 'migrations'), WASENDER_API_KEY: 'k', DASHBOARD_PASSWORD: 'demo', ERP_API_TOKEN: 'demo:demo' };
const worker = makeWorker(fs.readFileSync(ROOT + 'src/inbox.html', 'utf8'), fs.readFileSync(ROOT + 'src/wa-sync.user.js', 'utf8'), fs.readFileSync(ROOT + 'src/wa-core.js', 'utf8'));
const call = (path, init) => worker.fetch(new Request('http://localhost:8787' + path, init), env, { waitUntil() {} });
const { syncNames } = await import('../src/app.js');
await syncNames(env, true);
const token = (await call('/health'), env.DB.raw.prepare("SELECT v FROM settings WHERE k='webhook_token'").get());
const r0 = await call('/webhook?token=x', { method: 'POST', body: '{}' });
const tok = env.DB.raw.prepare("SELECT v FROM settings WHERE k='webhook_token'").get().v;
const sec = Math.floor(Date.now() / 1000); let n = 0;
const msg = (chat, who, mins, text, extra = {}) => call('/webhook?token=' + tok, { method: 'POST', body: JSON.stringify({ event: 'messages.upsert', data: { messages: {
  key: Object.assign({ id: 'M' + (++n), fromMe: who === 'me', remoteJid: chat }, chat.endsWith('@g.us') && who !== 'me' ? { participant: who + '@lid' } : {}),
  messageTimestamp: sec - mins * 60, messageBody: text, message: extra.message || { extendedTextMessage: { text, contextInfo: extra.ctx || {} } } } } }) });
await msg('G1@g.us', '701', 400, 'Sir last week ka material bill bhej diya hai, payment kab tak hoga?');
await msg('G1@g.us', '701', 180, '@' + ME_LID + ' sir payment ka update de dijiye please', { ctx: { mentionedJid: [ME_LID + '@lid'] } });
await msg('G3@g.us', '702', 300, 'Shivani Steel ka material aa gaya, 2 coil short hai');
await msg('G3@g.us', 'me', 280, 'ok, short qty ka debit note banao');
await msg('G3@g.us', '702', 95, 'Bhagwati Kripa ki gaadi gate pe khadi hai, unloading ke liye manpower nahi hai');
await msg('G2@g.us', '703', 240, 'Jyoti Timbers ka payment approval chahiye - ₹1,84,500');
await msg('G2@g.us', '703', 60, 'Sir ye approve kar dijiye', { ctx: { participant: ME_PN + '@s.whatsapp.net' } });
await msg('G4@g.us', '704', 150, 'Sir rate revise hoga next month se, 3% increase');
await msg('G4@g.us', '704', 147, '', { message: { documentMessage: { fileName: 'Maruti_rate_list_Nov.pdf' } } });
await msg('G6@g.us', '705', 70, 'Dispatch kal subah ho jayega sir');
await msg('G7@g.us', '702', 30, 'HR55 AB 1234 — 4 ghante se hold');
await msg('G8@g.us', '918888800009', 45, 'Reel ka payment pending hai 45 din se');
await msg('G9@g.us', '703', 20, 'Aaj ki payment list final kar di hai');
await msg('G4@g.us', '704', 35, 'Neeraj sir ko bol dijiye rate list approve karni hai');
await msg('G6@g.us', '705', 25, 'Sir pichle 2 bill ka pymt kara dijiye please');
for (const [mins, id, title, due, whose] of [[300, 'k0tIhWwvjSbeNvSP', 'Debit note to Shakti Gum', '10 Oct', ''], [12, 'k0tIhWwvjSbeNvSP', 'Debit note to Shakti Gum', '10 Oct', ''],
    [290, 'LYTXbnT8Oppmf_LR', 'Generator in chennai', '9 Oct', ''], [280, 'PnKtfLEALPtaYYiA', 'need suppliers names in the...', '5 Oct', "Hitesh's task"]]) {
  await msg('918447731703@s.whatsapp.net', 'x', mins, "Neeraj, '" + title + "' was due on " + due + '. When will you close it?' + (whose ? ' (' + whose + ')' : '') +
    ' If the date has moved, change it here: https://tools.xpertpack.in/tasks/t/' + id);
}
await call('/webhook?token=' + tok, { method: 'POST', body: JSON.stringify({ event: 'xp.rows', data: { rows: [
  { id: 'OW1', t: Date.now() - 40 * 60000, chat: 'G5@g.us', sender: '918447731702@s.whatsapp.net', sender_phone: '918447731702', sender_name: 'Hitesh Sir', text: 'Purchase team kal 10 baje meeting mein aaye' },
  { id: 'OW2', t: Date.now() - 20 * 60000, chat: '918383828836@s.whatsapp.net', sender: '918383828836@s.whatsapp.net', sender_phone: '918383828836', sender_name: 'Raj Kumar Sir', text: 'Neeraj, Chennai plant ka PO status bhejo' }] } }) });
await msg('917777700000@s.whatsapp.net', 'x', 15, 'Sir call kijiye urgent');
await call('/webhook?token=' + tok, { method: 'POST', body: JSON.stringify({ event: 'call', data: { call: { id: 'C9', from: '917777700000@s.whatsapp.net', date: new Date(Date.now() - 14 * 60000).toISOString(), status: 'offer' } } }) });
for (const [mins, id, sup, sum, rows, note] of [
  [50, 'NNAu7IN0nQuXqfa3', 'Shivani Steel', '3 debit notes not in their books (₹24,827), send and get them booked',
    ['PRET262700031  18-Jun-26  ₹5,499  (their bill 864)', 'PRET262700087  06-Aug-26  ₹7,464  (their bill 1575)', 'PRET-HR-26270013  26-Aug-26  ₹10,864  (their bill 1834)'], ''],
  [48, 'CX5IIOdhzdbjIgXb', 'Maruti Paper', '2 debit notes not in their books (₹8,318), and their CN/26-27/018 (₹99,768) missing in their own books',
    ['PRET-25-00168  22-Sep-25  ₹2,067  (their bill TI/25-26/01811)', 'PRET-25-00170  22-Sep-25  ₹6,251  (their bill TI/25-26/01629)'],
    'Their credit note CN/26-27/018 of 31-Jul-26, ₹99,768: we booked it on 23-Sep-26 (PRET-GJ-26270003), it is not in their ledger.']]) {
  await msg('919000000001@s.whatsapp.net', 'x', mins, 'Hi Neeraj, one task for you —\n' + sup + ': ' + sum + '\n\nOur debit notes missing in their ledger:\n' +
    rows.join('\n') + (note ? '\n\n' + note : '') + '\n\nWhen can you finish it? Put a date on the link.\nClose it there when done:\nhttps://tools.xpertpack.in/tasks/t/' + id);
}
// 🗂️ Mgmt Tasks: the management group, Hitesh Sir's task from 8447731710 and two from the task number 8383076593.
env.DB.raw.prepare("INSERT INTO chats (jid, name, kind) VALUES ('GM@g.us', 'Neeraj Sharma X Mgmt', 'group')").run();
env.DB.raw.prepare("INSERT INTO followup_notes (po, mr, supplier, approval, expected, notes, updated) VALUES ('PO-HR0485', 'MREQ-60029', 'Tac Automation', 'Approved', '30-12-2026', " +
  "'01-12-2026 11:33 · planning1: material dispatch by 30-12-26', 1)").run();
await call('/webhook?token=' + tok, { method: 'POST', body: JSON.stringify({ event: 'xp.rows', data: { rows: [
  { id: 'MG1', t: Date.now() - 95 * 60000, chat: 'GM@g.us', chat_name: 'Neeraj Sharma X Mgmt', sender: '918447731710@s.whatsapp.net', sender_phone: '918447731710', sender_name: 'Hermes', text:
    'नीरज जी, ये material requests आज ही आगे बढ़ाएं:\n1. MREQ-64605 – Super refractory castable (high temp) × 50 – बहुत ज़रूरी। आज PO और delivery date बताएं।\n' +
    '2. MREQ-64157 – Randa machine double-pulley motor 7.5 kW – PO कब तक?\n3. MREQ-63862 – Digital printer inks (C/M/B/Y) + cleaning solution – PO कब तक?\n' +
    '4. MREQ-60653 – Bosch grinder GWS 600 / drill GSB 600 armature, field coil, carbon brush + grease – 3 Oct से अधूरा है, इसके PO आप बनाएं।\n' +
    '5. Dock lift – Gandhi Automation: Gomesh जी से बात करके PO raise करवाएं।\nहर एक का PO नंबर और date आज शाम तक भेजें।\n– Hitesh' },
  { id: 'MG2', t: Date.now() - 50 * 60000, chat: 'GM@g.us', chat_name: 'Neeraj Sharma X Mgmt', sender: '918383076593@s.whatsapp.net', sender_phone: '918383076593', sender_name: 'Hermes',
    text: "Neeraj, 'PO-HR0485 servo drive delivery' was due on 28 Nov. When will you close it? https://tools.xpertpack.in/tasks/t/Zx81" },
  { id: 'MG3', t: Date.now() - 30 * 60000, chat: 'GM@g.us', chat_name: 'Neeraj Sharma X Mgmt', sender: '918383076593@s.whatsapp.net', sender_phone: '918383076593', sender_name: 'Hermes',
    text: 'Good morning! Today\'s review meeting is at 11:00.' }] } }) });
// The task system's other copy of a task: "📌 Task #N" in the management group, the same minute as the direct chat's message.
env.DB.raw.prepare("INSERT INTO contacts (jid, name, pn) VALUES ('256509053247555@lid', 'Hermes', '918383076593')").run();
await call('/webhook?token=' + tok, { method: 'POST', body: JSON.stringify({ event: 'xp.rows', data: { rows: [
  { id: 'HD1', t: Date.now() - 70 * 60000, chat: '256509053247555@lid', sender: '256509053247555@lid', sender_phone: '918383076593', sender_name: 'Hermes',
    text: 'Hi Neeraj, one task for you —\nAlpack material: talk to Chaudhary Timber on moisture, tell me today which material you are taking\n\n' +
      'If he can give the moisture, take one full truck even at ₹10–20 more.\n\nPlease finish by 2 Dec. If that doesn\'t work, change the date on the link.\n' +
      'Close it there when done:\nhttps://tools.xpertpack.in/tasks/t/ALPK360xYz' },
  { id: 'HG1', t: Date.now() - 70 * 60000, chat: 'GM@g.us', chat_name: 'Neeraj Sharma X Mgmt', sender: '918383076593@s.whatsapp.net', sender_phone: '918383076593',
    text: '📌 *Task #360* for Neeraj — from Anant\nAlpack material: talk to Chaudhary Timber on moisture, tell me today which material you are taking\nDue: 2 Dec' },
  { id: 'HD2', t: Date.now() - 15 * 60000, chat: '256509053247555@lid', sender: '256509053247555@lid', sender_phone: '918383076593',
    text: "Neeraj, this was due on 2 Dec. When will you close it? (Anant's task)\nIf the date has moved, change it on this link:\nhttps://tools.xpertpack.in/tasks/t/ALPK360xYz" },
  { id: 'HG2', t: Date.now() - 10 * 60000, chat: 'GM@g.us', chat_name: 'Neeraj Sharma X Mgmt', sender: '918383076593@s.whatsapp.net', sender_phone: '918383076593',
    text: '📅 #360 Alpack material: talk to Chaudhary Timber on…: Neeraj will finish by 3 Dec.' },
  { id: 'HG3', t: Date.now() - 49 * 60000, chat: 'GM@g.us', chat_name: 'Neeraj Sharma X Mgmt', sender: '918383076593@s.whatsapp.net', sender_phone: '918383076593',
    text: '📌 *Task #340* for Neeraj — from Anant\nMaruti Paper: 2 debit notes not in their books (₹8,318), and their CN/26-27/018 (₹99,768) missing in their own books\nDue: 5 Dec' },
  { id: 'HD3', t: Date.now() - 200 * 60000, chat: '256509053247555@lid', sender: '256509053247555@lid', sender_phone: '918383076593',
    text: "Hi Neeraj, 3 of your tasks need you today:\n\n1. Get quotes for VIG sheeter machine cutting… (Hitesh's task) — was due 5 Nov, 26 days late\n" +
      "https://tools.xpertpack.in/tasks/t/EVz0jSXZPtbNuN_y\n\n2. Taisheng TSV2-1628 spares: get 2 local quotes… (Hitesh's task) — was due 20 Nov, 11 days late\n" +
      'https://tools.xpertpack.in/tasks/t/sGnWBg5EMsdYh-5f\n\n3. Alpack material: talk to Chaudhary… (Anant\'s task) — was due 2 Dec\nhttps://tools.xpertpack.in/tasks/t/ALPK360xYz' },
  { id: 'HD4', t: Date.now() - 100 * 60000, chat: '256509053247555@lid', sender: '256509053247555@lid', sender_phone: '918383076593',
    text: "Neeraj, what's the status on this? It was due 20 Nov. (Hitesh's task)" },
  { id: 'HG4', t: Date.now() - 300 * 60000, chat: 'GM@g.us', chat_name: 'Neeraj Sharma X Mgmt', sender: '918383076593@s.whatsapp.net', sender_phone: '918383076593',
    text: '✖ #254 Get S R Mould quote: thermoforming…: cancelled by Hitesh.' }] } }) });
await msg(ME_LID + '@lid', 'me', 120, '#kaam Jyoti Timbers: payment kal ho jayega');
await msg(ME_LID + '@lid', 'me', 110, '#kaam Shivani Steel - 2 coil short ka debit note aaj');
http.createServer(async (req, res) => {
  const chunks = []; for await (const c of req) chunks.push(c);
  const r = await call(req.url, { method: req.method, headers: req.headers, body: req.method === 'GET' ? undefined : Buffer.concat(chunks) });
  const h = {}; r.headers.forEach((v, k) => { h[k] = v; });
  res.writeHead(r.status, h); res.end(Buffer.from(await r.arrayBuffer()));
}).listen(8787, () => console.log('listening 8787'));
