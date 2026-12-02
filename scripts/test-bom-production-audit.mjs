#!/usr/bin/env node
/**
 * BOM Reporting + Production Planning audit (2026-12-02).  npm run test:bom-production-audit
 *
 * One regression per defect found against production data (Handcrafted, pnb):
 *
 *  BOM REPORTING
 *   A1 BOM cost ignored the BOM yield: a 266-unit batch (Creamy Spinach and Feta
 *      280g, R2,995.05) was compared with a per-unit product cost (R11.26).
 *   A2 a deleted-ingredient line was described as "can no longer be deducted from
 *      stock" while production still deducts it from the stock item, and the
 *      same-name current ingredient (the relink target) was not named.
 *   A3 ingredients were hard-deleted while BOM lines used them (no guard, no FK):
 *      31 orphaned lines on 22 finished goods.
 *   A4 a product could be linked to another product's BOM and inherit its cost
 *      (serviettes on the Boerewors Sausage Roll BOM at R6.99).
 *   A5 unit and pack-versus-unit cost divergence between a BOM line and its stock
 *      item was invisible (informational, never reclassifies).
 *
 *  PRODUCTION PLANNING
 *   B1 planning resolved BOMs differently from the report (linked BOM of another
 *      product won; Sub-BOM lines and packaging lines dropped).
 *   B2 demand was never netted against open runs: the same orders were planned
 *      three times on 2026-11-11.
 *   B3 shortages ignored packaging and text-only lines (looked up by id, type
 *      ingredient only) and showed their full requirement as short.
 *   B4 a typed planned quantity did not scale ingredients when the multiplier
 *      field (default 1) was also sent.
 *   B5 plan -> production runs: server recomputes quantity/BOM, refuses unusable
 *      BOMs, never plans covered demand twice, schedules and audits the run.
 *   B6 store-run completion (consumption without finished-goods receipt) retired.
 *
 * Family A: no network, no database, no credentials, no writes.
 */
import { register } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

register("./support/session-security-test-hook.mjs", import.meta.url);
const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const imp = (p) => import(pathToFileURL(path.join(ROOT, p)).href);

const { buildBomCompletenessReport, bomLinkRejection, normaliseUnit, getBomStatusByProduct } = await imp("src/lib/vyron-bom-completeness.ts");
const { assertProductBomLinkAllowed, deleteIngredient } = await imp("src/lib/vyron-cost-master-data.ts");
const { buildProductBomMap, applyPlanningContext, buildIngredientRequirements, enrichIngredientShortages } = await imp(
  "src/lib/vyron-store-production-planning.ts"
);
const { createProductionRun } = await imp("src/lib/vyron-manufacturing.ts");
const { parsePlanRunsRequest, planRowRefusal, planRowWarning, createProductionRunsFromPlan } = await imp("src/lib/vyron-production-plan-runs.ts");
const { STORE_RUN_COMPLETION_RETIRED } = await imp("src/lib/vyron-inventory-transactions.ts");

let pass = 0, fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) pass++;
  else fail++;
  console.log(`  ${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : `  — ${JSON.stringify(detail)}`}`);
};
const near = (a, b, eps = 0.005) => Math.abs(a - b) < eps;
const throwsWith = async (fn, re) => {
  try {
    await fn();
    return false;
  } catch (e) {
    return re.test(String(e?.message || e));
  }
};

/* ------------------------------------------------------------ fixtures */
const CO = "co-a";
const OTHER = "co-b";
const P = (id, name, extra = {}) => ({
  id, company_id: CO, product_name: name, category: "Pies", sku: null, selling_price: 20, total_cost: 8,
  updated_at: "2026-11-01", status: "Active", product_status: "Active", linked_bom_id: null, ...extra,
});
const B = (id, name, productId, extra = {}) => ({
  id, company_id: CO, bom_name: name, product_id: productId, finished_product_id: null, total_cost: 0, cost_per_unit: 0,
  yield_qty: 1, yield_unit: "unit", status: "Approved", bom_purpose: "Finished Good", updated_at: "2026-11-01", ...extra,
});
const Ln = (id, bomId, ingredientId, qty, unitCost, name, extra = {}) => ({
  id, company_id: CO, bom_id: bomId, ingredient_id: ingredientId, child_bom_id: null, line_name: name, line_type: "Ingredient",
  quantity: qty, unit: "kg", unit_cost: unitCost, line_cost: qty * unitCost, wastage_percent: 0, sort_order: 0, ...extra,
});
const ING = (id, name, cost, unit = "kg") => ({ id, company_id: CO, ingredient_name: name, purchase_cost: cost, true_unit_cost: cost, recipe_unit: unit });
const STK = (id, entityId, name, unit, cost, qoh, type = "ingredient") => ({
  id, company_id: CO, entity_id: entityId, entity_type: type, description: name, unit, current_cost: cost, average_cost: cost, qty_on_hand: qoh, is_active: true,
});

