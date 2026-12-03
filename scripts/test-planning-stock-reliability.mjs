#!/usr/bin/env node
/**
 * Production planning tells measured stock from unverified stock (2026-12-03).
 *
 * Handcrafted's 490 customer invoices never posted stock, so finished-goods on
 * hand only rose with production (Steak & Kidney 150g: 32,257). Ingredient
 * figures mostly rest on no count. The plan must say so instead of presenting
 * them as fact:
 *   - finished goods: unverified when issued invoices did not deduct stock
 *   - ingredients: verified only by a POSTED stock count within 90 days
 *     (a zero-variance count writes no ledger row, so count lines are the evidence)
 *   - no stock record: shown as such, never as a counted 0
 */
import { register } from "node:module";
register("./support/session-security-test-hook.mjs", import.meta.url);
const { createFakeSupabase } = await import("./support/document-email-test-stubs/fake-supabase.mjs");
const planning = await import("../src/lib/vyron-store-production-planning.ts");

let pass = 0, fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) pass++;
  else fail++;
  console.log(`  ${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : `  — ${detail}`}`);
};
const C = "11111111-1111-4111-8111-111111111111";
const day = (n) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
const seed = (invoices) => ({
  vyron_customer_invoices: invoices,
  vyron_cost_stock_items: [
    { id: "si-flour", company_id: C, entity_id: "ing-flour", entity_type: "ingredient", description: "Flour", qty_on_hand: 40 },
    { id: "si-butter", company_id: C, entity_id: "ing-butter", entity_type: "ingredient", description: "Butter", qty_on_hand: 5 },
    { id: "si-salt", company_id: C, entity_id: "ing-salt", entity_type: "ingredient", description: "Salt", qty_on_hand: 3 },
    { id: "si-box", company_id: C, entity_id: null, entity_type: "packaging", description: "Pie Box", qty_on_hand: 100 },
  ],
  vyron_cost_stock_counts: [
    { id: "cnt-recent", company_id: C, status: "Posted", count_date: day(10), posted_at: day(10) },
    { id: "cnt-old", company_id: C, status: "Posted", count_date: day(200), posted_at: day(200) },
    { id: "cnt-draft", company_id: C, status: "Draft", count_date: day(1), posted_at: null },
  ],
  vyron_cost_stock_count_lines: [
    // flour counted 10 days ago with zero variance (no ledger row would exist)
    { id: "l1", stock_count_id: "cnt-recent", stock_item_id: "si-flour", variance_qty: 0 },
    { id: "l2", stock_count_id: "cnt-recent", stock_item_id: "si-box", variance_qty: 2 },
    // butter only in an old count and a draft count
    { id: "l3", stock_count_id: "cnt-old", stock_item_id: "si-butter", variance_qty: -1 },
    { id: "l4", stock_count_id: "cnt-draft", stock_item_id: "si-butter", variance_qty: 0 },
  ],
});
const reqs = [
  { ingredient_id: "ing-flour", ingredient_name: "Flour", required_qty: 10, unit: "kg" },
  { ingredient_id: "ing-butter", ingredient_name: "Butter", required_qty: 8, unit: "kg" },
  { ingredient_id: "ing-salt", ingredient_name: "Salt", required_qty: 1, unit: "kg" },
  { ingredient_id: null, ingredient_name: "Pie Box", required_qty: 10, unit: "each" },
  { ingredient_id: "ing-gone", ingredient_name: "Vanished Spice", required_qty: 1, unit: "kg" },
];

console.log("Ingredient stock basis");
const sb = createFakeSupabase(seed([]));
const rows = await planning.enrichIngredientShortages(sb, C, reqs);
const by = (n) => rows.find((r) => r.ingredient_name === n);
check("counted 10 days ago (zero variance) -> verified, dated", by("Flour").stock_verified === true && by("Flour").last_counted_at === day(10));
check("text-only packaging line counted -> verified via its name", by("Pie Box").stock_verified === true && by("Pie Box").stock_item_id === "si-box");
check("last posted count 200 days ago -> unverified, date shown; draft count ignored", by("Butter").stock_verified === false && by("Butter").last_counted_at === day(200));
check("never counted -> unverified, no date", by("Salt").stock_verified === false && by("Salt").last_counted_at === null);
check("no stock record -> stock_item_id null (not a counted 0)", by("Vanished Spice").stock_item_id === null && by("Vanished Spice").available_qty === 0 && by("Vanished Spice").stock_verified === false);
check("shortage arithmetic unchanged (butter 8 needed, 5 held -> 3 short)", by("Butter").shortfall === 3 && by("Butter").has_shortage === true);

console.log("Finished-goods reliability");
const inv = (id, status, posted, d = day(5)) => ({ id, company_id: C, status, stock_posted: posted, invoice_date: d });
const r1 = await planning.loadStockReliability(createFakeSupabase(seed([inv("a", "Sent", false), inv("b", "Sent", false), inv("c", "Paid", true), inv("d", "Draft", false), inv("e", "Cancelled", false)])), C, rows);
check("2 of 3 issued invoices deducted nothing -> unverified with the counts", r1.finishedGoods.verified === false && r1.finishedGoods.invoicesChecked === 3 && r1.finishedGoods.invoicesNotDeducted === 2 && /2 of 3 customer invoices/.test(r1.finishedGoods.reason));
check("drafts and cancelled invoices are not counted", r1.finishedGoods.invoicesChecked === 3);
const r2 = await planning.loadStockReliability(createFakeSupabase(seed([inv("a", "Sent", true), inv("b", "Approved", true)])), C, rows);
check("every issued invoice deducted stock -> verified", r2.finishedGoods.verified === true && r2.finishedGoods.reason === null);
const r3 = await planning.loadStockReliability(createFakeSupabase(seed([inv("old", "Sent", false, day(200))])), C, rows);
check("no invoice in 90 days -> not claimed verified", r3.finishedGoods.verified === false && /No customer invoice since/.test(r3.finishedGoods.reason));
check("ingredient tally: 2 verified, 3 unverified", r1.ingredients.counted === 2 && r1.ingredients.uncounted === 3);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
