import { randomUUID } from "crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { loadProductUnitCosts } from "@/lib/vyron-store-order-commercial";
import {
  getBomStatusByProduct,
  type BomCompletenessRow,
  type BomLineRow,
  type BomMasterData,
  type BomRow,
} from "@/lib/vyron-bom-completeness";

export const STORE_PRODUCTION_STATUSES = [
  "Draft",
  "Planned",
  "Released",
  "Completed",
  "Cancelled",
] as const;

export type StoreProductionStatus = (typeof STORE_PRODUCTION_STATUSES)[number];

export const STORE_ORDER_DEMAND_STATUSES = ["Approved", "Picking", "ReadyToDispatch"] as const;

export type StoreContribution = {
  store_id: string;
  store_code: string;
  store_name: string;
  quantity: number;
  /** Earliest required (delivery) date on this store's contributing orders, when the orders state one. */
  required_date?: string | null;
  /** Where the demand came from. Absent on runs saved before customer sales orders counted (store orders). */
  source?: "store_order" | "customer_order";
};

/**
 * Optional filter on the store orders' required date (YYYY-MM-DD, inclusive).
 * includeAwaitingApproval adds customer sales orders still Awaiting Approval,
 * labelled as such: a client that approves, picks and invoices in one sitting
 * (Handcrafted: median 1.2 minutes from approval to invoice) otherwise never has
 * an order in Approved/Picking long enough to plan production from it.
 */
export type DemandDateFilter = { requiredFrom?: string | null; requiredTo?: string | null; includeAwaitingApproval?: boolean };

export type ConsolidatedDemandRow = {
  product_id: string;
  product_name: string;
  required_qty: number;
  planned_qty: number;
  unit_cost: number;
  total_cost: number;
  store_contributions: StoreContribution[];
  /** Earliest required date across the contributing store orders; null when none states one. */
  required_date?: string | null;
  /** Number of store orders contributing. */
  order_count?: number;
  /**
   * The BOM the product is made from, resolved exactly as the BOM Completeness
   * report and job cards resolve it. Null when the product has no usable BOM.
   */
  bom_id?: string | null;
  bom_name?: string | null;
  /** BOM Completeness status (COMPLETE, MISSING COMPONENT, NO BOM ...). */
  bom_status?: string | null;
  /** VERIFIED_COMPLETE / INCOMPLETE / OVERRIDDEN. An override never hides bom_status. */
  bom_classification?: string | null;
  /** True when a production run can be built from the BOM. */
  bom_usable?: boolean;
  /** Why the BOM is not COMPLETE; null when it is. */
  bom_reason?: string | null;
  /** Quantity already in open production runs (Planned / Approved / In Production / Completing). */
  open_run_qty?: number;
  /** Finished-goods stock on hand: shown for the planner, not netted automatically. */
  fg_on_hand?: number | null;
};

export type IngredientRequirementRow = {
  ingredient_id: string | null;
  ingredient_name: string;
  required_qty: number;
  available_qty: number;
  shortfall: number;
  unit: string;
  has_shortage: boolean;
  /** The stock item the figure comes from (null: no stock record — the 0 is not a measured quantity). */
  stock_item_id?: string | null;
  /** Date of the last POSTED stock count that included this item; null = never counted. */
  last_counted_at?: string | null;
  /** True only when the figure rests on a posted count within STOCK_COUNT_FRESH_DAYS. */
  stock_verified?: boolean;
};

/** A stock figure counts as verified when a posted stock count included the item within this many days. */
export const STOCK_COUNT_FRESH_DAYS = 90;

export type StockReliability = {
  finishedGoods: {
    verified: boolean;
    /** Customer invoices issued in the window, and how many of them deducted no finished-goods stock. */
    invoicesChecked: number;
    invoicesNotDeducted: number;
    since: string;
    reason: string | null;
  };
  ingredients: { counted: number; uncounted: number; freshDays: number };
};

export type StoreProductionRunLineRow = {
  id: string;
  company_id: string;
  production_run_id: string;
  product_id: string;
  product_name: string;
  required_qty: number;
  planned_qty: number;
  produced_qty: number;
  unit_cost: number;
  total_cost: number;
  store_contributions: StoreContribution[];
  sort_order: number;
};

export type StoreProductionRunRow = {
  id: string;
  company_id: string;
  run_number: string;
  production_date: string;
  status: string;
  notes: string | null;
  created_by: string | null;
  total_cost: number;
  created_at: string;
  updated_at: string;
  lines?: StoreProductionRunLineRow[];
  ingredient_requirements?: IngredientRequirementRow[];
};

