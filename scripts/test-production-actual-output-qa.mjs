#!/usr/bin/env node
/**
 * Actual production output must be entered by staff (2026-11-25).
 *
 * Drives the REAL createProductionRun / transitionProductionRun /
 * completeProductionRun and the Daily Production Control loader against the
 * LOCAL QA database (production schema snapshot + the 2026-11-24 migrations):
 *   - actual output is never inherited from the plan; blank is refused
 *   - zero is accepted; negative / non-numeric refused; whole-number units enforced
 *   - rejected and rework recorded separately (not added to stock)
 *   - two simultaneous completions post stock exactly once; a completed run is never overwritten
 *   - a failure while posting releases the claim and leaves no stock moved
 *   - who captured the actual, and when, is audited; the report tells entered from historical actuals
 *
 *   QA_SUPABASE_URL=http://127.0.0.1:59321 QA_SUPABASE_SERVICE_KEY=... node scripts/test-production-actual-output-qa.mjs
 *
 * Seeds one random company and deletes it afterwards. Refuses any non-local URL.
 */
import { register } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import { randomUUID } from "node:crypto";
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

const mfg = await imp("src/lib/vyron-manufacturing.ts");
const { getProductionControlReport } = await imp("src/lib/vyron-production-control.ts");
const { completeProductionRun, createProductionRun, transitionProductionRun, parseProductionQuantity, ACTUAL_OUTPUT_RECORDED_EVENT } = mfg;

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
const OVERRIDE = { stock_override: true, stock_override_reason: "QA: no opening stock in the synthetic company" };

console.log("Quantity rules (pure)");
const parse = (raw, unit) => {
  try {
    return { value: parseProductionQuantity(raw, "actual quantity produced", { required: true, unit }) };
  } catch (e) {
    return { error: e.message, status: e.status };
  }
};
for (const blank of [undefined, null, "", "   "]) {
  check(`blank (${JSON.stringify(blank)}) refused, never read as 0`, /Enter the actual quantity produced/.test(parse(blank).error || "") && parse(blank).status === 400);
}
check("explicit 0 accepted", parse(0).value === 0 && parse("0").value === 0);
check("negative refused", /cannot be negative/.test(parse(-1).error || ""));
check("non-numeric refused", /must be a number/.test(parse("abc").error || "") && /must be a number/.test(parse(true).error || ""));
check("more than 6 decimals refused", /6 decimal places/.test(parse(1.0000001).error || ""));
check("whole-number unit 'each' refuses 2.5", /whole number of each/.test(parse(2.5, "each").error || ""));
check("'kg' and 'unit' accept decimals (history holds 516.6 unit)", parse(2.5, "kg").value === 2.5 && parse(516.6, "unit").value === 516.6);
check("optional rejected blank -> null", parseProductionQuantity("", "rejected quantity", { required: false }) === null);

