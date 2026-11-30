# WhatsApp group lists

- **Master - All WhatsApp Groups with JID (2026-11-28).xlsx** — every WhatsApp group the office number is in (289),
  with category (Supplier / Other), the supplier's full ERP name and code, the group name and the group JID.
  Built from the dashboard's group list and ERP's supplier list.
- **Final - Supplier WhatsApp Groups with JID (2026-11-30).xlsx** — the purchase team's final list of 157 supplier
  groups, checked and trimmed from the master list.

The group JID never changes when a group is renamed, so it is the reliable way to address a group.
- **Supplier JID List (2026-11-30).xlsx** — the purchase team's supplier → WhatsApp group list (127 suppliers, ERP supplier
  code → group JID). This is the list the dashboard uses: 📤 Send to group offers the listed group first, and only suppliers with a
  listed group (or one chosen before) can be ticked for 📤 Send selected. It is loaded into the dashboard's `supplier_groups` table
  with the "Claude requests" workflow (`action=suppliergroups`, `name=replace`); later lists replace it the same way.
