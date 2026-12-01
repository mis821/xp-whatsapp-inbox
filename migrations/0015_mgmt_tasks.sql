-- 🗂️ Mgmt Tasks: the tasks the two task numbers post in the management group (one row per message,
-- messages.id), what ERP said about each when it was last checked, and whether it is done.
CREATE TABLE IF NOT EXISTS mgmt_tasks (
  msg_id   TEXT PRIMARY KEY,
  done_at  INTEGER,            -- NULL = still open
  checked  INTEGER,            -- ms, when ERP was last asked about it
  result   TEXT                -- what ERP said (material requests, purchase orders, quotations, draft reply), JSON
);

-- Follow-up remarks per purchase order, copied from the purchase team's follow-up sheet
-- ("Purchase order - Whatsapp Update": Pending Order - Maintenance, Followup Status) by the Claude routine.
CREATE TABLE IF NOT EXISTS followup_notes (
  po        TEXT PRIMARY KEY,
  mr        TEXT,
  supplier  TEXT,
  approval  TEXT,              -- as the sheet shows it: Approved, Sent For Approval, Draft …
  expected  TEXT,              -- the date the material is now expected (dd-mm-yyyy), if the sheet has one
  notes     TEXT,              -- the latest follow-up comments, newest first
  updated   INTEGER            -- ms, when this row was loaded
);