export type ProductionPlanningStats = {
  productionRequiredToday: number;
  productionRunsOpen: number;
  rawMaterialShortages: number;
};

function round2(value: number) {
  return Math.round(value * 100) / 100;
}

function round4(value: number) {
  return Math.round(value * 10000) / 10000;
}

function mapRunLine(row: Record<string, unknown>): StoreProductionRunLineRow {
  return {
    id: String(row.id),
    company_id: String(row.company_id),
    production_run_id: String(row.production_run_id),
    product_id: String(row.product_id),
    product_name: String(row.product_name || ""),
    required_qty: Number(row.required_qty || 0),
    planned_qty: Number(row.planned_qty || 0),
    produced_qty: Number(row.produced_qty || 0),
    unit_cost: Number(row.unit_cost || 0),
    total_cost: Number(row.total_cost || 0),
    store_contributions: Array.isArray(row.store_contributions)
      ? (row.store_contributions as StoreContribution[])
      : [],
    sort_order: Number(row.sort_order || 0),
  };
}

export type ProductBomPack = { bom: Record<string, unknown>; lines: Record<string, unknown>[] };

/**
 * Product -> BOM for planning, built from the BOM Completeness resolution so
 * planning, job cards and the report always agree on the BOM. It replaces a
 * local resolver that (a) let a product's linked_bom_id win even when that BOM
 * belongs to a different product (serviettes planned from the Boerewors Sausage
 * Roll recipe), (b) accepted Sub-BOMs and Drafts ahead of the approved BOM, and
 * (c) read BOM lines without pagination (Handcrafted holds 919, 81 below the
 * 1,000-row cap that would silently drop the rest).
 *
 * Only usable BOMs are returned. A Sub-BOM line is expanded one level into the
 * Sub-BOM's own lines, scaled by the parent quantity over the Sub-BOM yield, so
 * its ingredients are planned instead of silently dropped.
 */
export function buildProductBomMap(
  rows: Map<string, BomCompletenessRow>,
  master: Pick<BomMasterData, "boms" | "bomLines">
): Map<string, ProductBomPack> {
  const bomById = new Map<string, BomRow>(master.boms.map((b) => [String(b.id), b]));
  const linesByBom = new Map<string, BomLineRow[]>();
  for (const line of master.bomLines) {
    const list = linesByBom.get(String(line.bom_id)) || [];
    list.push(line);
    linesByBom.set(String(line.bom_id), list);
  }
  const productBom = new Map<string, ProductBomPack>();
  for (const [productId, row] of rows) {
    if (!row.bomId || !row.usableBom) continue;
    const bom = bomById.get(row.bomId);
    if (!bom) continue;
    const lines: Record<string, unknown>[] = [];
    for (const line of linesByBom.get(row.bomId) || []) {
      const child = line.child_bom_id ? bomById.get(String(line.child_bom_id)) : undefined;
      if (child) {
        const childYield = Number(child.yield_qty) > 0 ? Number(child.yield_qty) : 1;
        for (const cl of linesByBom.get(String(child.id)) || []) {
          lines.push({
            ...cl,
            line_name: `${cl.line_name} (via ${child.bom_name ?? "Sub-BOM"})`,
            quantity: (Number(line.quantity || 0) * Number(cl.quantity || 0)) / childYield,
          });
        }
        continue;
      }
      lines.push(line as unknown as Record<string, unknown>);
    }
    productBom.set(productId, { bom: bom as unknown as Record<string, unknown>, lines });
  }
  return productBom;
}

export const OPEN_PRODUCTION_RUN_STATUSES = ["Planned", "Approved", "In Production", "Completing"] as const;

/** Planned quantity per product in production runs not yet completed or cancelled. Paginated. */
async function loadOpenRunQuantities(supabase: SupabaseClient, companyId: string) {
  const byProduct = new Map<string, number>();
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase
      .from("vyron_cost_production_runs")
      .select("id, product_id, planned_qty")
      .eq("company_id", companyId)
      .in("status", [...OPEN_PRODUCTION_RUN_STATUSES])
      .order("id", { ascending: true })
      .range(from, from + 999);
    if (error) throw new Error(`vyron_cost_production_runs: ${error.message}`);
    for (const r of data || []) {
      if (!r.product_id) continue;
      byProduct.set(String(r.product_id), round4((byProduct.get(String(r.product_id)) || 0) + Number(r.planned_qty || 0)));
    }
    if (!data || data.length < 1000) break;
  }
  return byProduct;
}

