"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { AlertTriangle, ArrowLeft, CheckCircle2, ListPlus, Plus, RotateCcw, Save, Send, Trash2 } from "lucide-react";
import { useModulePermissions } from "@/hooks/useModulePermissions";
import { useWorkspacePermissions } from "@/hooks/useWorkspacePermissions";
import StatusPill from "@/components/vyron-cost/StatusPill";

type Treatment = "return_to_stock" | "write_off" | "no_goods" | "";

type Line = {
  key: string;
  itemName: string;
  stockItemId: string;
  stockSearch: string;
  originalInvoiceLineId: string;
  quantity: string;
  unit: string;
  unitCost: string;
  vatRate: string;
  stockTreatment: Treatment;
  writeOffReason: string;
};

type Options = {
  suppliers: Array<{ id: string; supplier_name: string }>;
  stockItems: Array<{ id: string; item_code: string | null; description: string; unit: string | null }>;
  invoices: Array<{
    origin: "register" | "document";
    id: string;
    invoice_number: string;
    invoice_date: string | null;
    total: number | null;
    lines: Array<{ id: string; item_name: string; quantity: number; unit: string | null; unit_cost: number; vat_rate: number | null; stock_item_id: string | null }>;
  }>;
  goodsReceipts: Array<{ id: string; grn_number: string | null; created_at: string }>;
};

type Detail = {
  creditNote: Record<string, unknown> & {
    id: string;
    status: string;
    supplier_id: string;
    supplier_name: string;
    credit_note_number: string;
    credit_note_date: string;
    original_invoice_origin: "register" | "document" | null;
    original_invoice_id: string | null;
    original_invoice_number: string | null;
    goods_receipt_id: string | null;
    goods_receipt_number: string | null;
    subtotal: number;
    vat: number;
    total: number;
    notes: string | null;
    posted_by: string | null;
    posted_at: string | null;
    reversed_by: string | null;
    reversed_at: string | null;
    reversal_reason: string | null;
    accounting_snapshot: { missing?: string[] } | null;
  };
  lines: Array<{
    id: string;
    item_name: string;
    stock_item_id: string | null;
    original_invoice_line_id: string | null;
    quantity: number;
    unit: string | null;
    unit_cost: number;
    vat_rate: number;
    line_excl: number;
    line_vat: number;
    line_total: number;
    stock_treatment: Treatment | null;
    write_off_reason: string | null;
  }>;
  events: Array<{ id: string; event: string; actor: string; created_at: string; detail: Record<string, unknown> }>;
  movements: Array<{ id: string; stock_item_id: string; movement_type: string; quantity_in: number; quantity_out: number; unit_cost: number; movement_date: string; actor: string | null; metadata: Record<string, unknown> | null }>;
};

type Preview = {
  creditNote: Detail["creditNote"];
  lines: Array<Detail["lines"][number] & { stock_item_name: string | null; stock_item_unit: string | null; stock_on_hand_before: number | null; stock_on_hand_after: number | null }>;
  financial: { supplierCredit: number; subtotal: number; vat: number; effect: string; vatNote: string };
  inventory: { returnedQty: number; returnedValue: number; writtenOffQty: number; writtenOffValue: number; noGoodsValue: number; effect: string };
  accounting: { configured: boolean; missing: string[]; note: string; inventoryAccount: { code: string | null; name: string | null } | null; writeOffAccount: { code: string | null; name: string | null } | null };
  needsReturnVerification: boolean;
  blockers: string[];
  warnings: string[];
};

const money = (value: number | null | undefined) =>
  new Intl.NumberFormat("en-ZA", { style: "currency", currency: "ZAR", minimumFractionDigits: 2 }).format(Number(value) || 0);
const fmtQty = (value: number | null | undefined) => new Intl.NumberFormat("en-ZA", { maximumFractionDigits: 6 }).format(Number(value) || 0);
const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
const newKey = () => Math.random().toString(36).slice(2);
const blankLine = (): Line => ({ key: newKey(), itemName: "", stockItemId: "", stockSearch: "", originalInvoiceLineId: "", quantity: "", unit: "", unitCost: "", vatRate: "15", stockTreatment: "", writeOffReason: "" });
const today = () => new Date().toISOString().slice(0, 10);

const card = "rounded-[24px] border border-white/70 bg-white/90 p-4 shadow-[0_18px_60px_rgba(30,41,59,0.06)]";
const inputClass = "mt-1 w-full rounded-xl border border-[rgba(11,32,43,0.10)] bg-white px-3 py-2 text-sm font-semibold text-slate-900 outline-none disabled:bg-slate-50 disabled:text-slate-500";
const labelClass = "text-[10px] font-black uppercase tracking-[0.14em] text-slate-500";