/* ======================================================== BOM REPORTING */
console.log("A1 BOM cost is per unit (batch cost / yield)");
{
  // 16-line batch of 266 units, as Creamy Spinach and Feta 280g. Two lines suffice.
  const products = [P("p-batch", "Creamy Spinach and Feta 280g", { total_cost: 11.26 })];
  const boms = [B("b-batch", "Creamy Spinach and Feta 280g", "p-batch", { yield_qty: 266, total_cost: 2995.05, cost_per_unit: 11.2596 })];
  const bomLines = [Ln("l1", "b-batch", "spinach", 100, 20.0, "Spinach"), Ln("l2", "b-batch", "feta", 25, 39.802, "Feta")];
  const ingredients = [ING("spinach", "Spinach", 20), ING("feta", "Feta", 39.802)];
  const r = buildBomCompletenessReport({ products, boms, bomLines, ingredients, sales: [] }).rows[0];
  check("batch cost = sum of lines (2,995.05)", near(r.bomBatchCost, 2995.05), r.bomBatchCost);
  check("yield carried on the row (266)", r.bomYieldQty === 266, r.bomYieldQty);
  check("per-unit BOM cost = 2,995.05 / 266 = 11.2596", near(r.bomCost, 11.2596, 0.0001), r.bomCost);
  check("variance against product cost is ~0, not +2,983.79", Math.abs(r.costVariance) < 0.01, r.costVariance);
  check("still COMPLETE (classification unchanged)", r.bomStatus === "COMPLETE", r.bomStatus);

  const empty = buildBomCompletenessReport({
    products: [P("p-e", "Empty Batch")],
    boms: [B("b-e", "Empty Batch", "p-e", { yield_qty: 10, total_cost: 50, cost_per_unit: 0 })],
    bomLines: [], ingredients: [], sales: [],
  }).rows[0];
  check("stated cost with no cost_per_unit is total / yield (5.00 per unit)", empty.exceptions[0].message.includes("5.00 per unit"), empty.exceptions[0].message);
  const yield1 = buildBomCompletenessReport({
    products: [P("p-1", "One Pie", { total_cost: 10 })], boms: [B("b-1", "One Pie", "p-1")],
    bomLines: [Ln("x", "b-1", "spinach", 0.5, 20, "Spinach")], ingredients: [ING("spinach", "Spinach", 20)], sales: [],
  }).rows[0];
  check("yield 1 unchanged (bomCost = batch cost = 10)", near(yield1.bomCost, 10) && near(yield1.bomBatchCost, 10), yield1.bomCost);
}

console.log("A2 deleted ingredient: where production deducts it, and what to relink to");
{
  const products = [P("p-sauce", "Echt Hot Chili Sauce")];
  const boms = [B("b-sauce", "Echt Hot Chili Sauce", "p-sauce")];
  const bomLines = [
    Ln("g", "b-sauce", "garlic-old", 0.002, 35.09, "Crushed Garlic", { unit: "Bucket" }),
    Ln("o", "b-sauce", "onion-old", 0.006, 35.99, "Onions"),
    Ln("z", "b-sauce", "ghost", 0.01, 5, "Ghost Spice"),
    Ln("ok", "b-sauce", "chilli", 0.1, 50, "Chilli"),
  ];
  const ingredients = [ING("garlic-new", "Crushed Garlic", 35.09), ING("chilli", "Chilli", 50)];
  const stockItems = [
    STK("s-g", "garlic-old", "Crushed Garlic", "Bucket", 35.09, 0),
    STK("s-o", "onion-old", "Onions", "kg", 35.99, 0),
    STK("s-c", "chilli", "Chilli", "kg", 50, 3),
  ];
  const r = buildBomCompletenessReport({ products, boms, bomLines, ingredients, stockItems, sales: [] }).rows[0];
  const g = r.lines.find((l) => l.lineId === "g");
  const o = r.lines.find((l) => l.lineId === "o");
  const z = r.lines.find((l) => l.lineId === "z");
  check("still MISSING COMPONENT (master data really is broken)", r.bomStatus === "MISSING COMPONENT", r.bomStatus);
  check("line resolved to the stock item production deducts from", g.stockItemId === "s-g" && g.stockItemName === "Crushed Garlic", g);
  check("problem says production still deducts it (not 'can no longer be deducted')", g.problems[0].includes("still deducts") && !g.problems[0].includes("can no longer be repriced or deducted"), g.problems[0]);
  check("same-name current ingredient named as relink target", g.relinkCandidate?.id === "garlic-new", g.relinkCandidate);
  check("no relink target when no current ingredient has the name", o.relinkCandidate === null, o.relinkCandidate);
  check("no stock item -> says it cannot be deducted", z.stockItemId === null && z.problems[0].includes("cannot deduct"), z.problems[0]);
  const ex = r.exceptions.find((e) => e.code === "DELETED_INGREDIENT");
  check("exception lists relink target and stock state per line", ex.message.includes("relink to current \"Crushed Garlic\" garlic-new") && ex.message.includes("no stock item"), ex.message);
  const noStock = buildBomCompletenessReport({ products, boms, bomLines, ingredients, sales: [] }).rows[0];
  check("without stock items loaded, no stock claim either way", noStock.lines.find((l) => l.lineId === "g").problems[0].includes("can no longer be repriced from the ingredient master"), noStock.lines[0].problems[0]);
}