/** Finished-goods stock on hand per product. Paginated. */
async function loadFinishedGoodsOnHand(supabase: SupabaseClient, companyId: string) {
  const byProduct = new Map<string, number>();
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase
      .from("vyron_cost_stock_items")
      .select("id, entity_id, qty_on_hand")
      .eq("company_id", companyId)
      .eq("entity_type", "finished_goods")
      .order("id", { ascending: true })
      .range(from, from + 999);
    if (error) throw new Error(`vyron_cost_stock_items: ${error.message}`);
    for (const r of data || []) if (r.entity_id) byProduct.set(String(r.entity_id), Number(r.qty_on_hand || 0));
    if (!data || data.length < 1000) break;
  }
  return byProduct;
}

/**
 * Net demand against what is already being produced, and attach the BOM
 * status. Pure. planned_qty = required - already in open runs (never below 0),
 * so the same orders cannot be planned twice: on 2026-11-11 three identical
 * plans were created from the same demand within four minutes.
 * Finished-goods stock is shown, not netted: whether stock on hand is free for
 * this demand is the planner's decision.
 */
export function applyPlanningContext(
  demand: ConsolidatedDemandRow[],
  bomRows: Map<string, BomCompletenessRow>,
  openRunQty: Map<string, number>,
  fgOnHand: Map<string, number>
): ConsolidatedDemandRow[] {
  return demand.map((row) => {
    const bom = bomRows.get(row.product_id);
    const open = openRunQty.get(row.product_id) || 0;
    const planned = round4(Math.max(0, row.required_qty - open));
    return {
      ...row,
      open_run_qty: open,
      fg_on_hand: fgOnHand.has(row.product_id) ? fgOnHand.get(row.product_id)! : null,
      planned_qty: planned,
      total_cost: round2(planned * row.unit_cost),
      bom_id: bom?.usableBom ? bom.bomId : null,
      bom_name: bom?.bomName ?? null,
      bom_status: bom ? bom.bomStatus : "PRODUCT NOT ACTIVE",
      bom_classification: bom?.classification ?? null,
      bom_usable: !!bom?.usableBom,
      bom_reason: !bom
        ? "The product is archived or not an active finished good."
        : bom.bomStatus === "COMPLETE"
          ? null
          : bom.classificationReason,
    };
  });
}

/** The planning BOM map for a company (see buildProductBomMap). */
export async function loadProductBomMap(supabase: SupabaseClient, companyId: string) {
  const { rows, master } = await getBomStatusByProduct(supabase, companyId);
  return buildProductBomMap(rows, master);
}

export async function consolidateStoreOrderDemand(
  supabase: SupabaseClient,
  companyId: string,
  dates: DemandDateFilter = {}
): Promise<ConsolidatedDemandRow[]> {
  const [storeLines, customerLines] = await Promise.all([
    loadStoreOrderDemandLines(supabase, companyId, dates),
    loadCustomerSalesOrderDemandLines(supabase, companyId, dates),
  ]);
  const lines = [...storeLines, ...customerLines];
  if (!lines.length) return [];

  const earliest = (a: string | null | undefined, b: string | null | undefined) => (!a ? b || null : !b ? a : a < b ? a : b);
  const ordersByProduct = new Map<string, Set<string>>();

  const productCosts = await loadProductUnitCosts(supabase, companyId);
  const byProduct = new Map<string, ConsolidatedDemandRow>();

  for (const line of lines) {
    const productId = line.product_id;
    const qty = line.quantity;
    const meta = line.contributor;
    const unitCost = productCosts.get(productId)?.unitCost ?? 0;

    const existing =
      byProduct.get(productId) ||
      ({
        product_id: productId,
        product_name: line.product_name,
        required_qty: 0,
        planned_qty: 0,
        unit_cost: unitCost,
        total_cost: 0,
        store_contributions: [],
      } satisfies ConsolidatedDemandRow);

    existing.required_qty = round4(existing.required_qty + qty);
    existing.required_date = earliest(existing.required_date, meta?.required_date);
    const seenOrders = ordersByProduct.get(productId) || new Set<string>();
    seenOrders.add(line.order_key);
    ordersByProduct.set(productId, seenOrders);
    existing.order_count = seenOrders.size;
    existing.planned_qty = existing.required_qty;
    existing.unit_cost = unitCost;
    existing.total_cost = round2(existing.required_qty * unitCost);

    if (meta) {
      const match = existing.store_contributions.find((row) => row.store_id === meta.store_id);
      if (match) {
        match.quantity = round4(match.quantity + qty);
        match.required_date = earliest(match.required_date, meta.required_date);
      } else {
        existing.store_contributions.push({
          store_id: meta.store_id,
          store_code: meta.store_code,
          store_name: meta.store_name,
          quantity: round4(qty),
          required_date: meta.required_date,
          source: meta.source,
        });
      }
    }

    byProduct.set(productId, existing);
  }

  return [...byProduct.values()].sort((a, b) => b.required_qty - a.required_qty);
}

