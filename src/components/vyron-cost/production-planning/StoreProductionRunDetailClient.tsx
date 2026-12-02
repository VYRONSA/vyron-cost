"use client";


import EnterpriseScrollContainer from "@/components/vyron-ui/EnterpriseScrollContainer";
import Link from "next/link";
import { useEffect, useState } from "react";
import { VyronPremiumPageShell } from "@/components/vyron-premium/VyronPremiumPageShell";
import { VYRON_MASTER, VYRON_TABLE } from "@/components/vyron-ui";
import { formatStoreOrderMoney } from "@/components/vyron-cost/store-ordering/store-order-ui";
import type { StoreProductionRunRow } from "@/lib/vyron-store-production-planning";

export default function StoreProductionRunDetailClient({ runId }: { runId: string }) {
  const [run, setRun] = useState<StoreProductionRunRow | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    // State is set only from the promise callbacks, never synchronously in the effect body.
    let cancelled = false;
    fetch(`/api/store-production-runs/${runId}`)
      .then((response) => response.json())
      .then((data) => {
        if (cancelled) return;
        if (!data.ok || !data.run) setError(data.error || "Production run not found.");
        else setRun(data.run as StoreProductionRunRow);
      })
      .catch(() => {
        if (!cancelled) setError("Production run not found.");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [runId]);

  return (
    <VyronPremiumPageShell
      config={{
        badge: "Production Planning",
        title: run?.run_number || "Production Run",
        subtitle: run ? `${run.production_date} · ${run.status}` : "Loading…",
        outcomes: ["Product lines from consolidated store demand", "BOM ingredient requirements", "Non-blocking shortage warnings"],
      }}
      actions={
        <div className="flex flex-wrap gap-2">
          <Link href="/production-planning" className="rounded-xl bg-[#1F4757] px-4 py-2.5 text-sm font-bold text-white">
            Create production runs from the plan
          </Link>
          <Link href="/production-runs" className="rounded-xl border border-[#E2E8F0] px-4 py-2.5 text-sm font-bold text-[#334155]">
            Back to runs
          </Link>
        </div>
      }
    >
      <div className="space-y-6">
        {error ? (
          <div className="rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm font-semibold text-rose-800">
            {error}
          </div>
        ) : null}

        {loading ? (
          <div className="rounded-2xl border border-[#E2E8F0] bg-white px-4 py-8 text-center text-sm font-semibold text-[#64748B]">
            Loading production run…
          </div>
        ) : run ? (
          <>
            <section className={`${VYRON_MASTER.moduleDataSection} grid gap-4 md:grid-cols-3`}>
              <div>
                <div className="text-[11px] font-bold uppercase tracking-[0.14em] text-[#64748B]">Total Cost</div>
                <div className="mt-1 text-2xl font-black">{formatStoreOrderMoney(run.total_cost)}</div>
              </div>
              <div>
                <div className="text-[11px] font-bold uppercase tracking-[0.14em] text-[#64748B]">Products</div>
                <div className="mt-1 text-2xl font-black">{run.lines?.length || 0}</div>
              </div>
              <div>
                <div className="text-[11px] font-bold uppercase tracking-[0.14em] text-[#64748B]">Status</div>
                <div className="mt-1 text-2xl font-black">{run.status}</div>
              </div>
            </section>

            <section className={VYRON_MASTER.moduleDataSection}>
              <h2 className="mb-4 text-lg font-black text-[#0B202B]">Product Lines</h2>
              <EnterpriseScrollContainer className="rounded-2xl border border-[#E2E8F0]">
                <table className="min-w-full">
                  <thead className={VYRON_TABLE.head}>
                    <tr>
                      <th className="px-4 py-3 text-left">Product</th>
                      <th className="px-4 py-3 text-right">Required</th>
                      <th className="px-4 py-3 text-right">Planned</th>
                      <th className="px-4 py-3 text-right">Produced</th>
                      <th className="px-4 py-3 text-right">Cost</th>
                      <th className="px-4 py-3 text-left">Stores</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(run.lines || []).map((line) => (
                      <tr key={line.id} className={VYRON_TABLE.row}>
                        <td className="px-4 py-3 font-semibold">{line.product_name}</td>
                        <td className="px-4 py-3 text-right text-sm">{line.required_qty}</td>
                        <td className="px-4 py-3 text-right text-sm">{line.planned_qty}</td>
                        <td className="px-4 py-3 text-right text-sm">{line.produced_qty}</td>
                        <td className="px-4 py-3 text-right text-sm font-bold">{formatStoreOrderMoney(line.total_cost)}</td>
                        <td className="px-4 py-3 text-sm text-[#64748B]">
                          {line.store_contributions.map((s) => `${s.store_name} (${s.quantity})`).join(" · ")}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </EnterpriseScrollContainer>
            </section>

            <section className={VYRON_MASTER.moduleDataSection}>
              <h2 className="mb-4 text-lg font-black text-[#0B202B]">Required Ingredients</h2>
              <EnterpriseScrollContainer className="rounded-2xl border border-[#E2E8F0]">
                <table className="min-w-full">
                  <thead className={VYRON_TABLE.head}>
                    <tr>
                      <th className="px-4 py-3 text-left">Ingredient</th>
                      <th className="px-4 py-3 text-right">Required</th>
                      <th className="px-4 py-3 text-right">In Stock</th>
                      <th className="px-4 py-3 text-right">Shortfall</th>
                      <th className="px-4 py-3 text-left">Warning</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(run.ingredient_requirements || []).map((row) => (
                      <tr key={`${row.ingredient_id || row.ingredient_name}`} className={VYRON_TABLE.row}>
                        <td className="px-4 py-3 font-semibold">{row.ingredient_name}</td>
                        <td className="px-4 py-3 text-right text-sm">{row.required_qty} {row.unit}</td>
                        <td className="px-4 py-3 text-right text-sm">{row.available_qty} {row.unit}</td>
                        <td className="px-4 py-3 text-right text-sm">{row.shortfall} {row.unit}</td>
                        <td className="px-4 py-3">
                          {row.has_shortage ? (
                            <span className="rounded-full bg-[var(--vyron-warning-bg)] px-2.5 py-1 text-[10px] font-black uppercase tracking-wide text-[var(--vyron-warning-fg)]">
                              Shortage Warning
                            </span>
                          ) : (
                            "OK"
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </EnterpriseScrollContainer>
            </section>
          </>
        ) : null}
      </div>
    </VyronPremiumPageShell>
  );
}