console.log("A3 an ingredient used on a BOM cannot be deleted");
{
  const db = fakeDb({
    vyron_cost_bom_lines: [Ln("u1", "b-x", "flour", 1, 1, "Flour"), Ln("u2", "b-y", "flour", 1, 1, "Flour"), { ...Ln("u3", "b-z", "flour", 1, 1, "Flour"), company_id: OTHER }],
    vyron_cost_boms: [B("b-x", "Pie X", null), B("b-y", "Pie Y", null)],
    vyron_cost_ingredients: [ING("flour", "Flour", 10), ING("salt", "Salt", 5), { ...ING("flour-b", "Flour", 10), company_id: OTHER }],
  });
  const refused = await deleteIngredient(db, CO, "flour").then(() => null, (e) => e);
  check("refused with 409", refused?.status === 409, refused?.message);
  check("message names the BOMs and line count", /2 BOM line\(s\) in 2 BOM\(s\) \(Pie X, Pie Y\)/.test(refused?.message || ""), refused?.message);
  check("ingredient row NOT deleted", db.tables.vyron_cost_ingredients.some((i) => i.id === "flour"));
  await deleteIngredient(db, CO, "salt");
  check("an unused ingredient is still deleted", !db.tables.vyron_cost_ingredients.some((i) => i.id === "salt"));
  await deleteIngredient(db, OTHER, "flour-b").then(() => null, () => null);
  check("another tenant's BOM lines are not counted against it (company scoped)", !db.tables.vyron_cost_ingredients.some((i) => i.id === "flour-b"));
}

console.log("A4 a product cannot be linked to another product's BOM");
{
  const owner = { id: "p-roll", product_name: "Boerewors Sausage Roll 160g", status: "Active", product_status: "Active" };
  const rollBom = B("b-roll", "Boerewors Sausage Roll 160g", "p-roll");
  check("serviettes on the sausage roll BOM: rejected", !!bomLinkRejection(rollBom, { id: null, product_name: "2Ply Serviettes" }, owner));
  check("the owner itself: allowed", bomLinkRejection(rollBom, { id: "p-roll", product_name: "Boerewors Sausage Roll 160g" }, owner) === null);
  check("a product carrying the BOM's name: allowed", bomLinkRejection(rollBom, { id: "p-dup", product_name: "boerewors sausage roll 160g" }, owner) === null);
  check("owner archived: allowed", bomLinkRejection(rollBom, { id: "p-x", product_name: "X" }, { ...owner, status: "Archived" }) === null);
  check("unowned BOM: allowed", bomLinkRejection(B("b-free", "Free", null), { id: "p-x", product_name: "X" }, null) === null);
  check("Sub-BOM: rejected", /Sub-BOM/.test(bomLinkRejection(B("b-sub", "Filling", null, { bom_purpose: "Sub-BOM" }), { id: "p-x", product_name: "X" }, null) || ""));
  check("archived BOM: rejected", /archived/.test(bomLinkRejection(B("b-old", "Old", null, { status: "Archived" }), { id: "p-x", product_name: "X" }, null) || ""));

  const db = fakeDb({
    vyron_cost_boms: [rollBom, { ...B("b-foreign", "Foreign", null), company_id: OTHER }],
    vyron_cost_products: [P("p-roll", "Boerewors Sausage Roll 160g")],
    vyron_cost_recipes: [],
  });
  const e1 = await assertProductBomLinkAllowed(db, CO, { id: null, product_name: "Bamboo Boat SP9" }, "b-roll").then(() => null, (e) => e);
  check("API guard refuses with 409 and names the owner", e1?.status === 409 && e1.message.includes("Boerewors Sausage Roll 160g"), e1?.message);
  const e2 = await assertProductBomLinkAllowed(db, CO, { id: null, product_name: "X" }, "b-foreign").then(() => null, (e) => e);
  check("another tenant's BOM is 'not found' (400)", e2?.status === 400, e2?.message);
  const ok = await assertProductBomLinkAllowed(db, CO, { id: "p-roll", product_name: "Boerewors Sausage Roll 160g" }, "b-roll").then(() => true, () => false);
  check("the owner may link its own BOM", ok);

  // The report explains an inherited cost.
  const r = buildBomCompletenessReport({
    products: [P("p-roll", "Boerewors Sausage Roll 160g"), P("p-serv", "2Ply Serviettes", { linked_bom_id: "b-roll", total_cost: 6.99 })],
    boms: [{ ...rollBom, cost_per_unit: 6.99, total_cost: 6.99 }],
    bomLines: [Ln("r1", "b-roll", "beef", 0.1, 69.9, "Beef")],
    ingredients: [ING("beef", "Beef", 69.9)], sales: [],
  }).rows.find((x) => x.productId === "p-serv");
  const ex = r.exceptions.find((e) => e.code === "LINKED_TO_OTHER_PRODUCT");
  check("serviettes stay NO BOM", r.bomStatus === "NO BOM", r.bomStatus);
  check("reason says the product's cost IS the other BOM's cost", ex?.message.includes("The product's cost (6.99) is that BOM's cost"), ex?.message);
}

