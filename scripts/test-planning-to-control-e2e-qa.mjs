#!/usr/bin/env node
/**
 * Production planning -> production control, end to end (2026-12-04).
 *
 * Drives the REAL code against the LOCAL QA database (production schema snapshot
 * + all migrations, synthetic data only). Nothing here touches production.
 *   demand      customer sales orders (Approved counted; Awaiting Approval only on request;
 *               Draft and fully invoiced left out); required date = earliest delivery date
 *   plan        planned = required - open runs; finished-goods stock shown, not netted;
 *               ingredient requirement scaled by BOM yield; shortage against real stock
 *   runs        Production Plan creates manufacturing runs (vyron_cost_production_runs),
 *               dated, audited; the same demand cannot be planned twice
 *   control     approve -> start -> complete; blank actual refused; actual, rejected and
 *               rework stored; only the good output received into stock; audit event
 *   reports     Production Control report, job card, home-dashboard stats and the
 *               finished-goods dashboard all show the same run
 *   isolation   another company sees none of it
 *
 *   QA_SUPABASE_URL=http://127.0.0.1:59321 QA_SUPABASE_SERVICE_KEY=... node scripts/test-planning-to-control-e2e-qa.mjs
 */
import { register } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";

const URL_ = process.env.QA_SUPABASE_URL || "";
const KEY = process.env.QA_SUPABASE_SERVICE_KEY || "";
if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(URL_) || !KEY) {
  console.error("Refusing: QA_SUPABASE_URL must be a local http://127.0.0.1:<port> URL and QA_SUPABASE_SERVICE_KEY set.");
  process.exit(2);
}
register("./support/session-security-test-hook.mjs", import.meta.url);
const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const imp = (p) => import(pathToFileURL(path.join(ROOT, p)).href);
const sb = createClient(URL_, KEY, { auth: { persistSession: false, autoRefreshToken: false } });

const planning = await imp("src/lib/vyron-store-production-planning.ts");
const { createProductionRunsFromPlan } = await imp("src/lib/vyron-production-plan-runs.ts");
const mfg = await imp("src/lib/vyron-manufacturing.ts");
const { getProductionControlReport } = await imp("src/lib/vyron-production-control.ts");
const jobCards = await imp("src/lib/vyron-job-cards.ts");
const { buildFinishedGoodsDashboard } = await imp("src/lib/vyron-finished-goods-dashboard.ts");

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

