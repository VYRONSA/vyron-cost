import type { SupabaseClient } from "@supabase/supabase-js";
import { checkProductionMinimums, describeMinimumBlock } from "@/lib/vyron-production-minimums";
import { ACTUAL_OUTPUT_RECORDED_EVENT } from "@/lib/vyron-production-actuals";
import { calcLineCost, type BomHeader, type BomLine } from "@/lib/vyron-cost-bom-data";
import { VYRON_DEFAULT_TENANT_ID } from "@/lib/vyron-documents";
import {
  findOrCreateStockItem,
  postStockMovement,
  writeInventoryAudit,
  type StockEntityType,
} from "@/lib/vyron-inventory";
import { postInventoryTransaction } from "@/lib/vyron-inventory-transactions";
import { explodeBomLines } from "@/lib/vyron-cost-sub-boms";
import { MAX_AUTOMATIC_COST_RATIO } from "@/lib/vyron-supplier-cost-guard";

/**
 * Thrown when a completed run cannot be safely reversed because the finished
 * goods it produced are no longer available (sold, transferred, consumed or
 * otherwise issued). Carries the produced / available / shortfall figures so
 * the caller can show a precise, non-destructive blocking message. The reversal
 * never silently creates negative stock.
 */
export class ManufactureReversalBlockedError extends Error {
  details: Record<string, unknown>;
  constructor(message: string, details: Record<string, unknown>) {
    super(message);
    this.name = "ManufactureReversalBlockedError";
    this.details = details;
  }
}

// "Completing" is transient: one completion request holds the run while it posts stock (see completeProductionRun).
export const PRODUCTION_STATUSES = ["Planned", "Approved", "In Production", "Completing", "Completed", "Cancelled", "Reversed"] as const;
export type ProductionStatus = (typeof PRODUCTION_STATUSES)[number];

export const WASTE_REASONS = ["Production Error", "Damage", "Spoilage", "Shrinkage", "Other"] as const;
export const OVERHEAD_TYPES = ["Electricity", "Rent", "Factory Overheads"] as const;
export const ALLOCATION_METHODS = ["Per Unit", "Per Run", "Percentage"] as const;

export type StockShortage = {
  ingredient: string;
  lineType: string;
  required: number;
  available: number;
  shortfall: number;
  unit: string;
};

export type ProductionRunRow = {
  id: string;
  company_id: string;
  run_number: string;
  bom_id: string | null;
  recipe_id: string | null;
  product_id: string | null;
  bom_name_snapshot: string;
  product_name_snapshot: string | null;
  status: ProductionStatus;
  batch_multiplier: number;
  planned_qty: number;
  actual_qty: number;
  yield_pct: number;
  yield_status: string | null;
  wastage_pct: number;
  ingredient_cost: number;
  packaging_cost: number;
  labour_cost: number;
  overhead_cost: number;
  ingredient_waste_value: number;
  packaging_waste_value: number;
  total_production_cost: number;
  cost_per_unit: number;
  planned_cost: number;
  actual_cost: number;
  cost_variance_pct: number;
  planned_usage_value: number;
  actual_usage_value: number;
  usage_variance_pct: number;
  production_efficiency_pct: number;
  stock_override: boolean;
  stock_override_by: string | null;
  stock_override_reason: string | null;
  notes: string | null;
  created_by: string | null;
  approved_by: string | null;
  started_by: string | null;
  completed_by: string | null;
  approved_at: string | null;
  started_at: string | null;
  completed_at: string | null;
  created_at: string;
  lines?: ProductionRunLineRow[];
  labour?: ProductionLabourRow[];
  overhead?: ProductionOverheadRow[];
  wastage?: ProductionWastageRow[];
  audit?: ProductionAuditRow[];
};

export type ProductionRunLineRow = {
  id: string;
  line_type: string;
  ingredient_id: string | null;
  stock_item_id: string | null;
  line_name: string;
  unit: string;
  planned_qty: number;
  actual_qty: number;
  unit_cost: number;
  planned_value: number;
  actual_value: number;
};

export type ProductionLabourRow = {
  id: string;
  description: string;
  hours: number;
  rate: number;
  labour_cost: number;
};

export type ProductionOverheadRow = {
  id: string;
  overhead_type: string;
  allocation_method: string;
  amount: number;
  percent_value: number | null;
  allocated_cost: number;
};

export type ProductionWastageRow = {
  id: string;
  waste_category: string;
  line_name: string;
  waste_qty: number;
  waste_value: number;
  waste_reason: string;
};

export type ProductionAuditRow = {
  id: string;
  event_type: string;
  actor: string | null;
  field_name: string | null;
  old_value: string | null;
  new_value: string | null;
  detail: string | null;
  created_at: string;
};

function round2(n: number) {
  return Math.round(n * 100) / 100;
}
function round4(n: number) {
  return Math.round(n * 10000) / 10000;
}

/**
 * Quantities are stored to six decimals, and recipes genuinely use them —
 * 0.006250 kg of salmon is not 0.0063. Rounding a quantity to four decimals
 * consumes the wrong amount of stock, so quantity maths rounds at six.
 * Money keeps round2/round4; this is only for quantities.
 */
function roundQty(n: number) {
  return Math.round(n * 1000000) / 1000000;
}

/** Unit costs are stored to eight decimals (R1.7414892 is a real rate). */
function roundCost(n: number) {
  return Math.round(n * 100000000) / 100000000;
}

/**
 * line_type casing is not consistent in the data: one tenant holds 319
 * "ingredient" and 1 "packaging" against 11 "Ingredient" and 2 "Packaging".
 * Comparing case-sensitively silently dropped the lowercase lines out of
 * production, so a run consumed nothing while still completing. Every
 * line_type decision in this module goes through these helpers.
 */
export function normaliseLineType(value: unknown) {
  return String(value ?? "").trim().toLowerCase();
}
export function isIngredientLineType(value: unknown) {
  return normaliseLineType(value) === "ingredient";
}
export function isPackagingLineType(value: unknown) {
  return normaliseLineType(value) === "packaging";
}
export function isConsumableLineType(value: unknown) {
  const t = normaliseLineType(value);
  return t === "ingredient" || t === "packaging";
}

export function calcYieldStatus(yieldPct: number): string {
  if (yieldPct < 95) return "Under Yield";
  if (yieldPct > 105) return "Above Yield";
  return "On Target";
}

export function calcYieldPct(planned: number, actual: number) {
  if (planned <= 0) return actual > 0 ? 100 : 0;
  return round2((actual / planned) * 100);
}

export function calcVariancePct(planned: number, actual: number) {
  if (planned <= 0) return 0;
  return round2(((actual - planned) / planned) * 100);
}

export async function writeProductionAudit(
  supabase: SupabaseClient,
  params: {
    companyId: string;
    productionRunId: string;
    eventType: string;
    actor?: string;
    fieldName?: string;
    oldValue?: string;
    newValue?: string;
    detail?: string;
  }
) {
  await supabase.from("vyron_cost_production_audit_log").insert({
    company_id: params.companyId,
    production_run_id: params.productionRunId,
    event_type: params.eventType,
    actor: params.actor || "system",
    field_name: params.fieldName || null,
    old_value: params.oldValue ?? null,
    new_value: params.newValue ?? null,
    detail: params.detail || null,
  });
}