console.log("A5 unit and pack-cost divergence (informational only)");
{
  check("unit aliases: lt = litre = l; units = each; KG = kg", normaliseUnit("lt") === "l" && normaliseUnit("Litres") === "l" && normaliseUnit("units") === "each" && normaliseUnit(" KG ") === "kg");
  const products = [P("p-jar", "Echt Pistachio Pesto")];
  const boms = [B("b-jar", "Echt Pistachio Pesto", "p-jar")];
  const bomLines = [
    Ln("jar", "b-jar", "jars", 1, 9.59, "Consol 260ml jars", { unit: "box" }),
    Ln("basil", "b-jar", "basil", 0.012, 749.5, "Basil"),
    Ln("oil", "b-jar", "oil", 0.05, 30, "Olive Oil", { unit: "lt" }),
    Ln("salt", "b-jar", "salt", 0.01, 6, "Salt", { unit: "g" }),
  ];
  const ingredients = [ING("jars", "Consol 260ml jars", 230.02, "box"), ING("basil", "Basil", 14.99), ING("oil", "Olive Oil", 30, "l"), ING("salt", "Salt", 6)];
  const stockItems = [STK("s1", "jars", "Consol 260ml jars", "box", 230.02, 10), STK("s2", "basil", "Basil", "kg", 14.99, 1), STK("s3", "oil", "Olive Oil", "Litre", 30, 5), STK("s4", "salt", "Salt", "kg", 6, 5)];
  const r = buildBomCompletenessReport({ products, boms, bomLines, ingredients, stockItems, sales: [] }).rows[0];
  const cost = r.exceptions.find((e) => e.code === "COST_DIVERGES");
  const unit = r.exceptions.find((e) => e.code === "UNIT_MISMATCH");
  check("jar priced per jar against a per-box item is flagged", cost?.lineIds.includes("jar"), cost);
  check("basil at 50x the master cost is flagged", cost?.lineIds.includes("basil"), cost);
  check("oil (lt vs Litre) is NOT a unit mismatch", !unit?.lineIds.includes("oil"), unit);
  check("salt in g against a kg stock item IS a unit mismatch", unit?.lineIds.includes("salt"), unit);
  check("neither drives the classification (still COMPLETE)", r.bomStatus === "COMPLETE" && !cost.drivesClassification && !unit.drivesClassification, r.bomStatus);
}