/** One order line of production demand, from a store order or a customer sales order. */
type DemandLine = {
  order_key: string;
  product_id: string;
  product_name: string;
  quantity: number;
  contributor: StoreContribution & { quantity: 0 };
};

async function loadStoreOrderDemandLines(supabase: SupabaseClient, companyId: string, dates: DemandDateFilter): Promise<DemandLine[]> {
  let orderQuery = supabase
    .from("vyron_cost_store_orders")
    .select("id, store_id, required_date, vyron_cost_stores!inner(store_code, store_name)")
    .eq("company_id", companyId)
    .in("status", [...STORE_ORDER_DEMAND_STATUSES]);
  // A date filter keeps only orders whose required date is in range; an order with no required date cannot be placed in a range.
  if (dates.requiredFrom) orderQuery = orderQuery.gte("required_date", dates.requiredFrom);
  if (dates.requiredTo) orderQuery = orderQuery.lte("required_date", dates.requiredTo);
  const { data: orders, error } = await orderQuery;
  if (error) throw new Error(error.message);
  if (!orders?.length) return [];

  const orderMeta = new Map<string, DemandLine["contributor"]>();
  for (const order of orders) {
    const store = order.vyron_cost_stores as { store_code?: string; store_name?: string } | null;
    orderMeta.set(String(order.id), {
      store_id: String(order.store_id),
      store_code: store?.store_code || "—",
      store_name: store?.store_name || "—",
      quantity: 0,
      required_date: order.required_date ? String(order.required_date).slice(0, 10) : null,
      source: "store_order",
    });
  }

  const { data: lines, error: lineError } = await supabase
    .from("vyron_cost_store_order_lines")
    .select("store_order_id, product_id, product_name_snapshot, quantity")
    .eq("company_id", companyId)
    .in("store_order_id", [...orderMeta.keys()]);
  if (lineError) throw new Error(lineError.message);

  return (lines || []).map((line) => ({
    order_key: `store:${line.store_order_id}`,
    product_id: String(line.product_id),
    product_name: String(line.product_name_snapshot || ""),
    quantity: Number(line.quantity || 0),
    contributor: orderMeta.get(String(line.store_order_id))!,
  }));
}

/**
 * Customer sales orders are production demand too: a manufacturer selling to customers (not to
 * its own stores) plans from these. Approved and Picking orders count — the same stage as store
 * orders (approved, not yet packed). Quantity is what is still to be invoiced; the required date
 * is the order's requested delivery date. Lines with no product cannot be produced and are left out.
 */
export const CUSTOMER_ORDER_DEMAND_STATUSES = ["Approved", "Picking"] as const;
/** Submitted but not yet approved: planned only when the planner asks for it. */
export const CUSTOMER_ORDER_AWAITING_APPROVAL = "Awaiting Approval";

async function loadCustomerSalesOrderDemandLines(supabase: SupabaseClient, companyId: string, dates: DemandDateFilter): Promise<DemandLine[]> {
  let orderQuery = supabase
    .from("vyron_customer_sales_orders")
    .select("id, order_number, customer_id, customer_name, requested_delivery_date, status")
    .eq("company_id", companyId)
    .in("status", dates.includeAwaitingApproval ? [...CUSTOMER_ORDER_DEMAND_STATUSES, CUSTOMER_ORDER_AWAITING_APPROVAL] : [...CUSTOMER_ORDER_DEMAND_STATUSES]);
  if (dates.requiredFrom) orderQuery = orderQuery.gte("requested_delivery_date", dates.requiredFrom);
  if (dates.requiredTo) orderQuery = orderQuery.lte("requested_delivery_date", dates.requiredTo);
  const { data: orders, error } = await orderQuery;
  if (error) throw new Error(error.message);
  if (!orders?.length) return [];

  const orderMeta = new Map<string, DemandLine["contributor"]>();
  for (const order of orders) {
    const awaiting = order.status === CUSTOMER_ORDER_AWAITING_APPROVAL;
    orderMeta.set(String(order.id), {
      // Unapproved demand is kept apart from approved demand for the same customer, and labelled.
      store_id: `customer:${order.customer_id || order.customer_name || order.id}${awaiting ? ":awaiting" : ""}`,
      store_code: "Customer",
      store_name: `${String(order.customer_name || "Customer")}${awaiting ? " (awaiting approval)" : ""}`,
      quantity: 0,
      required_date: order.requested_delivery_date ? String(order.requested_delivery_date).slice(0, 10) : null,
      source: "customer_order",
    });
  }

  const { data: lines, error: lineError } = await supabase
    .from("vyron_customer_sales_order_lines")
    .select("sales_order_id, product_id, description, quantity, invoiced_qty")
    .eq("company_id", companyId)
    .in("sales_order_id", [...orderMeta.keys()]);
  if (lineError) throw new Error(lineError.message);

  const out: DemandLine[] = [];
  for (const line of lines || []) {
    if (!line.product_id) continue;
    const remaining = round4(Number(line.quantity || 0) - Number(line.invoiced_qty || 0));
    if (remaining <= 0) continue;
    out.push({
      order_key: `customer:${line.sales_order_id}`,
      product_id: String(line.product_id),
      product_name: String(line.description || ""),
      quantity: remaining,
      contributor: orderMeta.get(String(line.sales_order_id))!,
    });
  }
  return out;
}