export async function loadBomSource(
  supabase: SupabaseClient,
  companyId: string,
  bomId: string
): Promise<{ bom: BomHeader; lines: BomLine[]; productId: string | null; productName: string | null; fromRecipe: boolean } | null> {
  const { data: bom } = await supabase
    .from("vyron_cost_boms")
    .select("*")
    .eq("id", bomId)
    .eq("company_id", companyId)
    .maybeSingle();
  if (bom) {
    const { data: lines } = await supabase
      .from("vyron_cost_bom_lines")
      .select("*")
      .eq("bom_id", bomId)
      .eq("company_id", companyId)
      .order("sort_order", { ascending: true });
    let productName: string | null = null;
    if (bom.product_id) {
      const { data: prod } = await supabase
        .from("vyron_cost_products")
        .select("product_name")
        .eq("id", bom.product_id)
        .eq("company_id", companyId)
        .maybeSingle();
      productName = prod?.product_name ? String(prod.product_name) : null;
    }
    return {
      bom: bom as BomHeader,
      lines: (lines || []) as BomLine[],
      productId: (bom.product_id as string) || null,
      productName,
      fromRecipe: false,
    };
  }

  const { data: recipe } = await supabase
    .from("vyron_cost_recipes")
    .select("*")
    .eq("id", bomId)
    .eq("company_id", companyId)
    .maybeSingle();
  if (!recipe) return null;

  const { data: items } = await supabase
    .from("vyron_cost_recipe_items")
    .select("*")
    .eq("recipe_id", bomId)
    .eq("company_id", companyId)
    .order("created_at", { ascending: true });

  const lines: BomLine[] = (items || []).map((item, idx) => ({
    id: String(item.id),
    bom_id: bomId,
    line_type: "Ingredient",
    ingredient_id: item.ingredient_id as string | null,
    line_name: String(item.ingredient_name_snapshot),
    quantity: Number(item.quantity || 0),
    unit: String(item.unit || "kg"),
    unit_cost: Number(item.true_unit_cost || 0),
    wastage_percent: 0,
    line_cost: Number(item.line_cost || item.quantity * item.true_unit_cost || 0),
    sort_order: idx,
  }));

  const { data: link } = await supabase
    .from("vyron_cost_product_recipe_links")
    .select("product_id, vyron_cost_products(product_name)")
    .eq("recipe_id", bomId)
    .eq("company_id", companyId)
    .limit(1)
    .maybeSingle();

  const productName =
    link && typeof link.vyron_cost_products === "object" && link.vyron_cost_products !== null
      ? String((link.vyron_cost_products as { product_name?: string }).product_name || "")
      : null;

  return {
    bom: {
      id: bomId,
      bom_name: String(recipe.recipe_name),
      yield_qty: Number(recipe.yield_qty || 1),
      yield_unit: "unit",
      total_cost: Number(recipe.total_cost || 0),
      cost_per_unit: Number(recipe.total_cost || 0) / Math.max(1, Number(recipe.yield_qty || 1)),
    },
    lines,
    productId: (link?.product_id as string) || null,
    productName,
    fromRecipe: true,
  };
}

export function scaleBomRequirements(
  lines: BomLine[],
  batchMultiplier: number
): Array<{
  line_type: string;
  ingredient_id: string | null;
  line_name: string;
  unit: string;
  planned_qty: number;
  unit_cost: number;
  planned_value: number;
}> {
  return lines
    .filter((l) => isConsumableLineType(l.line_type))
    .map((line, idx) => {
      // Six decimals for the quantity, eight for the cost — the precision the
      // BOM columns actually hold, so a scaled requirement matches the recipe.
      const qty = roundQty(Number(line.quantity || 0) * batchMultiplier);
      const unitCost = roundCost(Number(line.unit_cost || 0));
      const plannedValue = round2(calcLineCost({ quantity: qty, unit_cost: unitCost, wastage_percent: line.wastage_percent }));
      return {
        line_type: String(line.line_type),
        ingredient_id: line.ingredient_id || null,
        line_name: line.line_name,
        unit: line.unit || "kg",
        planned_qty: qty,
        unit_cost: unitCost,
        planned_value: plannedValue,
        sort_order: idx,
      };
    });
}

export async function resolveStockItemForLine(
  supabase: SupabaseClient,
  companyId: string,
  line: { line_type: string; ingredient_id: string | null; line_name: string; unit: string; unit_cost: number }
) {
  const entityType: StockEntityType = isPackagingLineType(line.line_type) ? "packaging" : "ingredient";

  if (line.ingredient_id) {
    const { data: stock } = await supabase
      .from("vyron_cost_stock_items")
      .select("id, qty_on_hand, average_cost, current_cost")
      .eq("company_id", companyId)
      .eq("entity_id", line.ingredient_id)
      .maybeSingle();
    if (stock) return stock;
    const { data: ing } = await supabase
      .from("vyron_cost_ingredients")
      .select("id, ingredient_name, category, purchase_unit, purchase_cost")
      .eq("id", line.ingredient_id)
      .eq("company_id", companyId)
      .maybeSingle();
    if (ing) {
      const created = await findOrCreateStockItem(supabase, companyId, {
        entityType,
        entityId: ing.id as string,
        itemCode: `ING-${String(ing.id).slice(0, 8).toUpperCase()}`,
        description: String(ing.ingredient_name),
        category: String(ing.category || "Ingredient"),
        unit: String(ing.purchase_unit || line.unit),
        currentCost: Number(ing.purchase_cost || line.unit_cost),
      });
      return { id: created.id, qty_on_hand: created.qty_on_hand, average_cost: created.average_cost, current_cost: created.current_cost };
    }
  }

  const { data: byName } = await supabase
    .from("vyron_cost_stock_items")
    .select("id, qty_on_hand, average_cost, current_cost")
    .eq("company_id", companyId)
    .eq("entity_type", entityType)
    .ilike("description", line.line_name)
    .limit(1)
    .maybeSingle();
  return byName;
}

export async function validateProductionStock(
  supabase: SupabaseClient,
  companyId: string,
  runId: string
): Promise<{ ok: boolean; shortages: StockShortage[] }> {
  const { data: run } = await supabase
    .from("vyron_cost_production_runs")
    .select("id")
    .eq("id", runId)
    .eq("company_id", companyId)
    .maybeSingle();
  if (!run) return { ok: false, shortages: [] };

  const { data: lines } = await supabase
    .from("vyron_cost_production_run_lines")
    .select("*")
    .eq("production_run_id", runId)
    .eq("company_id", companyId);

  const shortages: StockShortage[] = [];
  for (const line of lines || []) {
    let available = 0;
    if (line.stock_item_id) {
      const { data: stockRow } = await supabase
        .from("vyron_cost_stock_items")
        .select("qty_on_hand")
        .eq("id", line.stock_item_id)
        .eq("company_id", companyId)
        .maybeSingle();
      available = Number(stockRow?.qty_on_hand || 0);
    } else {
      const stock = await resolveStockItemForLine(supabase, companyId, {
        line_type: line.line_type,
        ingredient_id: line.ingredient_id,
        line_name: line.line_name,
        unit: line.unit,
        unit_cost: line.unit_cost,
      });
      available = Number(stock?.qty_on_hand || 0);
    }
    const required = Number(line.planned_qty || 0);
    if (required > available + 0.0001) {
      shortages.push({
        ingredient: line.line_name,
        lineType: line.line_type,
        required,
        available,
        shortfall: round4(required - available),
        unit: line.unit,
      });
    }
  }
  return { ok: shortages.length === 0, shortages };
}

/*
 * Whether a completed run's cost per unit may replace the product's master cost.
 *
 * The master cost (vyron_cost_products.total_cost) is what every sales invoice
 * raised afterwards captures as its cost of sales. A run's cost per unit carries
 * its labour and per-run overhead spread over however many units it made, so a
 * one-unit run (Kingdom Foods PR-77293281, 13 Oct 2026: R4.08 of materials +
 * R170 labour + R120 overhead) turned R4.08 into R294.08, and 372 pies from
 * earlier batches were then invoiced at R294.08 each.
 *
 * The run's own units are still received at the run's real cost — stock
 * valuation is the run's business. Only the master cost waits for a person when
 * the change is implausible, using the same band as supplier cost updates
 * (MAX_AUTOMATIC_COST_RATIO): more than double, or under half, the current cost.
 *
 * Pure. Nothing here reads or writes.
 */
export type RunProductCostDecision = { apply: true } | { apply: false; reason: string };

export function decideRunProductCost(previous: number | null, next: number): RunProductCostDecision {
  if (!(next > 0)) return { apply: false, reason: `The run's cost per unit (${next}) is not a usable cost.` };
  if (previous === null || !(previous > 0)) return { apply: true };
  const ratio = next / previous;
  if (ratio > MAX_AUTOMATIC_COST_RATIO || ratio < 1 / MAX_AUTOMATIC_COST_RATIO) {
    return {
      apply: false,
      reason: `The run's cost per unit (${next.toFixed(4)}) is ${ratio.toFixed(2)}× the product's current cost (${previous.toFixed(4)}). Product cost unchanged until a person confirms it (a small run carrying a full run's labour and overhead is the usual cause).`,
    };
  }
  return { apply: true };
}

function calcOverheadAllocated(
  row: { allocation_method: string; amount: number; percent_value?: number | null },
  baseCost: number,
  plannedQty: number,
  actualQty: number
) {
  const qty = actualQty > 0 ? actualQty : plannedQty;
  if (row.allocation_method === "Per Unit") return round2(row.amount * qty);
  if (row.allocation_method === "Percentage") return round2(baseCost * (Number(row.percent_value || row.amount) / 100));
  return round2(row.amount);
}