/* ================================================== PRODUCTION PLANNING */
console.log("B1 planning uses the report's BOM resolution");
{
  const products = [
    P("p-roll", "Sausage Roll"),
    P("p-serv", "Serviettes", { linked_bom_id: "b-roll" }),
    P("p-pie", "Pie"),
    P("p-none", "No Bom Pie"),
  ];
  const boms = [
    B("b-roll", "Sausage Roll", "p-roll"),
    B("b-pie", "Pie", "p-pie", { yield_qty: 2 }),
    B("b-fill", "Filling", null, { bom_purpose: "Sub-BOM", yield_qty: 4 }),
  ];
  const bomLines = [
    Ln("r1", "b-roll", "beef", 0.1, 100, "Beef"),
    Ln("p1", "b-pie", "flour", 0.4, 10, "Flour"),
    Ln("p2", "b-pie", null, 1, 2, "Pie Box", { line_type: "Packaging" }),
    Ln("p3", "b-pie", null, 2, 0, "Filling", { line_type: "Sub-BOM", child_bom_id: "b-fill" }),
    Ln("p4", "b-pie", null, 1, 5, "Baker", { line_type: "Labour" }),
    Ln("f1", "b-fill", "beef", 1, 100, "Beef"),
  ];
  const ingredients = [ING("beef", "Beef", 100), ING("flour", "Flour", 10)];
  const report = buildBomCompletenessReport({ products, boms, bomLines, ingredients, sales: [] });
  const rows = new Map(report.rows.map((r) => [r.productId, r]));
  const map = buildProductBomMap(rows, { boms, bomLines });
  check("serviettes (linked to the roll's BOM) get NO BOM in planning", !map.has("p-serv"));
  check("product without BOM is absent", !map.has("p-none"));
  check("the roll plans from its own BOM", map.get("p-roll")?.bom.id === "b-roll");
  const pie = map.get("p-pie");
  check("Sub-BOM line expanded into its ingredients (2 x 1 / yield 4 = 0.5 beef)", pie.lines.some((l) => l.ingredient_id === "beef" && near(l.quantity, 0.5)), pie.lines);

  const req = buildIngredientRequirements([{ product_id: "p-pie", planned_qty: 10 }], map);
  const by = Object.fromEntries(req.map((r) => [r.ingredient_name, r.required_qty]));
  check("flour = 0.4 x 10 / yield 2 = 2", near(by.Flour, 2), by);
  check("packaging planned (1 x 10 / 2 = 5 boxes)", near(by["Pie Box"], 5), by);
  check("Sub-BOM beef planned (0.5 x 10 / 2 = 2.5)", near(by["Beef (via Filling)"], 2.5), by);
  check("labour is not a material requirement", !("Baker" in by), by);
  const wasted = buildIngredientRequirements([{ product_id: "p-roll", planned_qty: 10 }], new Map([["p-roll", { bom: { yield_qty: 1 }, lines: [{ ...bomLines[0], wastage_percent: 10 }] }]]));
  check("line wastage applied (0.1 x 10 x 1.1 = 1.1)", near(wasted[0].required_qty, 1.1), wasted);
}

console.log("B2 demand is netted against open production runs");
{
  const row = (id, req) => ({ product_id: id, product_name: id, required_qty: req, planned_qty: req, unit_cost: 2, total_cost: req * 2, store_contributions: [] });
  const bomRow = (id, status, usable) => ({ productId: id, bomId: `b-${id}`, bomName: `B ${id}`, bomStatus: status, usableBom: usable, classification: status === "COMPLETE" ? "VERIFIED_COMPLETE" : "INCOMPLETE", classificationReason: `${status}: reason` });
  const out = applyPlanningContext(
    [row("a", 100), row("b", 100), row("c", 40), row("d", 5)],
    new Map([["a", bomRow("a", "COMPLETE", true)], ["b", bomRow("b", "COMPLETE", true)], ["c", bomRow("c", "MISSING COMPONENT", true)]]),
    new Map([["a", 30], ["b", 150]]),
    new Map([["a", 12]])
  );
  const [a, b, c, d] = out;
  check("100 required, 30 in open runs -> 70 planned", a.planned_qty === 70 && a.open_run_qty === 30, a);
  check("cost follows the planned quantity (70 x 2)", a.total_cost === 140, a.total_cost);
  check("already covered -> 0 planned (never negative)", b.planned_qty === 0, b);
  check("FG on hand shown, not netted", a.fg_on_hand === 12 && c.fg_on_hand === null);
  check("usable but incomplete BOM carries its reason", c.bom_usable && c.bom_status === "MISSING COMPONENT" && c.bom_reason.includes("reason"), c);
  check("inactive product: not usable, explained", d.bom_usable === false && d.bom_status === "PRODUCT NOT ACTIVE", d);
}

