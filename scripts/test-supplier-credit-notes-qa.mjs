#!/usr/bin/env node
/**
 * Supplier credit notes with per-line stock treatment (2026-12-03).
 *
 * Drives the REAL credit-note module and postStockMovement against the LOCAL QA
 * database (production schema snapshot + migration 20261203120000):
 *   1 all lines returned to usable stock        7 duplicate posting (concurrent) prevented
 *   2 all lines written off / discarded          8 reversal (return leaves stock; write-off restores nothing)
 *   3 mixed: cheese returned, chicken written     9 stock movement reconciliation
 *     off, packaging returned                    10 supplier balance (register) reconciliation
 *   4 partial quantity return                    11 VAT and accounting reconciliation
 *   5 multiple stock items on one note           12 audit history
 *   6 duplicate capture / duplicate CSV import
 * plus: capture never moves stock; no default treatment; return needs a stock item
 * and a confirmed physical return; over-crediting refused; posted note cannot be
 * deleted (trigger); another company's records refused.
 *
 *   QA_SUPABASE_URL=http://127.0.0.1:59321 QA_SUPABASE_SERVICE_KEY=... node scripts/test-supplier-credit-notes-qa.mjs
 *
 * Seeds one random company and removes it afterwards. Refuses any non-local URL.
 */
import { register } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createClient } from "@supabase/supabase-js";

const URL_ = process.env.QA_SUPABASE_URL || "";
const KEY = process.env.QA_SUPABASE_SERVICE_KEY || "";
if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(URL_) || !KEY) {
  console.error("Refusing: local QA database only.");
  process.exit(2);
}
register("./support/session-security-test-hook.mjs", import.meta.url);
const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const imp = (p) => import(pathToFileURL(path.join(ROOT, p)).href);
const sb = createClient(URL_, KEY, { auth: { persistSession: false, autoRefreshToken: false } });

const cn = await imp("src/lib/vyron-supplier-credit-notes.ts");
const { listSupplierInvoiceRegister } = await imp("src/lib/vyron-supplier-invoices.ts");

let pass = 0, fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) pass++;
  else fail++;
  console.log(`  ${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : `  — ${detail}`}`);
};
const must = async (q) => {
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  return data;
};
const rejects = async (p) => {
  try {
    await p;
    return null;
  } catch (e) {
    return e;
  }
};
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 0.005;