export function buildIngredientRequirements(
  demand: Array<{ product_id: string; planned_qty: number }>,
  productBom: Map<string, { bom: Record<string, unknown>; lines: Record<string, unknown>[] }>
): Omit<IngredientRequirementRow, "available_qty" | "shortfall" | "has_shortage">[] {
  const totals = new Map<string, { ingredient_id: string | null; ingredient_name: string; required_qty: number; unit: string }>();

  for (const row of demand) {
    const bomPack = productBom.get(row.product_id);
    if (!bomPack) continue;
    const yieldQty = Number(bomPack.bom.yield_qty) > 0 ? Number(bomPack.bom.yield_qty) : 1;
    const scale = Number(row.planned_qty || 0) / yieldQty;

    for (const line of bomPack.lines) {
      // Same casing trap as the manufacturing path: the data holds both
      // "Ingredient" and "ingredient", so compare case-insensitively.
      // Production consumes ingredient and packaging lines and nothing else
      // (vyron-manufacturing isConsumableLineType); plan exactly that.
      const lineType = String(line.line_type || "Ingredient").trim().toLowerCase();
      if (lineType !== "ingredient" && lineType !== "packaging") continue;

      const key = line.ingredient_id ? String(line.ingredient_id) : String(line.line_name);
      const lineRequired = round4(
        Number(line.quantity || 0) * scale * (1 + Number(line.wastage_percent || 0) / 100)
      );
      const bucket = totals.get(key) || {
        ingredient_id: line.ingredient_id ? String(line.ingredient_id) : null,
        ingredient_name: String(line.line_name || "Ingredient"),
        required_qty: 0,
        unit: String(line.unit || "kg"),
      };
      bucket.required_qty = round4(bucket.required_qty + lineRequired);
      totals.set(key, bucket);
    }
  }

  return [...totals.values()];
}

/**
 * Availability is read from the stock item production would deduct from:
 * entity_id = ingredient id (any stock type, so packaging is found too), else a
 * stock item whose description equals the line name (case-insensitive), which
 * is how production resolves a text-only line. Previously only ingredient-type
 * items were looked up by id, so every packaging line and every text-only line
 * (248 on Handcrafted) showed its full requirement as a shortage.
 */
export async function enrichIngredientShortages(
  supabase: SupabaseClient,
  companyId: string,
  requirements: Omit<IngredientRequirementRow, "available_qty" | "shortfall" | "has_shortage">[]
): Promise<IngredientRequirementRow[]> {
  const byEntity = new Map<string, number>();
  const byName = new Map<string, number>();
  const itemIdByEntity = new Map<string, string>();
  const itemIdByName = new Map<string, string>();
  if (requirements.length) {
    for (let from = 0; ; from += 1000) {
      const { data, error } = await supabase
        .from("vyron_cost_stock_items")
        .select("id, entity_id, entity_type, description, qty_on_hand")
        .eq("company_id", companyId)
        .order("id", { ascending: true })
        .range(from, from + 999);
      if (error) throw new Error(`vyron_cost_stock_items: ${error.message}`);
      for (const item of data || []) {
        if (item.entity_id) {
          byEntity.set(String(item.entity_id), Number(item.qty_on_hand || 0));
          itemIdByEntity.set(String(item.entity_id), String(item.id));
        }
        const type = String(item.entity_type || "").toLowerCase();
        const name = String(item.description || "").trim().toLowerCase();
        if (name && (type === "ingredient" || type === "packaging") && !byName.has(name)) {
          byName.set(name, Number(item.qty_on_hand || 0));
          itemIdByName.set(name, String(item.id));
        }
      }
      if (!data || data.length < 1000) break;
    }
  }
  const lastCounted = requirements.length ? await loadLastPostedCountDates(supabase, companyId, [...itemIdByEntity.values(), ...itemIdByName.values()]) : new Map<string, string>();
  const freshFrom = new Date(Date.now() - STOCK_COUNT_FRESH_DAYS * 86_400_000).toISOString().slice(0, 10);
  return requirements.map((row) => {
    const byId = row.ingredient_id ? byEntity.get(row.ingredient_id) : undefined;
    const available = byId ?? byName.get(row.ingredient_name.trim().toLowerCase()) ?? 0;
    const stockItemId = (row.ingredient_id ? itemIdByEntity.get(row.ingredient_id) : undefined) ?? itemIdByName.get(row.ingredient_name.trim().toLowerCase()) ?? null;
    const counted = stockItemId ? lastCounted.get(stockItemId) ?? null : null;
    const shortfall = round4(Math.max(0, row.required_qty - available));
    return {
      ...row,
      available_qty: round4(available),
      shortfall,
      has_shortage: shortfall > 0.0001,
      stock_item_id: stockItemId,
      last_counted_at: counted,
      stock_verified: Boolean(counted && counted >= freshFrom),
    };
  });
}