console.log("B3 shortages use the stock item production deducts from");
{
  const db = fakeDb({
    vyron_cost_stock_items: [
      STK("s1", "flour", "Flour", "kg", 10, 5),
      STK("s2", "box-id", "Pie Box", "each", 2, 100, "packaging"),
      STK("s3", null, "Text Salt", "kg", 1, 3),
      { ...STK("s4", "flour", "Flour", "kg", 10, 999), company_id: OTHER },
    ],
  });
  const out = await enrichIngredientShortages(db, CO, [
    { ingredient_id: "flour", ingredient_name: "Flour", required_qty: 8, unit: "kg" },
    { ingredient_id: "box-id", ingredient_name: "Pie Box", required_qty: 50, unit: "each" },
    { ingredient_id: null, ingredient_name: "text salt", required_qty: 1, unit: "kg" },
    { ingredient_id: null, ingredient_name: "Unknown", required_qty: 1, unit: "kg" },
  ]);
  check("flour short by 3 (8 - 5); other tenant's 999 not counted", out[0].shortfall === 3 && out[0].available_qty === 5, out[0]);
  check("packaging found by id (no false shortage)", out[1].has_shortage === false, out[1]);
  check("text-only line found by name (no false shortage)", out[2].has_shortage === false && out[2].available_qty === 3, out[2]);
  check("unknown item still short", out[3].has_shortage === true, out[3]);
}

console.log("B4 planned quantity scales ingredients");
{
  const mk = () =>
    fakeDb({
      vyron_cost_boms: [B("b-pie", "Pie", "p-pie", { yield_qty: 1 })],
      vyron_cost_bom_lines: [Ln("l1", "b-pie", "flour", 0.25, 10, "Flour")],
      vyron_cost_products: [P("p-pie", "Pie")],
    });
  const db = mk();
  await createProductionRun(db, CO, { bom_id: "b-pie", planned_qty: 100, created_by: "t" });
  const run = db.tables.vyron_cost_production_runs[0];
  const line = db.tables.vyron_cost_production_run_lines[0];
  check("100 planned -> multiplier 100", Number(run.batch_multiplier) === 100 && Number(run.planned_qty) === 100, run);
  check("ingredient line scaled to 25 kg (0.25 x 100), not 0.25", near(Number(line.planned_qty), 25), line);
  const refused = await throwsWith(() => createProductionRun(mk(), CO, { bom_id: "b-pie", planned_qty: 100, batch_multiplier: 1, created_by: "t" }), /does not match/);
  check("planned 100 with multiplier 1 is refused, not silently costed as 1 unit", refused);
  const db2 = mk();
  await createProductionRun(db2, CO, { bom_id: "b-pie", planned_qty: 100, batch_multiplier: 100, created_by: "t" });
  check("consistent planned + multiplier accepted", Number(db2.tables.vyron_cost_production_runs[0].planned_qty) === 100);
  const db3 = mk();
  await createProductionRun(db3, CO, { bom_id: "b-pie", batch_multiplier: 3, created_by: "t" });
  check("multiplier alone still works (3 batches of 1 = 3)", Number(db3.tables.vyron_cost_production_runs[0].planned_qty) === 3);
}