const C = randomUUID();
const C2 = randomUUID();
const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Africa/Johannesburg" });
try {
  await must(sb.from("vyron_cost_companies").insert([{ id: C, name: "QA Planning E2E (Pty) Ltd" }, { id: C2, name: "QA Other Company" }]));
  const [flour] = await must(sb.from("vyron_cost_ingredients").insert({ company_id: C, ingredient_name: "QA Flour", purchase_unit: "kg", recipe_unit: "kg", purchase_cost: 20, true_unit_cost: 20 }).select("id"));
  const [product] = await must(sb.from("vyron_cost_products").insert({ company_id: C, product_name: "QA Pie", sku: "QA-PIE", selling_price: 20, total_cost: 4, status: "Active", product_status: "Active" }).select("id"));
  const [bom] = await must(sb.from("vyron_cost_boms").insert({ company_id: C, bom_name: "QA Pie", product_id: product.id, yield_qty: 10, yield_unit: "each", status: "Approved", bom_purpose: "Finished Good" }).select("id"));
  await must(sb.from("vyron_cost_bom_lines").insert({ company_id: C, bom_id: bom.id, ingredient_id: flour.id, line_name: "QA Flour", line_type: "Ingredient", quantity: 2, unit: "kg", unit_cost: 20 }));
  const [flourStock] = await must(sb.from("vyron_cost_stock_items").insert({ company_id: C, entity_type: "ingredient", entity_id: flour.id, item_code: "QA-FLOUR", description: "QA Flour", category: "QA", unit: "kg", current_cost: 20, average_cost: 20, qty_on_hand: 4, inventory_value: 80, valuation_method: "weighted_average", stock_status: "In Stock" }).select("id"));
  const [pieStock] = await must(sb.from("vyron_cost_stock_items").insert({ company_id: C, entity_type: "finished_goods", entity_id: product.id, item_code: "QA-PIE", description: "QA Pie", category: "QA", unit: "each", current_cost: 4, average_cost: 4, qty_on_hand: 5, inventory_value: 20, valuation_method: "weighted_average", stock_status: "In Stock" }).select("id"));
  // A legacy store production run (the retired flow): must not be counted as an open run.
  await sb.from("vyron_cost_store_production_runs").insert({ company_id: C, run_number: "QA-SPR-LEGACY", status: "Draft" });

  const so = async (number, status, qty, date, invoiced = 0) => {
    const [o] = await must(sb.from("vyron_customer_sales_orders").insert({ company_id: C, order_number: number, customer_name: "Sunrise Deli", status, requested_delivery_date: date }).select("id"));
    await must(sb.from("vyron_customer_sales_order_lines").insert({ company_id: C, sales_order_id: o.id, product_id: product.id, description: "QA Pie", quantity: qty, invoiced_qty: invoiced, unit: "each", selling_price: 20, sort_order: 0 }));
    return o;
  };
  const approved = await so("QA-SO-APPROVED", "Approved", 30, "2026-12-10");
  await so("QA-SO-AWAITING", "Awaiting Approval", 20, "2026-12-08");
  const draft = await so("QA-SO-DRAFT", "Draft", 100, "2026-12-09");
  await so("QA-SO-INVOICED", "Approved", 40, "2026-12-07", 40);

  console.log("Demand");
  const plan = await planning.getProductionPlanWithBom(sb, C);
  const row = plan.demand.find((r) => r.product_id === product.id);
  check("approved order counted; draft, awaiting and fully invoiced left out: required 30", row?.required_qty === 30, JSON.stringify(row && { required: row.required_qty, contributions: row.store_contributions }));
  check("required date = the approved order's delivery date", row?.required_date === "2026-12-10", row?.required_date);
  check("BOM usable for planning", row?.bom_usable === true && row?.bom_id === bom.id, `${row?.bom_status} ${row?.bom_reason}`);
  check("finished goods on hand shown (5), not netted: planned 30", row?.fg_on_hand === 5 && row?.planned_qty === 30);
  const withAwaiting = await planning.getProductionPlanWithBom(sb, C, { includeAwaitingApproval: true });
  const rowA = withAwaiting.demand.find((r) => r.product_id === product.id);
  check("include awaiting approval: required 50, earliest date 2026-12-08", rowA?.required_qty === 50 && rowA?.required_date === "2026-12-08", JSON.stringify(rowA && { r: rowA.required_qty, d: rowA.required_date }));
  check("awaiting-approval demand is labelled separately", rowA?.store_contributions.some((c) => /awaiting approval/.test(c.store_name)) && rowA?.store_contributions.some((c) => !/awaiting/.test(c.store_name)));

  console.log("Ingredients and shortage");
  const ing = plan.ingredients.find((i) => i.ingredient_id === flour.id || /QA Flour/.test(i.ingredient_name || ""));
  check("flour required = 30 / yield 10 x 2 kg = 6 kg", ing && Math.abs(Number(ing.required_qty) - 6) < 1e-6, JSON.stringify(ing));
  check("available 4 kg -> shortfall 2 kg flagged", ing && Number(ing.available_qty) === 4 && Math.abs(Number(ing.shortfall) - 2) < 1e-6 && ing.has_shortage === true, JSON.stringify(ing));

  console.log("Home dashboard before planning");
  const statsBefore = await planning.getProductionPlanningStats(sb, C);
  check("production required 30; open runs 0 (legacy store run not counted); 1 shortage", statsBefore.productionRequiredToday === 30 && statsBefore.productionRunsOpen === 0 && statsBefore.rawMaterialShortages === 1, JSON.stringify(statsBefore));

  console.log("Plan -> production runs");
  const created = await createProductionRunsFromPlan(sb, C, { productIds: [product.id], plannedDate: "2026-12-09" }, "QA Planner");
  check("one manufacturing run created for 30, due 2026-12-10", created.created.length === 1 && created.created[0].plannedQty === 30 && created.created[0].dueDate === "2026-12-10" && created.created[0].scheduled === true, JSON.stringify(created));
  const runId = created.created[0]?.runId;
  const runRow = async () => (await must(sb.from("vyron_cost_production_runs").select("*").eq("id", runId)))[0];
  const r0 = await runRow();
  check("run row: company, product, BOM, planned 30, actual 0, planned date set", r0.company_id === C && r0.product_id === product.id && r0.bom_id === bom.id && Number(r0.planned_qty) === 30 && Number(r0.actual_qty || 0) === 0 && r0.planned_date === "2026-12-09", JSON.stringify({ s: r0.status, pd: r0.planned_date }));
  const createdAudit = await must(sb.from("vyron_cost_production_audit_log").select("event_type, actor").eq("company_id", C).eq("production_run_id", runId));
  check("run creation audited with the planner's name", createdAudit.length >= 1 && createdAudit.every((a) => a.actor === "QA Planner"), JSON.stringify(createdAudit));
  const again = await createProductionRunsFromPlan(sb, C, { productIds: [product.id], plannedDate: "2026-12-09" }, "QA Planner 2");
  check("planning the same demand again creates nothing (already covered)", again.created.length === 0 && /Already covered/.test(again.skipped[0]?.reason || ""), JSON.stringify(again));
  const planAfter = (await planning.getProductionPlanWithBom(sb, C)).demand.find((r) => r.product_id === product.id);
  check("plan now nets the open run: open 30, planned 0", planAfter?.open_run_qty === 30 && planAfter?.planned_qty === 0);
  const statsOpen = await planning.getProductionPlanningStats(sb, C);
  check("home dashboard: 1 open production run", statsOpen.productionRunsOpen === 1, JSON.stringify(statsOpen));

  console.log("Production control: approve, start, actual output");
  await mfg.transitionProductionRun(sb, C, runId, "approve", "QA Supervisor");
  const shortStart = await rejects(mfg.transitionProductionRun(sb, C, runId, "start", "QA Supervisor"));
  check("start refused while flour is short (4 of 6 kg); still Approved", /Stock shortage/.test(shortStart?.message || "") && (await runRow()).status === "Approved", shortStart?.message);
  // Flour arrives (as a goods receipt would): 4 -> 10 kg.
  await must(sb.from("vyron_cost_stock_items").update({ qty_on_hand: 10, inventory_value: 200 }).eq("id", flourStock.id));
  await mfg.transitionProductionRun(sb, C, runId, "start", "QA Supervisor");
  check("run In Production", (await runRow()).status === "In Production");
  const blank = await rejects(mfg.completeProductionRun(sb, C, runId, { actual_qty: "", stock_override: true, stock_override_reason: "QA short flour", completed_by: "QA Operator" }));
  check("blank actual output refused; still In Production", blank?.status === 400 && (await runRow()).status === "In Production", blank?.message);
  await mfg.completeProductionRun(sb, C, runId, { actual_qty: "28", rejected_qty: "1", rework_qty: "1", stock_override: true, stock_override_reason: "QA short flour", completed_by: "Thandi Operator" });
  const done = await runRow();
  check("Completed: actual 28 (typed), rejected 1, rework 1, planned still 30", done.status === "Completed" && Number(done.actual_qty) === 28 && Number(done.rejected_qty) === 1 && Number(done.rework_qty) === 1 && Number(done.planned_qty) === 30);
  const pieAfter = (await must(sb.from("vyron_cost_stock_items").select("qty_on_hand").eq("id", pieStock.id)))[0];
  check("finished goods 5 + 28 good units = 33 (rejects and rework not added)", Number(pieAfter.qty_on_hand) === 33, String(pieAfter.qty_on_hand));
  const flourMoves = await must(sb.from("vyron_cost_inventory_transactions").select("transaction_type, quantity").eq("company_id", C).eq("stock_item_id", flourStock.id).eq("reference_id", runId));
  const flourNow = Number((await must(sb.from("vyron_cost_stock_items").select("qty_on_hand").eq("id", flourStock.id)))[0].qty_on_hand);
  const consumed = flourMoves.filter((m) => m.transaction_type === "Consumption").reduce((s, m) => s + Math.abs(Number(m.quantity || 0)), 0);
  check("flour consumption posted against the run and deducted from stock (10 - consumed)", consumed > 0 && Math.abs(flourNow - (10 - consumed)) < 1e-6, JSON.stringify({ flourMoves, flourNow }));
  console.log(`    (flour consumed ${consumed} kg for 28 good + 1 rejected + 1 rework; on hand ${flourNow} kg)`);
  const actualAudit = await must(sb.from("vyron_cost_production_audit_log").select("actor, old_value, new_value").eq("company_id", C).eq("production_run_id", runId).eq("event_type", mfg.ACTUAL_OUTPUT_RECORDED_EVENT));
  check("'Actual Output Recorded' audit: operator, 30 -> 28", actualAudit.length === 1 && actualAudit[0].actor === "Thandi Operator" && actualAudit[0].old_value === "30" && actualAudit[0].new_value === "28", JSON.stringify(actualAudit));
  const events = (await must(sb.from("vyron_cost_production_audit_log").select("event_type").eq("company_id", C).eq("production_run_id", runId))).map((e) => e.event_type);
  check("audit trail has approve, start and completion events", events.includes("Production Approved") && events.includes("Production Started") && events.includes(mfg.ACTUAL_OUTPUT_RECORDED_EVENT), events.join(", "));

  console.log("Reports agree");
  // The report places a job on its planned production date (2026-12-09), not on the day it was entered.
  const pcr = await getProductionControlReport(sb, C, { from: "2026-12-09", to: "2026-12-09", view: "daily", today });
  const job = pcr.jobs.find((j) => j.id === runId);
  const pcrToday = await getProductionControlReport(sb, C, { from: today, to: today, view: "daily", today });
  console.log(`    (report for today lists ${pcrToday.jobs.length} job(s); for 2026-12-09 lists ${pcr.jobs.length})`);
  check("Production Control: the run with planned 30, actual 28 entered, variance -2", job && job.actualSource === "entered" && job.variance === -2, JSON.stringify(job && { a: job.actualSource, v: job.variance, s: job.status }));
  const cards = await jobCards.buildJobCardDocuments(sb, C, "customer_sales_order", [approved.id, draft.id], "QA Printer");
  const pie = cards.documents[0]?.items.find((i) => i.productName === "QA Pie");
  check("job card for the approved order: 30 pies, flour 6 kg; draft order skipped", cards.documents.length === 1 && pie?.ingredients?.[0]?.quantity === 6 && cards.skipped.length === 1, JSON.stringify(pie?.ingredients));
  const statsAfter = await planning.getProductionPlanningStats(sb, C);
  check("home dashboard: 0 open runs after completion", statsAfter.productionRunsOpen === 0, JSON.stringify(statsAfter));
  const fgItems = await must(sb.from("vyron_cost_stock_items").select("id, item_code, description, category, unit, qty_on_hand, average_cost, inventory_value, min_level, stock_status, is_active, last_movement_at").eq("company_id", C).eq("entity_type", "finished_goods"));
  const fgLedger = await must(sb.from("vyron_cost_stock_ledger").select("*").eq("company_id", C).eq("stock_item_id", pieStock.id));
  const fgRuns = await must(sb.from("vyron_cost_production_runs").select("*").eq("company_id", C));
  const sast = (iso) => new Date(iso).toLocaleDateString("sv-SE", { timeZone: "Africa/Johannesburg" });
  const dash = buildFinishedGoodsDashboard({
    from: today,
    to: today,
    items: fgItems.map((r) => ({ id: r.id, itemCode: r.item_code, description: r.description, category: r.category, unit: r.unit, qtyOnHand: Number(r.qty_on_hand), averageCost: Number(r.average_cost), inventoryValue: Number(r.inventory_value), minLevel: Number(r.min_level) || 0, stockStatus: r.stock_status, isActive: r.is_active !== false, lastMovementAt: r.last_movement_at })),
    ledger: fgLedger.map((l) => ({ id: l.id, stockItemId: l.stock_item_id, movementDate: sast(l.movement_date), movementType: l.movement_type, quantityIn: Number(l.quantity_in) || 0, quantityOut: Number(l.quantity_out) || 0, balanceAfter: Number(l.balance_after) || 0, unitCost: Number(l.unit_cost) || 0, value: Number(l.value) || 0, referenceType: l.reference_type, referenceId: l.reference_id, referenceLabel: l.reference_label, actor: l.actor, createdAt: l.created_at })),
    runs: fgRuns.map((r) => ({ id: r.id, runNumber: r.run_number, productId: r.product_id, productName: r.product_name_snapshot, status: r.status, plannedQty: Number(r.planned_qty) || 0, actualQty: Number(r.actual_qty) || 0, date: sast(r.completed_at || r.created_at) })),
  });
  const fgRow = dash.rows.find((r) => r.id === pieStock.id);
  check("finished-goods dashboard: produced 28 today, on hand 33, 1 completed run (actual 28)", fgRow?.producedQty === 28 && fgRow?.qtyOnHand === 33 && dash.production.completedRuns === 1 && dash.production.actualQty === 28, JSON.stringify({ p: fgRow?.producedQty, q: fgRow?.qtyOnHand, prod: dash.production }));

  console.log("Isolation");
  const other = await planning.getProductionPlanWithBom(sb, C2, { includeAwaitingApproval: true });
  const otherStats = await planning.getProductionPlanningStats(sb, C2);
  check("another company sees no demand and no runs", other.demand.length === 0 && otherStats.productionRunsOpen === 0 && otherStats.productionRequiredToday === 0);
  const foreign = await rejects(mfg.transitionProductionRun(sb, C2, runId, "cancel", "Intruder"));
  check("another company cannot act on the run", !!foreign && (await runRow()).status === "Completed");
} catch (err) {
  fail++;
  console.log("  FAIL unexpected error —", err?.stack || err);
} finally {
  const tables = [
    "vyron_cost_stock_ledger", "vyron_inventory_audit_log", "vyron_cost_inventory_transactions", "vyron_stock_alerts",
    "vyron_production_job_cards", "vyron_customer_sales_order_lines", "vyron_customer_sales_orders",
    "vyron_cost_production_audit_log", "vyron_cost_production_run_lines", "vyron_cost_production_runs", "vyron_cost_store_production_runs",
    "vyron_cost_stock_items", "vyron_cost_bom_lines", "vyron_cost_boms", "vyron_cost_products", "vyron_cost_ingredients",
    "vyron_document_number_register", "vyron_document_sequences",
  ];
  for (const t of tables) await sb.from(t).delete().in("company_id", [C, C2]);
  await sb.from("vyron_cost_companies").delete().in("id", [C, C2]);
  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) process.exitCode = 1;
}