/** Latest count date per stock item over POSTED stock counts (a zero-variance count writes no ledger row, so the count lines are the evidence). */
async function loadLastPostedCountDates(supabase: SupabaseClient, companyId: string, stockItemIds: string[]) {
  const out = new Map<string, string>();
  if (!stockItemIds.length) return out;
  const counts: Array<{ id: string; count_date: string | null; posted_at: string | null }> = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase
      .from("vyron_cost_stock_counts")
      .select("id, count_date, posted_at")
      .eq("company_id", companyId)
      .eq("status", "Posted")
      .order("id", { ascending: true })
      .range(from, from + 999);
    if (error) return out; // no count evidence readable: every figure stays unverified
    counts.push(...((data || []) as typeof counts));
    if (!data || data.length < 1000) break;
  }
  if (!counts.length) return out;
  const dateById = new Map(counts.map((c) => [c.id, String(c.count_date || c.posted_at || "").slice(0, 10)]));
  const wanted = new Set(stockItemIds);
  const ids = counts.map((c) => c.id);
  for (let i = 0; i < ids.length; i += 100) {
    for (let from = 0; ; from += 1000) {
      const { data, error } = await supabase
        .from("vyron_cost_stock_count_lines")
        .select("stock_count_id, stock_item_id")
        .in("stock_count_id", ids.slice(i, i + 100))
        .order("id", { ascending: true })
        .range(from, from + 999);
      if (error) return out;
      for (const line of (data || []) as Array<{ stock_count_id: string; stock_item_id: string | null }>) {
        if (!line.stock_item_id || !wanted.has(line.stock_item_id)) continue;
        const d = dateById.get(line.stock_count_id) || "";
        if (d && d > (out.get(line.stock_item_id) || "")) out.set(line.stock_item_id, d);
      }
      if (!data || data.length < 1000) break;
    }
  }
  return out;
}

/**
 * Whether finished-goods on hand can be relied on. It is reduced only when a
 * customer invoice posts stock; when issued invoices did not, the figure only
 * ever rises with production and is unverified. Measured, never assumed.
 */
export async function loadStockReliability(supabase: SupabaseClient, companyId: string, ingredients: IngredientRequirementRow[]): Promise<StockReliability> {
  const since = new Date(Date.now() - 90 * 86_400_000).toISOString().slice(0, 10);
  let checked = 0;
  let notDeducted = 0;
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase
      .from("vyron_customer_invoices")
      .select("id, status, stock_posted, invoice_date")
      .eq("company_id", companyId)
      .gte("invoice_date", since)
      .order("id", { ascending: true })
      .range(from, from + 999);
    if (error) break;
    for (const inv of (data || []) as Array<{ status: string | null; stock_posted: boolean | null }>) {
      if (!["Approved", "Sent", "Paid", "Posted"].includes(String(inv.status))) continue;
      checked++;
      if (!inv.stock_posted) notDeducted++;
    }
    if (!data || data.length < 1000) break;
  }
  const verified = checked > 0 && notDeducted === 0;
  return {
    finishedGoods: {
      verified,
      invoicesChecked: checked,
      invoicesNotDeducted: notDeducted,
      since,
      reason: verified
        ? null
        : checked === 0
          ? `No customer invoice since ${since}: finished-goods on hand has not been tested against sales.`
          : `${notDeducted} of ${checked} customer invoices since ${since} did not deduct finished-goods stock, so finished-goods on hand is not reduced by sales. Treat it as unverified until invoices post stock or a stock count is posted.`,
    },
    ingredients: {
      counted: ingredients.filter((r) => r.stock_verified).length,
      uncounted: ingredients.filter((r) => !r.stock_verified).length,
      freshDays: STOCK_COUNT_FRESH_DAYS,
    },
  };
}