console.log("B5 plan -> production runs");
{
  check("request: product ids required", await throwsWith(async () => parsePlanRunsRequest({ product_ids: [] }), /at least one/));
  check("request: bad date refused", await throwsWith(async () => parsePlanRunsRequest({ product_ids: ["a"], planned_date: "02/12/2026" }), /date/));
  const parsed = parsePlanRunsRequest({ product_ids: ["a", "a", " b "], planned_date: "2026-12-03", lines: [{ unit_cost: 0 }] });
  check("request: ids de-duplicated, browser lines/costs ignored", parsed.productIds.join() === "a,b" && !("lines" in parsed), parsed);
  check("refusal: no usable BOM", /No usable BOM/.test(planRowRefusal({ bom_usable: false, bom_status: "NO BOM", bom_reason: "x", planned_qty: 5 })));
  check("refusal: covered by open runs", /Already covered/.test(planRowRefusal({ bom_usable: true, bom_id: "b", planned_qty: 0, open_run_qty: 10, required_qty: 10 })));
  check("warning: overridden BOM", /overridden/.test(planRowWarning({ bom_classification: "OVERRIDDEN", bom_status: "EMPTY BOM" })));
  check("no warning for COMPLETE", planRowWarning({ bom_classification: "VERIFIED_COMPLETE", bom_status: "COMPLETE" }) === null);

  // End to end against the in-memory database: demand -> plan -> runs -> re-plan.
  const db = fakeDb({
    vyron_cost_products: [P("p-pie", "Pie"), P("p-serv", "Serviettes", { linked_bom_id: "b-pie" }), { ...P("p-x", "Foreign Pie"), company_id: OTHER }],
    vyron_cost_boms: [B("b-pie", "Pie", "p-pie"), { ...B("b-x", "Foreign Pie", "p-x"), company_id: OTHER }],
    vyron_cost_bom_lines: [Ln("l1", "b-pie", "flour", 0.25, 10, "Flour"), { ...Ln("lx", "b-x", "flour", 1, 1, "Flour"), company_id: OTHER }],
    vyron_cost_ingredients: [ING("flour", "Flour", 10)],
    vyron_cost_stock_items: [STK("s-flour", "flour", "Flour", "kg", 10, 100)],
    vyron_customer_sales_orders: [
      { id: "so1", company_id: CO, order_number: "SO-1", customer_id: "c1", customer_name: "Shop", requested_delivery_date: "2026-12-05", status: "Approved" },
      { id: "sox", company_id: OTHER, order_number: "SO-X", customer_id: "c9", customer_name: "Other", requested_delivery_date: "2026-12-05", status: "Approved" },
    ],
    vyron_customer_sales_order_lines: [
      { id: "sl1", company_id: CO, sales_order_id: "so1", product_id: "p-pie", description: "Pie", quantity: 40, invoiced_qty: 0 },
      { id: "sl2", company_id: CO, sales_order_id: "so1", product_id: "p-serv", description: "Serviettes", quantity: 10, invoiced_qty: 0 },
      { id: "slx", company_id: OTHER, sales_order_id: "sox", product_id: "p-x", description: "Foreign Pie", quantity: 99, invoiced_qty: 0 },
    ],
    vyron_cost_store_orders: [],
    vyron_bom_completeness_overrides: [],
  });
  const res = await createProductionRunsFromPlan(db, CO, { productIds: ["p-pie", "p-serv", "p-x"], plannedDate: "2026-12-03" }, "Planner");
  const run = db.tables.vyron_cost_production_runs.find((r) => r.product_id === "p-pie");
  check("one run created for the pie", res.created.length === 1 && res.created[0].productId === "p-pie", res);
  check("run quantity from the server's plan (40), BOM = the pie's own", run && Number(run.planned_qty) === 40 && run.bom_id === "b-pie", run);
  check("scheduled: planned date set, due = requested delivery date", run.planned_date === "2026-12-03" && run.due_date === "2026-12-05" && res.created[0].scheduled, run);
  check("original planned date kept for re-scheduling history", run.original_planned_date === "2026-12-03", run);
  check("serviettes skipped with the report's reason", res.skipped.some((s) => s.productId === "p-serv" && /No usable BOM/.test(s.reason)), res.skipped);
  check("another tenant's product has no demand here", res.skipped.some((s) => s.productId === "p-x" && /No open order demand/.test(s.reason)), res.skipped);
  check("audit 'Created From Production Plan' written", db.tables.vyron_cost_production_audit_log.some((a) => a.event_type === "Created From Production Plan" && a.production_run_id === run.id));
  check("ingredients for 40 pies (10 kg flour)", near(Number(db.tables.vyron_cost_production_run_lines.find((l) => l.production_run_id === run.id).planned_qty), 10));
  const again = await createProductionRunsFromPlan(db, CO, { productIds: ["p-pie"], plannedDate: "2026-12-03" }, "Planner");
  check("repeating the action plans nothing (demand already covered)", again.created.length === 0 && /Already covered/.test(again.skipped[0]?.reason || ""), again);
  check("still exactly one run for the pie", db.tables.vyron_cost_production_runs.filter((r) => r.product_id === "p-pie").length === 1);
  const status = await getBomStatusByProduct(db, CO);
  check("BOM status read is company scoped", !status.rows.has("p-x") && status.rows.has("p-pie"));
}

console.log("B7 orders awaiting approval are planned only when asked, and labelled");
{
  const { consolidateStoreOrderDemand } = await imp("src/lib/vyron-store-production-planning.ts");
  const db = fakeDb({
    vyron_cost_store_orders: [],
    vyron_cost_products: [P("p-pie", "Pie")],
    vyron_customer_sales_orders: [
      { id: "a", company_id: CO, order_number: "SO-A", customer_id: "c1", customer_name: "Shop", requested_delivery_date: "2026-12-05", status: "Approved" },
      { id: "w", company_id: CO, order_number: "SO-W", customer_id: "c1", customer_name: "Shop", requested_delivery_date: "2026-12-04", status: "Awaiting Approval" },
      { id: "d", company_id: CO, order_number: "SO-D", customer_id: "c1", customer_name: "Shop", requested_delivery_date: "2026-12-04", status: "Draft" },
    ],
    vyron_customer_sales_order_lines: [
      { id: "1", company_id: CO, sales_order_id: "a", product_id: "p-pie", description: "Pie", quantity: 10, invoiced_qty: 0 },
      { id: "2", company_id: CO, sales_order_id: "w", product_id: "p-pie", description: "Pie", quantity: 5, invoiced_qty: 0 },
      { id: "3", company_id: CO, sales_order_id: "d", product_id: "p-pie", description: "Pie", quantity: 7, invoiced_qty: 0 },
    ],
  });
  const off = await consolidateStoreOrderDemand(db, CO, {});
  const on = await consolidateStoreOrderDemand(db, CO, { includeAwaitingApproval: true });
  check("default: approved only (10)", off[0].required_qty === 10, off);
  check("option on: + awaiting approval (15); drafts never", on[0].required_qty === 15, on);
  check("unapproved contribution labelled and kept apart", on[0].store_contributions.some((c) => c.store_name === "Shop (awaiting approval)" && c.quantity === 5), on[0].store_contributions);
  check("request carries the option", parsePlanRunsRequest({ product_ids: ["a"], include_awaiting_approval: true }).includeAwaitingApproval === true && parsePlanRunsRequest({ product_ids: ["a"], include_awaiting_approval: "yes" }).includeAwaitingApproval === false);
}