const C = randomUUID();
const C2 = randomUUID();
try {
  await must(sb.from("vyron_cost_companies").insert({ id: C, name: "QA Actual Output (Pty) Ltd" }));
  const [flour] = await must(sb.from("vyron_cost_ingredients").insert({ company_id: C, ingredient_name: "QA Flour", purchase_unit: "kg", recipe_unit: "kg", purchase_cost: 20, true_unit_cost: 20 }).select("id"));
  const [product] = await must(sb.from("vyron_cost_products").insert({ company_id: C, product_name: "QA Pie", sku: "QA-PIE", selling_price: 20, total_cost: 8, status: "Active", product_status: "Active" }).select("id"));
  const [bom] = await must(sb.from("vyron_cost_boms").insert({ company_id: C, bom_name: "QA Pie", product_id: product.id, yield_qty: 10, yield_unit: "each", status: "Approved", bom_purpose: "Finished Good" }).select("id"));
  await must(sb.from("vyron_cost_bom_lines").insert({ company_id: C, bom_id: bom.id, ingredient_id: flour.id, line_name: "QA Flour", line_type: "Ingredient", quantity: 2, unit: "kg", unit_cost: 20 }));

  const newRun = async (qty = 10) => {
    const run = await createProductionRun(sb, C, { bom_id: bom.id, planned_qty: qty, created_by: "QA Planner" });
    await transitionProductionRun(sb, C, run.id, "approve", "QA Supervisor");
    return run;
  };
  const runRow = async (id) => (await must(sb.from("vyron_cost_production_runs").select("*").eq("id", id)))[0];
  const fgReceipts = async (id) =>
    (await must(sb.from("vyron_cost_inventory_transactions").select("id, quantity, transaction_type").eq("company_id", C).eq("reference_id", id))).filter((t) => t.transaction_type === "Receipt");
  const ledger = async (id) => await must(sb.from("vyron_cost_stock_ledger").select("id").eq("company_id", C).eq("reference_id", id));

  console.log("Creation: planned and actual are separate");
  const a = await newRun(10);
  const created = await runRow(a.id);
  check("new run: planned 10, status Approved", Number(created.planned_qty) === 10 && created.status === "Approved");

  console.log("Blank / negative / wrong unit refused — nothing posted, status unchanged");
  const blankErr = await rejects(completeProductionRun(sb, C, a.id, { actual_qty: "", ...OVERRIDE, completed_by: "QA Operator" }));
  check("blank actual refused (400)", blankErr?.status === 400 && /Enter the actual quantity/.test(blankErr.message), blankErr?.message);
  const undefErr = await rejects(completeProductionRun(sb, C, a.id, { ...OVERRIDE, completed_by: "QA Operator" }));
  check("missing actual refused (400)", undefErr?.status === 400);
  const negErr = await rejects(completeProductionRun(sb, C, a.id, { actual_qty: -3, ...OVERRIDE, completed_by: "QA Operator" }));
  check("negative actual refused", negErr?.status === 400 && /negative/.test(negErr.message));
  const fracErr = await rejects(completeProductionRun(sb, C, a.id, { actual_qty: 9.5, ...OVERRIDE, completed_by: "QA Operator" }));
  check("9.5 refused for a BOM counted in 'each'", fracErr?.status === 400 && /whole number of each/.test(fracErr.message), fracErr?.message);
  const negRejErr = await rejects(completeProductionRun(sb, C, a.id, { actual_qty: 9, rejected_qty: -1, ...OVERRIDE, completed_by: "QA Operator" }));
  check("negative rejected quantity refused", negRejErr?.status === 400);
  const afterRefusals = await runRow(a.id);
  check("after refusals: still Approved, nothing posted", afterRefusals.status === "Approved" && (await ledger(a.id)).length === 0);

  console.log("Two simultaneous completions: exactly one posts");
  const results = await Promise.allSettled([
    completeProductionRun(sb, C, a.id, { actual_qty: "9", rejected_qty: "1", rework_qty: "2", ...OVERRIDE, completed_by: "QA Operator One" }),
    completeProductionRun(sb, C, a.id, { actual_qty: "12", ...OVERRIDE, completed_by: "QA Operator Two" }),
  ]);
  const ok = results.filter((r) => r.status === "fulfilled");
  const refused = results.filter((r) => r.status === "rejected");
  check("one succeeded, one refused with 409", ok.length === 1 && refused.length === 1 && refused[0].reason?.status === 409, results.map((r) => r.status + ":" + (r.reason?.message || "")).join(" | "));
  const receipts = await fgReceipts(a.id);
  check("exactly one finished-goods receipt posted", receipts.length === 1, String(receipts.length));
  const done = await runRow(a.id);
  const winnerQty = Number(receipts[0]?.quantity);
  check("run Completed with the winner's entered actual (not the plan)", done.status === "Completed" && Number(done.actual_qty) === winnerQty && [9, 12].includes(winnerQty));
  check("planned quantity untouched by completion", Number(done.planned_qty) === 10);

  console.log("Completed run is never overwritten");
  const againErr = await rejects(completeProductionRun(sb, C, a.id, { actual_qty: 50, ...OVERRIDE, completed_by: "QA Operator" }));
  check("third completion refused (409), actual unchanged", againErr?.status === 409 && Number((await runRow(a.id)).actual_qty) === winnerQty, againErr?.message);
  check("still exactly one receipt", (await fgReceipts(a.id)).length === 1);

  console.log("Rejected / rework / audit");
  const b = await newRun(20);
  await completeProductionRun(sb, C, b.id, { actual_qty: "18", rejected_qty: "1", rework_qty: "2", ...OVERRIDE, completed_by: "Thandi Operator" });
  const bRow = await runRow(b.id);
  check("rejected 1 and rework 2 stored separately", Number(bRow.rejected_qty) === 1 && Number(bRow.rework_qty) === 2);
  check("only the good output (18) received into stock", Number((await fgReceipts(b.id))[0]?.quantity) === 18);
  check("completed_by / completed_at recorded", bRow.completed_by === "Thandi Operator" && !!bRow.completed_at);
  const audit = await must(sb.from("vyron_cost_production_audit_log").select("*").eq("company_id", C).eq("production_run_id", b.id).eq("event_type", ACTUAL_OUTPUT_RECORDED_EVENT));
  check("'Actual Output Recorded' audit: actor, planned -> actual", audit.length === 1 && audit[0].actor === "Thandi Operator" && audit[0].old_value === "20" && audit[0].new_value === "18", JSON.stringify(audit[0] || {}));
  check("audit detail states variance and rejected/rework", /variance -2, -10%/.test(audit[0]?.detail || "") && /rejected 1/.test(audit[0]?.detail || "") && /rework 2/.test(audit[0]?.detail || ""), audit[0]?.detail);

  console.log("Zero output is a legitimate result");
  const z = await newRun(10);
  await completeProductionRun(sb, C, z.id, { actual_qty: 0, ...OVERRIDE, completed_by: "QA Operator" });
  const zRow = await runRow(z.id);
  check("zero accepted: Completed with actual 0", zRow.status === "Completed" && Number(zRow.actual_qty) === 0);
  check("no finished goods received for zero output", (await fgReceipts(z.id)).length === 0);

  console.log("Failure while posting releases the claim");
  const f = await newRun(10);
  // Point the material line at another company's stock item: posting must fail ("Stock item not found").
  await must(sb.from("vyron_cost_companies").insert({ id: C2, name: "QA Other Co" }));
  const [foreign] = await must(sb.from("vyron_cost_stock_items").insert({ company_id: C2, entity_type: "ingredient", entity_id: randomUUID(), item_code: "QA-X", description: "Foreign", unit: "kg" }).select("id"));
  await must(sb.from("vyron_cost_production_run_lines").update({ stock_item_id: foreign.id }).eq("production_run_id", f.id));
  const postErr = await rejects(completeProductionRun(sb, C, f.id, { actual_qty: 10, ...OVERRIDE, completed_by: "QA Operator" }));
  const fRow = await runRow(f.id);
  check("posting failed, run released back to Approved (not stuck in Completing)", !!postErr && fRow.status === "Approved", `${postErr?.message} / ${fRow.status}`);
  check("no finished goods received", (await fgReceipts(f.id)).length === 0);

  console.log("Report: entered vs historical actuals");
  const [legacy] = await must(sb.from("vyron_cost_production_runs").insert({
    company_id: C, run_number: "QA-LEGACY", product_id: product.id, product_name_snapshot: "QA Pie", bom_id: bom.id, bom_name_snapshot: "QA Pie",
    status: "Completed", planned_qty: 10, actual_qty: 10, completed_at: new Date().toISOString(), completed_by: "Legacy",
  }).select("id"));
  const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Africa/Johannesburg" });
  const rep = await getProductionControlReport(sb, C, { from: today, to: today, view: "daily", today });
  const job = (id) => rep.jobs.find((j) => j.id === id);
  check("staff-entered run reported as 'entered' with variance", job(b.id)?.actualSource === "entered" && job(b.id)?.variance === -2);
  check("historical run (no audit event) reported as 'unverified', no variance", job(legacy.id)?.actualSource === "unverified" && job(legacy.id)?.variance === null);
  check("period achievement withheld while unverified actuals are present", rep.kpis.achievementPct === null && rep.kpis.jobsActualUnverified === 1);
  check("historical record not modified by the report", Number((await runRow(legacy.id)).actual_qty) === 10);
} catch (err) {
  fail++;
  console.log("  FAIL unexpected error —", err?.stack || err);
} finally {
  for (const t of [
    "vyron_cost_production_audit_log", "vyron_cost_production_wastage", "vyron_cost_production_labour", "vyron_cost_production_overhead",
    "vyron_cost_production_run_lines", "vyron_cost_production_runs", "vyron_inventory_audit_log", "vyron_cost_stock_ledger",
    "vyron_cost_inventory_transactions", "vyron_cost_stock_items", "vyron_cost_bom_lines", "vyron_cost_boms", "vyron_cost_products", "vyron_cost_ingredients",
  ]) await sb.from(t).delete().eq("company_id", C);
  await sb.from("vyron_cost_stock_items").delete().eq("company_id", C2);
  await sb.from("vyron_cost_companies").delete().in("id", [C, C2]);
  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) process.exitCode = 1;
}