export async function listProductionRuns(
  supabase: SupabaseClient,
  companyId = VYRON_DEFAULT_TENANT_ID,
  filters?: { status?: string; search?: string; limit?: number }
) {
  let query = supabase
    .from("vyron_cost_production_runs")
    .select("*")
    .eq("company_id", companyId)
    .order("created_at", { ascending: false })
    .limit(filters?.limit ?? 200);
  if (filters?.status) query = query.eq("status", filters.status);
  const { data, error } = await query;
  if (error) throw new Error(error.message);
  let rows = (data || []) as ProductionRunRow[];
  if (filters?.search?.trim()) {
    const t = filters.search.trim().toLowerCase();
    rows = rows.filter((r) =>
      [r.run_number, r.bom_name_snapshot, r.product_name_snapshot || ""].join(" ").toLowerCase().includes(t)
    );
  }
  return rows;
}

export async function getProductionRun(
  supabase: SupabaseClient,
  runId: string,
  companyId?: string
): Promise<ProductionRunRow | null> {
  let query = supabase.from("vyron_cost_production_runs").select("*").eq("id", runId);
  if (companyId) query = query.eq("company_id", companyId);
  const { data: run, error } = await query.maybeSingle();
  if (error || !run) return null;

  const [lines, labour, overhead, wastage, audit] = await Promise.all([
    supabase.from("vyron_cost_production_run_lines").select("*").eq("production_run_id", runId).order("sort_order"),
    supabase.from("vyron_cost_production_labour").select("*").eq("production_run_id", runId),
    supabase.from("vyron_cost_production_overhead").select("*").eq("production_run_id", runId),
    supabase.from("vyron_cost_production_wastage").select("*").eq("production_run_id", runId),
    supabase
      .from("vyron_cost_production_audit_log")
      .select("*")
      .eq("production_run_id", runId)
      .order("created_at", { ascending: false })
      .limit(50),
  ]);

  return {
    ...(run as ProductionRunRow),
    lines: (lines.data || []) as ProductionRunLineRow[],
    labour: (labour.data || []) as ProductionLabourRow[],
    overhead: (overhead.data || []) as ProductionOverheadRow[],
    wastage: (wastage.data || []) as ProductionWastageRow[],
    audit: (audit.data || []) as ProductionAuditRow[],
  };
}

export type CreateProductionRunInput = {
  bom_id: string;
  product_id?: string | null;
  batch_multiplier?: number;
  planned_qty?: number;
  notes?: string;
  created_by?: string;
  labour?: Array<{ description?: string; hours: number; rate: number }>;
  overhead?: Array<{
    overhead_type: string;
    allocation_method: string;
    amount: number;
    percent_value?: number;
  }>;
};

/**
 * The BOM's lines with sub-assemblies replaced by their contents.
 *
 * Returns the lines unchanged when the BOM contains no child BOMs, so every
 * existing BOM takes exactly the code path it did before — same lines, same
 * quantities, same costs.
 */
export async function explodeForProduction(
  supabase: SupabaseClient,
  companyId: string,
  bomId: string,
  lines: BomLine[]
): Promise<BomLine[]> {
  const childIds = lines.map((l) => (l as unknown as { child_bom_id?: string | null }).child_bom_id).filter(Boolean) as string[];
  if (!childIds.length) return lines;

  // A child that is a stocked finished good keeps its identity.
  const { data: stockedChildren } = await supabase
    .from("vyron_cost_boms")
    .select("id, product_id")
    .eq("company_id", companyId)
    .in("id", [...new Set(childIds)])
    .not("product_id", "is", null);

  const stockedChildIds = new Set<string>();
  for (const row of stockedChildren || []) {
    const { data: fg } = await supabase
      .from("vyron_cost_stock_items")
      .select("id")
      .eq("company_id", companyId)
      .eq("entity_type", "finished_goods")
      .eq("entity_id", row.product_id)
      .maybeSingle();
    if (fg) stockedChildIds.add(String(row.id));
  }

  const exploded = await explodeBomLines(supabase, companyId, bomId, { stockedChildIds });
  return exploded.map((l, index) => ({
    id: l.id ?? `exploded-${index}`,
    bom_id: bomId,
    line_type: l.line_type,
    ingredient_id: l.ingredient_id,
    line_name: l.via ? `${l.line_name} (via ${l.via})` : l.line_name,
    quantity: l.quantity,
    unit: l.unit ?? "kg",
    unit_cost: l.unit_cost,
    wastage_percent: l.wastage_percent ?? 0,
    sort_order: index,
  })) as unknown as BomLine[];
}

export async function createProductionRun(
  supabase: SupabaseClient,
  companyId: string,
  input: CreateProductionRunInput
): Promise<ProductionRunRow> {
  const source = await loadBomSource(supabase, companyId, input.bom_id);
  if (!source) throw new Error("Recipe / BOM not found.");

  const yieldQty = Math.max(0.0001, Number(source.bom.yield_qty || 1));
  /*
   * Ingredients are scaled by the multiplier, output by planned_qty, so the two
   * must describe the same run. The new-run form always sent its multiplier
   * (default 1) beside a typed planned quantity, and the multiplier won: 100
   * planned on a yield-1 BOM was costed and consumed as ONE unit. A planned
   * quantity now sets the multiplier; a multiplier that contradicts it is
   * refused rather than one of them being silently ignored.
   */
  const plannedInput = input.planned_qty != null && Number(input.planned_qty) > 0 ? Number(input.planned_qty) : null;
  if (plannedInput !== null && input.batch_multiplier != null) {
    const implied = Number(input.batch_multiplier) * yieldQty;
    if (Math.abs(implied - plannedInput) > 1e-6 * Math.max(1, plannedInput)) {
      throw new Error(
        `Planned quantity ${plannedInput} does not match ${input.batch_multiplier} batch(es) of ${yieldQty}. Enter the planned quantity or the batches, not both.`
      );
    }
  }
  const multiplier = plannedInput !== null ? plannedInput / yieldQty : Number(input.batch_multiplier ?? 1) || 1;
  const plannedQty = roundQty(plannedInput ?? yieldQty * multiplier);

  /*
   * A line standing for another BOM is expanded into what that BOM is made of.
   *
   * The stock model keys every stock item on an entity — an ingredient, a
   * packaging item, or a product for a finished good. A Sub-BOM has no product,
   * so it has no stock item and there is nothing for a run to consume:
   * resolveStockItemForLine would return null and the run would complete having
   * posted nothing, which is exactly the silent under-consumption this function
   * already refuses to create a few lines below. So the assembly is replaced by
   * its ingredients and packaging, scaled by the quantity the parent asked for.
   *
   * A child that is itself a finished good with its own stock item is left
   * alone: it has something to consume, and the existing path handles it.
   */
  const bomLines = source.fromRecipe
    ? source.lines
    : await explodeForProduction(supabase, companyId, source.bom.id, source.lines);

  const scaled = scaleBomRequirements(bomLines, multiplier);

  /*
   * A run built from a BOM with no consumable lines can never consume stock, so
   * it would complete "successfully" having posted nothing. Refuse it at source
   * rather than let it become a run that silently does nothing.
   */
  if (!scaled.some((l) => isConsumableLineType(l.line_type))) {
    throw new Error(
      `${source.bom.bom_name || "This BOM"} has no ingredient or packaging lines, so a production run would not consume any stock. Add lines to the BOM first.`
    );
  }

  const ingredientPlanned = scaled.filter((l) => isIngredientLineType(l.line_type)).reduce((s, l) => s + l.planned_value, 0);
  const packagingPlanned = scaled.filter((l) => isPackagingLineType(l.line_type)).reduce((s, l) => s + l.planned_value, 0);
  const labourRows = input.labour?.length
    ? input.labour
    : source.lines
        .filter((l) => normaliseLineType(l.line_type) === "labour")
        .map((l) => ({
          description: l.line_name,
          hours: l.unit === "hour" ? Number(l.quantity) : 1,
          rate: l.unit === "hour" ? Number(l.unit_cost) : Number(l.line_cost || l.quantity * l.unit_cost),
        }));

  const labourCost = round2(labourRows.reduce((s, r) => s + round2(r.hours * r.rate), 0));
  const baseForOverhead = ingredientPlanned + packagingPlanned + labourCost;
  const overheadRows = (input.overhead || []).map((o) => ({
    ...o,
    allocated_cost: calcOverheadAllocated(o, baseForOverhead, plannedQty, 0),
  }));
  const overheadCost = round2(overheadRows.reduce((s, o) => s + o.allocated_cost, 0));
  const plannedCost = round2(ingredientPlanned + packagingPlanned + labourCost + overheadCost);
  const costPerUnit = plannedQty > 0 ? round4(plannedCost / plannedQty) : 0;

  const runNumber = `PR-${Date.now().toString().slice(-8)}`;
  const productId = input.product_id || source.productId;

  const { data: header, error } = await supabase
    .from("vyron_cost_production_runs")
    .insert({
      company_id: companyId,
      run_number: runNumber,
      bom_id: source.fromRecipe ? null : source.bom.id,
      recipe_id: source.fromRecipe ? input.bom_id : null,
      product_id: productId,
      bom_name_snapshot: source.bom.bom_name || "BOM",
      product_name_snapshot: source.productName,
      status: "Planned",
      batch_multiplier: multiplier,
      planned_qty: plannedQty,
      planned_cost: plannedCost,
      ingredient_cost: ingredientPlanned,
      packaging_cost: packagingPlanned,
      labour_cost: labourCost,
      overhead_cost: overheadCost,
      total_production_cost: plannedCost,
      cost_per_unit: costPerUnit,
      planned_usage_value: round2(ingredientPlanned + packagingPlanned),
      notes: input.notes || null,
      created_by: input.created_by || "user",
    })
    .select("*")
    .single();
  if (error) throw new Error(error.message);

  const runId = header.id as string;
  for (let i = 0; i < scaled.length; i++) {
    const line = scaled[i];
    const stock = await resolveStockItemForLine(supabase, companyId, line);
    const { error: lineErr } = await supabase.from("vyron_cost_production_run_lines").insert({
      company_id: companyId,
      production_run_id: runId,
      line_type: line.line_type,
      ingredient_id: line.ingredient_id,
      stock_item_id: stock?.id || null,
      line_name: line.line_name,
      unit: line.unit,
      planned_qty: line.planned_qty,
      actual_qty: line.planned_qty,
      unit_cost: line.unit_cost,
      planned_value: line.planned_value,
      actual_value: line.planned_value,
      sort_order: i,
    });
    // A swallowed failure here leaves a run that consumes nothing on completion.
    if (lineErr) throw new Error(`Could not add "${line.line_name}" to the production run: ${lineErr.message}`);
  }

  for (const lb of labourRows) {
    await supabase.from("vyron_cost_production_labour").insert({
      company_id: companyId,
      production_run_id: runId,
      description: lb.description || "Direct Labour",
      hours: lb.hours,
      rate: lb.rate,
      labour_cost: round2(lb.hours * lb.rate),
    });
  }

  for (const oh of overheadRows) {
    await supabase.from("vyron_cost_production_overhead").insert({
      company_id: companyId,
      production_run_id: runId,
      overhead_type: oh.overhead_type,
      allocation_method: oh.allocation_method,
      amount: oh.amount,
      percent_value: oh.percent_value ?? null,
      allocated_cost: oh.allocated_cost,
    });
  }

  await writeProductionAudit(supabase, {
    companyId,
    productionRunId: runId,
    eventType: "Production Run Created",
    actor: input.created_by,
    detail: `Run ${runNumber} planned for ${plannedQty} units from ${source.bom.bom_name}`,
  });

  return (await getProductionRun(supabase, runId, companyId)) as ProductionRunRow;
}

