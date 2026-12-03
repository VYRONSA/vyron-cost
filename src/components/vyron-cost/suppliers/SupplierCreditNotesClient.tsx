"use client";

import EnterpriseScrollContainer from "@/components/vyron-ui/EnterpriseScrollContainer";
import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Download, FilePlus2, RefreshCw, Search, Upload } from "lucide-react";
import { useModulePermissions } from "@/hooks/useModulePermissions";
import { VyronPremiumPageShell } from "@/components/vyron-premium/VyronPremiumPageShell";
import StatusPill from "@/components/vyron-cost/StatusPill";

type LineSummary = {
  lines: number;
  untreated: number;
  returnQty: number;
  returnValue: number;
  writeOffQty: number;
  writeOffValue: number;
  noGoodsValue: number;
};

type CreditNote = {
  id: string;
  supplier_name: string;
  credit_note_number: string;
  credit_note_date: string;
  original_invoice_number: string | null;
  status: string;
  source: string;
  subtotal: number;
  vat: number;
  total: number;
  posted_by: string | null;
  posted_at: string | null;
  lineSummary: LineSummary;
};

type WriteOff = {
  credit_note_id: string;
  credit_note_number: string;
  supplier_name: string;
  written_off_at: string | null;
  written_off_by: string | null;
  item_name: string;
  quantity: number;
  unit: string | null;
  value: number;
  reason: string | null;
  reversed: boolean;
};

const money = (value: number | null | undefined) =>
  new Intl.NumberFormat("en-ZA", { style: "currency", currency: "ZAR", minimumFractionDigits: 2 }).format(Number(value) || 0);
const qty = (value: number) => new Intl.NumberFormat("en-ZA", { maximumFractionDigits: 4 }).format(Number(value) || 0);

const ALL = "__all__";
const TEMPLATE =
  "credit_note_number,credit_note_date,supplier,original_invoice_number,item,stock_item_code,quantity,unit,unit_price,vat_rate,treatment,write_off_reason\r\n" +
  "CN-1001,2026-12-01,Supplier name exactly as in VOLORA,INV-5501,Cheddar 5kg,ING-1234ABCD,2,kg,98.50,15,write_off,Damaged in transit\r\n";

const inputClass = "mt-1 w-full rounded-xl border border-[rgba(11,32,43,0.10)] bg-white px-3 py-2 text-sm font-semibold text-slate-900 outline-none";
const labelClass = "text-[10px] font-black uppercase tracking-[0.14em] text-slate-500";

