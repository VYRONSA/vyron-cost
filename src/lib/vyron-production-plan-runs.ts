import type { SupabaseClient } from "@supabase/supabase-js";
import { createProductionRun, writeProductionAudit } from "@/lib/vyron-manufacturing";
import { ProductionControlError, updateProductionRunControl } from "@/lib/vyron-production-run-control";
import { getProductionPlanWithBom, type ConsolidatedDemandRow } from "@/lib/vyron-store-production-planning";

/**
 * Production Plan -> production runs.
 *
 * The Production Plan page used to save a "store production run": a planning
 * document whose completion consumed ingredients but received no finished goods,
 * set produced = planned, and never reached the Production Control report, job
 * cards or the dashboard (Handcrafted saved three identical ones on 2026-11-11
 * and none went further). The plan now creates real production runs
 * (vyron_cost_production_runs), the module staff already complete with entered
 * actual output, rejects, wastage and downtime, and which posts consumption and
 * the finished-goods receipt.
 *
 * Nothing the browser sends is trusted beyond WHICH products to plan and WHEN:
 * the demand, the quantity, the BOM and the cost are all recomputed here from
 * the company's own records, exactly as the plan screen showed them.
 *
 *  - The BOM is the one the BOM Completeness report resolves (so plan, job card
 *    and report agree). A product without a usable BOM is skipped with the
 *    report's reason; a usable but not COMPLETE (or overridden) BOM is planned
 *    with that warning recorded on the run.
 *  - The quantity is the plan's net quantity: required minus what open runs
 *    already hold. A product already covered is skipped, so repeating the
 *    action, or a second planner, cannot plan the same demand twice.
 *  - Planned date = the date chosen; due date = the earliest required date of
 *    the contributing orders.
 */

export type PlanRunsRequest = {
  productIds: string[];
  plannedDate: string | null;
  requiredFrom?: string | null;
  requiredTo?: string | null;
  /** Plan from customer sales orders still Awaiting Approval too (as the plan screen showed them). */
  includeAwaitingApproval?: boolean;
};

export type PlanRunsResult = {
  created: Array<{
    runId: string;
    runNumber: string;
    productId: string;
    productName: string;
    plannedQty: number;
    dueDate: string | null;
    /** False when the database could not record the planned/due dates (the run exists, unscheduled). */
    scheduled: boolean;
    warning: string | null;
  }>;
  skipped: Array<{ productId: string; productName: string; reason: string }>;
};

export class ProductionPlanError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "ProductionPlanError";
    this.status = status;
  }
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
export const MAX_PLAN_PRODUCTS = 200;

/** Validate the request body. Pure. */
export function parsePlanRunsRequest(body: unknown): PlanRunsRequest {
  const b = (body ?? {}) as Record<string, unknown>;
  const raw = Array.isArray(b.product_ids) ? b.product_ids : [];
  const productIds = [...new Set(raw.map((v) => String(v ?? "").trim()).filter(Boolean))];
  if (!productIds.length) throw new ProductionPlanError("Choose at least one product to plan.");
  if (productIds.length > MAX_PLAN_PRODUCTS) throw new ProductionPlanError(`Plan at most ${MAX_PLAN_PRODUCTS} products at a time.`);
  const date = (v: unknown, label: string) => {
    if (v === undefined || v === null || v === "") return null;
    const s = String(v);
    if (!ISO_DATE.test(s)) throw new ProductionPlanError(`${label} must be a date (YYYY-MM-DD).`);
    return s;
  };
  return {
    productIds,
    plannedDate: date(b.planned_date, "Production date"),
    requiredFrom: date(b.required_from, "Required from"),
    requiredTo: date(b.required_to, "Required to"),
    includeAwaitingApproval: b.include_awaiting_approval === true,
  };
}

/** Why a plan row cannot become a run, or null when it can. Pure. */
export function planRowRefusal(row: ConsolidatedDemandRow): string | null {
  if (!row.bom_usable || !row.bom_id) {
    return `No usable BOM (${row.bom_status ?? "unknown"}): ${row.bom_reason ?? "the product has no BOM to produce from."}`;
  }
  if (!(row.planned_qty > 0)) {
    return `Already covered: open production runs hold ${row.open_run_qty ?? 0} against ${row.required_qty} required.`;
  }
  return null;
}

/** The warning recorded on a run planned from a usable but not verified BOM. Pure. */
export function planRowWarning(row: ConsolidatedDemandRow): string | null {
  if (row.bom_classification === "OVERRIDDEN") {
    return `BOM status ${row.bom_status} was manually overridden. Check the ingredient quantities before production.`;
  }
  if (row.bom_status && row.bom_status !== "COMPLETE") return `BOM is ${row.bom_status}: ${row.bom_reason ?? ""}`.trim();
  return null;
}

export async function createProductionRunsFromPlan(
  supabase: SupabaseClient,
  companyId: string,
  request: PlanRunsRequest,
  actor: string
): Promise<PlanRunsResult> {
  const plan = await getProductionPlanWithBom(supabase, companyId, {
    requiredFrom: request.requiredFrom ?? null,
    requiredTo: request.requiredTo ?? null,
    includeAwaitingApproval: !!request.includeAwaitingApproval,
  });
  const byProduct = new Map(plan.demand.map((row) => [row.product_id, row]));
  const result: PlanRunsResult = { created: [], skipped: [] };

  for (const productId of request.productIds) {
    const row = byProduct.get(productId);
    if (!row) {
      result.skipped.push({ productId, productName: productId, reason: "No open order demand for this product in the selected period." });
      continue;
    }
    const refusal = planRowRefusal(row);
    if (refusal) {
      result.skipped.push({ productId, productName: row.product_name, reason: refusal });
      continue;
    }
    const warning = planRowWarning(row);
    const sources = row.store_contributions
      .map((c) => `${c.store_name} ${c.quantity}${c.required_date ? ` by ${c.required_date}` : ""}`)
      .join("; ");
    const run = await createProductionRun(supabase, companyId, {
      bom_id: row.bom_id!,
      product_id: row.product_id,
      planned_qty: row.planned_qty,
      notes: [`Planned from the Production Plan: ${row.planned_qty} of ${row.required_qty} required (${sources || "orders"}).`, warning]
        .filter(Boolean)
        .join(" "),
      created_by: actor,
    });

    const dueDate = row.required_date ?? null;
    let scheduled = true;
    try {
      await updateProductionRunControl(supabase, companyId, run.id, { planned_date: request.plannedDate, due_date: dueDate }, actor);
    } catch (error) {
      // A database without the control columns still gets the run; the result says it is unscheduled.
      if (!(error instanceof ProductionControlError && error.status === 503)) throw error;
      scheduled = false;
    }

    await writeProductionAudit(supabase, {
      companyId,
      productionRunId: run.id,
      eventType: "Created From Production Plan",
      actor,
      fieldName: "planned_qty",
      oldValue: String(row.required_qty),
      newValue: String(row.planned_qty),
      detail:
        `Required ${row.required_qty}, already in open runs ${row.open_run_qty ?? 0}, planned ${row.planned_qty}. ` +
        `BOM ${row.bom_name ?? row.bom_id} (${row.bom_status}). Orders: ${sources || "—"}.` +
        (warning ? ` Warning: ${warning}` : ""),
    });

    result.created.push({
      runId: run.id,
      runNumber: run.run_number,
      productId: row.product_id,
      productName: row.product_name,
      plannedQty: row.planned_qty,
      dueDate,
      scheduled,
      warning: scheduled ? warning : [warning, "Planned and due dates could not be recorded on this database."].filter(Boolean).join(" "),
    });
  }
  return result;
}
