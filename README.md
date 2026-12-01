# XP WhatsApp Inbox

A private dashboard for the office WhatsApp number (XP Purchase) and its 260+ groups.
It is a standalone project — separate from the PO Tracker, with no Google Sheets. It runs on
Cloudflare Workers, with data in a Cloudflare D1 database (free plan).

## Tabs
- **⭐ Priority** — only messages where you are mentioned in a group, where "Neeraj" is named (any common spelling: Neeraj, Niraj, Neraj, नीरज), or where a payment is raised. Items stay until marked **✓ Done**; reading or replying on WhatsApp does not clear them.
- **📋 Task List** — daily reminders from the task system (tools.xpertpack.in), one card per task however many reminders arrive.
- **🧾 Reconciliation** — the task system's "one task for you" reconciliation tasks as one table: Sr No., supplier, each document number (debit notes and so on) with its date, amount, the supplier's bill number and the issue. **⬇ PDF** downloads the document from ERP (ERPNext, `xpertpack.frappe.cloud`) in its default print format; the Worker searches Purchase Invoices, Purchase Receipts and Journal Entries, also when a number is written without its dashes. **📤 Send to group** sends that PDF to the supplier's WhatsApp group from the office number (through WaSender), with a message you can edit: the group is found from the supplier name on the ERP document (or the task), shown for you to confirm or change, and remembered per supplier. Each document is sent **once only**: afterwards its row shows **✓ Sent** (with the time and group) instead of the button, the task header counts how many of its documents have gone, and the Worker refuses a second send even from another device. Cancelled and draft documents are never sent. **⬇ Excel** downloads the rows shown. Marking a task ✓ Done here also marks it done on the Task List.
- **💸 Payment Advices** — payments to suppliers and debit notes, straight from ERP: the same documents accounts@ mails as "Payment Advise-Xpertpack" (Payment Entries paid to a supplier) and "Debit Note-Rate Difference/Rejection/ Short Received." (Purchase Invoice returns), also the ones that were never mailed. One row per document: S.No., type, supplier name (ERP's, with its code), date, amount, the document with **⬇ PDF** and a link to ERP, when ERP mailed it (from ERP's mail log), the supplier's WhatsApp group, and **📤 Send to group** — the same once-only send as Reconciliation, with a payment-advice or debit-note message you can edit. To send several at once, tick their boxes (or the header box for every row shown) and press **📤 Send selected**: one window lists each document and its group, then they go one every 15 seconds (so WhatsApp does not see it as spam) while the page stays open, with progress and **■ Stop**; only rows whose group is already known (the supplier list, or chosen there before) and not yet sent can be ticked. Suppliers that are not in the supplier JID list are marked **⚠️ No JID** (with a filter chip): their documents are sent one at a time, the window suggesting a group matched from the name; **⬇ No-JID list** downloads those suppliers in the same columns as the JID list, with the suggested group and JID, to be completed and loaded (`action=suppliergroups`). Payments to employees are left out and never sent. The group is the one chosen for that supplier before, else the one in the purchase team's supplier list (`migrations/0014_supplier_groups.sql`, from `data/whatsapp-groups`, keyed by ERP supplier code), else matched from the name. Period: last 7, 30, 60 or 90 days; the list is kept for 10 minutes (**↻ Refresh** asks ERP again). **⬇ Excel** downloads the rows shown.
- **🗂️ Mgmt Tasks** — a page with two sub-tabs, one per task number in the **Neeraj Sharma X Mgmt** group: **84477 31710** (Hitesh Sir's special tasks) and **83830 76593** (task management). Every message either number sends there (or in a direct chat) is a task card. Each MREQ and PO number in it is checked in ERP automatically — the material request and its items (ordered, awaiting approval on a draft PO, or not ordered yet), its purchase orders (supplier, date, amount, approval state, delivery date, % received), quotations, and the follow-up sheet's remarks on those POs ("Purchase order - Whatsapp Update": Pending Order - Maintenance and Followup Status, loaded with `action=followups`). On a line with no number, the supplier it names ("Gandhi Automation") and the item it asks for ("dock lift") are searched instead: the supplier's POs and quotations of the last 6 months, and recent requests for that item. A cancelled request counts through its amendment (MREQ-61698 → MREQ-61698-1). From that a reply is drafted in English ("MREQ-64605 (…): PO-HR1045 dated 30-11-2026 (JMD Enterprises, ₹5,546), delivery by 10-12-2026 — awaiting approval."), with **[date]** where something is still to be decided; edit it, then **📋 Copy reply** or **↩ Reply in group** (quoting the task, after a confirmation window). New tasks are checked by the 10-minute cron, open ones again when the page is opened after 30 minutes; **↻ Re-check ERP** asks again now. **✓ Done** closes a task; done tasks stay under Done for 7 days, and their messages are kept beyond the 30-day clean-up.
- **👑 Owners** — every message from Anant Sir, Hitesh Sir and Raj Kumar Sir (numbers in `OWNERS` in `src/app.js`).
- **✅ Work List** — commitments and follow-ups with due date and owner; can be sent to a team's WhatsApp group.
- **🌆 Daily Review**, **💬 All Chats**, **📊 Report**, **⚙️ Setup**.
- The screen is split 70 : 30 — click a card to see the full message, the conversation around it and every action on the right.
- **↩ Reply** — write a reply on the dashboard; WhatsApp Web sends it as a quoted reply from the office number (WaSender is the unquoted fallback when that tab is closed).
- GPS / vehicle position updates are never shown.

## Record and backup
- **Deleted on WhatsApp → deleted here.** A message deleted for everyone, a message you delete for yourself, or a whole chat you delete disappears from every tab, the report and the export. WhatsApp Web reports deletions live and re-checks every 30 minutes and on each reload (chats active in the last 7 days, and chats with listed items further back). Work List items you created yourself stay. A removed message is kept in a hidden trash for 30 days only, in case of a mistake.
- Every message that has ever been on a list, every Work List item and every reply is kept permanently; only ordinary chat messages are cleared after 30 days.
- **📊 Report** shows, per month, what came in and what was handled, response times and what is open now. Both lists download as Excel (CSV). On the **Priority** tab, **⬇ Payment list (Excel)** downloads every group (or contact name with mobile number, for direct chats) that still has a pending payment item; once you mark its items ✓ Done it drops off the list.
- The **Backup** workflow exports the full database every night (kept 90 days under Actions → Backup → Artifacts). Cloudflare D1 additionally keeps 30 days of point-in-time history.

## Lock and fingerprint sign-in
- The dashboard locks itself when the screen is locked (**Windows+L**) and after a chosen idle time (5–60 minutes, default 15), or with the **🔒 Lock** button. Locking ends the session on the server, so reloading the page only shows the sign-in screen.
- Windows+L detection uses Chrome's screen-lock detection, which needs a one-time **Allow** (banner at the top, or ⚙️ Setup → Security). Without it, only the idle timer applies.
- **Fingerprint sign-in:** ⚙️ Setup → Security → enter the dashboard password → **Add fingerprint**. The sign-in page then offers **"Sign in with fingerprint"** (Windows Hello). The password always remains available as a fallback.
- Windows Hello also accepts the laptop's Windows Hello PIN in place of the fingerprint; keep that PIN private.

## 🤖 Claude tab
Write work requests for Claude on the dashboard and choose which Claude conversation they are for (the list is refreshed hourly). Every hour Claude reads new requests (through the **Claude requests** workflow), asks for confirmation in the Claude conversation, and starts only after it is confirmed there (requests for another conversation are forwarded to it); progress and the result appear on the request's card. The **💬 Claude** button opens the conversation directly.

## Setup (once)
1. **Cloudflare account (free):** https://dash.cloudflare.com/sign-up — open **Workers & Pages** once so the `*.workers.dev` address is created.
2. **API token:** My Profile → API Tokens → Create Token → template **"Edit Cloudflare Workers"**, add **Account → D1 → Edit**. Note the **Account ID** shown on Workers & Pages.
3. **GitHub secrets** (Settings → Secrets and variables → Actions): `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `WASENDER_API_KEY`, `DASHBOARD_PASSWORD`.
   Optional: `ERP_API_TOKEN` — the ERPNext API key and secret written as `key:secret` (ERPNext → User → API Access → Generate Keys; the PO Tracker uses the same kind of key, and its name for it, `ERP15_API_TOKEN`, is accepted too). It must be saved in this repository — a secret saved in the PO Tracker's repository is not visible here. Without it the 🧾 Reconciliation tab still lists the tasks, but cannot download PDFs, and the 💸 Payment Advices tab stays empty.
4. **Deploy:** Actions → Deploy → Run workflow. The summary shows the dashboard URL. Every push to `main` deploys automatically.
5. **Messages from WhatsApp Web:** dashboard → ⚙️ Setup → install Tampermonkey, enable "Allow User Scripts", install the script, reload WhatsApp Web. A green "XP Inbox: live ✓" label confirms it is running.

## Code
| File | Purpose |
|---|---|
| `src/app.js` | Webhook, database, login, Priority / Task List / Owners rules, Work List, replies, report, export, scheduled jobs |
| `src/inbox.html` | The dashboard |
| `src/wa-sync.user.js` | Tampermonkey loader: forwards WhatsApp Web messages, and is the bridge for replies |
| `src/wa-core.js` | Runs inside WhatsApp Web (served by the Worker, so updates need no reinstall) |
| `migrations/` | Database tables |
| `test/run.mjs` | End-to-end tests (`node test/run.mjs`) with real SQL and a fake WaSender |
| `test/serve.mjs` | Local demo server with sample data (password `demo`) |