export async function transitionProductionRun(
  supabase: SupabaseClient,
  companyId: string,
  runId: string,
  action: "approve" | "start" | "cancel",
  actor = "user"
) {
  const run = await getProductionRun(supabase, runId, companyId);
  if (!run) throw new Error("Production run not found.");

  const transitions: Record<string, { from: ProductionStatus[]; to: ProductionStatus; fields: Record<string, unknown> }> = {
    approve: {
      from: ["Planned"],
      to: "Approved",
      fields: { approved_by: actor, approved_at: new Date().toISOString() },
    },
    start: {
      from: ["Planned", "Approved"],
      to: "In Production",
      fields: { started_by: actor, started_at: new Date().toISOString() },
    },
    cancel: {
      from: ["Planned", "Approved", "In Production"],
      to: "Cancelled",
      fields: { cancelled_at: new Date().toISOString() },
    },
  };

  const t = transitions[action];
  if (!t.from.includes(run.status)) throw new Error(`Cannot ${action} from status ${run.status}.`);

  if (action === "start") {
    const stockCheck = await validateProductionStock(supabase, run.company_id, runId);
    if (!stockCheck.ok) {
      throw new Error(`Stock shortage: ${stockCheck.shortages.length} line(s) below required quantity. Approve with awareness or add stock before starting.`);
    }
    // Company-configured hard minimums: only items the company marked "block production".
    const minimums = await checkProductionMinimums(supabase, run.company_id, runId);
    if (minimums.blocking.length) {
      throw new Error(`Minimum stock: ${describeMinimumBlock(minimums.blocking)}. These items are set to block production.`);
    }
  }

  const startFromPlannedFields =
    action === "start" && run.status === "Planned"
      ? { approved_by: actor, approved_at: new Date().toISOString() }
      : {};

  await supabase
    .from("vyron_cost_production_runs")
    .update({ status: t.to, ...startFromPlannedFields, ...t.fields, updated_at: new Date().toISOString() })
    .eq("id", runId)
    .eq("company_id", companyId);

  await writeProductionAudit(supabase, {
    companyId: run.company_id,
    productionRunId: runId,
    eventType: `Production ${action === "approve" ? "Approved" : action === "start" ? "Started" : "Cancelled"}`,
    actor,
    fieldName: "status",
    oldValue: run.status,
    newValue: t.to,
  });

  return getProductionRun(supabase, runId, companyId);
}

/**
 * Completion refusals carry an HTTP status so the route can answer 400 / 409
 * instead of a generic 500.
 */
export class ProductionCompletionError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "ProductionCompletionError";
    this.status = status;
  }
}

/**
 * Units in which output is counted in whole pieces. Deliberately narrow:
 * production history records fractional output on BOMs whose yield unit is
 * "unit" (e.g. 516.6), so "unit" is not treated as a whole-number count.
 */
const DISCRETE_OUTPUT_UNIT = /^(each|ea|pc|pcs|piece|pieces)$/i;

/** Audit event that marks an actual output figure as entered by staff at completion. */
export { ACTUAL_OUTPUT_RECORDED_EVENT };

/** The run's run-level status while one completion request holds it. */
export const COMPLETING_STATUS = "Completing";

/**
 * Parse a production quantity typed by staff. Blank is never read as zero:
 * a required quantity left blank is refused, while an explicit 0 is accepted
 * (a run that produced nothing is a legitimate result).
 */
export function parseProductionQuantity(
  raw: unknown,
  label: string,
  options: { required: boolean; unit?: string | null }
): number | null {
  if (raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "")) {
    if (options.required) throw new ProductionCompletionError(`Enter the ${label}. It is not taken from the planned quantity.`);
    return null;
  }
  if (typeof raw !== "number" && typeof raw !== "string") {
    throw new ProductionCompletionError(`The ${label} must be a number.`);
  }
  const value = typeof raw === "number" ? raw : Number(raw.trim().replace(/\s/g, ""));
  if (!Number.isFinite(value)) throw new ProductionCompletionError(`The ${label} must be a number.`);
  if (value < 0) throw new ProductionCompletionError(`The ${label} cannot be negative.`);
  if (value > 1_000_000_000) throw new ProductionCompletionError(`The ${label} is too large.`);
  if (Math.abs(value * 1e6 - Math.round(value * 1e6)) > 1e-6) {
    throw new ProductionCompletionError(`The ${label} can have at most 6 decimal places.`);
  }
  const unit = String(options.unit || "").trim();
  if (unit && DISCRETE_OUTPUT_UNIT.test(unit) && !Number.isInteger(value)) {
    throw new ProductionCompletionError(`The ${label} must be a whole number of ${unit}.`);
  }
  return value;
}

