#!/usr/bin/env node
/**
 * VOLORA — supplier and purchase-order Terms are removed, and stay removed.
 *
 * Suppliers no longer carry Terms (payment_terms); purchase orders never show
 * them. Production gives vyron_cost_suppliers.payment_terms a DEFAULT of
 * '30 Days', so this in-memory database applies that same default to any
 * supplier insert that leaves the column out: a writer that forgets to clear
 * Terms fails here exactly as it would in production.
 *
 * Drives the REAL route handlers (session, tenant, permissions), the real
 * importer, Contact Master, purchase-order save and the real PO PDF adapter.
 * Family A: no network, no database, no credentials, no real tenant data.
 *
 *   npm run test:supplier-po-terms
 */
import { register } from "node:module";
import { randomBytes } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

register("./support/session-security-test-hook.mjs", import.meta.url);

process.env.SUPABASE_SERVICE_ROLE_KEY = `qa-${randomBytes(32).toString("hex")}`;
delete process.env.VYRON_WORKSPACE_SESSION_SECRET;
process.env.NEXT_PUBLIC_SUPABASE_URL = "http://qa.invalid";
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "qa-anon";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const importFromRoot = (relative) => import(pathToFileURL(path.join(ROOT, relative)).href);

let failures = 0;
let checks = 0;
const check = (name, cond, detail = "") => {
  checks++;
  if (!cond) {
    failures++;
    console.log(`  FAIL ${name}${detail ? `\n       ${detail}` : ""}`);
  } else console.log(`  ok   ${name}`);
};
const section = (title) => console.log(`\n${title}`);