export default function SupplierCreditNotesClient() {
  const { canEdit } = useModulePermissions("suppliers");
  const [notes, setNotes] = useState<CreditNote[]>([]);
  const [installed, setInstalled] = useState(true);
  const [writeOffs, setWriteOffs] = useState<WriteOff[]>([]);
  const [loading, setLoading] = useState(true);
  const [message, setMessage] = useState("");
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState(ALL);
  const [importing, setImporting] = useState(false);

  // Loading starts true; a refresh sets it before calling this (no state set synchronously inside the effect).
  const load = useCallback(async () => {
    try {
      const [listRes, woRes] = await Promise.all([fetch("/api/supplier-credit-notes", { cache: "no-store" }), fetch("/api/supplier-credit-notes?writeOffs=1", { cache: "no-store" })]);
      const list = await listRes.json();
      const wo = await woRes.json();
      if (!list.ok) setMessage(list.error || "Could not load credit notes.");
      setNotes(list.creditNotes || []);
      setInstalled(list.installed !== false);
      setWriteOffs(wo.writeOffs || []);
    } catch {
      setMessage("Could not load credit notes.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    Promise.resolve().then(load);
  }, [load]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return notes.filter(
      (n) =>
        (statusFilter === ALL || n.status === statusFilter) &&
        (!q || [n.credit_note_number, n.supplier_name, n.original_invoice_number].some((v) => String(v || "").toLowerCase().includes(q)))
    );
  }, [notes, search, statusFilter]);

  const tiles = useMemo(() => {
    const posted = notes.filter((n) => n.status === "Posted");
    return [
      { label: "Posted credit (incl VAT)", value: money(posted.reduce((s, n) => s + Number(n.total), 0)) },
      { label: "Returned to stock (excl VAT)", value: money(posted.reduce((s, n) => s + n.lineSummary.returnValue, 0)) },
      { label: "Written off (excl VAT)", value: money(posted.reduce((s, n) => s + n.lineSummary.writeOffValue, 0)) },
      { label: "Drafts awaiting posting", value: String(notes.filter((n) => n.status === "Draft").length) },
    ];
  }, [notes]);

  async function importCsv(file: File) {
    setImporting(true);
    setMessage("");
    try {
      const csv = await file.text();
      const res = await fetch("/api/supplier-credit-notes", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "import", csv }) });
      const data = await res.json();
      if (!data.ok) {
        setMessage(data.error || "Import failed.");
        return;
      }
      const skipped = (data.skipped || []) as Array<{ credit_note_number: string; supplier: string; reason: string }>;
      setMessage(
        `Imported ${data.created.length} credit note(s) as drafts — nothing posted, no stock moved.` +
          (skipped.length ? ` Skipped ${skipped.length}: ${skipped.map((s) => `${s.credit_note_number} (${s.supplier}): ${s.reason}`).join("; ")}` : "")
      );
      await load();
    } catch {
      setMessage("Import failed.");
    } finally {
      setImporting(false);
    }
  }

  function downloadTemplate() {
    const url = URL.createObjectURL(new Blob([TEMPLATE], { type: "text/csv" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = "supplier-credit-notes-template.csv";
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <VyronPremiumPageShell
      dense
      panelsBelowContent
      config={{
        visualVariant: "suppliers",
        badge: "Premium Procurement Workspace",
        title: "Supplier Credit Notes",
        subtitle:
          "Capture a supplier's credit note against the original invoice and decide, line by line, whether the goods return to usable stock or are written off. The supplier credit and the stock treatment are recorded separately.",
        outcomes: [
          "Capture or import a credit note as a draft — capturing never changes stock",
          "Choose per line: return to usable stock, or write off / discard",
          "Confirm the financial and stock effect before posting",
          "Reverse a posted credit note with reversing movements — never delete it",
        ],
        formulaTitle: "Credit note formulas",
        formulas: [
          { label: "Line excl", formula: "Quantity × Unit price" },
          { label: "Line VAT", formula: "Line excl × VAT rate ÷ 100" },
          { label: "Credit total", formula: "Σ Line excl + Σ Line VAT" },
          { label: "Stock increase", formula: "Σ quantity of lines returned to usable stock only" },
        ],
        intelligenceTitle: "Controls",
        intelligenceItems: [
          { label: "No automatic stock", detail: "A credit note never adds stock because it was captured. Only lines marked 'return to usable stock' do, at posting, after the physical return is confirmed." },
          { label: "Duplicates", detail: "The same supplier and credit note number can be captured once; posting can happen once." },
          { label: "Over-crediting", detail: "A credit note cannot credit more than the original invoice (value or invoiced quantity)." },
        ],
      }}
      actions={
        <div className="flex flex-wrap gap-2">
          <button
            onClick={() => {
              setLoading(true);
              void load();
            }}
            className="inline-flex items-center gap-2 rounded-xl border border-[rgba(11,32,43,0.09)] bg-white/80 px-4 py-2 text-xs font-black text-slate-700 transition hover:bg-white"
          >
            <RefreshCw size={14} />
            Refresh
          </button>
          {canEdit && installed ? (
            <>
              <Link
                href="/supplier-invoices/credit-notes/new"
                className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-black text-white transition hover:bg-indigo-700"
              >
                <FilePlus2 size={14} />
                New credit note
              </Link>
              <label className="inline-flex cursor-pointer items-center gap-2 rounded-xl bg-indigo-50 px-4 py-2 text-xs font-black text-indigo-800 transition hover:bg-indigo-100">
                <Upload size={14} />
                {importing ? "Importing…" : "Import CSV"}
                <input
                  type="file"
                  accept=".csv,text/csv"
                  className="hidden"
                  disabled={importing}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = "";
                    if (file) void importCsv(file);
                  }}
                />
              </label>
              <button onClick={downloadTemplate} className="inline-flex items-center gap-2 rounded-xl bg-slate-100 px-4 py-2 text-xs font-black text-slate-700 transition hover:bg-slate-200">
                <Download size={14} />
                CSV template
              </button>
            </>
          ) : null}
        </div>
      }
    >
      {message ? <div className="rounded-2xl border border-indigo-100 bg-indigo-50/70 px-4 py-3 text-sm font-bold text-indigo-900">{message}</div> : null}
      {!installed ? (
        <div className="rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm font-bold text-amber-900">
          Supplier credit notes are not installed on this database yet. Ask your administrator to apply the supplier credit notes update.
        </div>
      ) : null}

      <section className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {tiles.map((tile) => (
          <div key={tile.label} className="rounded-2xl border border-white/70 bg-white/90 px-4 py-3 shadow-[0_18px_60px_rgba(30,41,59,0.06)]">
            <p className={labelClass}>{tile.label}</p>
            <p className="mt-1 text-xl font-black text-slate-950">{tile.value}</p>
          </div>
        ))}
      </section>

      <section className="rounded-[24px] border border-white/70 bg-white/90 p-4 shadow-[0_18px_60px_rgba(30,41,59,0.06)]">
        <div className="grid gap-2.5 sm:grid-cols-3">
          <label className="sm:col-span-2">
            <span className={labelClass}>Search</span>
            <span className="mt-1 flex items-center gap-2 rounded-xl border border-[rgba(11,32,43,0.10)] bg-white px-3 py-2">
              <Search size={15} className="text-slate-400" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Credit note, supplier or invoice number"
                className="w-full bg-transparent text-sm font-semibold text-slate-900 outline-none"
              />
            </span>
          </label>
          <label>
            <span className={labelClass}>Status</span>
            <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} className={inputClass}>
              <option value={ALL}>All statuses</option>
              {["Draft", "Posted", "Reversed"].map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </label>
        </div>
      </section>

      <section className="rounded-[24px] border border-white/70 bg-white/90 p-4 shadow-[0_18px_60px_rgba(30,41,59,0.06)]">
        <h2 className="mb-3 text-lg font-black text-slate-950">Credit note register</h2>
        <EnterpriseScrollContainer mode="page" className="rounded-[24px] border border-indigo-100">
          <table className="w-full min-w-[1080px] text-left text-sm">
            <thead className="bg-slate-950 text-xs font-black uppercase tracking-[0.12em] text-white">
              <tr>
                <th className="whitespace-nowrap px-4 py-3">Credit note</th>
                <th className="whitespace-nowrap px-4 py-3">Supplier</th>
                <th className="whitespace-nowrap px-4 py-3">Date</th>
                <th className="whitespace-nowrap px-4 py-3">Original invoice</th>
                <th className="whitespace-nowrap px-4 py-3 text-right">Total credit</th>
                <th className="whitespace-nowrap px-4 py-3 text-right">Returned to stock</th>
                <th className="whitespace-nowrap px-4 py-3 text-right">Written off</th>
                <th className="whitespace-nowrap px-4 py-3">Status</th>
                <th className="whitespace-nowrap px-4 py-3">Posted by</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((n) => (
                <tr key={n.id} className="border-t border-indigo-50 transition hover:bg-indigo-50/40">
                  <td className="whitespace-nowrap px-4 py-2.5">
                    <Link href={`/supplier-invoices/credit-notes/${n.id}`} className="font-black text-indigo-700 underline-offset-2 hover:underline">
                      {n.credit_note_number}
                    </Link>
                    {n.status === "Draft" && n.lineSummary.untreated > 0 ? (
                      <span className="ml-2 rounded-full bg-amber-50 px-2 py-0.5 text-[10px] font-black uppercase tracking-[0.08em] text-amber-800">
                        {n.lineSummary.untreated} line(s) need a stock treatment
                      </span>
                    ) : null}
                  </td>
                  <td className="whitespace-nowrap px-4 py-2.5 font-black text-slate-950">{n.supplier_name}</td>
                  <td className="whitespace-nowrap px-4 py-2.5 font-semibold text-slate-600">{n.credit_note_date}</td>
                  <td className="whitespace-nowrap px-4 py-2.5 font-semibold text-slate-600">{n.original_invoice_number || "—"}</td>
                  <td className="whitespace-nowrap px-4 py-2.5 text-right font-black tabular-nums">{money(n.total)}</td>
                  <td className="whitespace-nowrap px-4 py-2.5 text-right font-semibold tabular-nums text-emerald-800">
                    {n.lineSummary.returnQty ? `${qty(n.lineSummary.returnQty)} · ${money(n.lineSummary.returnValue)}` : "—"}
                  </td>
                  <td className="whitespace-nowrap px-4 py-2.5 text-right font-semibold tabular-nums text-rose-800">
                    {n.lineSummary.writeOffQty ? `${qty(n.lineSummary.writeOffQty)} · ${money(n.lineSummary.writeOffValue)}` : "—"}
                  </td>
                  <td className="whitespace-nowrap px-4 py-2.5">
                    <StatusPill status={n.status} />
                  </td>
                  <td className="whitespace-nowrap px-4 py-2.5 font-semibold text-slate-600">{n.posted_by ? `${n.posted_by} · ${String(n.posted_at).slice(0, 10)}` : "—"}</td>
                </tr>
              ))}
              {loading ? (
                <tr>
                  <td colSpan={9} className="px-4 py-10 text-center text-sm font-bold text-slate-500">
                    Loading credit notes…
                  </td>
                </tr>
              ) : null}
              {!loading && filtered.length === 0 ? (
                <tr>
                  <td colSpan={9} className="px-4 py-10 text-center text-sm font-bold text-slate-500">
                    {notes.length ? "No credit notes match these filters." : "No supplier credit notes captured yet."}
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </EnterpriseScrollContainer>
      </section>

      <section className="rounded-[24px] border border-white/70 bg-white/90 p-4 shadow-[0_18px_60px_rgba(30,41,59,0.06)]">
        <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
          <div>
            <h2 className="text-lg font-black text-slate-950">Stock write-off register</h2>
            <p className="text-sm font-semibold text-slate-500">Returned goods discarded under a supplier credit note. None of these quantities was added to stock.</p>
          </div>
          <button
            onClick={() => window.open("/api/supplier-credit-notes?writeOffs=1&format=csv", "_blank")}
            className="inline-flex items-center gap-2 rounded-xl bg-slate-100 px-4 py-2 text-xs font-black text-slate-700 transition hover:bg-slate-200"
          >
            <Download size={14} />
            Export CSV
          </button>
        </div>
        <EnterpriseScrollContainer mode="page" className="rounded-[24px] border border-rose-100">
          <table className="w-full min-w-[960px] text-left text-sm">
            <thead className="bg-slate-950 text-xs font-black uppercase tracking-[0.12em] text-white">
              <tr>
                <th className="whitespace-nowrap px-4 py-3">Written off</th>
                <th className="whitespace-nowrap px-4 py-3">By</th>
                <th className="whitespace-nowrap px-4 py-3">Item</th>
                <th className="whitespace-nowrap px-4 py-3 text-right">Quantity</th>
                <th className="whitespace-nowrap px-4 py-3 text-right">Value</th>
                <th className="whitespace-nowrap px-4 py-3">Reason</th>
                <th className="whitespace-nowrap px-4 py-3">Credit note</th>
              </tr>
            </thead>
            <tbody>
              {writeOffs.map((w, i) => (
                <tr key={`${w.credit_note_id}-${i}`} className={`border-t border-rose-50 ${w.reversed ? "text-slate-400 line-through" : ""}`}>
                  <td className="whitespace-nowrap px-4 py-2.5 font-semibold">{String(w.written_off_at || "").slice(0, 10)}</td>
                  <td className="whitespace-nowrap px-4 py-2.5 font-semibold">{w.written_off_by || "—"}</td>
                  <td className="px-4 py-2.5 font-black">{w.item_name}</td>
                  <td className="whitespace-nowrap px-4 py-2.5 text-right tabular-nums">
                    {qty(w.quantity)} {w.unit || ""}
                  </td>
                  <td className="whitespace-nowrap px-4 py-2.5 text-right font-black tabular-nums">{money(w.value)}</td>
                  <td className="px-4 py-2.5 font-semibold">{w.reason}</td>
                  <td className="whitespace-nowrap px-4 py-2.5">
                    <Link href={`/supplier-invoices/credit-notes/${w.credit_note_id}`} className="font-black text-indigo-700 hover:underline">
                      {w.credit_note_number}
                    </Link>{" "}
                    <span className="text-xs font-semibold">{w.supplier_name}</span>
                    {w.reversed ? <span className="ml-2 text-[10px] font-black uppercase text-slate-500 no-underline">reversed</span> : null}
                  </td>
                </tr>
              ))}
              {!loading && writeOffs.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-4 py-8 text-center text-sm font-bold text-slate-500">
                    Nothing written off under a supplier credit note.
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </EnterpriseScrollContainer>
      </section>
    </VyronPremiumPageShell>
  );
}