/** The unit the run's output is counted in: the BOM yield unit, else the finished-good stock unit. */
async function runOutputUnit(supabase: SupabaseClient, companyId: string, run: ProductionRunRow): Promise<string | null> {
  if (run.bom_id) {
    const { data } = await supabase
      .from("vyron_cost_boms")
      .select("yield_unit")
      .eq("id", run.bom_id)
      .eq("company_id", companyId)
      .maybeSingle();
    if (data?.yield_unit) return String(data.yield_unit);
  }
  if (run.product_id) {
    const { data } = await supabase
      .from("vyron_cost_stock_items")
      .select("unit")
      .eq("company_id", companyId)
      .eq("entity_type", "finished_goods")
      .eq("entity_id", run.product_id)
      .maybeSingle();
    if (data?.unit) return String(data.unit);
  }
  return null;
}

export type CompleteProductionInput = {
  /** As typed by staff. Required; blank is refused, never read as 0 or as the planned quantity. */
  actual_qty: unknown;
  /** Optional; recorded separately and never added to stock. */
  rejected_qty?: unknown;
  rework_qty?: unknown;
  line_actuals?: Array<{ line_id: string; actual_qty: number }>;
  wastage?: Array<{
    waste_category: string;
    line_name: string;
    waste_qty: number;
    waste_value: number;
    waste_reason: string;
  }>;
  stock_override?: boolean;
  stock_override_reason?: string;
  completed_by?: string;
};