export async function getProductionPlanWithBom(
  supabase: SupabaseClient,
  companyId: string,
  dates: DemandDateFilter = {}
) {
  const [rawDemand, bomStatus, openRuns, fgOnHand] = await Promise.all([
    consolidateStoreOrderDemand(supabase, companyId, dates),
    getBomStatusByProduct(supabase, companyId),
    loadOpenRunQuantities(supabase, companyId),
    loadFinishedGoodsOnHand(supabase, companyId),
  ]);
  const demand = applyPlanningContext(rawDemand, bomStatus.rows, openRuns, fgOnHand);
  const productBom = buildProductBomMap(bomStatus.rows, bomStatus.master);
  const ingredientBase = buildIngredientRequirements(
    demand.map((row) => ({ product_id: row.product_id, planned_qty: row.planned_qty })),
    productBom
  );
  const ingredients = await enrichIngredientShortages(supabase, companyId, ingredientBase);
  const stockReliability = await loadStockReliability(supabase, companyId, ingredients);
  return { demand, ingredients, stockReliability };
}

export type StoreProductionRunSummary = StoreProductionRunRow & {
  /** Earliest required date stored with the run's demand (store contributions); null when none. */
  required_date: string | null;
  planned_qty_total: number;
  produced_qty_total: number;
  products: Array<{ product_id: string; product_name: string; planned_qty: number }>;
  next_statuses: StoreProductionStatus[];
};

/**
 * Status tracking for store production runs. Completed is reached only through the "complete"
 * action (which posts finished goods and raw-material usage), never by setting the status.
 */
const STORE_PRODUCTION_TRANSITIONS: Record<StoreProductionStatus, StoreProductionStatus[]> = {
  Draft: ["Planned", "Cancelled"],
  Planned: ["Released", "Draft", "Cancelled"],
  Released: ["Planned", "Cancelled"],
  Completed: [],
  Cancelled: [],
};

export function nextStoreProductionStatuses(current: string): StoreProductionStatus[] {
  return STORE_PRODUCTION_TRANSITIONS[current as StoreProductionStatus] || [];
}

export function storeProductionRunRequiredDate(lines: Array<Pick<StoreProductionRunLineRow, "store_contributions">>): string | null {
  let out: string | null = null;
  for (const line of lines)
    for (const c of line.store_contributions || []) {
      const d = c.required_date ? String(c.required_date).slice(0, 10) : null;
      if (d && (!out || d < out)) out = d;
    }
  return out;
}

export async function listStoreProductionRuns(
  supabase: SupabaseClient,
  companyId: string,
  filters?: { status?: string; from?: string | null; to?: string | null }
): Promise<StoreProductionRunSummary[]> {
  let query = supabase
    .from("vyron_cost_store_production_runs")
    .select("*")
    .eq("company_id", companyId)
    .order("production_date", { ascending: true })
    .order("created_at", { ascending: false });

  if (filters?.status && filters.status !== "All") {
    query = query.eq("status", filters.status);
  }
  if (filters?.from) query = query.gte("production_date", filters.from);
  if (filters?.to) query = query.lte("production_date", filters.to);

  const { data, error } = await query.limit(500);
  if (error) throw new Error(error.message);
  const runs = (data || []) as StoreProductionRunRow[];
  if (!runs.length) return [];
  const { data: lineRows, error: lineError } = await supabase
    .from("vyron_cost_store_production_run_lines")
    .select("*")
    .eq("company_id", companyId)
    .in("production_run_id", runs.map((r) => r.id))
    .order("sort_order", { ascending: true });
  if (lineError) throw new Error(lineError.message);
  const byRun = new Map<string, StoreProductionRunLineRow[]>();
  for (const row of lineRows || []) {
    const line = mapRunLine(row as Record<string, unknown>);
    byRun.set(line.production_run_id, [...(byRun.get(line.production_run_id) || []), line]);
  }
  return runs.map((run) => {
    const lines = byRun.get(run.id) || [];
    return {
      ...run,
      required_date: storeProductionRunRequiredDate(lines),
      planned_qty_total: round4(lines.reduce((s, l) => s + l.planned_qty, 0)),
      produced_qty_total: round4(lines.reduce((s, l) => s + l.produced_qty, 0)),
      products: lines.map((l) => ({ product_id: l.product_id, product_name: l.product_name, planned_qty: l.planned_qty })),
      next_statuses: nextStoreProductionStatuses(run.status),
    };
  });
}

