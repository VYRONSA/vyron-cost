/*
 * Supplier payment terms — production data correction tooling. READ-ONLY.
 *
 * This script never writes to the database: its fetch refuses every method
 * other than GET/HEAD. The correction itself is the generated SQL, run once by
 * the owner in the Supabase SQL Editor after approval.
 *
 *   node scripts/supplier-terms-correction.mjs snapshot     capture every supplier row (before.json)
 *   node scripts/supplier-terms-correction.mjs generate     write correction.sql + rollback.sql from before.json
 *   node scripts/supplier-terms-correction.mjs verify-pre   live data still matches the snapshot (safe to run the SQL)
 *   node scripts/supplier-terms-correction.mjs verify-post  Terms cleared, every other column and every PO unchanged
 *
 * Credentials come from .env.local; the run aborts unless it points at the
 * live project (pnbstrqsrfoubdgcgimi).
 *
 * The snapshot and generated SQL hold client supplier ids and Terms values, so
 * they are written OUTSIDE the repository (default ../volora-private/supplier-terms-clear,
 * override with SUPPLIER_TERMS_DIR) and must never be committed.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

const LIVE_PROJECT = "pnbstrqsrfoubdgcgimi";
const DIR = process.env.SUPPLIER_TERMS_DIR || "../volora-private/supplier-terms-clear";
const BEFORE = `${DIR}/before.json`;

const env = Object.fromEntries(
  readFileSync(".env.local", "utf8")
    .split(/\r?\n/)
    .map((line) => line.match(/^([A-Z0-9_]+)=(.*)$/))
    .filter(Boolean)
    .map((m) => [m[1], m[2].replace(/^"|"$/g, "")])
);
const BASE = String(env.NEXT_PUBLIC_SUPABASE_URL || "").replace(/\/rest\/v1\/?$/i, "").replace(/\/$/, "");
if (!BASE.includes(LIVE_PROJECT)) throw new Error(`Refusing to run: .env.local does not point at ${LIVE_PROJECT}.`);
const KEY = env.SUPABASE_SERVICE_ROLE_KEY;
if (!KEY) throw new Error("SUPABASE_SERVICE_ROLE_KEY missing from .env.local.");

async function get(path, headers = {}) {
  const method = "GET";
  if (method !== "GET") throw new Error("read-only");
  const res = await fetch(`${BASE}/rest/v1/${path}`, { method, headers: { apikey: KEY, Authorization: `Bearer ${KEY}`, ...headers } });
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status} ${path}: ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}
async function all(table, query) {
  const out = [];
  for (let offset = 0; ; offset += 1000) {
    const page = await get(`${table}?${query}`, { Range: `${offset}-${offset + 999}` });
    out.push(...page);
    if (page.length < 1000) return out;
  }
}

/** Stable fingerprint of a row with the named columns left out. */
function fingerprint(row, omit = []) {
  const keys = Object.keys(row).filter((k) => !omit.includes(k)).sort();
  return createHash("sha256").update(JSON.stringify(keys.map((k) => [k, row[k]]))).digest("hex");
}

async function liveState() {
  const companies = Object.fromEntries((await all("vyron_cost_companies", "select=id,name&order=id")).map((c) => [c.id, c.name]));
  const suppliers = await all("vyron_cost_suppliers", "select=*&order=id");
  const purchaseOrders = await all("vyron_cost_purchase_orders", "select=*&order=id");
  const poLines = await all("vyron_cost_purchase_order_lines", "select=*&order=id");
  return { companies, suppliers, purchaseOrders, poLines };
}

const q = (v) => (v === null || v === undefined ? "null" : `'${String(v).replace(/'/g, "''")}'`);

const mode = process.argv[2];
let failures = 0;
const check = (label, ok, detail = "") => {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  — ${detail}` : ""}`);
};