export async function completeProductionRun(
  supabase: SupabaseClient,
  companyId: string,
  runId: string,
  input: CompleteProductionInput
) {
  const run = await getProductionRun(supabase, runId, companyId);
  if (!run) throw new ProductionCompletionError("Production run not found.", 404);
  if (run.status === COMPLETING_STATUS) {
    throw new ProductionCompletionError(`${run.run_number} is already being completed. Refresh the page to see the result.`, 409);
  }
  if (run.status === "Completed") {
    throw new ProductionCompletionError(`${run.run_number} is already completed; its recorded output cannot be overwritten.`, 409);
  }
  if (run.status !== "In Production" && run.status !== "Approved") {
    throw new ProductionCompletionError(`Cannot complete from status ${run.status}. Start production first.`, 409);
  }

  // Actual output is what staff counted — never inherited from the plan. Blank is
  // refused; an explicit 0 is accepted. Rejected / rework are optional and separate.
  const outputUnit = await runOutputUnit(supabase, companyId, run);
  const actualQty = roundQty(parseProductionQuantity(input.actual_qty, "actual quantity produced", { required: true, unit: outputUnit })!);
  const rejectedQty = parseProductionQuantity(input.rejected_qty, "rejected quantity", { required: false, unit: outputUnit });
  const reworkQty = parseProductionQuantity(input.rework_qty, "rework quantity", { required: false, unit: outputUnit });

  // A stock override is recorded with who and why. "Why" was optional, so a run
  // could complete despite a shortage with no reason on record.
  const overrideReason = String(input.stock_override_reason ?? "").trim();
  if (input.stock_override && !overrideReason) {
    throw new Error("A stock override needs a reason. Say why this run may complete despite the shortage.");
  }
  if (overrideReason.length > 500) throw new Error("An override reason must be 500 characters or fewer.");

  /*
   * A run with nothing to consume and nothing to receive would post no stock at
   * all, yet still be marked Completed — which is exactly how a completed run
   * leaves the Stock Master untouched. Refuse it rather than report a success
   * that moved nothing.
   */
  const consumable = (run.lines || []).filter(
    (l) => isConsumableLineType(l.line_type) && Number(l.planned_qty || 0) > 0
  );
  if (!consumable.length && !run.product_id) {
    throw new Error(
      `${run.run_number} has no ingredient or packaging lines and no linked product, so completing it would not move any stock. Check the BOM this run was created from.`
    );
  }

  /*
   * Producing units requires somewhere to receive them. Without a product the
   * finished-goods receipt was simply skipped, so a run could report producing
   * 17 units while finished-goods stock never moved. Refuse instead: a run must
   * never claim output it cannot post.
   */
  if (actualQty > 0 && !run.product_id) {
    throw new Error(
      "Production cannot be completed because the BOM is not linked to a finished product. Link the BOM to a product, then complete this run."
    );
  }

  const stockCheck = await validateProductionStock(supabase, run.company_id, runId);
  if (!stockCheck.ok && !input.stock_override) {
    const err = new Error("STOCK_SHORTAGE");
    (err as Error & { shortages: StockShortage[] }).shortages = stockCheck.shortages;
    throw err;
  }
  // Company-configured hard minimums block completion too, unless the run carries the existing
  // recorded stock override (who and why are written with the run).
  const minimumCheck = await checkProductionMinimums(supabase, run.company_id, runId);
  if (minimumCheck.blocking.length && !input.stock_override) {
    throw new Error(`Minimum stock: ${describeMinimumBlock(minimumCheck.blocking)}. These items are set to block production; complete with a stock override to proceed.`);
  }

  const yieldPct = calcYieldPct(Number(run.planned_qty), actualQty);
  const yieldStatus = calcYieldStatus(yieldPct);
  const actor = input.completed_by || "user";

  /*
   * Claim the run before anything is posted. The conditional update succeeds for
   * exactly one request: a double-click, a retry or a second user gets 409 and
   * posts nothing. If posting fails the run is released back to its previous
   * status (stock already moved is put back by the compensation below). Once all
   * stock has moved the run is never released, so a failure after that point can
   * never lead to a second posting — it stays "Completing" for review.
   */
  const { data: claimed, error: claimError } = await supabase
    .from("vyron_cost_production_runs")
    .update({ status: COMPLETING_STATUS, updated_at: new Date().toISOString() })
    .eq("id", runId)
    .eq("company_id", companyId)
    .eq("status", run.status)
    .select("id");
  if (claimError) throw new Error(`The run could not be claimed for completion: ${claimError.message}`);
  if (!claimed || claimed.length === 0) {
    throw new ProductionCompletionError(`${run.run_number} was completed or changed by another request. Refresh the page.`, 409);
  }
  let releaseOnError = true;
  try {

  let ingredientActual = 0;
  let packagingActual = 0;
  let actualUsage = 0;

  /*
   * Postgres gives us no transaction across these separate posts, so completion
   * tracks what it has already moved. If any later post fails, everything
   * already consumed is put back before the error propagates — the run is never
   * left half-consumed, and it is never marked Completed either, because the
   * status update happens only after all posting has succeeded.
   */
  const posted: Array<{ stockItemId: string; quantity: number; unitCost: number; lineName: string }> = [];
  async function compensatePostedStock() {
    for (const p of posted.reverse()) {
      try {
        await postStockMovement(supabase, {
          companyId: run!.company_id,
          stockItemId: p.stockItemId,
          movementType: "Production Reversal",
          quantityIn: p.quantity,
          unitCost: p.unitCost,
          referenceType: "production_run_rollback",
          referenceId: runId,
          referenceLabel: run!.run_number,
          actor,
          metadata: { reason: "Completion failed — stock restored", line_name: p.lineName },
        });
      } catch {
        // Keep restoring the rest even if one line cannot be put back.
      }
    }
  }

  try {
  for (const line of run.lines || []) {
    const override = input.line_actuals?.find((l) => l.line_id === line.id);
    const actualLineQty = roundQty(override?.actual_qty ?? line.planned_qty);
    const unitCost = Number(line.unit_cost || 0);
    const actualValue = round2(actualLineQty * unitCost);

    await supabase
      .from("vyron_cost_production_run_lines")
      .update({ actual_qty: actualLineQty, actual_value: actualValue })
      .eq("id", line.id)
      .eq("company_id", companyId);

    if (isIngredientLineType(line.line_type)) ingredientActual += actualValue;
    else if (isPackagingLineType(line.line_type)) packagingActual += actualValue;
    actualUsage += actualValue;

    let stockItemId = line.stock_item_id;
    if (!stockItemId) {
      const stock = await resolveStockItemForLine(supabase, run.company_id, {
        line_type: line.line_type,
        ingredient_id: line.ingredient_id,
        line_name: line.line_name,
        unit: line.unit,
        unit_cost: unitCost,
      });
      stockItemId = stock?.id as string | null;
    }
    if (stockItemId && actualLineQty > 0) {
      const avgCost = unitCost;
      const entityType: StockEntityType = isPackagingLineType(line.line_type) ? "packaging" : "ingredient";
      await postInventoryTransaction(supabase, {
        companyId: run.company_id,
        transactionType: "Consumption",
        entityType,
        entityId: line.ingredient_id || null,
        stockItemId,
        quantity: actualLineQty,
        unitCost: avgCost,
        referenceType: "production_run",
        referenceId: runId,
        referenceLabel: run.run_number,
        createdBy: actor,
        notes: `Consumed ${actualLineQty} ${line.unit} for ${run.run_number}`,
        allowNegative: Boolean(input.stock_override),
      });
      posted.push({ stockItemId, quantity: actualLineQty, unitCost: avgCost, lineName: line.line_name });
      await writeInventoryAudit(supabase, {
        companyId: run.company_id,
        stockItemId,
        eventType: "Production Consumption",
        actor,
        detail: `Consumed ${actualLineQty} ${line.unit} for ${run.run_number}`,
        referenceType: "production_run",
        referenceId: runId,
      });
    }
  }
  } catch (postErr) {
    await compensatePostedStock();
    throw postErr;
  }

  let wasteIng = 0;
  let wastePkg = 0;
  let totalWasteQty = 0;
  await supabase.from("vyron_cost_production_wastage").delete().eq("production_run_id", runId).eq("company_id", companyId);
  for (const w of input.wastage || []) {
    await supabase.from("vyron_cost_production_wastage").insert({
      company_id: run.company_id,
      production_run_id: runId,
      waste_category: w.waste_category,
      line_name: w.line_name,
      waste_qty: w.waste_qty,
      waste_value: w.waste_value,
      waste_reason: w.waste_reason,
    });
    totalWasteQty += w.waste_qty;
    if (w.waste_category === "Packaging") wastePkg += w.waste_value;
    else wasteIng += w.waste_value;
  }

  const labourCost = round2((run.labour || []).reduce((s, l) => s + Number(l.labour_cost || 0), 0));
  const materialBase = ingredientActual + packagingActual;
  const overheadCost = round2(
    (run.overhead || []).reduce(
      (s, o) => s + calcOverheadAllocated(o, materialBase + labourCost, Number(run.planned_qty), actualQty),
      0
    )
  );

  const actualCost = round2(ingredientActual + packagingActual + labourCost + overheadCost + wasteIng + wastePkg);
  const costPerUnit = actualQty > 0 ? round4(actualCost / actualQty) : 0;
  const wastagePct =
    actualUsage > 0 ? round2(((wasteIng + wastePkg) / (actualUsage + wasteIng + wastePkg)) * 100) : 0;
  const costVarPct = calcVariancePct(Number(run.planned_cost), actualCost);
  const usageVarPct = calcVariancePct(Number(run.planned_usage_value), actualUsage);
  const efficiency =
    Number(run.planned_cost) > 0 ? round2((Number(run.planned_cost) / Math.max(actualCost, 0.01)) * 100) : 100;

  // Completion-time product-cost snapshot: capture product.total_cost as it is
  // immediately BEFORE completion overwrites it, so a later reversal can restore
  // that exact value. Captured once, here, never recalculated.
  let previousProductTotalCost: number | null = null;
  let productCostDecision: RunProductCostDecision | null = null;
  if (run.product_id && actualQty > 0) {
    const { data: priorProduct } = await supabase
      .from("vyron_cost_products")
      .select("total_cost")
      .eq("id", run.product_id)
      .eq("company_id", companyId)
      .maybeSingle();
    previousProductTotalCost = priorProduct ? Number(priorProduct.total_cost || 0) : null;

    productCostDecision = decideRunProductCost(previousProductTotalCost, costPerUnit);
    if (productCostDecision.apply) {
      await supabase
        .from("vyron_cost_products")
        .update({ total_cost: costPerUnit })
        .eq("id", run.product_id)
        .eq("company_id", companyId);
    }

    const { data: fgStock } = await supabase
      .from("vyron_cost_stock_items")
      .select("id")
      .eq("company_id", companyId)
      .eq("entity_type", "finished_goods")
      .eq("entity_id", run.product_id)
      .maybeSingle();

    let fgId = fgStock?.id as string | undefined;
    if (!fgId) {
      const { data: prod } = await supabase
        .from("vyron_cost_products")
        .select("product_name, category")
        .eq("id", run.product_id)
        .eq("company_id", companyId)
        .maybeSingle();
      const created = await findOrCreateStockItem(supabase, run.company_id, {
        entityType: "finished_goods",
        entityId: run.product_id,
        itemCode: `FG-${String(run.product_id).slice(0, 8).toUpperCase()}`,
        description: String(prod?.product_name || run.product_name_snapshot || "Finished Good"),
        category: String(prod?.category || "Finished Goods"),
        unit: "unit",
        currentCost: costPerUnit,
      });
      fgId = created.id;
    }

    try {
      await postInventoryTransaction(supabase, {
        companyId: run.company_id,
        transactionType: "Receipt",
        entityType: "finished_goods",
        entityId: run.product_id,
        stockItemId: fgId,
        quantity: actualQty,
        unitCost: costPerUnit,
        referenceType: "production_run",
        referenceId: runId,
        referenceLabel: run.run_number,
        createdBy: actor,
        notes: `Production completion ${run.run_number}`,
      });
    } catch (fgErr) {
      // Receiving the finished goods failed, so the raw materials go back.
      await compensatePostedStock();
      throw fgErr;
    }
  }
  // All stock has moved: from here on the claim is never released.
  releaseOnError = false;

  const { data: finished, error: finishError } = await supabase
    .from("vyron_cost_production_runs")
    .update({
      status: "Completed",
      previous_product_total_cost: previousProductTotalCost,
      actual_qty: actualQty,
      ...(rejectedQty !== null ? { rejected_qty: rejectedQty } : {}),
      ...(reworkQty !== null ? { rework_qty: reworkQty } : {}),
      yield_pct: yieldPct,
      yield_status: yieldStatus,
      wastage_pct: wastagePct,
      ingredient_cost: ingredientActual,
      packaging_cost: packagingActual,
      labour_cost: labourCost,
      overhead_cost: overheadCost,
      ingredient_waste_value: wasteIng,
      packaging_waste_value: wastePkg,
      total_production_cost: actualCost,
      actual_cost: actualCost,
      cost_per_unit: costPerUnit,
      cost_variance_pct: costVarPct,
      actual_usage_value: actualUsage,
      usage_variance_pct: usageVarPct,
      production_efficiency_pct: efficiency,
      stock_override: Boolean(input.stock_override),
      stock_override_by: input.stock_override ? actor : null,
      stock_override_reason: input.stock_override ? overrideReason : null,
      completed_by: actor,
      completed_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq("id", runId)
    .eq("company_id", companyId)
    .eq("status", COMPLETING_STATUS)
    .select("id");
  if (finishError || !finished || finished.length === 0) {
    await writeProductionAudit(supabase, {
      companyId: run.company_id,
      productionRunId: runId,
      eventType: "Completion Not Finalised",
      actor,
      detail: `Stock was posted but the run could not be marked Completed (${finishError?.message || "run no longer held"}). It stays "${COMPLETING_STATUS}" so it cannot be posted twice.`,
    });
    throw new ProductionCompletionError(
      `Stock for ${run.run_number} was posted, but the run could not be marked Completed. It is held as "${COMPLETING_STATUS}" so it cannot be posted twice — ask an administrator to review it.`,
      500
    );
  }

  await writeProductionAudit(supabase, {
    companyId: run.company_id,
    productionRunId: runId,
    eventType: "Production Completed",
    actor,
    detail: `Produced ${actualQty} units · yield ${yieldPct}% · cost ${actualCost}`,
    fieldName: "actual_qty",
    newValue: String(actualQty),
  });

  // Who captured the actual output, and that it was entered (not inherited from the plan).
  const planned = Number(run.planned_qty || 0);
  const varianceQty = roundQty(actualQty - planned);
  const unitLabel = outputUnit ? ` ${outputUnit}` : "";
  await writeProductionAudit(supabase, {
    companyId: run.company_id,
    productionRunId: runId,
    eventType: ACTUAL_OUTPUT_RECORDED_EVENT,
    actor,
    fieldName: "actual_qty",
    oldValue: String(planned),
    newValue: String(actualQty),
    detail:
      `Actual output entered: ${actualQty}${unitLabel} against planned ${planned}${unitLabel} ` +
      `(variance ${varianceQty > 0 ? "+" : ""}${varianceQty}${planned > 0 ? `, ${calcVariancePct(planned, actualQty)}%` : ""})` +
      `${rejectedQty !== null ? ` · rejected ${rejectedQty}` : ""}${reworkQty !== null ? ` · rework ${reworkQty}` : ""}.`,
  });

  if (input.stock_override) {
    await writeProductionAudit(supabase, {
      companyId: run.company_id,
      productionRunId: runId,
      eventType: "Stock Override",
      actor,
      detail: overrideReason,
    });
  }

  if (productCostDecision && !productCostDecision.apply) {
    await writeProductionAudit(supabase, {
      companyId: run.company_id,
      productionRunId: runId,
      eventType: "Product Cost Update Held",
      actor,
      fieldName: "product.total_cost",
      oldValue: previousProductTotalCost === null ? undefined : String(previousProductTotalCost),
      newValue: String(costPerUnit),
      detail: productCostDecision.reason,
    });
  }

  /*
   * The legacy manufacturing stock layer used to run here as well, writing
   * MANUFACTURING_OUTPUT rows into vyron_stock_movements and updating
   * vyron_finished_goods. That produced a second, competing stock balance:
   * because it ran unconditionally while the authoritative receipt was gated on
   * product_id, six completed runs left their entire output stranded in that
   * layer as rows named "Finished Good", against a vyron_finished_goods table
   * with no rows at all — invisible to the Stock Master.
   *
   * Production now posts only through vyron_cost_inventory_transactions ->
   * vyron_cost_stock_ledger -> vyron_cost_stock_items, which is the single
   * source of truth. The legacy writer has been removed now that production was
   * its only caller; vyron_stock_movements and vyron_finished_goods remain,
   * because other subsystems still read them.
   */
  } catch (error) {
    if (releaseOnError) {
      // Nothing remains posted (compensation restored it), so the run goes back to its previous status.
      await supabase
        .from("vyron_cost_production_runs")
        .update({ status: run.status, updated_at: new Date().toISOString() })
        .eq("id", runId)
        .eq("company_id", companyId)
        .eq("status", COMPLETING_STATUS);
    }
    throw error;
  }

  return getProductionRun(supabase, runId, companyId);
}

/**
 * Reverse a completed Manufacture Run by posting a compensating set of inventory
 * transactions that exactly undo what the completion actually posted.
 *
 * This is NOT a delete and NOT a status flip: the original run and every original
 * stock transaction remain intact and auditable; the run moves Completed →
 * Reversed and a linked set of opposite transactions is created.
 *
 * Correctness guarantees:
 *  - Reverses the ACTUAL posted transactions (vyron_cost_inventory_transactions
 *    for this run), never a recalculation from the current BOM or product cost —
 *    which may have changed since completion.
 *  - Idempotent: a run reverses exactly once; a second call returns the already
 *    reversed run instead of posting a second compensating set.
 *  - Downstream-safe: if the finished goods have since been sold, transferred or
 *    consumed, the reversal is blocked with a precise shortfall rather than
 *    driving stock negative.
 *  - Atomic in effect: compensations are tracked and rolled back if any post
 *    fails, so a run is never left half-reversed (Postgres gives us no single
 *    transaction across these posts; this matches completeProductionRun).
 */
export async function reverseProductionRun(
  supabase: SupabaseClient,
  companyId: string,
  runId: string,
  input: { reason: string; actor?: string; supervisor?: boolean }
) {
  // Supervisor + reason gates (defence in depth; the route enforces them too).
  // `supervisor` is set by the route only after the signed-in member's
  // manufacturing.runs.reverse permission has been verified — never by the browser.
  if (!input.supervisor) {
    throw new Error("Supervisor approval required to reverse a completed batch.");
  }
  const reason = String(input.reason || "").trim();
  if (!reason) throw new Error("A reversal reason is required.");
  if (reason.length > 500) throw new Error("A reversal reason must be 500 characters or fewer.");
  const actor = input.actor || "supervisor";

  // The ENTIRE reversal runs inside one PostgreSQL transaction — the
  // reverse_production_run(...) function (migration 20260915120000). It is atomic
  // (any failure rolls back every row), concurrency-safe (a row lock serialises
  // simultaneous attempts), downstream/negative-stock safe, and it restores
  // product.total_cost from the completion-time snapshot. This wrapper is the ONLY
  // application entry point to a reversal; there is no second reversal code path.
  const { data, error } = await supabase.rpc("reverse_production_run", {
    p_company_id: companyId,
    p_run_id: runId,
    p_reason: reason,
    p_actor: actor,
  });
  if (error) throw new Error(error.message);

  const result = (data || {}) as Record<string, unknown>;
  if (result.status === "blocked") {
    throw new ManufactureReversalBlockedError(
      `${result.run_number || runId} cannot be reversed because ${Number(result.shortfall)} of the ${Number(result.produced)} produced unit(s) are no longer available (already sold, issued or consumed).`,
      result
    );
  }
  // "reversed" or "already_reversed": return the run in its final state.
  return getProductionRun(supabase, runId, companyId);
}

export async function getManufacturingDashboardStats(supabase: SupabaseClient, companyId = VYRON_DEFAULT_TENANT_ID) {
  const now = new Date();
  const weekStart = new Date(now);
  weekStart.setDate(now.getDate() - 7);
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);

  const { data: runs } = await supabase
    .from("vyron_cost_production_runs")
    .select("*")
    .eq("company_id", companyId);

  const all = runs || [];
  const completed = all.filter((r) => r.status === "Completed");
  const weekCompleted = completed.filter((r) => r.completed_at && new Date(r.completed_at as string) >= weekStart);
  const monthCompleted = completed.filter((r) => r.completed_at && new Date(r.completed_at as string) >= monthStart);

  const productionThisWeek = weekCompleted.reduce((s, r) => s + Number(r.actual_qty || 0), 0);
  const productionThisMonth = monthCompleted.reduce((s, r) => s + Number(r.actual_qty || 0), 0);
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const productionToday = completed
    .filter((r) => r.completed_at && new Date(r.completed_at as string) >= todayStart)
    .reduce((s, r) => s + Number(r.actual_qty || 0), 0);
  const productionCost = monthCompleted.reduce((s, r) => s + Number(r.actual_cost || 0), 0);

  const yields = monthCompleted.map((r) => Number(r.yield_pct || 0)).filter((y) => y > 0);
  const wastages = monthCompleted.map((r) => Number(r.wastage_pct || 0)).filter((w) => w >= 0);
  const avgYield = yields.length ? round2(yields.reduce((a, b) => a + b, 0) / yields.length) : 0;
  const avgWastage = wastages.length ? round2(wastages.reduce((a, b) => a + b, 0) / wastages.length) : 0;

  const ingredientUsage = monthCompleted.reduce((s, r) => s + Number(r.ingredient_cost || 0), 0);
  const packagingUsage = monthCompleted.reduce((s, r) => s + Number(r.packaging_cost || 0), 0);
  const finishedProduced = productionThisMonth;

  const varianceRuns = completed.filter((r) => Math.abs(Number(r.cost_variance_pct || 0)) >= 5);
  const productionVariances = varianceRuns.length;
  const efficiencies = monthCompleted.map((r) => Number(r.production_efficiency_pct || 0)).filter((e) => e > 0);
  const productionEfficiency = efficiencies.length
    ? round2(efficiencies.reduce((a, b) => a + b, 0) / efficiencies.length)
    : 0;

  const { data: fgItems } = await supabase
    .from("vyron_cost_stock_items")
    .select("inventory_value")
    .eq("company_id", companyId)
    .eq("entity_type", "finished_goods");

  const finishedGoodsValue = round2((fgItems || []).reduce((s, i) => s + Number(i.inventory_value || 0), 0));

  return {
    productionToday,
    productionThisWeek,
    productionThisMonth,
    productionCost,
    yieldPct: avgYield,
    wastagePct: avgWastage,
    ingredientUsageValue: ingredientUsage,
    packagingUsageValue: packagingUsage,
    finishedGoodsProduced: finishedProduced,
    productionVariances,
    productionEfficiency,
    finishedGoodsValue,
    activeRuns: all.filter((r) => ["Planned", "Approved", "In Production"].includes(String(r.status))).length,
    completedRuns: completed.length,
  };
}

export async function getProductionVariances(supabase: SupabaseClient, companyId = VYRON_DEFAULT_TENANT_ID) {
  const { data } = await supabase
    .from("vyron_cost_production_runs")
    .select("*")
    .eq("company_id", companyId)
    .eq("status", "Completed")
    .order("completed_at", { ascending: false })
    .limit(50);

  return (data || []).map((r) => ({
    id: r.id,
    run_number: r.run_number,
    bom_name_snapshot: r.bom_name_snapshot,
    product_name_snapshot: r.product_name_snapshot,
    completed_at: r.completed_at,
    planned_cost: Number(r.planned_cost || 0),
    actual_cost: Number(r.actual_cost || 0),
    cost_variance_pct: Number(r.cost_variance_pct || 0),
    planned_qty: Number(r.planned_qty || 0),
    actual_qty: Number(r.actual_qty || 0),
    yield_pct: Number(r.yield_pct || 0),
    yield_status: r.yield_status,
    planned_usage_value: Number(r.planned_usage_value || 0),
    actual_usage_value: Number(r.actual_usage_value || 0),
    usage_variance_pct: Number(r.usage_variance_pct || 0),
    production_efficiency_pct: Number(r.production_efficiency_pct || 0),
  }));
}

export async function getFinishedGoodsDashboard(supabase: SupabaseClient, companyId = VYRON_DEFAULT_TENANT_ID) {
  const { data: items } = await supabase
    .from("vyron_cost_stock_items")
    .select("*")
    .eq("company_id", companyId)
    .eq("entity_type", "finished_goods")
    .order("description");

  const entityIds = Array.from(
    new Set((items || []).map((item) => String(item.entity_id || "")).filter(Boolean))
  );

  const { data: directProducts } = entityIds.length
    ? await supabase
        .from("vyron_cost_products")
        .select("id")
        .eq("company_id", companyId)
        .in("id", entityIds)
    : { data: [] as Array<{ id: string }> };

  const directProductIds = new Set((directProducts || []).map((row) => String(row.id)));

  let legacyMap = new Map<string, string>();
  const unresolvedIds = entityIds.filter((id) => !directProductIds.has(id));
  if (unresolvedIds.length) {
    try {
      const { data: legacyRows } = await supabase
        .from("vyron_finished_goods")
        .select("id, product_id")
        .eq("company_id", companyId)
        .in("id", unresolvedIds);

      legacyMap = new Map(
        (legacyRows || [])
          .map((row): [string, string] => [String(row.id), String(row.product_id || "")])
          .filter((entry) => Boolean(entry[1]))
      );
    } catch {
      legacyMap = new Map();
    }
  }

  return (items || []).map((item) => ({
    id: item.id,
    entity_id: item.entity_id,
    product_id: directProductIds.has(String(item.entity_id || ""))
      ? String(item.entity_id)
      : legacyMap.get(String(item.entity_id || "")) || null,
    item_code: item.item_code,
    description: item.description,
    qty_on_hand: Number(item.qty_on_hand || 0),
    average_cost: Number(item.average_cost || 0),
    inventory_value: Number(item.inventory_value || 0),
    unit: item.unit,
    stock_status: item.stock_status,
  }));
}

export type ProductionInsight = {
  severity: "high" | "medium" | "low";
  category: string;
  message: string;
  href?: string;
};

export async function generateProductionInsights(
  supabase: SupabaseClient,
  companyId = VYRON_DEFAULT_TENANT_ID
): Promise<ProductionInsight[]> {
  const insights: ProductionInsight[] = [];
  const monthStart = new Date(new Date().getFullYear(), new Date().getMonth(), 1).toISOString();

  const { data: recent } = await supabase
    .from("vyron_cost_production_runs")
    .select("*")
    .eq("company_id", companyId)
    .eq("status", "Completed")
    .gte("completed_at", monthStart)
    .order("completed_at", { ascending: false });

  const runs = recent || [];
  for (const run of runs) {
    if (Number(run.yield_pct || 0) > 0 && Number(run.yield_pct) < 93) {
      insights.push({
        severity: "high",
        category: "Yield",
        message: `${run.bom_name_snapshot} production yield is ${run.yield_pct}% (${run.yield_status}) on run ${run.run_number}.`,
        href: `/manufacturing/runs/${run.id}`,
      });
    }
    if (Number(run.wastage_pct || 0) >= 8) {
      insights.push({
        severity: "medium",
        category: "Wastage",
        message: `Wastage on ${run.bom_name_snapshot} reached ${run.wastage_pct}% (R${Number(run.ingredient_waste_value || 0) + Number(run.packaging_waste_value || 0)} waste value).`,
        href: `/manufacturing/runs/${run.id}`,
      });
    }
    if (Math.abs(Number(run.cost_variance_pct || 0)) >= 10) {
      insights.push({
        severity: "high",
        category: "Cost",
        message: `Production cost on ${run.bom_name_snapshot} varied ${run.cost_variance_pct}% from plan (actual R${Number(run.actual_cost).toFixed(2)}).`,
        href: `/manufacturing/runs/${run.id}`,
      });
    }
  }

  const byBom = new Map<string, { yields: number[]; name: string }>();
  for (const run of runs) {
    const key = String(run.bom_id || run.bom_name_snapshot);
    if (!byBom.has(key)) byBom.set(key, { yields: [], name: String(run.bom_name_snapshot) });
    if (Number(run.yield_pct) > 0) byBom.get(key)!.yields.push(Number(run.yield_pct));
  }
  for (const [, agg] of byBom) {
    if (agg.yields.length >= 2) {
      const latest = agg.yields[0];
      const prior = agg.yields.slice(1);
      const priorAvg = prior.reduce((a, b) => a + b, 0) / prior.length;
      const drop = round2(priorAvg - latest);
      if (drop >= 5) {
        insights.push({
          severity: "high",
          category: "Yield Trend",
          message: `${agg.name} production yield dropped by ${drop}% compared to earlier runs this month.`,
          href: "/manufacturing/variances",
        });
      }
    }
  }

  const { data: wasteRows } = await supabase
    .from("vyron_cost_production_wastage")
    .select("line_name, waste_value, production_run_id")
    .eq("company_id", companyId);

  const wasteByLine = new Map<string, number>();
  for (const w of wasteRows || []) {
    const name = String(w.line_name);
    wasteByLine.set(name, (wasteByLine.get(name) || 0) + Number(w.waste_value || 0));
  }
  for (const [line, total] of wasteByLine) {
    if (total >= 500) {
      insights.push({
        severity: "medium",
        category: "Wastage Trend",
        message: `Wastage on ${line} increased to R${total.toLocaleString("en-ZA", { minimumFractionDigits: 0 })} this month.`,
        href: "/manufacturing/history",
      });
    }
  }

  return insights.slice(0, 12);
}

export async function getManufacturingExecutiveStats(supabase: SupabaseClient, companyId = VYRON_DEFAULT_TENANT_ID) {
  const dash = await getManufacturingDashboardStats(supabase, companyId);
  return {
    productionCost: dash.productionCost,
    yieldPct: dash.yieldPct,
    wastagePct: dash.wastagePct,
    finishedGoodsValue: dash.finishedGoodsValue,
    productionVariances: dash.productionVariances,
    productionEfficiency: dash.productionEfficiency,
  };
}

export async function listBomsForProduction(supabase: SupabaseClient, companyId = VYRON_DEFAULT_TENANT_ID) {
  const { data: boms } = await supabase
    .from("vyron_cost_boms")
    .select("id, bom_name, yield_qty, yield_unit, total_cost, cost_per_unit, status, product_id, bom_purpose")
    .eq("company_id", companyId)
    .order("bom_name");

  /*
   * Archived BOMs are not current recipes, and a Sub-BOM has no finished product,
   * so a run of one can never be completed (completion refuses output with no
   * product). Neither is offered for a production run.
   */
  const usable = (boms || []).filter(
    (b) => String(b.status || "").trim().toLowerCase() !== "archived" && String(b.bom_purpose || "").trim().toLowerCase() !== "sub-bom"
  );
  if (usable.length) return usable;
  if (boms?.length) return [];

  const { data: recipes } = await supabase
    .from("vyron_cost_recipes")
    .select("id, recipe_name, yield_qty, total_cost, status")
    .eq("company_id", companyId)
    .order("recipe_name");

  return (recipes || []).map((r) => ({
    id: r.id,
    bom_name: r.recipe_name,
    yield_qty: r.yield_qty,
    yield_unit: "unit",
    total_cost: r.total_cost,
    cost_per_unit: Number(r.total_cost || 0) / Math.max(1, Number(r.yield_qty || 1)),
    status: r.status,
    product_id: null,
  }));
}