export async function getStoreProductionRunDetail(
  supabase: SupabaseClient,
  companyId: string,
  runId: string
): Promise<StoreProductionRunRow | null> {
  const { data: run, error } = await supabase
    .from("vyron_cost_store_production_runs")
    .select("*")
    .eq("company_id", companyId)
    .eq("id", runId)
    .maybeSingle();

  if (error) throw new Error(error.message);
  if (!run) return null;

  const { data: lines, error: lineError } = await supabase
    .from("vyron_cost_store_production_run_lines")
    .select("*")
    .eq("company_id", companyId)
    .eq("production_run_id", runId)
    .order("sort_order", { ascending: true });

  if (lineError) throw new Error(lineError.message);

  const mappedLines = (lines || []).map((line) => mapRunLine(line as Record<string, unknown>));
  const productBom = await loadProductBomMap(supabase, companyId);
  const ingredientBase = buildIngredientRequirements(
    mappedLines.map((line) => ({ product_id: line.product_id, planned_qty: line.planned_qty })),
    productBom
  );
  const ingredient_requirements = await enrichIngredientShortages(supabase, companyId, ingredientBase);

  return {
    ...(run as StoreProductionRunRow),
    lines: mappedLines,
    ingredient_requirements,
  };
}

export async function createStoreProductionRun(
  supabase: SupabaseClient,
  companyId: string,
  input: {
    production_date?: string;
    notes?: string | null;
    created_by?: string | null;
    lines: ConsolidatedDemandRow[];
  }
) {
  if (!input.lines.length) throw new Error("At least one production line is required.");

  const now = new Date().toISOString();
  const runId = randomUUID();
  const runNumber = `PR-${Date.now().toString().slice(-8)}`;
  const productionDate = input.production_date || new Date().toISOString().slice(0, 10);
  const totalCost = round2(input.lines.reduce((sum, line) => sum + line.total_cost, 0));

  const { error: headerError } = await supabase.from("vyron_cost_store_production_runs").insert({
    id: runId,
    company_id: companyId,
    run_number: runNumber,
    production_date: productionDate,
    status: "Draft",
    notes: input.notes?.trim() || null,
    created_by: input.created_by?.trim() || null,
    total_cost: totalCost,
    created_at: now,
    updated_at: now,
  });

  if (headerError) throw new Error(headerError.message);

  const { error: lineError } = await supabase.from("vyron_cost_store_production_run_lines").insert(
    input.lines.map((line, index) => ({
      id: randomUUID(),
      company_id: companyId,
      production_run_id: runId,
      product_id: line.product_id,
      product_name: line.product_name,
      required_qty: line.required_qty,
      planned_qty: line.planned_qty,
      produced_qty: 0,
      unit_cost: line.unit_cost,
      total_cost: line.total_cost,
      store_contributions: line.store_contributions,
      sort_order: index,
      created_at: now,
      updated_at: now,
    }))
  );

  if (lineError) throw new Error(lineError.message);

  const detail = await getStoreProductionRunDetail(supabase, companyId, runId);
  if (!detail) throw new Error("Production run not found after create.");
  return detail;
}

export async function getProductionPlanningStats(
  supabase: SupabaseClient,
  companyId: string
): Promise<ProductionPlanningStats> {
  const demand = await consolidateStoreOrderDemand(supabase, companyId);
  const productionRequiredToday = round2(
    demand.reduce((sum, row) => sum + row.required_qty, 0)
  );

  // Open runs are manufacturing production runs — what the Production Plan creates and the
  // Production Runs page lists — in the same statuses planning nets against demand. The retired
  // store production runs are not production that can still be completed, so they are not counted.
  const [{ count: productionRunsOpen, error: runsError }, plan] = await Promise.all([
    supabase
      .from("vyron_cost_production_runs")
      .select("id", { count: "exact", head: true })
      .eq("company_id", companyId)
      .in("status", [...OPEN_PRODUCTION_RUN_STATUSES]),
    getProductionPlanWithBom(supabase, companyId),
  ]);
  if (runsError) throw new Error(`vyron_cost_production_runs: ${runsError.message}`);

  const rawMaterialShortages = plan.ingredients.filter((row) => row.has_shortage).length;

  return {
    productionRequiredToday,
    productionRunsOpen: productionRunsOpen ?? 0,
    rawMaterialShortages,
  };
}