if (mode === "snapshot") {
  const { companies, suppliers, purchaseOrders, poLines } = await liveState();
  if (!existsSync(DIR)) mkdirSync(DIR, { recursive: true });
  const snapshot = {
    project: LIVE_PROJECT,
    capturedAt: new Date().toISOString(),
    note: "Read-only capture taken before the supplier Terms correction. payment_terms values are the data being cleared; fingerprints prove every other column is unchanged afterwards.",
    supplierCount: suppliers.length,
    suppliersWithTerms: suppliers.filter((s) => s.payment_terms !== null).length,
    suppliers: suppliers.map((s) => ({
      id: s.id,
      company_id: s.company_id,
      company: companies[s.company_id] || null,
      supplier_name: s.supplier_name,
      payment_terms: s.payment_terms,
      otherColumnsSha256: fingerprint(s, ["payment_terms"]),
    })),
    purchaseOrderCount: purchaseOrders.length,
    purchaseOrdersSha256: fingerprint({ rows: purchaseOrders.map((r) => fingerprint(r)) }),
    purchaseOrderLineCount: poLines.length,
    purchaseOrderLinesSha256: fingerprint({ rows: poLines.map((r) => fingerprint(r)) }),
  };
  writeFileSync(BEFORE, `${JSON.stringify(snapshot, null, 2)}\n`);
  console.log(`Snapshot written: ${BEFORE} — ${snapshot.supplierCount} suppliers, ${snapshot.suppliersWithTerms} with Terms, ${snapshot.purchaseOrderCount} POs, ${snapshot.purchaseOrderLineCount} PO lines.`);
} else if (mode === "generate") {
  const snap = JSON.parse(readFileSync(BEFORE, "utf8"));
  const rows = snap.suppliers.filter((s) => s.payment_terms !== null);
  const values = rows.map((s) => `  (${q(s.id)}::uuid, ${q(s.company_id)}::uuid, ${q(s.payment_terms)})`).join(",\n");
  const byCompany = {};
  for (const s of rows) byCompany[s.company || s.company_id] = (byCompany[s.company || s.company_id] || 0) + 1;
  const header = (title) => `-- ${title}
-- Project: ${snap.project} (live VOLORA COST production database)
-- Source snapshot: ${BEFORE} (captured ${snap.capturedAt}, read-only)
-- Rows: ${rows.length} supplier rows — ${Object.entries(byCompany).map(([k, v]) => `${k}: ${v}`).join("; ")}
-- Scope: vyron_cost_suppliers.payment_terms ONLY. No other column, no other table, no row is deleted.
-- Purchase orders hold no Terms column, so no purchase order row is touched.
`;
  const correction = `${header("Supplier Terms correction — clears payment_terms on every supplier that carries a value.")}--
-- The whole script is one transaction. It aborts, changing nothing, if:
--   * any snapshot row has since been deleted, moved company or had its Terms edited;
--   * any supplier outside the snapshot carries Terms;
--   * any supplier still carries Terms after the update.
-- No trigger exists on vyron_cost_suppliers, so updated_at and every other column stay as they are.

begin;

create temporary table supplier_terms_expected (
  id uuid primary key,
  company_id uuid not null,
  old_terms text not null
) on commit drop;

insert into supplier_terms_expected (id, company_id, old_terms) values
${values};

do $$
declare
  changed integer;
  unexpected integer;
begin
  select count(*) into changed
  from supplier_terms_expected e
  left join public.vyron_cost_suppliers s
    on s.id = e.id and s.company_id = e.company_id and s.payment_terms = e.old_terms
  where s.id is null;
  if changed > 0 then
    raise exception 'Aborted: % snapshot supplier rows no longer match. Re-run the snapshot.', changed;
  end if;

  select count(*) into unexpected
  from public.vyron_cost_suppliers s
  where s.payment_terms is not null
    and not exists (select 1 from supplier_terms_expected e where e.id = s.id);
  if unexpected > 0 then
    raise exception 'Aborted: % suppliers carry Terms but are not in the snapshot. Re-run the snapshot.', unexpected;
  end if;
end $$;

update public.vyron_cost_suppliers s
set payment_terms = null
from supplier_terms_expected e
where s.id = e.id
  and s.company_id = e.company_id
  and s.payment_terms = e.old_terms;

do $$
begin
  if exists (select 1 from public.vyron_cost_suppliers where payment_terms is not null) then
    raise exception 'Aborted: suppliers still carry Terms after the update.';
  end if;
end $$;

select count(*) as suppliers_with_terms_after from public.vyron_cost_suppliers where payment_terms is not null;

commit;
`;
  const rollback = `${header("ROLLBACK for the supplier Terms correction — restores each supplier's previous Terms value.")}--
-- Restores only rows whose Terms are still empty, so a value entered since is never overwritten.

begin;

create temporary table supplier_terms_restore (
  id uuid primary key,
  company_id uuid not null,
  old_terms text not null
) on commit drop;

insert into supplier_terms_restore (id, company_id, old_terms) values
${values};

update public.vyron_cost_suppliers s
set payment_terms = r.old_terms
from supplier_terms_restore r
where s.id = r.id
  and s.company_id = r.company_id
  and s.payment_terms is null;

select count(*) as suppliers_with_terms_restored
from public.vyron_cost_suppliers s
join supplier_terms_restore r on r.id = s.id and s.payment_terms = r.old_terms;

commit;
`;
  writeFileSync(`${DIR}/correction.sql`, correction);
  writeFileSync(`${DIR}/rollback.sql`, rollback);
  console.log(`Wrote ${DIR}/correction.sql and ${DIR}/rollback.sql for ${rows.length} suppliers.`);
} else if (mode === "verify-pre" || mode === "verify-post") {
  const snap = JSON.parse(readFileSync(BEFORE, "utf8"));
  const { suppliers, purchaseOrders, poLines } = await liveState();
  const live = new Map(suppliers.map((s) => [s.id, s]));
  const missing = snap.suppliers.filter((s) => !live.has(s.id));
  check("every snapshot supplier still exists (none deleted)", missing.length === 0, `${missing.length} missing`);
  check("supplier count unchanged", suppliers.length === snap.supplierCount, `${suppliers.length} live vs ${snap.supplierCount} snapshot`);
  const otherChanged = snap.suppliers.filter((s) => live.has(s.id) && fingerprint(live.get(s.id), ["payment_terms"]) !== s.otherColumnsSha256);
  check("every other supplier column unchanged", otherChanged.length === 0, otherChanged.map((s) => s.supplier_name).slice(0, 5).join(", "));
  check("purchase orders unchanged", purchaseOrders.length === snap.purchaseOrderCount && fingerprint({ rows: purchaseOrders.map((r) => fingerprint(r)) }) === snap.purchaseOrdersSha256, `${purchaseOrders.length} POs`);
  check("purchase order lines unchanged", poLines.length === snap.purchaseOrderLineCount && fingerprint({ rows: poLines.map((r) => fingerprint(r)) }) === snap.purchaseOrderLinesSha256, `${poLines.length} lines`);
  if (mode === "verify-pre") {
    const drift = snap.suppliers.filter((s) => live.has(s.id) && live.get(s.id).payment_terms !== s.payment_terms);
    check("Terms values match the snapshot (correction SQL guards will pass)", drift.length === 0, `${drift.length} drifted`);
  } else {
    const remaining = suppliers.filter((s) => s.payment_terms !== null);
    check("no supplier carries Terms", remaining.length === 0, `${remaining.length} remaining`);
  }
  console.log(`\n${failures ? `${failures} check(s) FAILED` : "All checks passed"} (${mode}).`);
  process.exit(failures ? 1 : 0);
} else {
  console.log("Usage: node scripts/supplier-terms-correction.mjs snapshot|generate|verify-pre|verify-post");
  process.exit(2);
}