console.log("B6 store-run completion retired");
check("explains where completion now happens", /Create production runs from the Production Plan/.test(STORE_RUN_COMPLETION_RETIRED));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

/* ================================================ in-memory Supabase */
function fakeDb(seed) {
  const tables = Object.fromEntries(Object.entries(seed).map(([k, v]) => [k, v.map((r) => ({ ...r }))]));
  let seq = 0;
  const table = (name) => (tables[name] ||= []);
  function from(name) {
    const filters = [];
    let order = null;
    let range = null;
    let mode = "select";
    let payload = null;
    let returning = false;
    let countMode = false;
    let headOnly = false;
    const q = {
      select(_cols, opts) {
        if (mode === "select") {
          countMode = opts?.count === "exact";
          headOnly = !!opts?.head;
        } else returning = true;
        return q;
      },
      insert(rows) { mode = "insert"; payload = Array.isArray(rows) ? rows : [rows]; return q; },
      update(patch) { mode = "update"; payload = patch; return q; },
      delete() { mode = "delete"; return q; },
      upsert(rows) { mode = "insert"; payload = Array.isArray(rows) ? rows : [rows]; return q; },
      eq(c, v) { filters.push((r) => r[c] === v); return q; },
      neq(c, v) { filters.push((r) => r[c] !== v); return q; },
      gte(c, v) { filters.push((r) => r[c] >= v); return q; },
      lte(c, v) { filters.push((r) => r[c] <= v); return q; },
      in(c, vs) { filters.push((r) => vs.includes(r[c])); return q; },
      is(c, v) { filters.push((r) => (r[c] ?? null) === v); return q; },
      not(c, op, v) { filters.push((r) => !(op === "is" ? (r[c] ?? null) === v : r[c] === v)); return q; },
      ilike(c, v) { filters.push((r) => String(r[c] ?? "").toLowerCase() === String(v).toLowerCase()); return q; },
      order(c) { order = c; return q; },
      range(a, b) { range = [a, b]; return q; },
      limit(n) { range = [0, n - 1]; return q; },
      maybeSingle() { return run().then((res) => ({ data: res.data?.[0] ?? null, error: res.error })); },
      single() { return run().then((res) => ({ data: res.data?.[0] ?? null, error: res.data?.length ? null : { message: "no rows" } })); },
      then(resolve, reject) { return run().then(resolve, reject); },
    };
    async function run() {
      const rows = table(name);
      if (mode === "insert") {
        // Production runs carry the schedule columns the 2026-11-24 migration added (null until set).
        const defaults = name === "vyron_cost_production_runs" ? { planned_date: null, original_planned_date: null, due_date: null } : {};
        const inserted = payload.map((r) => ({ id: r.id ?? `${name}-${++seq}`, created_at: new Date().toISOString(), ...defaults, ...r }));
        rows.push(...inserted);
        return { data: returning ? inserted : null, error: null };
      }
      const hit = rows.filter((r) => filters.every((f) => f(r)));
      if (mode === "update") {
        for (const r of hit) Object.assign(r, payload);
        return { data: returning ? hit : null, error: null };
      }
      if (mode === "delete") {
        tables[name] = rows.filter((r) => !hit.includes(r));
        return { data: null, error: null };
      }
      let out = hit;
      if (order) out = [...out].sort((a, b) => String(a[order] ?? "").localeCompare(String(b[order] ?? "")));
      const count = out.length;
      if (range) out = out.slice(range[0], range[1] + 1);
      out = out.slice(0, 1000);
      return { data: headOnly ? null : out.map((r) => ({ ...r })), error: null, count: countMode ? count : null };
    }
    return q;
  }
  return { from, tables, rpc: async () => ({ data: null, error: null }) };
}