const uuid = (t, n) => `${t}${t}${t}${t}0000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const CO_A = uuid("a", 1), CO_B = uuid("b", 1);
const WS_A = uuid("a", 2), WS_B = uuid("b", 2);
const U_OWNER = uuid("a", 10), U_PROD = uuid("a", 13);
const SUP_TERMS = uuid("c", 1); // supplier that carried Terms before the removal
const SUP_CLEAR = uuid("c", 2); // supplier already cleared
const SUP_B = uuid("c", 3); // tenant B's supplier
const PO_A = uuid("d", 1);
const DB_DEFAULT_TERMS = "30 Days";

const MEMBERS = [
  [U_OWNER, "owner@qa-a.test", WS_A, "OWNER", "Synthetic", "Owner"],
  [U_PROD, "prod@qa-a.test", WS_A, "PRODUCTION", "Synthetic", "Operator"],
];
const USERS = MEMBERS.map(([id, email]) => ({ id, email, password: `qa-pass-${id.slice(-4)}` }));

const supplierRow = (id, company_id, supplier_name, payment_terms, extra = {}) => ({
  id,
  company_id,
  supplier_name,
  category: "Dry Goods",
  contact_email: `${supplier_name.toLowerCase().replace(/\W+/g, "")}@qa.test`,
  invoice_email: null,
  phone: "021 000 0000",
  risk_status: "Active",
  last_price_movement: 2.5,
  payment_terms,
  lead_time_days: 3,
  notes: "Delivers Tuesdays",
  vat_number: "4000000001",
  registration_number: "2020/000001/07",
  physical_address: "1 Mill Road, Cape Town",
  postal_address: null,
  website: null,
  active: true,
  xero_contact_id: null,
  ...extra,
});

function seed() {
  return {
    vyron_workspaces: [
      { id: WS_A, company_id: CO_A, company_name: "QA Tenant A", package_name: "Full", status: "Setup" },
      { id: WS_B, company_id: CO_B, company_name: "QA Tenant B", package_name: "Full", status: "Setup" },
    ],
    vyron_workspace_memberships: MEMBERS.map(([userId, , ws, role], i) => ({ id: `m${i}`, workspace_id: ws, user_id: userId, role, status: "Active", permissions: {} })),
    vyron_user_profiles: MEMBERS.map(([id, email, , , first_name, surname]) => ({ id, email, first_name, surname })),
    vyron_cost_suppliers: [
      supplierRow(SUP_TERMS, CO_A, "Prepay Mills", "Prepayment"),
      supplierRow(SUP_CLEAR, CO_A, "Clear Foods", null),
      supplierRow(SUP_B, CO_B, "Tenant B Supplier", "60 Days"),
    ],
    vyron_contacts: [],
    vyron_cost_purchase_orders: [
      { id: PO_A, company_id: CO_A, supplier_id: SUP_TERMS, po_number: "PO-QA-001", supplier_name_snapshot: "Prepay Mills", status: "Draft", order_date: "2026-11-30", notes: "Deliver to back door", subtotal: 100, vat_amount: 15, total: 115, expected_total: 115 },
    ],
    vyron_cost_purchase_order_lines: [
      { id: uuid("e", 1), company_id: CO_A, purchase_order_id: PO_A, item_type: "ingredient", item_id: null, item_name: "Cake Flour", quantity: 10, unit: "kg", unit_price: 10, unit_cost: 10, vat_rate: 15, vat_amount: 15, line_total: 115, ordered_qty: 10, outstanding_qty: 10, received_qty: 0, sort_order: 0 },
    ],
    vyron_cost_goods_receipts: [],
    vyron_procurement_audit_log: [],
    vyron_cost_audit_log: [],
    vyron_po_approval_rules: [],
    vyron_import_review_proposals: [],
  };
}

const { createFakeSupabase } = await import("./support/document-email-test-stubs/fake-supabase.mjs");
const { NextRequest } = await import("next/server");

/** Production's column default, applied to supplier inserts that omit the column. */
function withProductionTermsDefault(db) {
  const from = db.from.bind(db);
  db.from = (table) => {
    const query = from(table);
    if (table !== "vyron_cost_suppliers") return query;
    const insert = query.insert.bind(query);
    query.insert = (payload) => {
      const apply = (row) => ("payment_terms" in row ? row : { ...row, payment_terms: DB_DEFAULT_TERMS });
      return insert(Array.isArray(payload) ? payload.map(apply) : apply(payload));
    };
    return query;
  };
  return db;
}

globalThis.__VYRON_SESSION_TEST__ = { supabase: null, browserSupabase: null, users: USERS, cookies: new Map(), headers: {} };
let db = null;
function resetDb() {
  db = withProductionTermsDefault(createFakeSupabase(seed(), { honourOrder: true }));
  globalThis.__VYRON_SESSION_TEST__.supabase = db;
  globalThis.__VYRON_SESSION_TEST__.browserSupabase = db;
  return db;
}
const rows = (table) => db.tables[table] || [];
const row = (table, id) => rows(table).find((r) => r.id === id);
const setCookieJar = (jar) => {
  globalThis.__VYRON_SESSION_TEST__.cookies = new Map(Object.entries(jar || {}));
};
const TERMS_KEYS = ["payment_terms", "terms", "paymentTerms"];
const hasTermsKey = (r) => TERMS_KEYS.some((k) => k in (r || {}));
const withoutTerms = (r) => Object.fromEntries(Object.entries(r).filter(([k]) => k !== "payment_terms" && k !== "updated_at"));

async function quietly(fn) {
  const saved = { log: console.log, info: console.info, warn: console.warn, error: console.error };
  console.log = console.info = console.warn = console.error = () => {};
  try {
    return await fn();
  } finally {
    Object.assign(console, saved);
  }
}

const loginRoute = await importFromRoot("src/app/api/workspace/login/route.ts");
const suppliersRoute = await importFromRoot("src/app/api/suppliers/route.ts");
const supplierRoute = await importFromRoot("src/app/api/suppliers/[id]/route.ts");
const purchaseOrdersRoute = await importFromRoot("src/app/api/purchase-orders/route.ts");
const { persistImportRows } = await importFromRoot("src/lib/vyron-import-persist.ts");
const { resolveSupplier } = await importFromRoot("src/lib/vyron-supplier-resolution.ts");
const { assignSupplierRole } = await importFromRoot("src/lib/vyron-contact-master.ts");
const { buildPurchaseOrderDocumentModel } = await importFromRoot("src/lib/platform/documents/adapters/purchase-order.ts");
const { buildPreviewDocumentModel } = await importFromRoot("src/lib/platform/documents/buildPreviewDocumentModel.ts");
const { renderDocumentPdf } = await importFromRoot("src/lib/platform/documents/vyron-document-pdf-engine.ts");

async function login(userId) {
  const user = USERS.find((u) => u.id === userId);
  setCookieJar({});
  const res = await quietly(() =>
    loginRoute.POST(new NextRequest(new URL("/api/workspace/login", "http://qa.local"), { method: "POST", body: JSON.stringify({ email: user.email, password: user.password }), headers: { "content-type": "application/json" } }))
  );
  return Object.fromEntries(res.cookies.getAll().filter((c) => c.value).map((c) => [c.name, c.value]));
}
async function call(jar, handler, url, { method = "POST", id, body } = {}) {
  setCookieJar(jar);
  const init = { method, headers: { "content-type": "application/json" } };
  if (body !== undefined) init.body = JSON.stringify(body);
  const request = new NextRequest(new URL(url, "http://qa.local"), init);
  const res = await quietly(() => (id === undefined ? handler(request) : handler(request, { params: Promise.resolve({ id }) })));
  let json = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  return { status: res.status, json };
}

resetDb();
const jar = {};
for (const [userId] of MEMBERS) jar[userId] = await login(userId);
check("synthetic members sign in through the real login route", Object.values(jar).every((j) => Boolean(j.vyron_workspace_user_session)));

section("0. The fake database behaves like production: an insert that omits Terms receives '30 Days'");
{
  resetDb();
  await db.from("vyron_cost_suppliers").insert({ id: uuid("f", 1), company_id: CO_A, supplier_name: "Default Probe" });
  check("omitted column → database default '30 Days' (so the writers below must clear it explicitly)", row("vyron_cost_suppliers", uuid("f", 1))?.payment_terms === DB_DEFAULT_TERMS);
}

section("1. Create a new supplier (POST /api/suppliers)");
{
  resetDb();
  const r = await call(jar[U_OWNER], suppliersRoute.POST, "/api/suppliers", { body: { supplier_name: "New Bakery Supplies", category: "Dry Goods", contact_email: "orders@newbakery.test", payment_terms: "60 Days", terms: "EOM", lead_time_days: 4, notes: "Call first" } });
  const created = rows("vyron_cost_suppliers").find((s) => s.supplier_name === "New Bakery Supplies");
  check("created → 200", r.status === 200 && Boolean(created), `${r.status} ${JSON.stringify(r.json)}`);
  check("Terms sent in the request are not stored (payment_terms is null)", created?.payment_terms === null, String(created?.payment_terms));
  check("the database default '30 Days' is not applied either", created?.payment_terms !== DB_DEFAULT_TERMS);
  check("the row has no other Terms-like field", !("terms" in (created || {})) && !("paymentTerms" in (created || {})));
  check("every other field is kept", created?.company_id === CO_A && created?.category === "Dry Goods" && created?.contact_email === "orders@newbakery.test" && created?.lead_time_days === 4 && created?.notes === "Call first");
  check("the API response carries no Terms value", r.json?.supplier?.payment_terms == null);
  const plain = await call(jar[U_OWNER], suppliersRoute.POST, "/api/suppliers", { body: { supplier_name: "Plain Supplier" } });
  const plainRow = rows("vyron_cost_suppliers").find((s) => s.supplier_name === "Plain Supplier");
  check("a supplier created without Terms gets none (no '30 Days' default)", plain.status === 200 && plainRow?.payment_terms === null);
  const denied = await call(jar[U_PROD], suppliersRoute.POST, "/api/suppliers", { body: { supplier_name: "Operator Supplier" } });
  check("existing permission still enforced: PRODUCTION cannot create suppliers", denied.status === 403 && !rows("vyron_cost_suppliers").some((s) => s.supplier_name === "Operator Supplier"));
}

section("2. Edit an existing supplier (PATCH /api/suppliers/[id])");
{
  resetDb();
  const before = structuredClone(row("vyron_cost_suppliers", SUP_CLEAR));
  const r = await call(jar[U_OWNER], supplierRoute.PATCH, `/api/suppliers/${SUP_CLEAR}`, { method: "PATCH", id: SUP_CLEAR, body: { supplier_name: "Clear Foods (Pty) Ltd", payment_terms: "14 Days", terms: "COD" } });
  const after = row("vyron_cost_suppliers", SUP_CLEAR);
  check("edit → 200 and the rename is saved", r.status === 200 && after?.supplier_name === "Clear Foods (Pty) Ltd", `${r.status} ${JSON.stringify(r.json)}`);
  check("Terms sent with the edit are ignored (still null)", after?.payment_terms === null, String(after?.payment_terms));
  check("every other field is unchanged", JSON.stringify(withoutTerms({ ...after, supplier_name: before.supplier_name })) === JSON.stringify(withoutTerms(before)));
  const termsOnly = await call(jar[U_OWNER], supplierRoute.PATCH, `/api/suppliers/${SUP_CLEAR}`, { method: "PATCH", id: SUP_CLEAR, body: { payment_terms: "30 Days" } });
  check("a request that only sets Terms changes nothing", termsOnly.status === 200 && row("vyron_cost_suppliers", SUP_CLEAR).payment_terms === null);
  const legacy = await call(jar[U_OWNER], supplierRoute.PATCH, `/api/suppliers/${SUP_TERMS}`, { method: "PATCH", id: SUP_TERMS, body: { phone: "021 999 9999", payment_terms: "7 Days" } });
  check("a supplier still holding legacy Terms cannot have them replaced through the API", legacy.status === 200 && row("vyron_cost_suppliers", SUP_TERMS).payment_terms === "Prepayment" && row("vyron_cost_suppliers", SUP_TERMS).phone === "021 999 9999");
  const cross = await call(jar[U_OWNER], supplierRoute.PATCH, `/api/suppliers/${SUP_B}`, { method: "PATCH", id: SUP_B, body: { supplier_name: "Hijacked", payment_terms: "1 Day" } });
  check("tenant isolation: tenant B's supplier is untouched", row("vyron_cost_suppliers", SUP_B).supplier_name === "Tenant B Supplier" && row("vyron_cost_suppliers", SUP_B).payment_terms === "60 Days", `${cross.status}`);
}

section("3. Create a purchase order for a supplier that previously had Terms");
{
  resetDb();
  const r = await call(jar[U_OWNER], purchaseOrdersRoute.POST, "/api/purchase-orders", {
    body: {
      po_number: "PO-QA-100",
      supplier_id: SUP_TERMS,
      supplier_name_snapshot: "Prepay Mills",
      status: "Draft",
      order_date: "2026-11-30",
      notes: "Morning delivery",
      payment_terms: "Prepayment",
      terms: "Prepayment",
      lines: [{ item_type: "ingredient", item_name: "Cake Flour", quantity: 20, unit: "kg", unit_price: 12.5, vat_rate: 15, payment_terms: "Prepayment" }],
    },
  });
  const po = rows("vyron_cost_purchase_orders").find((p) => p.po_number === "PO-QA-100");
  const lines = rows("vyron_cost_purchase_order_lines").filter((l) => l.purchase_order_id === po?.id);
  check("PO created → 200", r.status === 200 && Boolean(po), `${r.status} ${JSON.stringify(r.json)?.slice(0, 300)}`);
  check("the PO row carries no Terms (none inherited from the supplier, none from the request)", po && !hasTermsKey(po), JSON.stringify(po && Object.keys(po)));
  check("PO lines carry no Terms", lines.length === 1 && lines.every((l) => !hasTermsKey(l)));
  check("commercial values kept: quantity, price, VAT, total", lines[0]?.quantity === 20 && Number(lines[0]?.unit_price) === 12.5 && Number(lines[0]?.vat_rate) === 15 && Math.abs(Number(po?.total) - 287.5) < 0.01, JSON.stringify({ q: lines[0]?.quantity, p: lines[0]?.unit_price, t: po?.total }));
  const model = await quietly(() => buildPurchaseOrderDocumentModel(db, CO_A, po.id));
  const supplierBlock = model?.parties?.find((p) => p.heading === "Supplier");
  check("the PO document shows no Terms line for that supplier", Boolean(supplierBlock) && !supplierBlock.lines.some((l) => /terms/i.test(l)), JSON.stringify(supplierBlock?.lines));
  check("the supplier's other details still print (address, VAT, registration)", supplierBlock?.lines.some((l) => /Mill Road/.test(l)) && supplierBlock?.lines.some((l) => /VAT: 4000000001/.test(l)) && supplierBlock?.lines.some((l) => /Reg: /.test(l)));
  check("the legacy Terms value appears nowhere in the document model", !JSON.stringify(model).includes("Prepayment"));
}

section("4. Edit an existing purchase order");
{
  resetDb();
  const before = structuredClone(row("vyron_cost_purchase_orders", PO_A));
  const r = await call(jar[U_OWNER], purchaseOrdersRoute.POST, "/api/purchase-orders", {
    body: {
      id: PO_A,
      po_number: "PO-QA-001",
      supplier_id: SUP_TERMS,
      supplier_name_snapshot: "Prepay Mills",
      status: "Draft",
      order_date: "2026-11-30",
      notes: "Deliver to back door",
      payment_terms: "Prepayment",
      lines: [{ id: uuid("e", 1), item_type: "ingredient", item_name: "Cake Flour", quantity: 12, unit: "kg", unit_price: 10, vat_rate: 15 }],
    },
  });
  const after = row("vyron_cost_purchase_orders", PO_A);
  check("edit → 200", r.status === 200, `${r.status} ${JSON.stringify(r.json)?.slice(0, 300)}`);
  check("the edited PO carries no Terms", after && !hasTermsKey(after));
  check("the edit saved the new quantity and kept the PO identity", after?.po_number === before.po_number && after?.supplier_id === SUP_TERMS && rows("vyron_cost_purchase_order_lines").some((l) => l.purchase_order_id === PO_A && Number(l.quantity) === 12));
}

section("5. Generate and print a purchase order PDF");
{
  resetDb();
  const model = await quietly(() => buildPurchaseOrderDocumentModel(db, CO_A, PO_A));
  check("the PO model builds", Boolean(model) && model.docNumber === "PO-QA-001");
  const text = JSON.stringify(model.parties);
  check("no 'Terms:' line in any party block", !/Terms:/i.test(text), text);
  const bytes = renderDocumentPdf(model);
  const pdfText = Buffer.from(bytes).toString("latin1");
  check("the PDF renders (non-empty %PDF)", bytes.length > 1000 && pdfText.startsWith("%PDF"));
  check("the rendered PDF does not contain the supplier's legacy Terms value", !pdfText.includes("Prepayment") && !/\(Terms: /.test(pdfText));
  const preview = buildPreviewDocumentModel("purchase_order", model.branding);
  const previewSupplier = preview.parties.find((p) => p.heading === "Supplier");
  check("the branding-designer PO preview shows no supplier Terms", Boolean(previewSupplier) && !previewSupplier.lines.some((l) => /terms/i.test(l)), JSON.stringify(previewSupplier?.lines));
}

section("6. Import suppliers (file with payment_terms and terms columns)");
{
  resetDb();
  const result = await quietly(() =>
    persistImportRows(db, CO_A, "suppliers", [
      { supplier_name: "Imported Spice Co", category: "Spices", contact_email: "spice@qa.test", payment_terms: "45 Days", terms: "45 Days" },
      { supplier_name: "Prepay Mills", category: "Flour", contact_email: "new@prepay.test", payment_terms: "Cash" },
    ])
  );
  const imported = rows("vyron_cost_suppliers").find((s) => s.supplier_name === "Imported Spice Co");
  check("import ran (1 created, 1 updated)", result.inserted === 1 && result.updated === 1, JSON.stringify(result));
  check("an imported new supplier gets no Terms (neither the file's nor the default)", imported?.payment_terms === null, String(imported?.payment_terms));
  check("an import into an existing supplier does not write Terms", row("vyron_cost_suppliers", SUP_TERMS).payment_terms === "Prepayment" && row("vyron_cost_suppliers", SUP_TERMS).category === "Flour");

  const resolved = await quietly(() => resolveSupplier(db, CO_A, { supplierName: "Document Supplier", paymentTerms: "30 Days" }, { source: "document" }));
  check("supplier resolution (invoices/documents) creates suppliers without Terms", resolved.outcome === "created" && row("vyron_cost_suppliers", resolved.supplierId)?.payment_terms === null);

  const CONTACT = uuid("f", 9);
  db.tables.vyron_contacts.push({ id: CONTACT, company_id: CO_A, contact_name: "Contact Master Supplier", email: "cm@qa.test", phone: null, xero_contact_id: null, is_customer: false, is_supplier: false });
  await quietly(() => assignSupplierRole(db, CO_A, CONTACT));
  const cmSupplier = rows("vyron_cost_suppliers").find((s) => s.supplier_name === "Contact Master Supplier");
  check("Contact Master (and the Xero contact sync behind it) creates suppliers without Terms", Boolean(cmSupplier) && cmSupplier.payment_terms === null, JSON.stringify(cmSupplier));

  const importCentre = readFileSync(path.join(ROOT, "src/components/BulkImportCentreClient.tsx"), "utf8");
  check("the supplier import template no longer offers a payment_terms column", !/"Suppliers",\s*"[^"]*payment_terms/.test(importCentre));
}

section("7. No code path can write supplier Terms (source scan)");
{
  const files = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.(ts|tsx)$/.test(name)) files.push(full);
    }
  };
  walk(path.join(ROOT, "src"));
  const offenders = [];
  for (const file of files) {
    const rel = path.relative(ROOT, file).replace(/\\/g, "/");
    if (rel === "src/lib/vyron-supplier-terms.ts") continue;
    const text = readFileSync(file, "utf8");
    text.split(/\r?\n/).forEach((line, i) => {
      // Customer terms (vyron_customers.terms) are out of scope; supplier Terms live in payment_terms.
      if (/payment_terms/.test(line) && !/customer|raw\?\.payment_terms/i.test(line)) offenders.push(`${rel}:${i + 1}`);
    });
  }
  check("payment_terms is referenced only by the retirement constant (no reader, writer or display)", offenders.length === 0, offenders.join(", "));
  const supplierScreens = ["src/components/SupplierManagerClient.tsx", "src/components/SupplierProfileClient.tsx"].map((f) => readFileSync(path.join(ROOT, f), "utf8"));
  check("supplier create/edit/profile screens show no Terms", supplierScreens.every((s) => !/terms/i.test(s)));
  const poAdapter = readFileSync(path.join(ROOT, "src/lib/platform/documents/adapters/purchase-order.ts"), "utf8");
  check("the PO document adapter reads no supplier Terms", !/payment_terms|Terms:/.test(poAdapter));
}

console.log(`\n${checks - failures}/${checks} checks passed`);
process.exit(failures ? 1 : 0);