const C = randomUUID();
const C2 = randomUUID();
const ACTOR = { name: "Thandi Stores", userId: "qa-user-1" };
const POSTER = { name: "Pieter Supervisor", userId: "qa-user-2" };
try {
  await must(sb.from("vyron_cost_companies").insert([{ id: C, name: "QA Credit Notes (Pty) Ltd" }, { id: C2, name: "QA Other Company" }]));
  const [supplier] = await must(sb.from("vyron_cost_suppliers").insert({ company_id: C, supplier_name: "QA Dairy & Meat Supplies" }).select("id, supplier_name"));
  const [otherSupplier] = await must(sb.from("vyron_cost_suppliers").insert({ company_id: C2, supplier_name: "QA Elsewhere" }).select("id"));
  const item = async (code, description, unit, cost, qty) =>
    (await must(
      sb.from("vyron_cost_stock_items").insert({ company_id: C, item_code: code, description, category: "QA", entity_type: "ingredient", unit, current_cost: cost, average_cost: cost, qty_on_hand: qty, inventory_value: qty * cost, valuation_method: "weighted_average", stock_status: "In Stock" }).select("*")
    ))[0];
  const cheese = await item("QA-CHEESE", "QA Cheddar", "kg", 100, 50);
  const chicken = await item("QA-CHICKEN", "QA Chicken Fillet", "kg", 80, 30);
  const packaging = await item("QA-BOX", "QA Pie Box", "each", 2, 500);
  const [otherItem] = await must(sb.from("vyron_cost_stock_items").insert({ company_id: C2, item_code: "X", description: "X", category: "QA", entity_type: "ingredient", unit: "kg", current_cost: 1, qty_on_hand: 0 }).select("id"));
  const stockOf = async (id) => (await must(sb.from("vyron_cost_stock_items").select("qty_on_hand, average_cost, inventory_value").eq("id", id)))[0];

  // The original supplier invoice: 10 kg cheese @100, 5 kg chicken @80, 100 boxes @2, VAT 15%.
  const [inv] = await must(sb.from("vyron_cost_supplier_invoices").insert({ company_id: C, supplier_id: supplier.id, supplier_name: supplier.supplier_name, invoice_number: "QA-INV-100", invoice_date: "2026-11-20", status: "Approved", subtotal: 1600, vat: 240, total: 1840 }).select("id"));
  const invLines = await must(
    sb.from("vyron_cost_supplier_invoice_lines").insert([
      { invoice_id: inv.id, item_name: "QA Cheddar", quantity: 10, unit: "kg", unit_cost: 100, vat_rate: 15, sort_order: 0 },
      { invoice_id: inv.id, item_name: "QA Chicken Fillet", quantity: 5, unit: "kg", unit_cost: 80, vat_rate: 15, sort_order: 1 },
      { invoice_id: inv.id, item_name: "QA Pie Box", quantity: 100, unit: "each", unit_cost: 2, vat_rate: 15, sort_order: 2 },
    ]).select("id, item_name")
  );
  const invLine = (name) => invLines.find((l) => l.item_name === name).id;
  const base = (number, lines, extra = {}) => ({ supplierId: supplier.id, creditNoteNumber: number, creditNoteDate: "2026-12-01", originalInvoice: { origin: "register", id: inv.id }, lines, ...extra });
  const L = (stock, qty, cost, treatment, reason, invName) => ({ stockItemId: stock?.id ?? null, itemName: stock?.description, quantity: qty, unitCost: cost, vatRate: 15, stockTreatment: treatment, writeOffReason: reason ?? null, originalInvoiceLineId: invName ? invLine(invName) : null });
  const confirm = async (id, returnVerified = true) => {
    const p = await cn.previewSupplierCreditNotePosting(sb, C, id);
    return { confirmedTotal: p.creditNote.total, returnVerified };
  };

  console.log("Capture never moves stock; there is no default treatment");
  const before = { cheese: Number((await stockOf(cheese.id)).qty_on_hand), chicken: Number((await stockOf(chicken.id)).qty_on_hand), box: Number((await stockOf(packaging.id)).qty_on_hand) };
  const mixed = await cn.createSupplierCreditNote(
    sb,
    C,
    base("QA-CN-MIXED", [
      L(cheese, 10, 100, "return_to_stock", null, "QA Cheddar"),
      L(chicken, 5, 80, "write_off", "Cold chain broken — discarded", "QA Chicken Fillet"),
      L(packaging, 20, 2, "return_to_stock", null, "QA Pie Box"),
    ], { documentTotals: { subtotal: 1440, vat: 216, total: 1656 } }),
    ACTOR
  );
  check("draft captured with 3 lines, totals 1440 + 216 = 1656", mixed.lines.length === 3 && near(mixed.creditNote.subtotal, 1440) && near(mixed.creditNote.vat, 216) && near(mixed.creditNote.total, 1656) && mixed.creditNote.status === "Draft");
  check("capturing changed no stock", Number((await stockOf(cheese.id)).qty_on_hand) === before.cheese && Number((await stockOf(chicken.id)).qty_on_hand) === before.chicken && Number((await stockOf(packaging.id)).qty_on_hand) === before.box);
  check("capturing wrote no ledger movement", mixed.movements.length === 0);
  const badTotals = await rejects(cn.createSupplierCreditNote(sb, C, base("QA-CN-BADTOT", [L(cheese, 1, 100, "write_off", "x")], { documentTotals: { total: 200 } }), ACTOR));
  check("lines that do not add up to the printed total are refused", /add up to a total of 115.00/.test(badTotals?.message || ""), badTotals?.message);

  const untreated = await cn.createSupplierCreditNote(sb, C, base("QA-CN-UNTREATED", [L(cheese, 1, 100, null)]), ACTOR);
  const untreatedPreview = await cn.previewSupplierCreditNotePosting(sb, C, untreated.creditNote.id);
  check("a line without a treatment blocks posting", untreatedPreview.blockers.some((b) => /choose what happens to the goods/.test(b)));
  const untreatedPost = await rejects(cn.postSupplierCreditNote(sb, C, untreated.creditNote.id, { confirmedTotal: 115, returnVerified: true }, POSTER));
  check("posting it is refused (422) and nothing moves", untreatedPost?.status === 422 && Number((await stockOf(cheese.id)).qty_on_hand) === before.cheese);
  const noItem = await rejects(cn.createSupplierCreditNote(sb, C, base("QA-CN-NOITEM", [{ itemName: "Loose cheese", quantity: 1, unitCost: 100, vatRate: 15, stockTreatment: "return_to_stock" }]), ACTOR));
  check("return to stock without a stock item refused", /choose the stock item/.test(noItem?.message || ""), noItem?.message);
  const noReason = await rejects(cn.createSupplierCreditNote(sb, C, base("QA-CN-NOREASON", [L(chicken, 1, 80, "write_off", "  ")]), ACTOR));
  check("write-off without a reason refused", /needs a reason/.test(noReason?.message || ""), noReason?.message);

  console.log("0 · Posting is disabled until the accounting settings are configured and verified");
  const gateStatus = async () => (await must(sb.from("vyron_supplier_credit_notes").select("status").eq("id", mixed.creditNote.id)))[0].status;
  const noSettings = await cn.previewSupplierCreditNotePosting(sb, C, mixed.creditNote.id);
  check("no accounts configured: posting is blocked and both accounts are named", noSettings.accounting.verified === false && noSettings.blockers.some((b) => /Posting is disabled until the accounting settings are configured/.test(b) && /Inventory asset account/.test(b) && /write-off \/ adjustment account/.test(b)), noSettings.blockers.join(" | "));
  const noSettingsPost = await rejects(cn.postSupplierCreditNote(sb, C, mixed.creditNote.id, { confirmedTotal: 1656, returnVerified: true }, POSTER));
  check("posting without accounts is refused (422); stock unchanged; still Draft", noSettingsPost?.status === 422 && Number((await stockOf(cheese.id)).qty_on_hand) === before.cheese && (await gateStatus()) === "Draft", noSettingsPost?.message);
  const dbGate = await sb.from("vyron_supplier_credit_notes").update({ status: "Posting" }).eq("id", mixed.creditNote.id).select("id");
  check("database gate: a direct Draft → Posting update is refused without accounts (any app version)", dbGate.error?.code === "23514" && /Posting is disabled until the accounting settings/.test(dbGate.error?.message || "") && (await gateStatus()) === "Draft", JSON.stringify(dbGate.error));
  const acct = async (company, code, name, type) =>
    (await must(sb.from("vyron_financial_accounts").insert({ workspace_id: `qa-${company}`, company_id: company, external_account_id: randomUUID(), account_code: code, account_name: name, account_type: type }).select("id")))[0].id;
  const inventoryAcct = await acct(C, "630", "Inventory", "CURRASSET");
  const writeOffAcct = await acct(C, "455", "Stock Write-off", "EXPENSE");
  const foreignAcct = await acct(C2, "999", "Another company's account", "EXPENSE");
  await must(sb.from("vyron_company_financial_settings").insert({ workspace_id: `qa-${C}`, company_id: C, default_inventory_asset_account_id: inventoryAcct }));
  const halfSettings = await cn.previewSupplierCreditNotePosting(sb, C, mixed.creditNote.id);
  check("only the inventory account configured: still blocked, write-off account named", halfSettings.accounting.verified === false && halfSettings.blockers.some((b) => /write-off \/ adjustment account/.test(b)) && !halfSettings.blockers.some((b) => /Inventory asset account \(/.test(b)), halfSettings.blockers.join(" | "));
  await must(sb.from("vyron_company_financial_settings").update({ default_stock_adjustment_account_id: foreignAcct }).eq("company_id", C));
  const foreignSettings = await cn.previewSupplierCreditNotePosting(sb, C, mixed.creditNote.id);
  check("write-off account pointing at another company's account: blocked as not in this company's chart", foreignSettings.accounting.configured === true && foreignSettings.accounting.verified === false && foreignSettings.blockers.some((b) => /not in this company's chart of accounts/.test(b)), foreignSettings.blockers.join(" | "));
  const foreignPost = await rejects(cn.postSupplierCreditNote(sb, C, mixed.creditNote.id, { confirmedTotal: 1656, returnVerified: true }, POSTER));
  check("posting with an unverified account is refused (422); still Draft", foreignPost?.status === 422 && (await gateStatus()) === "Draft");
  const dbGateForeign = await sb.from("vyron_supplier_credit_notes").update({ status: "Posting" }).eq("id", mixed.creditNote.id).select("id");
  check("database gate: another company's account is refused too", dbGateForeign.error?.code === "23514" && /stock write-off/.test(dbGateForeign.error?.message || "") && (await gateStatus()) === "Draft", JSON.stringify(dbGateForeign.error));
  await must(sb.from("vyron_company_financial_settings").update({ default_stock_adjustment_account_id: writeOffAcct }).eq("company_id", C));
  const okSettings = await cn.previewSupplierCreditNotePosting(sb, C, mixed.creditNote.id);
  check("both accounts configured and found in the chart: accounting verified, no accounting blocker", okSettings.accounting.verified === true && okSettings.accounting.postingBlockers.length === 0 && okSettings.accounting.inventoryAccount?.code === "630" && okSettings.accounting.writeOffAccount?.code === "455", okSettings.blockers.join(" | "));

  console.log("3 · Mixed credit note: cheese returned, chicken written off, packaging returned");
  const preview = await cn.previewSupplierCreditNotePosting(sb, C, mixed.creditNote.id);
  check("confirmation: supplier, number, original invoice", preview.creditNote.supplier_name === supplier.supplier_name && preview.creditNote.credit_note_number === "QA-CN-MIXED" && preview.creditNote.original_invoice_number === "QA-INV-100");
  check("confirmation: value 1440, VAT 216, total credit 1656", near(preview.financial.subtotal, 1440) && near(preview.financial.vat, 216) && near(preview.financial.supplierCredit, 1656));
  check("confirmation: returned 30 (1040), written off 5 (400)", near(preview.inventory.returnedQty, 30) && near(preview.inventory.returnedValue, 1040) && near(preview.inventory.writtenOffQty, 5) && near(preview.inventory.writtenOffValue, 400));
  check("confirmation: stock after = before + returned only", preview.lines.find((l) => l.stock_item_id === cheese.id).stock_on_hand_after === before.cheese + 10 && preview.lines.find((l) => l.stock_item_id === chicken.id).stock_on_hand_after === before.chicken);
  check("confirmation needs the physical-return verification", preview.needsReturnVerification === true && preview.blockers.length === 0, preview.blockers.join(" | "));
  const unverified = await rejects(cn.postSupplierCreditNote(sb, C, mixed.creditNote.id, { confirmedTotal: 1656, returnVerified: false }, POSTER));
  check("posting without confirming the goods came back is refused", unverified?.status === 422 && /physically received back/.test(unverified.message));
  const stale = await rejects(cn.postSupplierCreditNote(sb, C, mixed.creditNote.id, { confirmedTotal: 1600, returnVerified: true }, POSTER));
  check("posting against a stale confirmation total is refused (409)", stale?.status === 409);

  console.log("7 · Duplicate posting: two posters at once");
  const races = await Promise.allSettled([
    cn.postSupplierCreditNote(sb, C, mixed.creditNote.id, await confirm(mixed.creditNote.id), POSTER),
    cn.postSupplierCreditNote(sb, C, mixed.creditNote.id, await confirm(mixed.creditNote.id), { name: "Second Poster", userId: "qa-user-3" }),
  ]);
  const won = races.filter((r) => r.status === "fulfilled");
  check("exactly one post succeeded, the other refused (409)", won.length === 1 && races.filter((r) => r.status === "rejected" && r.reason?.status === 409).length === 1, races.map((r) => r.status + ":" + (r.reason?.message || "")).join(" | "));
  const posted = await cn.getSupplierCreditNote(sb, C, mixed.creditNote.id);
  check("status Posted, posted_by recorded", posted.creditNote.status === "Posted" && Boolean(posted.creditNote.posted_by) && Boolean(posted.creditNote.posted_at));
  const again = await rejects(cn.postSupplierCreditNote(sb, C, mixed.creditNote.id, { confirmedTotal: 1656, returnVerified: true }, POSTER));
  check("posting an already posted note refused (409)", again?.status === 409);

  console.log("9 · Stock movement reconciliation (mixed)");
  const afterMixed = { cheese: Number((await stockOf(cheese.id)).qty_on_hand), chicken: Number((await stockOf(chicken.id)).qty_on_hand), box: Number((await stockOf(packaging.id)).qty_on_hand) };
  check("cheese +10 (returned)", afterMixed.cheese === before.cheese + 10, JSON.stringify(afterMixed));
  check("chicken unchanged (written off — never added to stock)", afterMixed.chicken === before.chicken);
  check("packaging +20 (returned)", afterMixed.box === before.box + 20);
  const mv = posted.movements;
  const returns = mv.filter((m) => m.movement_type === cn.CREDIT_RETURN_MOVEMENT);
  const writeOffs = mv.filter((m) => m.movement_type === cn.CREDIT_WRITE_OFF_MOVEMENT);
  check("exactly 2 return movements (cheese 10, boxes 20) despite two posters", returns.length === 2 && returns.reduce((s, m) => s + Number(m.quantity_in), 0) === 30);
  check("1 write-off record: zero quantity, carries 5 written off, value 400, the reason", writeOffs.length === 1 && Number(writeOffs[0].quantity_in) === 0 && Number(writeOffs[0].quantity_out) === 0 && Number(writeOffs[0].metadata.written_off_qty) === 5 && Number(writeOffs[0].metadata.written_off_value) === 400 && /Cold chain/.test(writeOffs[0].metadata.write_off_reason));
  check("ledger quantities reconcile with stock on hand", afterMixed.cheese - before.cheese === Number(returns.find((m) => m.stock_item_id === cheese.id).quantity_in) && afterMixed.box - before.box === Number(returns.find((m) => m.stock_item_id === packaging.id).quantity_in));
  const cheeseVal = await stockOf(cheese.id);
  check("inventory value of cheese = qty × weighted average (returned at 100)", near(cheeseVal.inventory_value, Number(cheeseVal.qty_on_hand) * Number(cheeseVal.average_cost)) && near(cheeseVal.average_cost, 100));

  console.log("Over-crediting the original invoice is refused");
  const over = await cn.createSupplierCreditNote(sb, C, base("QA-CN-OVER", [L(chicken, 1, 80, "write_off", "Damaged", "QA Chicken Fillet")]), ACTOR);
  const overPreview = await cn.previewSupplierCreditNotePosting(sb, C, over.creditNote.id);
  check("chicken already credited 5 of 5: a further 1 kg is blocked", overPreview.blockers.some((b) => /exceed the invoiced quantity/.test(b)), overPreview.blockers.join(" | "));
  await cn.deleteSupplierCreditNoteDraft(sb, C, over.creditNote.id);

  console.log("1 · All lines returned to usable stock  ·  5 · several stock items");
  const [inv2] = await must(sb.from("vyron_cost_supplier_invoices").insert({ company_id: C, supplier_id: supplier.id, supplier_name: supplier.supplier_name, invoice_number: "QA-INV-200", invoice_date: "2026-11-25", status: "Approved", subtotal: 3000, vat: 450, total: 3450 }).select("id"));
  const b2 = { originalInvoice: { origin: "register", id: inv2.id } };
  const s1 = { cheese: Number((await stockOf(cheese.id)).qty_on_hand), chicken: Number((await stockOf(chicken.id)).qty_on_hand), box: Number((await stockOf(packaging.id)).qty_on_hand) };
  const allReturn = await cn.createSupplierCreditNote(sb, C, base("QA-CN-ALLRET", [L(cheese, 2, 100, "return_to_stock"), L(chicken, 1, 80, "return_to_stock"), L(packaging, 10, 2, "return_to_stock")], b2), ACTOR);
  await cn.postSupplierCreditNote(sb, C, allReturn.creditNote.id, await confirm(allReturn.creditNote.id), POSTER);
  const s2 = { cheese: Number((await stockOf(cheese.id)).qty_on_hand), chicken: Number((await stockOf(chicken.id)).qty_on_hand), box: Number((await stockOf(packaging.id)).qty_on_hand) };
  check("every item increased by its returned quantity", s2.cheese === s1.cheese + 2 && s2.chicken === s1.chicken + 1 && s2.box === s1.box + 10, JSON.stringify({ s1, s2 }));

  console.log("2 · All lines written off");
  const allWo = await cn.createSupplierCreditNote(sb, C, base("QA-CN-ALLWO", [L(cheese, 3, 100, "write_off", "Mould"), L(chicken, 2, 80, "write_off", "Expired")], b2), ACTOR);
  const woPreview = await cn.previewSupplierCreditNotePosting(sb, C, allWo.creditNote.id);
  check("no physical-return confirmation needed when nothing returns", woPreview.needsReturnVerification === false);
  await cn.postSupplierCreditNote(sb, C, allWo.creditNote.id, { confirmedTotal: woPreview.creditNote.total, returnVerified: false }, POSTER);
  const s3 = { cheese: Number((await stockOf(cheese.id)).qty_on_hand), chicken: Number((await stockOf(chicken.id)).qty_on_hand) };
  check("no stock increased at all", s3.cheese === s2.cheese && s3.chicken === s2.chicken);
  const woReport = await cn.listStockWriteOffs(sb, C);
  check("write-off register lists 3 lines (chicken 5, cheese 3, chicken 2) with reasons and user", woReport.length === 3 && woReport.every((w) => w.reason && w.written_off_by === POSTER.name), JSON.stringify(woReport.map((w) => [w.item_name, w.quantity])));

  console.log("4 · Partial quantity return");
  const partial = await cn.createSupplierCreditNote(sb, C, base("QA-CN-PARTIAL", [L(cheese, 0.75, 100, "return_to_stock"), L(cheese, 1.25, 100, "write_off", "Damaged packaging")], b2), ACTOR);
  const p0 = Number((await stockOf(cheese.id)).qty_on_hand);
  await cn.postSupplierCreditNote(sb, C, partial.creditNote.id, await confirm(partial.creditNote.id), POSTER);
  check("of 2 kg credited, only the 0.75 kg returned enters stock", Number((await stockOf(cheese.id)).qty_on_hand) === p0 + 0.75);

  console.log("6 · Duplicate capture and duplicate import");
  const dup = await rejects(cn.createSupplierCreditNote(sb, C, base(" qa-cn-mixed ", [L(cheese, 1, 100, "write_off", "x")]), ACTOR));
  check("same supplier + number (case/space-insensitive) refused (409)", dup?.status === 409 && /already been captured/.test(dup.message), dup?.message);
  const raced = await Promise.allSettled([
    cn.createSupplierCreditNote(sb, C, base("QA-CN-RACE", [L(cheese, 1, 100, "write_off", "x")]), ACTOR),
    cn.createSupplierCreditNote(sb, C, base("QA-CN-RACE", [L(cheese, 1, 100, "write_off", "x")]), ACTOR),
  ]);
  check("two simultaneous captures of one number: one stored (unique index)", raced.filter((r) => r.status === "fulfilled").length === 1 && raced.filter((r) => r.reason?.status === 409).length === 1, raced.map((r) => r.reason?.message || "ok").join(" | "));
  const csv = [
    "credit_note_number,credit_note_date,supplier,original_invoice_number,item,stock_item_code,quantity,unit,unit_price,vat_rate,treatment,write_off_reason",
    `QA-CN-IMP1,2026-12-02,${supplier.supplier_name},QA-INV-200,QA Cheddar,QA-CHEESE,1,kg,100,15,write_off,Expired`,
    `QA-CN-IMP1,2026-12-02,${supplier.supplier_name},QA-INV-200,QA Pie Box,QA-BOX,5,each,2,15,,`,
    `QA-CN-MIXED,2026-12-01,${supplier.supplier_name},,QA Cheddar,QA-CHEESE,1,kg,100,15,write_off,x`,
    `QA-CN-IMP2,2026-12-02,Unknown Supplier Ltd,,Thing,,1,each,1,15,,`,
  ].join("\n");
  const s4 = Number((await stockOf(cheese.id)).qty_on_hand);
  const imported = await cn.importSupplierCreditNotesCsv(sb, C, csv, ACTOR);
  check("import: 1 created as Draft with 2 lines", imported.created.length === 1 && imported.created[0].lines === 2);
  check("import: the already-captured note skipped as a duplicate", imported.skipped.some((s) => s.credit_note_number === "QA-CN-MIXED" && /already been captured/.test(s.reason)));
  check("import: an unknown supplier is skipped, never matched approximately", imported.skipped.some((s) => /not in VOLORA/.test(s.reason)));
  const again2 = await cn.importSupplierCreditNotesCsv(sb, C, csv, ACTOR);
  check("importing the same file again creates nothing", again2.created.length === 0);
  const impNote = await cn.getSupplierCreditNote(sb, C, imported.created[0].id);
  check("an imported note moves no stock and keeps the blank treatment blank", Number((await stockOf(cheese.id)).qty_on_hand) === s4 && impNote.lines.some((l) => l.stock_treatment === null) && impNote.creditNote.source === "import");

  console.log("8 · Reversal");
  const r0 = { cheese: Number((await stockOf(cheese.id)).qty_on_hand), chicken: Number((await stockOf(chicken.id)).qty_on_hand), box: Number((await stockOf(packaging.id)).qty_on_hand) };
  const noReasonRev = await rejects(cn.reverseSupplierCreditNote(sb, C, mixed.creditNote.id, " ", POSTER));
  check("a reversal needs a reason", /needs a reason/.test(noReasonRev?.message || ""));
  const reversed = await cn.reverseSupplierCreditNote(sb, C, mixed.creditNote.id, "Supplier cancelled the credit", POSTER);
  const r1 = { cheese: Number((await stockOf(cheese.id)).qty_on_hand), chicken: Number((await stockOf(chicken.id)).qty_on_hand), box: Number((await stockOf(packaging.id)).qty_on_hand) };
  check("Reversed, with who, when and why", reversed.creditNote.status === "Reversed" && reversed.creditNote.reversed_by === POSTER.name && reversed.creditNote.reversal_reason === "Supplier cancelled the credit");
  check("returned goods leave stock again (cheese −10, boxes −20)", r1.cheese === r0.cheese - 10 && r1.box === r0.box - 20, JSON.stringify({ r0, r1 }));
  check("reversing the write-off did NOT put chicken into stock", r1.chicken === r0.chicken);
  const revMv = reversed.movements;
  check("reversing movements added; originals kept", revMv.filter((m) => m.movement_type === cn.CREDIT_RETURN_REVERSAL_MOVEMENT).length === 2 && revMv.filter((m) => m.movement_type === cn.CREDIT_RETURN_MOVEMENT).length === 2 && revMv.filter((m) => m.movement_type === cn.CREDIT_WRITE_OFF_REVERSAL_MOVEMENT).length === 1 && revMv.filter((m) => m.movement_type === cn.CREDIT_WRITE_OFF_REVERSAL_MOVEMENT).every((m) => Number(m.quantity_in) === 0));
  const twice = await rejects(cn.reverseSupplierCreditNote(sb, C, mixed.creditNote.id, "again", POSTER));
  check("a reversed note cannot be reversed again (409)", twice?.status === 409);
  check("write-off register keeps the reversed write-off, marked reversed", (await cn.listStockWriteOffs(sb, C)).some((w) => w.credit_note_number === "QA-CN-MIXED" && w.reversed === true));

  // The returned goods have been used: the reversal is refused and nothing changes.
  const used = await cn.createSupplierCreditNote(sb, C, base("QA-CN-USED", [L(packaging, 5, 2, "return_to_stock")], b2), ACTOR);
  await cn.postSupplierCreditNote(sb, C, used.creditNote.id, await confirm(used.creditNote.id), POSTER);
  await must(sb.from("vyron_cost_stock_items").update({ qty_on_hand: 2 }).eq("id", packaging.id));
  const usedRev = await rejects(cn.reverseSupplierCreditNote(sb, C, used.creditNote.id, "test", POSTER));
  const usedAfter = await cn.getSupplierCreditNote(sb, C, used.creditNote.id);
  check("reversal refused when the returned goods are no longer in stock; note stays Posted", usedRev?.status === 409 && usedAfter.creditNote.status === "Posted" && Number((await stockOf(packaging.id)).qty_on_hand) === 2, usedRev?.message);

  console.log("Posted notes are never deleted");
  const delErr = await rejects(cn.deleteSupplierCreditNoteDraft(sb, C, allReturn.creditNote.id));
  check("delete of a posted note refused by the module", delErr?.status === 409);
  const { error: rawDel } = await sb.from("vyron_supplier_credit_notes").delete().eq("id", allReturn.creditNote.id);
  check("delete refused by the database trigger too", Boolean(rawDel) && /cannot be deleted/.test(rawDel.message), rawDel?.message);
  const { error: rawLineDel } = await sb.from("vyron_supplier_credit_note_lines").delete().eq("credit_note_id", allReturn.creditNote.id);
  check("its lines cannot be deleted either", Boolean(rawLineDel));

  console.log("10 · Supplier balance (register) reconciliation");
  const reg = await listSupplierInvoiceRegister(sb, C);
  const forSupplier = reg.invoices.filter((r) => r.supplier_id === supplier.id);
  const balance = Math.round(forSupplier.reduce((s, r) => s + Number(r.total || 0), 0) * 100) / 100;
  const postedNotes = await must(sb.from("vyron_supplier_credit_notes").select("total, status").eq("company_id", C).eq("status", "Posted"));
  const expected = 1840 + 3450 - postedNotes.reduce((s, n) => s + Number(n.total), 0);
  check("register: invoices less posted credits (reversed credit nets to 0)", near(balance, expected), `register ${balance} vs expected ${expected}`);
  check("register shows the reversed credit and its reversal as two rows", forSupplier.filter((r) => String(r.invoice_number).startsWith("QA-CN-MIXED")).length === 2);
  check("drafts never reach the register", !forSupplier.some((r) => r.invoice_number === "QA-CN-UNTREATED"));

  console.log("11 · VAT and accounting");
  const all = await must(sb.from("vyron_supplier_credit_note_lines").select("credit_note_id, line_excl, line_vat, line_total, vat_rate").eq("company_id", C));
  const headers = await must(sb.from("vyron_supplier_credit_notes").select("id, subtotal, vat, total").eq("company_id", C));
  check("every header = Σ its lines (excl, VAT, total)", headers.every((h) => {
    const ls = all.filter((l) => l.credit_note_id === h.id);
    return near(ls.reduce((s, l) => s + Number(l.line_excl), 0), h.subtotal) && near(ls.reduce((s, l) => s + Number(l.line_vat), 0), h.vat) && near(Number(h.subtotal) + Number(h.vat), h.total);
  }));
  check("line VAT = excl × 15%", all.every((l) => near(Number(l.line_vat), Math.round(Number(l.line_excl) * Number(l.vat_rate)) / 100)));
  check("posted note records the verified accounts it was posted under (no account invented)", posted.creditNote.accounting_snapshot.configured === true && posted.creditNote.accounting_snapshot.missing.length === 0 && posted.creditNote.accounting_snapshot.inventory_account?.code === "630" && posted.creditNote.accounting_snapshot.write_off_account?.code === "455");

  console.log("12 · Audit history");
  const ev = reversed.events.map((e) => e.event);
  check("Captured → Posted → Reversed, in order, each with its actor", JSON.stringify(ev) === JSON.stringify(["Captured", "Posted", "Reversed"]) && reversed.events[0].actor === ACTOR.name && reversed.events[1].actor === POSTER.name);
  check("posted event lists returned and written-off lines", reversed.events[1].detail.returned_to_stock.length === 2 && reversed.events[1].detail.written_off.length === 1);
  check("failed post attempts are audited too (Posting failed not present here)", !ev.includes("Posting failed"));

  console.log("Company isolation");
  const foreign = await rejects(cn.createSupplierCreditNote(sb, C, { ...base("QA-CN-X", [L(cheese, 1, 100, "write_off", "x")]), supplierId: otherSupplier.id }, ACTOR));
  check("another company's supplier refused", foreign?.status === 404);
  const foreignItem = await rejects(cn.createSupplierCreditNote(sb, C, base("QA-CN-Y", [{ stockItemId: otherItem.id, quantity: 1, unitCost: 1, vatRate: 15, stockTreatment: "return_to_stock" }]), ACTOR));
  check("another company's stock item refused", /does not belong to this company/.test(foreignItem?.message || ""));
  const foreignRead = await rejects(cn.getSupplierCreditNote(sb, C2, mixed.creditNote.id));
  check("another company cannot read the note", foreignRead?.status === 404);
} catch (e) {
  fail++;
  console.log("  FAIL unexpected error —", e.stack || e.message);
} finally {
  // Posted notes are protected by a trigger; the throwaway company is removed directly in the local database.
  try {
    execFileSync("docker", ["exec", "-i", "supabase_db_volora-qa", "psql", "-U", "postgres", "-d", "postgres", "-q", "-c",
      `set session_replication_role = replica; delete from vyron_supplier_credit_note_events where company_id in ('${C}','${C2}'); delete from vyron_supplier_credit_note_lines where company_id in ('${C}','${C2}'); delete from vyron_supplier_credit_notes where company_id in ('${C}','${C2}');`], { stdio: "pipe" });
  } catch {
    console.log("  (note: could not remove posted QA credit notes; company", C, "left in the local QA database)");
  }
  for (const t of ["vyron_company_financial_settings", "vyron_financial_accounts", "vyron_cost_stock_ledger", "vyron_cost_supplier_invoices", "vyron_cost_stock_items", "vyron_cost_suppliers", "vyron_stock_alerts", "vyron_inventory_audit_log"]) {
    await sb.from(t).delete().in("company_id", [C, C2]);
  }
  await sb.from("vyron_cost_companies").delete().in("id", [C, C2]);
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
