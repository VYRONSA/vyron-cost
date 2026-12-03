"use client";


import EnterpriseScrollContainer from "@/components/vyron-ui/EnterpriseScrollContainer";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { VyronPremiumPageShell } from "@/components/vyron-premium/VyronPremiumPageShell";
import { VYRON_MASTER, VYRON_TABLE } from "@/components/vyron-ui";
import { formatStoreOrderMoney } from "@/components/vyron-cost/store-ordering/store-order-ui";
import { useManufacturingPermissions } from "@/hooks/useModulePermissions";
import ProductionScheduleSection from "@/components/vyron-cost/production-planning/ProductionScheduleSection";
import type {
  ConsolidatedDemandRow,
  IngredientRequirementRow,
  StockReliability,
} from "@/lib/vyron-store-production-planning";
import type { PlanRunsResult } from "@/lib/vyron-production-plan-runs";

/** A row can become a production run when its BOM is usable and something is still to plan. */
const plannable = (row: ConsolidatedDemandRow) => !!row.bom_usable && !!row.bom_id && row.planned_qty > 0;

export default function ProductionPlanningClient() {
  const { canCreate } = useManufacturingPermissions();
  const [demand, setDemand] = useState<ConsolidatedDemandRow[]>([]);
  const [ingredients, setIngredients] = useState<IngredientRequirementRow[]>([]);
  const [reliability, setReliability] = useState<StockReliability | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [requiredFrom, setRequiredFrom] = useState("");
  const [requiredTo, setRequiredTo] = useState("");
  /** The filter the plan on screen was generated with; runs are created against the same plan. */
  const [applied, setApplied] = useState<{ from: string; to: string; unapproved: boolean }>({ from: "", to: "", unapproved: false });
  const [includeUnapproved, setIncludeUnapproved] = useState(false);
  const [plannedDate, setPlannedDate] = useState(() => new Date(Date.now() + 2 * 3600 * 1000).toISOString().slice(0, 10));
  const [scheduleVersion, setScheduleVersion] = useState(0);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [result, setResult] = useState<PlanRunsResult | null>(null);

  const loadPlan = useCallback(async (from = "", to = "", unapproved = false) => {
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams();
      if (from) qs.set("from", from);
      if (to) qs.set("to", to);
      if (unapproved) qs.set("unapproved", "1");
      const response = await fetch(`/api/production-planning/demand${qs.toString() ? `?${qs}` : ""}`);
      const data = await response.json();
      if (!data.ok) {
        setError(data.error || "Could not generate production plan.");
        return;
      }
      const rows = (data.demand || []) as ConsolidatedDemandRow[];
      setDemand(rows);
      setIngredients((data.ingredients || []) as IngredientRequirementRow[]);
      setReliability((data.stockReliability || null) as StockReliability | null);
      setSelected(new Set(rows.filter(plannable).map((r) => r.product_id)));
      setApplied({ from, to, unapproved });
      const sources = unapproved ? "approved store orders and customer sales orders, including orders awaiting approval" : "approved store orders and customer sales orders";
      setMessage(from || to ? `Production plan generated from ${sources} required ${from || "…"} to ${to || "…"}.` : `Production plan generated from ${sources}.`);
    } catch {
      setError("Could not generate production plan.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const t = setTimeout(() => void loadPlan(), 0);
    return () => clearTimeout(t);
  }, [loadPlan]);

  const selectable = useMemo(() => demand.filter(plannable), [demand]);
  const selectedCount = selectable.filter((r) => selected.has(r.product_id)).length;

  function toggle(productId: string) {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(productId)) next.delete(productId);
      else next.add(productId);
      return next;
    });
  }

  async function createProductionRuns() {
    if (!canCreate || !selectedCount) return;
    setSaving(true);
    setError(null);
    setMessage(null);
    setResult(null);
    try {
      const response = await fetch("/api/production-planning/runs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          product_ids: selectable.filter((r) => selected.has(r.product_id)).map((r) => r.product_id),
          planned_date: plannedDate || null,
          required_from: applied.from || null,
          required_to: applied.to || null,
          include_awaiting_approval: applied.unapproved,
        }),
      });
      const data = await response.json();
      if (!data.ok) {
        setError(data.error || "Creating production runs failed.");
        return;
      }
      setResult({ created: data.created || [], skipped: data.skipped || [] });
      setScheduleVersion((v) => v + 1);
      // Re-net the plan: what was just planned is now "already in open runs".
      await loadPlan(applied.from, applied.to, applied.unapproved);
    } catch {
      setError("Creating production runs failed.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <VyronPremiumPageShell
      config={{
        badge: "Production Planning",
        title: "Production Plan",
        subtitle: "Consolidate store order and customer sales order demand into production runs.",
        outcomes: [
          "Aggregate Approved, Picking and Ready for Dispatch orders",
          "Net demand against open production runs and check each BOM",
          "Create production runs; surface raw material shortages without blocking",
        ],
      }}
      actions={
        <div className="flex flex-wrap gap-2">
          <label className="flex items-center gap-1 text-xs font-bold text-[#334155]">
            Required from
            <input type="date" value={requiredFrom} onChange={(e) => setRequiredFrom(e.target.value)} className="rounded-lg border border-[#E2E8F0] px-2 py-1.5 text-sm" />
          </label>
          <label className="flex items-center gap-1 text-xs font-bold text-[#334155]">
            to
            <input type="date" value={requiredTo} onChange={(e) => setRequiredTo(e.target.value)} className="rounded-lg border border-[#E2E8F0] px-2 py-1.5 text-sm" />
          </label>
          <label className="flex items-center gap-1 text-xs font-bold text-[#334155]" title="Customer sales orders submitted but not yet approved. They may still be cancelled.">
            <input type="checkbox" checked={includeUnapproved} onChange={(e) => setIncludeUnapproved(e.target.checked)} data-testid="include-awaiting-approval" />
            Include orders awaiting approval
          </label>
          <button
            type="button"
            disabled={loading}
            onClick={() => void loadPlan(requiredFrom, requiredTo, includeUnapproved)}
            className="rounded-xl border border-[#E2E8F0] px-4 py-2.5 text-sm font-bold text-[#334155]"
          >
            Generate Plan
          </button>
          {canCreate ? (
            <label className="flex items-center gap-1 text-xs font-bold text-[#334155]">
              Planned production date
              <input type="date" value={plannedDate} onChange={(e) => setPlannedDate(e.target.value)} className="rounded-lg border border-[#E2E8F0] px-2 py-1.5 text-sm" data-testid="planned-production-date" />
            </label>
          ) : null}
          {canCreate ? (
            <button
              type="button"
              disabled={saving || loading || !selectedCount}
              onClick={() => void createProductionRuns()}
              className={`${VYRON_MASTER.primaryBtn} px-4 py-2.5 text-sm disabled:opacity-60`}
            >
              {saving ? "Creating…" : `Create Production Runs (${selectedCount})`}
            </button>
          ) : null}
        </div>
      }
    >
      <div className="space-y-6">
        {message ? (
          <div className="rounded-2xl border border-[var(--vyron-success-border)] bg-[var(--vyron-success-bg)] px-4 py-3 text-sm font-semibold text-[var(--vyron-success-fg)]">
            {message}
          </div>
        ) : null}
        {error ? (
          <div className="rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm font-semibold text-rose-800">
            {error}
          </div>
        ) : null}
        {result ? (
          <div className="space-y-2 rounded-2xl border border-[#E2E8F0] bg-white px-4 py-3 text-sm" data-testid="plan-runs-result">
            <div className="font-black text-[#0B202B]">
              {result.created.length} production run(s) created{result.skipped.length ? `, ${result.skipped.length} product(s) not planned` : ""}.
            </div>
            {result.created.map((r) => (
              <div key={r.runId} className="text-[#334155]">
                <Link href={`/manufacturing/runs/${r.runId}`} className="font-semibold underline">
                  {r.runNumber}
                </Link>{" "}
                {r.productName}: {r.plannedQty} planned{r.dueDate ? `, due ${r.dueDate}` : ""}
                {r.warning ? <span className="block text-xs font-semibold text-amber-700">{r.warning}</span> : null}
              </div>
            ))}
            {result.skipped.map((s) => (
              <div key={s.productId} className="text-rose-800">
                {s.productName}: {s.reason}
              </div>
            ))}
          </div>
        ) : null}

        <section className={VYRON_MASTER.moduleDataSection}>
          <h2 className="mb-4 text-lg font-black text-[#0B202B]">Consolidated Product Demand</h2>
          <EnterpriseScrollContainer className="rounded-2xl border border-[#E2E8F0]">
            <table className="min-w-full">
              <thead className={VYRON_TABLE.head}>
                <tr>
                  <th className="px-3 py-3 text-left">Plan</th>
                  <th className="px-4 py-3 text-left">Product</th>
                  <th className="px-4 py-3 text-left">Required by</th>
                  <th className="px-4 py-3 text-right">Orders</th>
                  <th className="px-4 py-3 text-right">Required Qty</th>
                  <th className="px-4 py-3 text-right">In Open Runs</th>
                  <th className="px-4 py-3 text-right">Planned Qty</th>
                  <th className="px-4 py-3 text-right">FG On Hand</th>
                  <th className="px-4 py-3 text-right">Cost</th>
                  <th className="px-4 py-3 text-left">BOM</th>
                  <th className="px-4 py-3 text-left">Orders Contributing</th>
                </tr>
              </thead>
              <tbody>
                {loading ? (
                  <tr>
                    <td colSpan={11} className="px-4 py-8 text-center text-sm font-semibold text-[#64748B]">
                      Generating plan…
                    </td>
                  </tr>
                ) : demand.length === 0 ? (
                  <tr>
                    <td colSpan={11} className="px-4 py-8 text-center text-sm font-semibold text-[#64748B]">
                      No production demand from store orders or customer sales orders{requiredFrom || requiredTo ? " required in this date range" : ""}.
                    </td>
                  </tr>
                ) : (
                  demand.map((row) => {
                    const canPlan = plannable(row);
                    return (
                      <tr key={row.product_id} className={`${VYRON_TABLE.row} ${VYRON_TABLE.rowHover}`}>
                        <td className="px-3 py-3">
                          <input
                            type="checkbox"
                            aria-label={`Plan ${row.product_name}`}
                            disabled={!canPlan || !canCreate}
                            checked={canPlan && selected.has(row.product_id)}
                            onChange={() => toggle(row.product_id)}
                          />
                        </td>
                        <td className="px-4 py-3 font-semibold text-[#0B202B]">{row.product_name}</td>
                        <td className="px-4 py-3 text-sm">{row.required_date || <span className="text-[#94A3B8]">not stated</span>}</td>
                        <td className="px-4 py-3 text-right text-sm">{row.order_count ?? "—"}</td>
                        <td className="px-4 py-3 text-right text-sm">{row.required_qty}</td>
                        <td className="px-4 py-3 text-right text-sm">{row.open_run_qty ?? 0}</td>
                        <td className="px-4 py-3 text-right text-sm font-bold">{row.planned_qty}</td>
                        <td className="px-4 py-3 text-right text-sm">
                          {row.fg_on_hand === null || row.fg_on_hand === undefined ? (
                            <span className="text-[#94A3B8]">no stock record</span>
                          ) : (
                            <>
                              {row.fg_on_hand}
                              {reliability && !reliability.finishedGoods.verified ? (
                                <span title={reliability.finishedGoods.reason ?? undefined} className="ml-1 rounded-full bg-amber-50 px-1.5 py-0.5 text-[9px] font-black uppercase text-amber-800">
                                  unverified
                                </span>
                              ) : null}
                            </>
                          )}
                        </td>
                        <td className="px-4 py-3 text-right text-sm font-bold">{formatStoreOrderMoney(row.total_cost)}</td>
                        <td className="max-w-[22rem] px-4 py-3 text-xs">
                          <span
                            className={`rounded-full px-2 py-0.5 font-black uppercase ${
                              row.bom_status === "COMPLETE" ? "bg-emerald-50 text-emerald-700" : row.bom_usable ? "bg-amber-50 text-amber-700" : "bg-rose-50 text-rose-700"
                            }`}
                          >
                            {row.bom_classification === "OVERRIDDEN" ? `${row.bom_status} · overridden` : row.bom_status ?? "—"}
                          </span>
                          {row.bom_name ? <span className="ml-1 text-[#334155]">{row.bom_name}</span> : null}
                          {row.bom_reason ? <span className="mt-1 block text-[#64748B]">{row.bom_reason}</span> : null}
                        </td>
                        <td className="px-4 py-3 text-sm text-[#334155]">
                          {row.store_contributions
                            .map((store) => `${store.store_name} (${store.quantity}${store.required_date ? `, by ${store.required_date}` : ""})`)
                            .join(" · ") || "—"}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </EnterpriseScrollContainer>
          <p className="mt-2 text-xs text-[#64748B]">
            Planned Qty = Required Qty less what open production runs already hold. Finished-goods stock on hand is shown for your decision and is not deducted automatically. A product without a usable BOM cannot be planned; the reason is shown, as on the BOM Completeness report.
          </p>
          {reliability && !reliability.finishedGoods.verified ? (
            <p className="mt-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-bold text-amber-900">
              Finished-goods on hand is unverified: {reliability.finishedGoods.reason}
            </p>
          ) : null}
          {reliability && reliability.ingredients.uncounted > 0 ? (
            <p className="mt-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-bold text-amber-900">
              {reliability.ingredients.uncounted} of {reliability.ingredients.counted + reliability.ingredients.uncounted} ingredient stock figures below are unverified (no posted stock count in the last {reliability.ingredients.freshDays} days). Their shortages are what the records say, not what is on the shelf.
            </p>
          ) : null}
        </section>

        <section className={VYRON_MASTER.moduleDataSection}>
          <h2 className="mb-4 text-lg font-black text-[#0B202B]">Required Ingredients (BOM)</h2>
          <EnterpriseScrollContainer className="rounded-2xl border border-[#E2E8F0]">
            <table className="min-w-full">
              <thead className={VYRON_TABLE.head}>
                <tr>
                  <th className="px-4 py-3 text-left">Ingredient</th>
                  <th className="px-4 py-3 text-right">Required</th>
                  <th className="px-4 py-3 text-right">In Stock</th>
                  <th className="px-4 py-3 text-right">Shortfall</th>
                  <th className="px-4 py-3 text-left">Stock basis</th>
                  <th className="px-4 py-3 text-left">Warning</th>
                </tr>
              </thead>
              <tbody>
                {loading ? (
                  <tr>
                    <td colSpan={6} className="px-4 py-8 text-center text-sm font-semibold text-[#64748B]">
                      Loading ingredients…
                    </td>
                  </tr>
                ) : ingredients.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="px-4 py-8 text-center text-sm font-semibold text-[#64748B]">
                      No BOM ingredient requirements found.
                    </td>
                  </tr>
                ) : (
                  ingredients.map((row) => (
                    <tr key={`${row.ingredient_id || row.ingredient_name}`} className={VYRON_TABLE.row}>
                      <td className="px-4 py-3 font-semibold text-[#0B202B]">{row.ingredient_name}</td>
                      <td className="px-4 py-3 text-right text-sm">
                        {row.required_qty} {row.unit}
                      </td>
                      <td className="px-4 py-3 text-right text-sm">
                        {row.available_qty} {row.unit}
                      </td>
                      <td className="px-4 py-3 text-right text-sm">{row.shortfall} {row.unit}</td>
                      <td className="px-4 py-3 text-xs">
                        {!row.stock_item_id ? (
                          <span className="font-bold text-[#94A3B8]">No stock record — 0 is not a count</span>
                        ) : row.stock_verified ? (
                          <span className="font-bold text-emerald-700">Counted {row.last_counted_at}</span>
                        ) : (
                          <span className="rounded-full bg-amber-50 px-2 py-0.5 font-black uppercase text-amber-800">
                            {row.last_counted_at ? `Unverified · last counted ${row.last_counted_at}` : "Unverified · never counted"}
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3">
                        {row.has_shortage ? (
                          <span className="rounded-full bg-[var(--vyron-warning-bg)] px-2.5 py-1 text-[10px] font-black uppercase tracking-wide text-[var(--vyron-warning-fg)]">
                            Shortage Warning
                          </span>
                        ) : (
                          <span className="text-xs text-[#64748B]">OK</span>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </EnterpriseScrollContainer>
          <p className="mt-2 text-xs text-[#64748B]">
            Required = BOM quantity × planned quantity ÷ BOM yield, plus line wastage, for the products planned above (ingredient and packaging lines, as production consumes them). In Stock is the stock item production deducts from. Quantities are in the BOM line unit; no unit conversion is applied.
          </p>
        </section>

        <ProductionScheduleSection key={scheduleVersion} canEdit={canCreate} />

        <p className="text-sm text-[#64748B]">
          Source orders: store orders that are Approved, Picking or Ready for Dispatch, and customer sales orders that are Approved or Picking (quantity still to be invoiced); orders Awaiting Approval only when you tick that option, and they are labelled &quot;awaiting approval&quot;. &quot;Required by&quot; is the earliest required date (store orders) or requested delivery date (customer sales orders); the date filter uses it.{" "}
          <Link href="/manufacturing/runs" className="font-semibold text-[#334155] underline">
            View production runs
          </Link>
        </p>
      </div>
    </VyronPremiumPageShell>
  );
}