const TREATMENTS: Array<{ value: Exclude<Treatment, "">; label: string; tone: string }> = [
  { value: "return_to_stock", label: "Return to usable stock", tone: "border-emerald-300 bg-emerald-50 text-emerald-900" },
  { value: "write_off", label: "Write off returned stock — do not return to available stock", tone: "border-rose-300 bg-rose-50 text-rose-900" },
  { value: "no_goods", label: "No goods (price credit only)", tone: "border-slate-300 bg-slate-100 text-slate-800" },
];
const treatmentLabel = (t: Treatment | null) => TREATMENTS.find((x) => x.value === t)?.label ?? "Not chosen";

export default function SupplierCreditNoteClient({ id }: { id?: string }) {
  const router = useRouter();
  const { canEdit } = useModulePermissions("suppliers");
  const { can } = useWorkspacePermissions();
  const canPost = can("supplier_credit_notes.post");
  const canReverse = can("supplier_credit_notes.reverse");

  const [detail, setDetail] = useState<Detail | null>(null);
  const [options, setOptions] = useState<Options | null>(null);
  const [loading, setLoading] = useState(Boolean(id));
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [dirty, setDirty] = useState(!id);

  const [supplierId, setSupplierId] = useState("");
  const [number, setNumber] = useState("");
  const [date, setDate] = useState(today());
  const [invoiceRef, setInvoiceRef] = useState(""); // "origin:id"
  const [grnId, setGrnId] = useState("");
  const [notes, setNotes] = useState("");
  const [printedTotal, setPrintedTotal] = useState("");
  const [lines, setLines] = useState<Line[]>([blankLine()]);

  const [preview, setPreview] = useState<Preview | null>(null);
  const [returnVerified, setReturnVerified] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [reverseOpen, setReverseOpen] = useState(false);
  const [reverseReason, setReverseReason] = useState("");

  const editable = !id || detail?.creditNote.status === "Draft";

  const loadOptions = useCallback(async (forSupplier: string) => {
    const res = await fetch(`/api/supplier-credit-notes?options=1${forSupplier ? `&supplierId=${forSupplier}` : ""}`, { cache: "no-store" });
    const data = await res.json();
    if (data.ok) setOptions(data);
    else setMessage(data.error || "Could not load suppliers and stock items.");
  }, []);

  const applyDetail = useCallback((d: Detail, stock: Options["stockItems"] | undefined) => {
    const n = d.creditNote;
    setDetail(d);
    setSupplierId(n.supplier_id);
    setNumber(n.credit_note_number);
    setDate(n.credit_note_date);
    setInvoiceRef(n.original_invoice_id ? `${n.original_invoice_origin}:${n.original_invoice_id}` : "");
    setGrnId(n.goods_receipt_id || "");
    setNotes(n.notes || "");
    setPrintedTotal("");
    setLines(
      d.lines.map((l) => {
        const s = stock?.find((x) => x.id === l.stock_item_id);
        return {
          key: l.id,
          itemName: l.item_name,
          stockItemId: l.stock_item_id || "",
          stockSearch: s ? `${s.description}${s.item_code ? ` (${s.item_code})` : ""}` : "",
          originalInvoiceLineId: l.original_invoice_line_id || "",
          quantity: String(l.quantity),
          unit: l.unit || "",
          unitCost: String(l.unit_cost),
          vatRate: String(l.vat_rate),
          stockTreatment: (l.stock_treatment || "") as Treatment,
          writeOffReason: l.write_off_reason || "",
        };
      })
    );
    setDirty(false);
  }, []);

  const load = useCallback(async () => {
    if (!id) {
      await loadOptions("");
      return;
    }
    try {
      const res = await fetch(`/api/supplier-credit-notes/${id}`, { cache: "no-store" });
      const data = await res.json();
      if (!data.ok) {
        setMessage(data.error || "Could not load the credit note.");
        return;
      }
      const optRes = await fetch(`/api/supplier-credit-notes?options=1&supplierId=${data.creditNote.supplier_id}`, { cache: "no-store" });
      const opt = await optRes.json();
      if (opt.ok) setOptions(opt);
      applyDetail(data, opt.ok ? opt.stockItems : undefined);
    } finally {
      setLoading(false);
    }
  }, [id, loadOptions, applyDetail]);

  useEffect(() => {
    Promise.resolve().then(load);
  }, [load]);

  const selectedInvoice = useMemo(() => {
    if (!invoiceRef || !options) return null;
    const [origin, invId] = invoiceRef.split(":");
    return options.invoices.find((i) => i.origin === origin && i.id === invId) ?? null;
  }, [invoiceRef, options]);

  const stockByLabel = useMemo(() => {
    const map = new Map<string, Options["stockItems"][number]>();
    for (const s of options?.stockItems || []) map.set(`${s.description}${s.item_code ? ` (${s.item_code})` : ""}`, s);
    return map;
  }, [options]);

  const totals = useMemo(() => {
    let excl = 0;
    let vat = 0;
    for (const l of lines) {
      const e = round2(Number(l.quantity || 0) * Number(l.unitCost || 0));
      excl += e;
      vat += round2((e * Number(l.vatRate || 0)) / 100);
    }
    return { excl: round2(excl), vat: round2(vat), total: round2(excl + vat) };
  }, [lines]);

  function updateLine(key: string, patch: Partial<Line>) {
    setLines((prev) => prev.map((l) => (l.key === key ? { ...l, ...patch } : l)));
    setDirty(true);
  }

  function addFromInvoice() {
    if (!selectedInvoice) return;
    const stock = options?.stockItems || [];
    setLines(
      selectedInvoice.lines.map((il) => {
        const s = stock.find((x) => x.id === il.stock_item_id);
        return {
          ...blankLine(),
          itemName: il.item_name,
          stockItemId: il.stock_item_id || "",
          stockSearch: s ? `${s.description}${s.item_code ? ` (${s.item_code})` : ""}` : "",
          originalInvoiceLineId: il.id,
          quantity: String(il.quantity),
          unit: il.unit || "",
          unitCost: String(il.unit_cost),
          vatRate: il.vat_rate === null ? "15" : String(il.vat_rate),
        };
      })
    );
    setDirty(true);
    setMessage("Lines copied from the invoice. Reduce each quantity to what is being credited, remove lines that are not, and choose each line's stock treatment.");
  }

  function payload() {
    const [origin, invId] = invoiceRef ? invoiceRef.split(":") : ["", ""];
    return {
      supplierId,
      creditNoteNumber: number,
      creditNoteDate: date,
      originalInvoice: invId ? { origin, id: invId } : null,
      goodsReceiptId: grnId || null,
      notes,
      documentTotals: printedTotal ? { total: printedTotal } : null,
      lines: lines.map((l) => ({
        itemName: l.itemName,
        stockItemId: l.stockItemId || null,
        originalInvoiceLineId: l.originalInvoiceLineId || null,
        quantity: l.quantity,
        unit: l.unit || null,
        unitCost: l.unitCost,
        vatRate: l.vatRate,
        stockTreatment: l.stockTreatment || null,
        writeOffReason: l.writeOffReason || null,
      })),
    };
  }

  async function save() {
    setBusy(true);
    setMessage("");
    try {
      const res = await fetch(id ? `/api/supplier-credit-notes/${id}` : "/api/supplier-credit-notes", {
        method: id ? "PATCH" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload()),
      });
      const data = await res.json();
      if (!data.ok) {
        setMessage(data.error || "Save failed.");
        return;
      }
      if (!id) {
        router.push(`/supplier-invoices/credit-notes/${data.creditNote.id}`);
        return;
      }
      applyDetail(data, options?.stockItems);
      setMessage("Draft saved. No stock has moved.");
    } catch {
      setMessage("Save failed.");
    } finally {
      setBusy(false);
    }
  }

  async function removeDraft() {
    if (!id || !window.confirm("Delete this draft credit note? Nothing has been posted, so nothing else changes.")) return;
    setBusy(true);
    const res = await fetch(`/api/supplier-credit-notes/${id}`, { method: "DELETE" });
    const data = await res.json();
    setBusy(false);
    if (!data.ok) setMessage(data.error || "Delete failed.");
    else router.push("/supplier-invoices/credit-notes");
  }

  async function openConfirmation() {
    if (!id) return;
    setBusy(true);
    setMessage("");
    try {
      const res = await fetch(`/api/supplier-credit-notes/${id}?preview=1`, { cache: "no-store" });
      const data = await res.json();
      if (!data.ok) {
        setMessage(data.error || "Could not prepare the confirmation.");
        return;
      }
      setReturnVerified(false);
      setConfirmed(false);
      setPreview(data.preview);
    } finally {
      setBusy(false);
    }
  }

  async function post() {
    if (!id || !preview) return;
    setBusy(true);
    try {
      const res = await fetch(`/api/supplier-credit-notes/${id}/post`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirmedTotal: preview.creditNote.total, returnVerified }),
      });
      const data = await res.json();
      if (!data.ok) {
        setMessage(data.error || "Posting failed.");
        setPreview(null);
        return;
      }
      setPreview(null);
      applyDetail(data, options?.stockItems);
      setMessage("Credit note posted.");
    } finally {
      setBusy(false);
    }
  }

  async function reverse() {
    if (!id) return;
    setBusy(true);
    try {
      const res = await fetch(`/api/supplier-credit-notes/${id}/reverse`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: reverseReason }),
      });
      const data = await res.json();
      if (!data.ok) {
        setMessage(data.error || "Reversal failed.");
        return;
      }
      setReverseOpen(false);
      setReverseReason("");
      applyDetail(data, options?.stockItems);
      setMessage("Credit note reversed. Returned goods were taken out of stock again; written-off goods were not put back.");
    } finally {
      setBusy(false);
    }
  }

  const stockName = (stockId: string | null) => options?.stockItems.find((s) => s.id === stockId)?.description ?? "—";
  const status = detail?.creditNote.status ?? "Draft";

  if (loading) return <div className={card}>Loading credit note…</div>;

  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-4 pb-10">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <Link href="/supplier-invoices/credit-notes" className="inline-flex items-center gap-1 rounded-xl bg-white/80 px-3 py-2 text-xs font-black text-slate-700 hover:bg-white">
            <ArrowLeft size={14} /> Credit notes
          </Link>
          <h1 className="text-xl font-black text-slate-950">{id ? `Credit note ${detail?.creditNote.credit_note_number ?? ""}` : "New supplier credit note"}</h1>
          {id ? <StatusPill status={status} /> : null}
        </div>
        <div className="flex flex-wrap gap-2">
          {editable && canEdit ? (
            <button onClick={() => void save()} disabled={busy} className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-black text-white hover:bg-indigo-700 disabled:opacity-50">
              <Save size={14} /> {id ? "Save draft" : "Save as draft"}
            </button>
          ) : null}
          {id && editable && canEdit ? (
            <button onClick={() => void removeDraft()} disabled={busy} className="inline-flex items-center gap-2 rounded-xl bg-rose-50 px-4 py-2 text-xs font-black text-rose-700 hover:bg-rose-100 disabled:opacity-50">
              <Trash2 size={14} /> Delete draft
            </button>
          ) : null}
          {id && editable && canPost ? (
            <button
              onClick={() => void openConfirmation()}
              disabled={busy || dirty}
              title={dirty ? "Save the draft first" : undefined}
              className="inline-flex items-center gap-2 rounded-xl bg-emerald-600 px-4 py-2 text-xs font-black text-white hover:bg-emerald-700 disabled:opacity-50"
            >
              <Send size={14} /> Review &amp; post
            </button>
          ) : null}
          {status === "Posted" && canReverse ? (
            <button onClick={() => setReverseOpen(true)} disabled={busy} className="inline-flex items-center gap-2 rounded-xl bg-amber-50 px-4 py-2 text-xs font-black text-amber-800 hover:bg-amber-100 disabled:opacity-50">
              <RotateCcw size={14} /> Reverse
            </button>
          ) : null}
        </div>
      </div>

      {message ? <div className="rounded-2xl border border-indigo-100 bg-indigo-50/70 px-4 py-3 text-sm font-bold text-indigo-900">{message}</div> : null}
      {editable ? (
        <div className="rounded-2xl border border-emerald-100 bg-emerald-50/60 px-4 py-3 text-sm font-semibold text-emerald-900">
          A draft never changes stock. When you post, only lines marked <b>Return to usable stock</b> are added to stock — after you confirm the goods physically came back. Written-off lines are recorded, not added.
        </div>
      ) : null}

      <section className={card}>
        <h2 className="mb-3 text-sm font-black uppercase tracking-[0.12em] text-slate-700">Credit note</h2>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <label>
            <span className={labelClass}>Supplier</span>
            <select
              value={supplierId}
              disabled={!editable}
              onChange={(e) => {
                setSupplierId(e.target.value);
                setInvoiceRef("");
                setGrnId("");
                setDirty(true);
                void loadOptions(e.target.value);
              }}
              className={inputClass}
            >
              <option value="">Choose supplier…</option>
              {(options?.suppliers || []).map((s) => (
                <option key={s.id} value={s.id}>
                  {s.supplier_name}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span className={labelClass}>Credit note number</span>
            <input value={number} disabled={!editable} onChange={(e) => { setNumber(e.target.value); setDirty(true); }} className={inputClass} placeholder="As printed by the supplier" />
          </label>
          <label>
            <span className={labelClass}>Credit note date</span>
            <input type="date" value={date} disabled={!editable} onChange={(e) => { setDate(e.target.value); setDirty(true); }} className={inputClass} />
          </label>
          <label>
            <span className={labelClass}>Original supplier invoice</span>
            <select value={invoiceRef} disabled={!editable || !supplierId} onChange={(e) => { setInvoiceRef(e.target.value); setDirty(true); }} className={inputClass}>
              <option value="">{supplierId ? "None / not known" : "Choose the supplier first"}</option>
              {(options?.invoices || []).map((i) => (
                <option key={`${i.origin}:${i.id}`} value={`${i.origin}:${i.id}`}>
                  {i.invoice_number} · {i.invoice_date || "no date"} · {money(i.total)}
                </option>
              ))}
              {!editable && detail?.creditNote.original_invoice_id && !selectedInvoice ? (
                <option value={invoiceRef}>{detail.creditNote.original_invoice_number}</option>
              ) : null}
            </select>
          </label>
          <label>
            <span className={labelClass}>Goods received note (optional)</span>
            <select value={grnId} disabled={!editable || !supplierId} onChange={(e) => { setGrnId(e.target.value); setDirty(true); }} className={inputClass}>
              <option value="">None</option>
              {(options?.goodsReceipts || []).map((g) => (
                <option key={g.id} value={g.id}>
                  {g.grn_number || g.id.slice(0, 8)} · {g.created_at.slice(0, 10)}
                </option>
              ))}
              {!editable && detail?.creditNote.goods_receipt_id ? <option value={grnId}>{detail.creditNote.goods_receipt_number || grnId}</option> : null}
            </select>
          </label>
          {editable ? (
            <label>
              <span className={labelClass}>Total printed on the credit note (check)</span>
              <input value={printedTotal} onChange={(e) => { setPrintedTotal(e.target.value); setDirty(true); }} inputMode="decimal" className={inputClass} placeholder="Optional — the lines must add up to it" />
            </label>
          ) : null}
          <label className="sm:col-span-2 lg:col-span-3">
            <span className={labelClass}>Notes</span>
            <input value={notes} disabled={!editable} onChange={(e) => { setNotes(e.target.value); setDirty(true); }} className={inputClass} />
          </label>
        </div>
      </section>

      <section className={card}>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-black uppercase tracking-[0.12em] text-slate-700">Lines and stock treatment</h2>
          {editable ? (
            <div className="flex flex-wrap gap-2">
              {selectedInvoice ? (
                <button onClick={addFromInvoice} className="inline-flex items-center gap-1 rounded-xl bg-indigo-50 px-3 py-2 text-xs font-black text-indigo-800 hover:bg-indigo-100">
                  <ListPlus size={14} /> Copy lines from invoice {selectedInvoice.invoice_number}
                </button>
              ) : null}
              <button onClick={() => { setLines((p) => [...p, blankLine()]); setDirty(true); }} className="inline-flex items-center gap-1 rounded-xl bg-slate-100 px-3 py-2 text-xs font-black text-slate-700 hover:bg-slate-200">
                <Plus size={14} /> Add line
              </button>
            </div>
          ) : null}
        </div>
        <datalist id="credit-note-stock-items">
          {(options?.stockItems || []).map((s) => (
            <option key={s.id} value={`${s.description}${s.item_code ? ` (${s.item_code})` : ""}`} />
          ))}
        </datalist>
        <div className="flex flex-col gap-3">
          {lines.map((l, index) => {
            const excl = round2(Number(l.quantity || 0) * Number(l.unitCost || 0));
            return (
              <div key={l.key} className="rounded-2xl border border-indigo-100 bg-white p-3">
                <div className="mb-2 flex items-center justify-between">
                  <span className="text-xs font-black uppercase tracking-[0.12em] text-slate-500">Line {index + 1}</span>
                  {editable && lines.length > 1 ? (
                    <button onClick={() => { setLines((p) => p.filter((x) => x.key !== l.key)); setDirty(true); }} className="text-xs font-black text-rose-700 hover:underline">
                      Remove
                    </button>
                  ) : null}
                </div>
                <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-6">
                  <label className="lg:col-span-2">
                    <span className={labelClass}>Item (as on the credit note)</span>
                    <input value={l.itemName} disabled={!editable} onChange={(e) => updateLine(l.key, { itemName: e.target.value })} className={inputClass} />
                  </label>
                  <label className="lg:col-span-2">
                    <span className={labelClass}>Stock item</span>
                    <input
                      list="credit-note-stock-items"
                      value={l.stockSearch}
                      disabled={!editable}
                      placeholder="Type to find a stock item"
                      onChange={(e) => {
                        const s = stockByLabel.get(e.target.value);
                        updateLine(l.key, { stockSearch: e.target.value, stockItemId: s?.id ?? "", unit: s && !l.unit ? s.unit || "" : l.unit, itemName: s && !l.itemName ? s.description : l.itemName });
                      }}
                      className={`${inputClass} ${l.stockSearch && !l.stockItemId ? "border-amber-400" : ""}`}
                    />
                    {!editable ? null : l.stockSearch && !l.stockItemId ? <span className="text-[11px] font-bold text-amber-700">Choose an item from the list</span> : null}
                  </label>
                  <label>
                    <span className={labelClass}>Quantity</span>
                    <input value={l.quantity} disabled={!editable} inputMode="decimal" onChange={(e) => updateLine(l.key, { quantity: e.target.value })} className={inputClass} />
                  </label>
                  <label>
                    <span className={labelClass}>Unit</span>
                    <input value={l.unit} disabled={!editable} onChange={(e) => updateLine(l.key, { unit: e.target.value })} className={inputClass} />
                  </label>
                  <label>
                    <span className={labelClass}>Unit price (excl VAT)</span>
                    <input value={l.unitCost} disabled={!editable} inputMode="decimal" onChange={(e) => updateLine(l.key, { unitCost: e.target.value })} className={inputClass} />
                  </label>
                  <label>
                    <span className={labelClass}>VAT %</span>
                    <input value={l.vatRate} disabled={!editable} inputMode="decimal" onChange={(e) => updateLine(l.key, { vatRate: e.target.value })} className={inputClass} />
                  </label>
                  <div className="flex items-end text-sm font-black text-slate-900 lg:col-span-2">
                    Line {money(excl)} + VAT {money(round2((excl * Number(l.vatRate || 0)) / 100))}
                  </div>
                </div>
                <fieldset className="mt-3">
                  <legend className={labelClass}>What happens to these goods?</legend>
                  <div className="mt-1 grid gap-2 sm:grid-cols-3">
                    {TREATMENTS.map((t) => {
                      const active = l.stockTreatment === t.value;
                      return (
                        <label
                          key={t.value}
                          className={`flex cursor-pointer items-start gap-2 rounded-xl border px-3 py-2 text-xs font-black ${active ? t.tone : "border-slate-200 bg-white text-slate-600"} ${!editable ? "cursor-default" : ""}`}
                        >
                          <input
                            type="checkbox"
                            className="mt-0.5"
                            checked={active}
                            disabled={!editable}
                            onChange={(e) => updateLine(l.key, { stockTreatment: e.target.checked ? t.value : "" })}
                          />
                          {t.label}
                        </label>
                      );
                    })}
                  </div>
                  {!l.stockTreatment && editable ? <p className="mt-1 text-[11px] font-bold text-amber-700">Choose one before posting. There is no default.</p> : null}
                  {l.stockTreatment === "write_off" ? (
                    <label className="mt-2 block">
                      <span className={labelClass}>Write-off reason</span>
                      <input
                        value={l.writeOffReason}
                        disabled={!editable}
                        onChange={(e) => updateLine(l.key, { writeOffReason: e.target.value })}
                        placeholder="Damaged, expired, contaminated, unsuitable…"
                        className={inputClass}
                      />
                    </label>
                  ) : null}
                </fieldset>
              </div>
            );
          })}
        </div>
        <div className="mt-3 flex flex-wrap justify-end gap-6 text-sm font-black text-slate-900">
          <span>Excl VAT {money(editable ? totals.excl : detail?.creditNote.subtotal)}</span>
          <span>VAT {money(editable ? totals.vat : detail?.creditNote.vat)}</span>
          <span>Total credit {money(editable ? totals.total : detail?.creditNote.total)}</span>
        </div>
      </section>

      {detail && detail.creditNote.status !== "Draft" ? (
        <>
          <section className={card}>
            <h2 className="mb-2 text-sm font-black uppercase tracking-[0.12em] text-slate-700">Stock movements</h2>
            {detail.movements.length === 0 ? (
              <p className="text-sm font-semibold text-slate-500">No stock movements (no line was returned to stock or linked to a stock item).</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[720px] text-left text-sm">
                  <thead className="text-[10px] font-black uppercase tracking-[0.12em] text-slate-500">
                    <tr>
                      <th className="py-2">When</th>
                      <th className="py-2">Movement</th>
                      <th className="py-2">Stock item</th>
                      <th className="py-2 text-right">In</th>
                      <th className="py-2 text-right">Out</th>
                      <th className="py-2">Note</th>
                      <th className="py-2">By</th>
                    </tr>
                  </thead>
                  <tbody>
                    {detail.movements.map((m) => (
                      <tr key={m.id} className="border-t border-slate-100">
                        <td className="py-2">{m.movement_date.slice(0, 16).replace("T", " ")}</td>
                        <td className="py-2 font-black">{m.movement_type}</td>
                        <td className="py-2">{stockName(m.stock_item_id)}</td>
                        <td className="py-2 text-right tabular-nums">{fmtQty(m.quantity_in)}</td>
                        <td className="py-2 text-right tabular-nums">{fmtQty(m.quantity_out)}</td>
                        <td className="py-2 text-xs">
                          {m.metadata?.written_off_qty !== undefined ? `Written off ${fmtQty(Number(m.metadata.written_off_qty))} — not added to stock` : ""}
                          {m.metadata?.stock_not_restored ? " · write-off reversed, stock not restored" : ""}
                        </td>
                        <td className="py-2">{m.actor}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
          {detail.creditNote.accounting_snapshot?.missing?.length ? (
            <div className="rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm font-bold text-amber-900">
              Accounting configuration missing when posted: {detail.creditNote.accounting_snapshot.missing.join("; ")}.
            </div>
          ) : null}
        </>
      ) : null}

      {detail ? (
        <section className={card}>
          <h2 className="mb-2 text-sm font-black uppercase tracking-[0.12em] text-slate-700">Audit history</h2>
          <ol className="flex flex-col gap-1.5 text-sm">
            {detail.events.map((e) => (
              <li key={e.id} className="flex flex-wrap gap-x-3">
                <span className="font-semibold text-slate-500">{e.created_at.slice(0, 16).replace("T", " ")}</span>
                <span className="font-black text-slate-900">{e.event}</span>
                <span className="font-semibold text-slate-700">{e.actor}</span>
                {e.detail?.reason ? <span className="text-slate-600">— {String(e.detail.reason)}</span> : null}
                {e.detail?.error ? <span className="text-rose-700">— {String(e.detail.error)}</span> : null}
              </li>
            ))}
          </ol>
          {detail.creditNote.status === "Reversed" ? (
            <p className="mt-2 text-sm font-bold text-amber-800">
              Reversed by {detail.creditNote.reversed_by} on {String(detail.creditNote.reversed_at).slice(0, 10)}: {detail.creditNote.reversal_reason}
            </p>
          ) : null}
        </section>
      ) : null}

      {preview ? (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-slate-950/50 p-0 sm:items-center sm:p-4" role="dialog" aria-modal="true">
          <div className="max-h-[92vh] w-full max-w-3xl overflow-y-auto rounded-t-[24px] bg-white p-5 shadow-2xl sm:rounded-[24px]">
            <h2 className="text-lg font-black text-slate-950">Confirm supplier credit note</h2>
            <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-1 text-sm sm:grid-cols-3">
              <div><dt className={labelClass}>Supplier</dt><dd className="font-black">{preview.creditNote.supplier_name}</dd></div>
              <div><dt className={labelClass}>Credit note</dt><dd className="font-black">{preview.creditNote.credit_note_number}</dd></div>
              <div><dt className={labelClass}>Original invoice</dt><dd className="font-black">{preview.creditNote.original_invoice_number || "Not linked"}</dd></div>
              <div><dt className={labelClass}>Credit value (excl VAT)</dt><dd className="font-black">{money(preview.financial.subtotal)}</dd></div>
              <div><dt className={labelClass}>VAT</dt><dd className="font-black">{money(preview.financial.vat)}</dd></div>
              <div><dt className={labelClass}>Total credit</dt><dd className="text-lg font-black text-indigo-800">{money(preview.financial.supplierCredit)}</dd></div>
            </dl>

            <div className="mt-4 overflow-x-auto">
              <table className="w-full min-w-[560px] text-left text-sm">
                <thead className="text-[10px] font-black uppercase tracking-[0.12em] text-slate-500">
                  <tr>
                    <th className="py-1">Item</th>
                    <th className="py-1">Treatment</th>
                    <th className="py-1 text-right">Qty</th>
                    <th className="py-1 text-right">Stock before → after</th>
                  </tr>
                </thead>
                <tbody>
                  {preview.lines.map((l) => (
                    <tr key={l.id} className="border-t border-slate-100">
                      <td className="py-1.5 font-black">{l.item_name}</td>
                      <td className={`py-1.5 text-xs font-black ${l.stock_treatment === "write_off" ? "text-rose-700" : l.stock_treatment === "return_to_stock" ? "text-emerald-700" : "text-slate-600"}`}>
                        {treatmentLabel(l.stock_treatment)}
                        {l.stock_treatment === "write_off" && l.write_off_reason ? ` — ${l.write_off_reason}` : ""}
                      </td>
                      <td className="py-1.5 text-right tabular-nums">{fmtQty(l.quantity)} {l.unit || ""}</td>
                      <td className="py-1.5 text-right tabular-nums">
                        {l.stock_on_hand_before === null ? "—" : `${fmtQty(l.stock_on_hand_before)} → ${fmtQty(l.stock_on_hand_after)}`}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="mt-4 grid gap-3 sm:grid-cols-2">
              <div className="rounded-2xl bg-emerald-50 p-3 text-sm">
                <p className={labelClass}>Inventory impact</p>
                <p className="font-black text-emerald-900">Returned to usable stock: {fmtQty(preview.inventory.returnedQty)} ({money(preview.inventory.returnedValue)})</p>
                <p className="font-black text-rose-800">Written off / discarded: {fmtQty(preview.inventory.writtenOffQty)} ({money(preview.inventory.writtenOffValue)})</p>
                <p className="mt-1 text-xs font-semibold text-slate-700">{preview.inventory.effect}</p>
              </div>
              <div className="rounded-2xl bg-indigo-50 p-3 text-sm">
                <p className={labelClass}>Financial impact</p>
                <p className="text-xs font-semibold text-slate-700">{preview.financial.effect}</p>
                <p className="text-xs font-semibold text-slate-700">{preview.financial.vatNote}</p>
                <p className="mt-1 text-xs font-semibold text-slate-700">{preview.accounting.note}</p>
                {preview.accounting.configured ? (
                  <p className="text-xs font-black text-slate-800">
                    Inventory: {preview.accounting.inventoryAccount?.code} {preview.accounting.inventoryAccount?.name} · Write-off: {preview.accounting.writeOffAccount?.code} {preview.accounting.writeOffAccount?.name}
                  </p>
                ) : (
                  <ul className="mt-1 list-disc pl-4 text-xs font-bold text-amber-800">
                    {preview.accounting.missing.map((m) => (
                      <li key={m}>Not configured: {m}</li>
                    ))}
                  </ul>
                )}
              </div>
            </div>

            {preview.warnings.length ? (
              <ul className="mt-3 flex flex-col gap-1 text-xs font-bold text-amber-800">
                {preview.warnings.map((w) => (
                  <li key={w} className="flex gap-1"><AlertTriangle size={13} className="mt-0.5 shrink-0" /> {w}</li>
                ))}
              </ul>
            ) : null}
            {preview.blockers.length ? (
              <ul className="mt-3 flex flex-col gap-1 rounded-2xl bg-rose-50 p-3 text-sm font-bold text-rose-800">
                {preview.blockers.map((b) => (
                  <li key={b}>{b}</li>
                ))}
              </ul>
            ) : (
              <div className="mt-4 flex flex-col gap-2 text-sm font-bold text-slate-800">
                {preview.needsReturnVerification ? (
                  <label className="flex items-start gap-2">
                    <input type="checkbox" className="mt-1" checked={returnVerified} onChange={(e) => setReturnVerified(e.target.checked)} />
                    The goods marked &quot;Return to usable stock&quot; were physically received back, inspected and are fit for use.
                  </label>
                ) : null}
                <label className="flex items-start gap-2">
                  <input type="checkbox" className="mt-1" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
                  I confirm this credit note and its stock treatment. Posting cannot be undone except by a reversal.
                </label>
              </div>
            )}
            <div className="mt-5 flex flex-wrap justify-end gap-2">
              <button onClick={() => setPreview(null)} className="rounded-xl bg-slate-100 px-4 py-2 text-xs font-black text-slate-700 hover:bg-slate-200">
                Cancel
              </button>
              <button
                onClick={() => void post()}
                disabled={busy || preview.blockers.length > 0 || !confirmed || (preview.needsReturnVerification && !returnVerified)}
                className="inline-flex items-center gap-2 rounded-xl bg-emerald-600 px-4 py-2 text-xs font-black text-white hover:bg-emerald-700 disabled:opacity-50"
              >
                <CheckCircle2 size={14} /> Post credit note
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {reverseOpen ? (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-slate-950/50 sm:items-center sm:p-4" role="dialog" aria-modal="true">
          <div className="w-full max-w-lg rounded-t-[24px] bg-white p-5 shadow-2xl sm:rounded-[24px]">
            <h2 className="text-lg font-black text-slate-950">Reverse credit note {detail?.creditNote.credit_note_number}</h2>
            <p className="mt-2 text-sm font-semibold text-slate-700">
              Goods that were returned to stock are taken out of stock again. Written-off goods stay out of stock — reversing a write-off does not put anything back. The credit note and its history are kept.
            </p>
            <label className="mt-3 block">
              <span className={labelClass}>Reason</span>
              <input value={reverseReason} onChange={(e) => setReverseReason(e.target.value)} className={inputClass} />
            </label>
            <div className="mt-4 flex justify-end gap-2">
              <button onClick={() => setReverseOpen(false)} className="rounded-xl bg-slate-100 px-4 py-2 text-xs font-black text-slate-700">
                Cancel
              </button>
              <button onClick={() => void reverse()} disabled={busy || !reverseReason.trim()} className="rounded-xl bg-amber-600 px-4 py-2 text-xs font-black text-white disabled:opacity-50">
                Reverse
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
