import type { SupabaseClient } from "@supabase/supabase-js";
import { postStockMovement } from "@/lib/vyron-inventory";

/**
 * Supplier credit notes.
 *
 * The financial credit and the physical stock are separate. A credit note is
 * captured as a Draft (no stock, no register effect). Each line carries its own
 * stock treatment, chosen by a person:
 *
 *   return_to_stock  the goods are physically back and usable. Posting adds the
 *                    quantity to stock — and only when the poster confirms the
 *                    goods were received back and inspected.
 *   write_off        the goods are discarded (damaged, expired, contaminated,
 *                    unsuitable). Stock is NOT increased. The quantity, value,
 *                    reason, date and user are recorded as a write-off.
 *   no_goods         a price/financial credit with no goods: no stock effect.
 *
 * Capturing a credit note never increases stock. There is no default
 * treatment: a line without one cannot be posted.
 *
 * Posting is a status claim (Draft -> Posting -> Posted), so two people (or a
 * double click) cannot post it twice; a failure part-way undoes the stock it
 * moved and returns the note to Draft. A posted note is never deleted (database
 * trigger): it is reversed (Posted -> Reversing -> Reversed), which posts
 * reversing movements — a returned quantity leaves stock again, a write-off is
 * marked reversed WITHOUT putting anything back into stock.
 *
 * The supplier's balance: VOLORA has no accounts-payable ledger. The supplier
 * invoice register is what supplier reconciliation compares with the
 * supplier's statement, so a posted credit note appears there as a negative
 * document (and a reversal as its positive counter-entry). Accounts are never
 * invented: the company's configured inventory and stock-adjustment accounts
 * are recorded on the note, or the missing configuration is named.
 */

export const CREDIT_NOTE_STATUSES = ["Draft", "Posting", "Posted", "Reversing", "Reversed"] as const;
export type CreditNoteStatus = (typeof CREDIT_NOTE_STATUSES)[number];
export const STOCK_TREATMENTS = ["return_to_stock", "write_off", "no_goods"] as const;
export type StockTreatment = (typeof STOCK_TREATMENTS)[number];

export const STOCK_TREATMENT_LABELS: Record<StockTreatment, string> = {
  return_to_stock: "Return to usable stock",
  write_off: "Write off / discard — not returned to stock",
  no_goods: "No goods (price credit only)",
};

/** Ledger movement types written by this module. */
export const CREDIT_RETURN_MOVEMENT = "Supplier Credit Return" as const;
export const CREDIT_RETURN_REVERSAL_MOVEMENT = "Supplier Credit Return Reversal" as const;
export const CREDIT_WRITE_OFF_MOVEMENT = "Supplier Credit Write-off" as const;
export const CREDIT_WRITE_OFF_REVERSAL_MOVEMENT = "Supplier Credit Write-off Reversal" as const;
export const CREDIT_NOTE_REFERENCE_TYPE = "supplier_credit_note_line";

export class SupplierCreditNoteError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "SupplierCreditNoteError";
    this.status = status;
  }
}

export type CreditNoteHeaderRow = {
  id: string;
  company_id: string;
  supplier_id: string;
  supplier_name: string;
  credit_note_number: string;
  credit_note_date: string;
  original_invoice_origin: "register" | "document" | null;
  original_invoice_id: string | null;
  original_invoice_number: string | null;
  goods_receipt_id: string | null;
  goods_receipt_number: string | null;
  status: CreditNoteStatus;
  source: "manual" | "import";
  subtotal: number;
  vat: number;
  total: number;
  notes: string | null;
  accounting_snapshot: Record<string, unknown>;
  created_by: string;
  created_by_user_id: string | null;
  created_at: string;
  updated_at: string;
  posted_by: string | null;
  posted_by_user_id: string | null;
  posted_at: string | null;
  reversed_by: string | null;
  reversed_by_user_id: string | null;
  reversed_at: string | null;
  reversal_reason: string | null;
};

export type CreditNoteLineRow = {
  id: string;
  company_id: string;
  credit_note_id: string;
  sort_order: number;
  stock_item_id: string | null;
  original_invoice_line_id: string | null;
  goods_receipt_line_id: string | null;
  item_name: string;
  quantity: number;
  unit: string | null;
  unit_cost: number;
  vat_rate: number;
  line_excl: number;
  line_vat: number;
  line_total: number;
  stock_treatment: StockTreatment | null;
  write_off_reason: string | null;
};

export type CreditNoteLineInput = {
  itemName?: string;
  stockItemId?: string | null;
  originalInvoiceLineId?: string | null;
  goodsReceiptLineId?: string | null;
  quantity: number | string;
  unit?: string | null;
  unitCost: number | string;
  vatRate?: number | string | null;
  stockTreatment?: StockTreatment | null | "";
  writeOffReason?: string | null;
};

export type CreditNoteInput = {
  supplierId: string;
  creditNoteNumber: string;
  creditNoteDate: string;
  originalInvoice?: { origin: "register" | "document"; id: string } | null;
  goodsReceiptId?: string | null;
  notes?: string | null;
  /** The totals printed on the supplier's document; when given, the lines must add up to them. */
  documentTotals?: { subtotal?: number | string | null; vat?: number | string | null; total?: number | string | null } | null;
  lines: CreditNoteLineInput[];
};

export type Actor = { name: string; userId?: string | null };

const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
const roundQty = (n: number) => Math.round((Number(n) || 0) * 1_000_000) / 1_000_000;
const num = (v: unknown) => (v === null || v === undefined || v === "" ? NaN : Number(v));
const isUuid = (v: unknown) => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const normName = (v: unknown) => String(v ?? "").trim().replace(/\s+/g, " ").toLowerCase();
const numberKey = (v: unknown) => String(v ?? "").trim().toUpperCase();

/** Line amounts, the same way supplier invoice lines are calculated: excl = qty × unit cost; VAT = excl × rate ÷ 100. */
export function calculateCreditNoteLine(quantity: number, unitCost: number, vatRate: number) {
  const excl = round2(quantity * unitCost);
  const vat = round2((excl * vatRate) / 100);
  return { line_excl: excl, line_vat: vat, line_total: round2(excl + vat) };
}

function isMissingTable(error: { code?: string; message?: string } | null | undefined) {
  return Boolean(error && (error.code === "PGRST205" || error.code === "42P01" || /does not exist|schema cache/i.test(String(error.message || ""))));
}

function missingTablesError() {
  return new SupplierCreditNoteError(
    "Supplier credit notes are not installed on this database yet (migration 20261203120000_supplier_credit_notes).",
    503
  );
}

async function must<T>(query: PromiseLike<{ data: T; error: { code?: string; message: string } | null }>): Promise<T> {
  const { data, error } = await query;
  if (error) {
    if (isMissingTable(error)) throw missingTablesError();
    throw new Error(error.message);
  }
  return data;
}

async function writeEvent(
  supabase: SupabaseClient,
  companyId: string,
  creditNoteId: string,
  event: string,
  actor: Actor,
  detail: Record<string, unknown> = {}
) {
  await must(
    supabase.from("vyron_supplier_credit_note_events").insert({
      company_id: companyId,
      credit_note_id: creditNoteId,
      event,
      actor: actor.name,
      actor_user_id: actor.userId ?? null,
      detail,
    })
  );
}

// ---------------------------------------------------------------------------
// Validation of a draft
// ---------------------------------------------------------------------------

type ResolvedDraft = {
  header: Omit<CreditNoteHeaderRow, "id" | "status" | "created_by" | "created_by_user_id" | "created_at" | "updated_at" | "posted_by" | "posted_by_user_id" | "posted_at" | "reversed_by" | "reversed_by_user_id" | "reversed_at" | "reversal_reason" | "accounting_snapshot" | "source">;
  lines: Array<Omit<CreditNoteLineRow, "id" | "credit_note_id">>;
};

async function resolveDraft(supabase: SupabaseClient, companyId: string, input: CreditNoteInput): Promise<ResolvedDraft> {
  const errors: string[] = [];
  const number = String(input.creditNoteNumber ?? "").trim();
  if (!number) errors.push("Credit note number is required.");
  const date = String(input.creditNoteDate ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) errors.push("Credit note date is required (YYYY-MM-DD).");
  if (!isUuid(input.supplierId)) errors.push("Choose the supplier.");
  if (!Array.isArray(input.lines) || input.lines.length === 0) errors.push("A credit note needs at least one line.");
  if (errors.length) throw new SupplierCreditNoteError(errors.join(" "));

  const supplier = await must(
    supabase.from("vyron_cost_suppliers").select("id, supplier_name, company_id").eq("id", input.supplierId).eq("company_id", companyId).maybeSingle()
  );
  if (!supplier) throw new SupplierCreditNoteError("That supplier does not belong to this company.", 404);
  const supplierName = String((supplier as { supplier_name: string }).supplier_name || "").trim();

  // The invoice being credited must be this company's and this supplier's.
  let originalInvoiceNumber: string | null = null;
  let invoiceLines: Array<{ id: string; quantity: number; unit_cost: number; vat_rate: number | null }> = [];
  if (input.originalInvoice?.id) {
    const { origin, id } = input.originalInvoice;
    if (!isUuid(id) || (origin !== "register" && origin !== "document")) throw new SupplierCreditNoteError("The original invoice reference is not valid.");
    if (origin === "register") {
      const inv = await must(
        supabase.from("vyron_cost_supplier_invoices").select("id, invoice_number, supplier_id, company_id").eq("id", id).eq("company_id", companyId).maybeSingle()
      );
      if (!inv) throw new SupplierCreditNoteError("The original invoice was not found in this company.", 404);
      if (String((inv as { supplier_id: string }).supplier_id) !== String(input.supplierId)) {
        throw new SupplierCreditNoteError("The original invoice belongs to a different supplier.");
      }
      originalInvoiceNumber = String((inv as { invoice_number: string }).invoice_number || "");
      invoiceLines = ((await must(
        supabase.from("vyron_cost_supplier_invoice_lines").select("id, quantity, unit_cost, vat_rate").eq("invoice_id", id)
      )) || []) as typeof invoiceLines;
    } else {
      const doc = await must(
        supabase.from("vyron_documents").select("id, invoice_number, supplier_name, tenant_id, status, approved_at").eq("id", id).eq("tenant_id", companyId).maybeSingle()
      );
      if (!doc || !(doc as { approved_at: string | null }).approved_at) throw new SupplierCreditNoteError("The original invoice was not found among this company's approved invoices.", 404);
      if (normName((doc as { supplier_name: string }).supplier_name) !== normName(supplierName)) {
        throw new SupplierCreditNoteError("The original invoice was approved under a different supplier name.");
      }
      originalInvoiceNumber = String((doc as { invoice_number: string }).invoice_number || "");
      const docLines = ((await must(
        supabase.from("vyron_document_line_items").select("id, quantity, unit_price, vat, line_total, ignored").eq("document_id", id)
      )) || []) as Array<{ id: string; quantity: number; unit_price: number; ignored: boolean | null }>;
      invoiceLines = docLines.filter((l) => !l.ignored).map((l) => ({ id: l.id, quantity: Number(l.quantity || 0), unit_cost: Number(l.unit_price || 0), vat_rate: null }));
    }
  }

  let goodsReceiptNumber: string | null = null;
  let grnLineIds = new Set<string>();
  if (input.goodsReceiptId) {
    if (!isUuid(input.goodsReceiptId)) throw new SupplierCreditNoteError("The goods received note reference is not valid.");
    const grn = await must(
      supabase.from("vyron_cost_goods_receipts").select("id, grn_number, supplier_id, company_id").eq("id", input.goodsReceiptId).eq("company_id", companyId).maybeSingle()
    );
    if (!grn) throw new SupplierCreditNoteError("The goods received note was not found in this company.", 404);
    if ((grn as { supplier_id: string | null }).supplier_id && String((grn as { supplier_id: string }).supplier_id) !== String(input.supplierId)) {
      throw new SupplierCreditNoteError("The goods received note belongs to a different supplier.");
    }
    goodsReceiptNumber = String((grn as { grn_number: string | null }).grn_number || "") || null;
    const lines = ((await must(supabase.from("vyron_cost_goods_receipt_lines").select("id").eq("goods_receipt_id", input.goodsReceiptId).eq("company_id", companyId))) || []) as Array<{ id: string }>;
    grnLineIds = new Set(lines.map((l) => String(l.id)));
  }

  const stockIds = [...new Set(input.lines.map((l) => l.stockItemId).filter((v): v is string => Boolean(v)))];
  const stockById = new Map<string, { id: string; description: string; unit: string | null }>();
  if (stockIds.length) {
    if (!stockIds.every(isUuid)) throw new SupplierCreditNoteError("A stock item reference is not valid.");
    const items = ((await must(supabase.from("vyron_cost_stock_items").select("id, description, unit, company_id").eq("company_id", companyId).in("id", stockIds))) || []) as Array<{ id: string; description: string; unit: string | null }>;
    for (const item of items) stockById.set(String(item.id), item);
  }
  const invoiceLineById = new Map(invoiceLines.map((l) => [String(l.id), l]));

  const lines: ResolvedDraft["lines"] = [];
  input.lines.forEach((raw, index) => {
    const n = index + 1;
    const qty = roundQty(num(raw.quantity));
    const cost = num(raw.unitCost);
    const invoiceLine = raw.originalInvoiceLineId ? invoiceLineById.get(String(raw.originalInvoiceLineId)) : undefined;
    const vatRaw = raw.vatRate === null || raw.vatRate === undefined || raw.vatRate === "" ? (invoiceLine?.vat_rate ?? NaN) : num(raw.vatRate);
    const treatment = raw.stockTreatment ? raw.stockTreatment : null;
    const item = raw.stockItemId ? stockById.get(String(raw.stockItemId)) : undefined;
    const name = String(raw.itemName ?? "").trim() || item?.description || "";
    if (!name) errors.push(`Line ${n}: item description is required.`);
    if (!(qty > 0)) errors.push(`Line ${n}: quantity must be more than 0.`);
    if (!(cost >= 0)) errors.push(`Line ${n}: unit price must be 0 or more.`);
    if (!(vatRaw >= 0 && vatRaw <= 100)) errors.push(`Line ${n}: VAT rate is required (0–100).`);
    if (raw.stockItemId && !item) errors.push(`Line ${n}: the stock item does not belong to this company.`);
    if (treatment && !(STOCK_TREATMENTS as readonly string[]).includes(treatment)) errors.push(`Line ${n}: unknown stock treatment.`);
    if (treatment === "return_to_stock" && !item) errors.push(`Line ${n}: choose the stock item the returned goods go back into.`);
    if (treatment === "write_off" && !String(raw.writeOffReason ?? "").trim()) errors.push(`Line ${n}: a write-off needs a reason (damaged, expired, contaminated…).`);
    if (raw.originalInvoiceLineId && !invoiceLine) errors.push(`Line ${n}: the original invoice line is not on the original invoice.`);
    if (raw.goodsReceiptLineId && !grnLineIds.has(String(raw.goodsReceiptLineId))) errors.push(`Line ${n}: the goods received line is not on the goods received note.`);
    const amounts = calculateCreditNoteLine(qty, cost, vatRaw);
    lines.push({
      company_id: companyId,
      sort_order: index,
      stock_item_id: item ? item.id : null,
      original_invoice_line_id: invoiceLine ? String(invoiceLine.id) : null,
      goods_receipt_line_id: raw.goodsReceiptLineId ? String(raw.goodsReceiptLineId) : null,
      item_name: name,
      quantity: qty,
      unit: (raw.unit ?? item?.unit ?? null) || null,
      unit_cost: Number.isFinite(cost) ? cost : 0,
      vat_rate: Number.isFinite(vatRaw) ? vatRaw : 0,
      ...amounts,
      stock_treatment: (treatment as StockTreatment | null) ?? null,
      write_off_reason: treatment === "write_off" ? String(raw.writeOffReason ?? "").trim() : null,
    });
  });
  if (errors.length) throw new SupplierCreditNoteError(errors.join(" "));

  const subtotal = round2(lines.reduce((s, l) => s + l.line_excl, 0));
  const vat = round2(lines.reduce((s, l) => s + l.line_vat, 0));
  const total = round2(subtotal + vat);
  const printed = input.documentTotals;
  if (printed) {
    const checks: Array<[string, unknown, number]> = [["subtotal", printed.subtotal, subtotal], ["VAT", printed.vat, vat], ["total", printed.total, total]];
    for (const [label, given, calc] of checks) {
      if (given === null || given === undefined || given === "") continue;
      if (Math.abs(round2(Number(given)) - calc) > 0.01) {
        throw new SupplierCreditNoteError(`The lines add up to a ${label} of ${calc.toFixed(2)}, but the credit note shows ${round2(Number(given)).toFixed(2)}. Correct the lines before saving.`);
      }
    }
  }

  return {
    header: {
      company_id: companyId,
      supplier_id: String(input.supplierId),
      supplier_name: supplierName,
      credit_note_number: number,
      credit_note_date: date,
      original_invoice_origin: input.originalInvoice?.id ? input.originalInvoice.origin : null,
      original_invoice_id: input.originalInvoice?.id ?? null,
      original_invoice_number: originalInvoiceNumber,
      goods_receipt_id: input.goodsReceiptId ?? null,
      goods_receipt_number: goodsReceiptNumber,
      subtotal,
      vat,
      total,
      notes: String(input.notes ?? "").trim() || null,
    },
    lines,
  };
}

async function findDuplicate(supabase: SupabaseClient, companyId: string, supplierId: string, number: string, exceptId?: string) {
  const rows = ((await must(
    supabase.from("vyron_supplier_credit_notes").select("id, credit_note_number, status").eq("company_id", companyId).eq("supplier_id", supplierId)
  )) || []) as Array<{ id: string; credit_note_number: string; status: string }>;
  return rows.find((r) => numberKey(r.credit_note_number) === numberKey(number) && r.id !== exceptId) ?? null;
}

function duplicateError(number: string, supplierName: string, status?: string) {
  return new SupplierCreditNoteError(
    `Credit note ${number} from ${supplierName} has already been captured${status ? ` (${status})` : ""}. The same credit note cannot be captured twice.`,
    409
  );
}

// ---------------------------------------------------------------------------
// Capture, edit, delete (Draft only)
// ---------------------------------------------------------------------------

export async function createSupplierCreditNote(
  supabase: SupabaseClient,
  companyId: string,
  input: CreditNoteInput,
  actor: Actor,
  options: { source?: "manual" | "import" } = {}
) {
  const draft = await resolveDraft(supabase, companyId, input);
  const existing = await findDuplicate(supabase, companyId, draft.header.supplier_id, draft.header.credit_note_number);
  if (existing) throw duplicateError(draft.header.credit_note_number, draft.header.supplier_name, existing.status);

  const { data: header, error } = await supabase
    .from("vyron_supplier_credit_notes")
    .insert({ ...draft.header, status: "Draft", source: options.source ?? "manual", created_by: actor.name, created_by_user_id: actor.userId ?? null })
    .select("*")
    .single();
  if (error) {
    if (error.code === "23505") throw duplicateError(draft.header.credit_note_number, draft.header.supplier_name);
    if (isMissingTable(error)) throw missingTablesError();
    throw new Error(error.message);
  }
  const id = String((header as CreditNoteHeaderRow).id);
  try {
    await must(supabase.from("vyron_supplier_credit_note_lines").insert(draft.lines.map((l) => ({ ...l, credit_note_id: id }))));
  } catch (lineError) {
    await supabase.from("vyron_supplier_credit_notes").delete().eq("id", id).eq("company_id", companyId).eq("status", "Draft");
    throw lineError;
  }
  await writeEvent(supabase, companyId, id, options.source === "import" ? "Imported" : "Captured", actor, {
    credit_note_number: draft.header.credit_note_number,
    total: draft.header.total,
    lines: draft.lines.length,
  });
  return getSupplierCreditNote(supabase, companyId, id);
}

async function loadHeader(supabase: SupabaseClient, companyId: string, id: string) {
  if (!isUuid(id)) throw new SupplierCreditNoteError("Credit note not found.", 404);
  const header = (await must(
    supabase.from("vyron_supplier_credit_notes").select("*").eq("id", id).eq("company_id", companyId).maybeSingle()
  )) as CreditNoteHeaderRow | null;
  if (!header) throw new SupplierCreditNoteError("Credit note not found.", 404);
  return header;
}

async function loadLines(supabase: SupabaseClient, companyId: string, id: string) {
  return ((await must(
    supabase.from("vyron_supplier_credit_note_lines").select("*").eq("credit_note_id", id).eq("company_id", companyId).order("sort_order", { ascending: true })
  )) || []) as CreditNoteLineRow[];
}

export async function updateSupplierCreditNoteDraft(supabase: SupabaseClient, companyId: string, id: string, input: CreditNoteInput, actor: Actor) {
  const current = await loadHeader(supabase, companyId, id);
  if (current.status !== "Draft") throw new SupplierCreditNoteError(`A ${current.status} credit note cannot be edited.`, 409);
  const draft = await resolveDraft(supabase, companyId, input);
  const existing = await findDuplicate(supabase, companyId, draft.header.supplier_id, draft.header.credit_note_number, id);
  if (existing) throw duplicateError(draft.header.credit_note_number, draft.header.supplier_name, existing.status);

  const { data: claimed, error } = await supabase
    .from("vyron_supplier_credit_notes")
    .update({ ...draft.header, updated_at: new Date().toISOString() })
    .eq("id", id)
    .eq("company_id", companyId)
    .eq("status", "Draft")
    .select("id");
  if (error) {
    if (error.code === "23505") throw duplicateError(draft.header.credit_note_number, draft.header.supplier_name);
    throw new Error(error.message);
  }
  if (!claimed || claimed.length === 0) throw new SupplierCreditNoteError("The credit note was posted by someone else while you were editing it.", 409);
  await must(supabase.from("vyron_supplier_credit_note_lines").delete().eq("credit_note_id", id).eq("company_id", companyId));
  await must(supabase.from("vyron_supplier_credit_note_lines").insert(draft.lines.map((l) => ({ ...l, credit_note_id: id }))));
  await writeEvent(supabase, companyId, id, "Edited", actor, { total: draft.header.total, lines: draft.lines.length });
  return getSupplierCreditNote(supabase, companyId, id);
}

export async function deleteSupplierCreditNoteDraft(supabase: SupabaseClient, companyId: string, id: string) {
  const current = await loadHeader(supabase, companyId, id);
  if (current.status !== "Draft") throw new SupplierCreditNoteError(`A ${current.status} credit note cannot be deleted; reverse it instead.`, 409);
  const { data, error } = await supabase.from("vyron_supplier_credit_notes").delete().eq("id", id).eq("company_id", companyId).eq("status", "Draft").select("id");
  if (error) throw new Error(error.message);
  if (!data || data.length === 0) throw new SupplierCreditNoteError("The credit note is no longer a draft.", 409);
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

export type CreditNoteMovement = {
  id: string;
  stock_item_id: string;
  movement_type: string;
  quantity_in: number;
  quantity_out: number;
  unit_cost: number;
  value: number;
  reference_id: string | null;
  actor: string | null;
  movement_date: string;
  metadata: Record<string, unknown> | null;
};

export async function getSupplierCreditNote(supabase: SupabaseClient, companyId: string, id: string) {
  const header = await loadHeader(supabase, companyId, id);
  const lines = await loadLines(supabase, companyId, id);
  const events = ((await must(
    supabase.from("vyron_supplier_credit_note_events").select("*").eq("credit_note_id", id).eq("company_id", companyId).order("created_at", { ascending: true })
  )) || []) as Array<{ id: string; event: string; actor: string; detail: Record<string, unknown>; created_at: string }>;
  const movements = lines.length
    ? (((await must(
        supabase
          .from("vyron_cost_stock_ledger")
          .select("id, stock_item_id, movement_type, quantity_in, quantity_out, unit_cost, value, reference_id, actor, movement_date, metadata")
          .eq("company_id", companyId)
          .eq("reference_type", CREDIT_NOTE_REFERENCE_TYPE)
          .in("reference_id", lines.map((l) => l.id))
          .order("movement_date", { ascending: true })
      )) || []) as CreditNoteMovement[])
    : [];
  return { creditNote: header, lines, events, movements };
}

export async function listSupplierCreditNotes(supabase: SupabaseClient, companyId: string) {
  const { data, error } = await supabase
    .from("vyron_supplier_credit_notes")
    .select("*")
    .eq("company_id", companyId)
    .order("credit_note_date", { ascending: false })
    .order("created_at", { ascending: false });
  if (error) {
    if (isMissingTable(error)) return { installed: false, creditNotes: [] as Array<CreditNoteHeaderRow & { lineSummary: ReturnType<typeof summariseLines> }> };
    throw new Error(error.message);
  }
  const notes = (data || []) as CreditNoteHeaderRow[];
  const lines = notes.length
    ? (((await must(supabase.from("vyron_supplier_credit_note_lines").select("*").eq("company_id", companyId).in("credit_note_id", notes.map((n) => n.id)))) || []) as CreditNoteLineRow[])
    : [];
  return {
    installed: true,
    creditNotes: notes.map((n) => ({ ...n, lineSummary: summariseLines(lines.filter((l) => l.credit_note_id === n.id)) })),
  };
}

function summariseLines(lines: CreditNoteLineRow[]) {
  const sum = (t: StockTreatment | null, field: "quantity" | "line_excl") =>
    round2(lines.filter((l) => (l.stock_treatment ?? null) === t).reduce((s, l) => s + Number(l[field] || 0), 0));
  return {
    lines: lines.length,
    untreated: lines.filter((l) => !l.stock_treatment).length,
    returnQty: sum("return_to_stock", "quantity"),
    returnValue: sum("return_to_stock", "line_excl"),
    writeOffQty: sum("write_off", "quantity"),
    writeOffValue: sum("write_off", "line_excl"),
    noGoodsValue: sum("no_goods", "line_excl"),
  };
}

// ---------------------------------------------------------------------------
// Confirmation (what posting will do) and the blockers
// ---------------------------------------------------------------------------

export type AccountingCheck = {
  configured: boolean;
  /** Both configured accounts exist in this company's chart of accounts. Posting requires it. */
  verified: boolean;
  /** Why posting is held back for accounting reasons (empty when verified). */
  postingBlockers: string[];
  inventoryAccount: { id: string; code: string | null; name: string | null } | null;
  writeOffAccount: { id: string; code: string | null; name: string | null } | null;
  missing: string[];
  note: string;
};

/** The company's configured accounts. Never invented: what is not configured is named. */
export async function readCreditNoteAccounting(supabase: SupabaseClient, companyId: string): Promise<AccountingCheck> {
  const { data, error } = await supabase.from("vyron_company_financial_settings").select("*").eq("company_id", companyId).limit(1);
  const settings = !error && data && data[0] ? (data[0] as Record<string, unknown>) : null;
  const ids = {
    inventory: settings?.default_inventory_asset_account_id ? String(settings.default_inventory_asset_account_id) : null,
    writeOff: settings?.default_stock_adjustment_account_id ? String(settings.default_stock_adjustment_account_id) : null,
  };
  const wanted = [ids.inventory, ids.writeOff].filter((v): v is string => Boolean(v));
  const accounts = new Map<string, { code: string | null; name: string | null }>();
  if (wanted.length) {
    // The settings may hold the catalogue row id or the accounting system's own account id.
    const { data: rows } = await supabase.from("vyron_financial_accounts").select("*").eq("company_id", companyId);
    for (const r of (rows || []) as Array<Record<string, unknown>>) {
      const entry = { code: (r.account_code ?? r.code ?? null) as string | null, name: (r.account_name ?? r.name ?? null) as string | null };
      for (const key of [r.id, r.external_account_id, r.account_id]) if (key && wanted.includes(String(key))) accounts.set(String(key), entry);
    }
  }
  const resolve = (id: string | null) => (id ? { id, ...(accounts.get(id) ?? { code: null, name: null }) } : null);
  const missing: string[] = [];
  if (!ids.inventory) missing.push("Inventory asset account (Settings → Financial mapping → default inventory asset account)");
  if (!ids.writeOff) missing.push("Stock write-off / adjustment account (Settings → Financial mapping → default stock adjustment account)");
  // Posting is held back until both accounts are configured AND each one is found in this company's
  // chart of accounts: a configured id that resolves to nothing is not a verified account.
  const postingBlockers: string[] = [];
  if (missing.length) {
    postingBlockers.push(`Posting is disabled until the accounting settings are configured: ${missing.join("; ")}.`);
  }
  for (const [label, id] of [["inventory asset", ids.inventory], ["stock write-off / adjustment", ids.writeOff]] as const) {
    if (id && !accounts.has(id)) {
      postingBlockers.push(`Posting is disabled: the configured ${label} account (${id}) is not in this company's chart of accounts.`);
    }
  }
  return {
    configured: missing.length === 0,
    verified: postingBlockers.length === 0,
    postingBlockers,
    inventoryAccount: resolve(ids.inventory),
    writeOffAccount: resolve(ids.writeOff),
    missing,
    note: missing.length
      ? "VOLORA records the credit note, the supplier credit and the stock movements. It posts no journal. The accounts below are not configured for this company, so the accounting treatment cannot be stated: configure them (or have the accountant post the write-off) — no account is assumed."
      : "VOLORA records the credit note, the supplier credit and the stock movements. It posts no journal: the configured accounts are recorded on the credit note for the accountant.",
  };
}

export type CreditNotePreview = Awaited<ReturnType<typeof previewSupplierCreditNotePosting>>;

export async function previewSupplierCreditNotePosting(supabase: SupabaseClient, companyId: string, id: string) {
  const { creditNote, lines } = await getSupplierCreditNote(supabase, companyId, id);
  const blockers: string[] = [];
  const warnings: string[] = [];
  if (creditNote.status !== "Draft") blockers.push(`This credit note is ${creditNote.status}; only a draft can be posted.`);

  lines.forEach((l, i) => {
    const n = `Line ${i + 1} (${l.item_name})`;
    if (!l.stock_treatment) blockers.push(`${n}: choose what happens to the goods — return to usable stock, write off / discard, or no goods.`);
    if (l.stock_treatment === "return_to_stock" && !l.stock_item_id) blockers.push(`${n}: choose the stock item the goods go back into.`);
    if (l.stock_treatment === "write_off" && !String(l.write_off_reason || "").trim()) blockers.push(`${n}: a write-off needs a reason.`);
    if (l.stock_treatment === "write_off" && !l.stock_item_id) warnings.push(`${n}: written off without a stock item — it will appear in the write-off register by description only.`);
  });

  // Never credit more than was invoiced.
  if (creditNote.original_invoice_id) {
    const others = ((await must(
      supabase
        .from("vyron_supplier_credit_notes")
        .select("id, total, status")
        .eq("company_id", companyId)
        .eq("original_invoice_id", creditNote.original_invoice_id)
        .in("status", ["Posting", "Posted"])
    )) || []) as Array<{ id: string; total: number }>;
    const creditedBefore = round2(others.filter((o) => o.id !== creditNote.id).reduce((s, o) => s + Number(o.total || 0), 0));
    const invoiceTotal = await originalInvoiceTotal(supabase, companyId, creditNote);
    if (invoiceTotal !== null && round2(creditedBefore + Number(creditNote.total)) - invoiceTotal > 0.01) {
      blockers.push(
        `Invoice ${creditNote.original_invoice_number} totals ${invoiceTotal.toFixed(2)}; ${creditedBefore.toFixed(2)} has already been credited, so this credit of ${Number(creditNote.total).toFixed(2)} would exceed it.`
      );
    }
    const lineIds = lines.map((l) => l.original_invoice_line_id).filter((v): v is string => Boolean(v));
    if (lineIds.length && creditNote.original_invoice_origin === "register") {
      const invoiceLines = ((await must(supabase.from("vyron_cost_supplier_invoice_lines").select("id, quantity, item_name").in("id", lineIds))) || []) as Array<{ id: string; quantity: number; item_name: string }>;
      const postedIds = others.filter((o) => o.id !== creditNote.id).map((o) => o.id);
      const creditedLines = postedIds.length
        ? (((await must(supabase.from("vyron_supplier_credit_note_lines").select("original_invoice_line_id, quantity").eq("company_id", companyId).in("credit_note_id", postedIds))) || []) as Array<{ original_invoice_line_id: string | null; quantity: number }>)
        : [];
      for (const il of invoiceLines) {
        const already = creditedLines.filter((c) => c.original_invoice_line_id === il.id).reduce((s, c) => s + Number(c.quantity || 0), 0);
        const now = lines.filter((l) => l.original_invoice_line_id === il.id).reduce((s, l) => s + Number(l.quantity || 0), 0);
        if (roundQty(already + now) - Number(il.quantity || 0) > 0.000001) {
          blockers.push(`${il.item_name}: invoiced ${Number(il.quantity)}, already credited ${roundQty(already)}; crediting ${roundQty(now)} more would exceed the invoiced quantity.`);
        }
      }
    }
  } else {
    warnings.push("No original supplier invoice is linked.");
  }

  const stockIds = [...new Set(lines.map((l) => l.stock_item_id).filter((v): v is string => Boolean(v)))];
  const stock = stockIds.length
    ? (((await must(supabase.from("vyron_cost_stock_items").select("id, description, unit, qty_on_hand, average_cost").eq("company_id", companyId).in("id", stockIds))) || []) as Array<{ id: string; description: string; unit: string | null; qty_on_hand: number; average_cost: number }>)
    : [];
  const stockById = new Map(stock.map((s) => [s.id, s]));
  lines.forEach((l, i) => {
    const s = l.stock_item_id ? stockById.get(l.stock_item_id) : undefined;
    if (l.stock_treatment === "return_to_stock" && s && s.unit && l.unit && normName(s.unit) !== normName(l.unit)) {
      warnings.push(`Line ${i + 1} (${l.item_name}): credited in "${l.unit}" but the stock item is held in "${s.unit}". VOLORA does not convert units — check the quantity is in ${s.unit}.`);
    }
  });

  const summary = summariseLines(lines);
  const accounting = await readCreditNoteAccounting(supabase, companyId);
  blockers.push(...accounting.postingBlockers);
  return {
    creditNote,
    lines: lines.map((l) => {
      const s = l.stock_item_id ? stockById.get(l.stock_item_id) : undefined;
      return {
        ...l,
        stock_item_name: s?.description ?? null,
        stock_item_unit: s?.unit ?? null,
        stock_on_hand_before: s ? Number(s.qty_on_hand || 0) : null,
        stock_on_hand_after: s ? roundQty(Number(s.qty_on_hand || 0) + (l.stock_treatment === "return_to_stock" ? Number(l.quantity) : 0)) : null,
      };
    }),
    financial: {
      supplierCredit: Number(creditNote.total),
      subtotal: Number(creditNote.subtotal),
      vat: Number(creditNote.vat),
      effect: `The supplier invoice register (and so the supplier reconciliation) shows a credit of ${Number(creditNote.total).toFixed(2)} against ${creditNote.supplier_name}.`,
      vatNote: "Input VAT of the original purchase is reduced by the credit note's VAT.",
    },
    inventory: {
      returnedQty: summary.returnQty,
      returnedValue: summary.returnValue,
      writtenOffQty: summary.writeOffQty,
      writtenOffValue: summary.writeOffValue,
      noGoodsValue: summary.noGoodsValue,
      effect:
        summary.returnQty > 0
          ? `Stock on hand increases only for the lines returned to usable stock (value ${summary.returnValue.toFixed(2)}). Written-off goods (value ${summary.writeOffValue.toFixed(2)}) are not added to stock.`
          : `No stock is added. Written-off goods (value ${summary.writeOffValue.toFixed(2)}) are recorded in the write-off register only.`,
    },
    accounting,
    needsReturnVerification: lines.some((l) => l.stock_treatment === "return_to_stock"),
    blockers,
    warnings,
  };
}

async function originalInvoiceTotal(supabase: SupabaseClient, companyId: string, note: CreditNoteHeaderRow): Promise<number | null> {
  if (!note.original_invoice_id) return null;
  if (note.original_invoice_origin === "register") {
    const row = (await must(supabase.from("vyron_cost_supplier_invoices").select("total").eq("id", note.original_invoice_id).eq("company_id", companyId).maybeSingle())) as { total: number | null } | null;
    return row && row.total !== null ? round2(Number(row.total)) : null;
  }
  const doc = (await must(supabase.from("vyron_documents").select("total").eq("id", note.original_invoice_id).eq("tenant_id", companyId).maybeSingle())) as { total: number | null } | null;
  return doc && doc.total !== null ? round2(Number(doc.total)) : null;
}

// ---------------------------------------------------------------------------
// Posting
// ---------------------------------------------------------------------------

export type PostConfirmation = {
  /** The total the person saw on the confirmation screen; posting is refused if the note changed since. */
  confirmedTotal: number;
  /** Required when any line returns goods to stock: they were physically received back and inspected. */
  returnVerified?: boolean;
};

/** Per line: returns posted minus returns reversed. A failed post that was undone nets to 0, so a retry posts again. */
async function netReturnedByLine(supabase: SupabaseClient, companyId: string, lineIds: string[]) {
  const net = new Map<string, number>();
  for (const r of await ledgerRowsFor(supabase, companyId, lineIds, CREDIT_RETURN_MOVEMENT)) net.set(r.reference_id, (net.get(r.reference_id) || 0) + 1);
  for (const r of await ledgerRowsFor(supabase, companyId, lineIds, CREDIT_RETURN_REVERSAL_MOVEMENT)) net.set(r.reference_id, (net.get(r.reference_id) || 0) - 1);
  return net;
}

async function ledgerRowsFor(supabase: SupabaseClient, companyId: string, lineIds: string[], movementType: string) {
  if (!lineIds.length) return [] as Array<{ id: string; reference_id: string }>;
  return ((await must(
    supabase.from("vyron_cost_stock_ledger").select("id, reference_id").eq("company_id", companyId).eq("reference_type", CREDIT_NOTE_REFERENCE_TYPE).eq("movement_type", movementType).in("reference_id", lineIds)
  )) || []) as Array<{ id: string; reference_id: string }>;
}

/** A write-off: a ledger record with NO quantity — the goods never re-enter stock — carrying what was written off. */
async function insertWriteOffRecord(
  supabase: SupabaseClient,
  companyId: string,
  note: CreditNoteHeaderRow,
  line: CreditNoteLineRow,
  movementType: typeof CREDIT_WRITE_OFF_MOVEMENT | typeof CREDIT_WRITE_OFF_REVERSAL_MOVEMENT,
  actor: Actor,
  extra: Record<string, unknown> = {}
) {
  if (!line.stock_item_id) return;
  const { data: item } = await supabase.from("vyron_cost_stock_items").select("qty_on_hand").eq("id", line.stock_item_id).eq("company_id", companyId).maybeSingle();
  await must(
    supabase.from("vyron_cost_stock_ledger").insert({
      company_id: companyId,
      stock_item_id: line.stock_item_id,
      movement_date: new Date().toISOString(),
      movement_type: movementType,
      quantity_in: 0,
      quantity_out: 0,
      balance_after: Number((item as { qty_on_hand: number } | null)?.qty_on_hand ?? 0),
      unit_cost: Number(line.unit_cost),
      value: 0,
      reference_type: CREDIT_NOTE_REFERENCE_TYPE,
      reference_id: line.id,
      reference_label: `Credit note ${note.credit_note_number} — ${note.supplier_name}`,
      actor: actor.name,
      metadata: {
        credit_note_id: note.id,
        written_off_qty: Number(line.quantity),
        written_off_value: Number(line.line_excl),
        write_off_reason: line.write_off_reason,
        stock_not_increased: true,
        ...extra,
      },
    })
  );
}

export async function postSupplierCreditNote(supabase: SupabaseClient, companyId: string, id: string, confirmation: PostConfirmation, actor: Actor) {
  const preview = await previewSupplierCreditNotePosting(supabase, companyId, id);
  const note = preview.creditNote;
  if (note.status !== "Draft") throw new SupplierCreditNoteError(`This credit note is already ${note.status}.`, 409);
  if (preview.blockers.length) throw new SupplierCreditNoteError(preview.blockers.join(" "), 422);
  if (!Number.isFinite(Number(confirmation?.confirmedTotal)) || Math.abs(round2(Number(confirmation.confirmedTotal)) - round2(Number(note.total))) > 0.001) {
    throw new SupplierCreditNoteError("The credit note changed after it was confirmed. Review the confirmation again.", 409);
  }
  if (preview.needsReturnVerification && confirmation.returnVerified !== true) {
    throw new SupplierCreditNoteError("Confirm that the goods being returned to stock were physically received back and inspected.", 422);
  }

  // Claim: only one poster wins.
  const { data: claimed, error: claimError } = await supabase
    .from("vyron_supplier_credit_notes")
    .update({ status: "Posting", updated_at: new Date().toISOString() })
    .eq("id", id)
    .eq("company_id", companyId)
    .eq("status", "Draft")
    .select("id");
  if (claimError) throw new Error(claimError.message);
  if (!claimed || claimed.length === 0) throw new SupplierCreditNoteError("This credit note is already being posted or has been posted.", 409);

  const lines = await loadLines(supabase, companyId, id);
  const returned: CreditNoteLineRow[] = [];
  const writtenOff: CreditNoteLineRow[] = [];
  try {
    const net = await netReturnedByLine(supabase, companyId, lines.map((l) => l.id));
    for (const line of lines) {
      if (line.stock_treatment === "return_to_stock" && line.stock_item_id && (net.get(line.id) || 0) <= 0) {
        await postStockMovement(supabase, {
          companyId,
          stockItemId: line.stock_item_id,
          movementType: CREDIT_RETURN_MOVEMENT,
          quantityIn: Number(line.quantity),
          unitCost: Number(line.unit_cost),
          referenceType: CREDIT_NOTE_REFERENCE_TYPE,
          referenceId: line.id,
          referenceLabel: `Credit note ${note.credit_note_number} — ${note.supplier_name}`,
          actor: actor.name,
          metadata: { credit_note_id: note.id, return_verified_by: actor.name, return_verified: true },
          updateAverageOnReceipt: true,
        });
        returned.push(line);
      } else if (line.stock_treatment === "write_off") {
        await insertWriteOffRecord(supabase, companyId, note, line, CREDIT_WRITE_OFF_MOVEMENT, actor);
        writtenOff.push(line);
      }
    }
  } catch (error) {
    // Undo what this attempt moved, then hand the note back as a draft.
    for (const line of returned) {
      try {
        await postStockMovement(supabase, {
          companyId,
          stockItemId: String(line.stock_item_id),
          movementType: CREDIT_RETURN_REVERSAL_MOVEMENT,
          quantityOut: Number(line.quantity),
          unitCost: Number(line.unit_cost),
          referenceType: CREDIT_NOTE_REFERENCE_TYPE,
          referenceId: line.id,
          referenceLabel: `Credit note ${note.credit_note_number} — posting failed, undone`,
          actor: actor.name,
          metadata: { credit_note_id: note.id, rollback: true },
          allowNegative: true,
        });
      } catch {
        /* reported below */
      }
    }
    for (const line of writtenOff) {
      await insertWriteOffRecord(supabase, companyId, note, line, CREDIT_WRITE_OFF_REVERSAL_MOVEMENT, actor, { rollback: true }).catch(() => undefined);
    }
    await supabase.from("vyron_supplier_credit_notes").update({ status: "Draft", updated_at: new Date().toISOString() }).eq("id", id).eq("company_id", companyId).eq("status", "Posting");
    await writeEvent(supabase, companyId, id, "Posting failed", actor, { error: error instanceof Error ? error.message : String(error) }).catch(() => undefined);
    throw error;
  }

  const postedAt = new Date().toISOString();
  const accountingSnapshot = {
    configured: preview.accounting.configured,
    inventory_account: preview.accounting.inventoryAccount,
    write_off_account: preview.accounting.writeOffAccount,
    missing: preview.accounting.missing,
    returned_value: preview.inventory.returnedValue,
    written_off_value: preview.inventory.writtenOffValue,
    no_goods_value: preview.inventory.noGoodsValue,
    vat: Number(note.vat),
  };
  await must(
    supabase
      .from("vyron_supplier_credit_notes")
      .update({ status: "Posted", posted_by: actor.name, posted_by_user_id: actor.userId ?? null, posted_at: postedAt, accounting_snapshot: accountingSnapshot, updated_at: postedAt })
      .eq("id", id)
      .eq("company_id", companyId)
      .eq("status", "Posting")
  );
  await writeEvent(supabase, companyId, id, "Posted", actor, {
    total: Number(note.total),
    vat: Number(note.vat),
    returned_to_stock: returned.map((l) => ({ line_id: l.id, item: l.item_name, qty: Number(l.quantity) })),
    written_off: writtenOff.map((l) => ({ line_id: l.id, item: l.item_name, qty: Number(l.quantity), reason: l.write_off_reason })),
    return_verified: preview.needsReturnVerification ? true : null,
    accounting_missing: preview.accounting.missing,
  });
  return getSupplierCreditNote(supabase, companyId, id);
}

// ---------------------------------------------------------------------------
// Reversal
// ---------------------------------------------------------------------------

export async function reverseSupplierCreditNote(supabase: SupabaseClient, companyId: string, id: string, reason: string, actor: Actor) {
  const why = String(reason ?? "").trim();
  if (!why) throw new SupplierCreditNoteError("A reversal needs a reason.");
  const note = await loadHeader(supabase, companyId, id);
  if (note.status !== "Posted") throw new SupplierCreditNoteError(`Only a posted credit note can be reversed (this one is ${note.status}).`, 409);

  const { data: claimed, error: claimError } = await supabase
    .from("vyron_supplier_credit_notes")
    .update({ status: "Reversing", updated_at: new Date().toISOString() })
    .eq("id", id)
    .eq("company_id", companyId)
    .eq("status", "Posted")
    .select("id");
  if (claimError) throw new Error(claimError.message);
  if (!claimed || claimed.length === 0) throw new SupplierCreditNoteError("This credit note is already being reversed.", 409);

  const lines = await loadLines(supabase, companyId, id);
  const net = await netReturnedByLine(supabase, companyId, lines.map((l) => l.id));
  const done: CreditNoteLineRow[] = [];
  try {
    for (const line of lines) {
      if (line.stock_treatment === "return_to_stock" && line.stock_item_id && (net.get(line.id) || 0) > 0) {
        // The returned goods leave stock again. If they have already been used, this is refused rather than driving stock negative.
        await postStockMovement(supabase, {
          companyId,
          stockItemId: line.stock_item_id,
          movementType: CREDIT_RETURN_REVERSAL_MOVEMENT,
          quantityOut: Number(line.quantity),
          unitCost: Number(line.unit_cost),
          referenceType: CREDIT_NOTE_REFERENCE_TYPE,
          referenceId: line.id,
          referenceLabel: `Credit note ${note.credit_note_number} reversed — ${note.supplier_name}`,
          actor: actor.name,
          metadata: { credit_note_id: note.id, reason: why },
        });
        done.push(line);
      }
    }
    for (const line of lines) {
      if (line.stock_treatment === "write_off") {
        // Reversing a write-off restores nothing to stock: it only records that the write-off no longer stands.
        await insertWriteOffRecord(supabase, companyId, note, line, CREDIT_WRITE_OFF_REVERSAL_MOVEMENT, actor, { reason: why, stock_not_restored: true });
      }
    }
  } catch (error) {
    for (const line of done) {
      await postStockMovement(supabase, {
        companyId,
        stockItemId: String(line.stock_item_id),
        movementType: CREDIT_RETURN_MOVEMENT,
        quantityIn: Number(line.quantity),
        unitCost: Number(line.unit_cost),
        referenceType: CREDIT_NOTE_REFERENCE_TYPE,
        referenceId: line.id,
        referenceLabel: `Credit note ${note.credit_note_number} — reversal failed, restored`,
        actor: actor.name,
        metadata: { credit_note_id: note.id, rollback: true },
        updateAverageOnReceipt: false,
      }).catch(() => undefined);
    }
    await supabase.from("vyron_supplier_credit_notes").update({ status: "Posted", updated_at: new Date().toISOString() }).eq("id", id).eq("company_id", companyId).eq("status", "Reversing");
    const message = error instanceof Error ? error.message : String(error);
    await writeEvent(supabase, companyId, id, "Reversal failed", actor, { error: message }).catch(() => undefined);
    if (/Insufficient stock/i.test(message)) {
      throw new SupplierCreditNoteError(`The returned goods are no longer all in stock (${message}). Count or adjust the stock first; the credit note stays posted.`, 409);
    }
    throw error;
  }

  const at = new Date().toISOString();
  await must(
    supabase
      .from("vyron_supplier_credit_notes")
      .update({ status: "Reversed", reversed_by: actor.name, reversed_by_user_id: actor.userId ?? null, reversed_at: at, reversal_reason: why, updated_at: at })
      .eq("id", id)
      .eq("company_id", companyId)
      .eq("status", "Reversing")
  );
  await writeEvent(supabase, companyId, id, "Reversed", actor, {
    reason: why,
    stock_removed: done.map((l) => ({ line_id: l.id, item: l.item_name, qty: Number(l.quantity) })),
    write_offs_reversed_without_restoring_stock: lines.filter((l) => l.stock_treatment === "write_off").map((l) => l.id),
  });
  return getSupplierCreditNote(supabase, companyId, id);
}

// ---------------------------------------------------------------------------
// Register, write-off report, import
// ---------------------------------------------------------------------------

/** Posted and reversed credit notes as supplier-register documents: the credit negative, a reversal positive. */
export async function supplierCreditNoteRegisterRows(supabase: SupabaseClient, companyId: string) {
  const { data, error } = await supabase
    .from("vyron_supplier_credit_notes")
    .select("*")
    .eq("company_id", companyId)
    .in("status", ["Posted", "Reversed"]);
  if (error) {
    if (isMissingTable(error)) return [];
    throw new Error(error.message);
  }
  const rows: Array<{
    id: string;
    invoice_number: string;
    supplier_id: string;
    supplier_name: string;
    invoice_date: string;
    status: string;
    source_type: string;
    subtotal: number;
    vat: number;
    total: number;
    notes: string | null;
    created_at: string;
    updated_at: string | null;
    href: string;
  }> = [];
  for (const n of (data || []) as CreditNoteHeaderRow[]) {
    const base = { supplier_id: n.supplier_id, supplier_name: n.supplier_name, href: `/supplier-invoices/credit-notes/${n.id}` };
    rows.push({
      ...base,
      id: n.id,
      invoice_number: n.credit_note_number,
      invoice_date: n.credit_note_date,
      status: n.status === "Reversed" ? "Credit (reversed)" : "Credit",
      source_type: "Supplier credit note",
      subtotal: -Number(n.subtotal),
      vat: -Number(n.vat),
      total: -Number(n.total),
      notes: n.original_invoice_number ? `Credits invoice ${n.original_invoice_number}` : null,
      created_at: String(n.posted_at || n.created_at),
      updated_at: n.updated_at,
    });
    if (n.status === "Reversed") {
      rows.push({
        ...base,
        id: `${n.id}:reversal`,
        invoice_number: `${n.credit_note_number} (reversal)`,
        invoice_date: String(n.reversed_at || n.updated_at).slice(0, 10),
        status: "Credit reversal",
        source_type: "Supplier credit note reversal",
        subtotal: Number(n.subtotal),
        vat: Number(n.vat),
        total: Number(n.total),
        notes: n.reversal_reason,
        created_at: String(n.reversed_at || n.updated_at),
        updated_at: n.updated_at,
      });
    }
  }
  return rows;
}

export async function listStockWriteOffs(supabase: SupabaseClient, companyId: string, range: { from?: string | null; to?: string | null } = {}) {
  const { data, error } = await supabase.from("vyron_supplier_credit_notes").select("*").eq("company_id", companyId).in("status", ["Posted", "Reversed"]);
  if (error) {
    if (isMissingTable(error)) return [];
    throw new Error(error.message);
  }
  const notes = ((data || []) as CreditNoteHeaderRow[]).filter((n) => {
    const d = String(n.posted_at || n.credit_note_date).slice(0, 10);
    return (!range.from || d >= range.from) && (!range.to || d <= range.to);
  });
  if (!notes.length) return [];
  const lines = ((await must(supabase.from("vyron_supplier_credit_note_lines").select("*").eq("company_id", companyId).in("credit_note_id", notes.map((n) => n.id)))) || []) as CreditNoteLineRow[];
  const byId = new Map(notes.map((n) => [n.id, n]));
  return lines
    .filter((l) => l.stock_treatment === "write_off")
    .map((l) => {
      const n = byId.get(l.credit_note_id)!;
      return {
        credit_note_id: n.id,
        credit_note_number: n.credit_note_number,
        supplier_name: n.supplier_name,
        original_invoice_number: n.original_invoice_number,
        written_off_at: n.posted_at,
        written_off_by: n.posted_by,
        item_name: l.item_name,
        stock_item_id: l.stock_item_id,
        quantity: Number(l.quantity),
        unit: l.unit,
        unit_cost: Number(l.unit_cost),
        value: Number(l.line_excl),
        reason: l.write_off_reason,
        reversed: n.status === "Reversed",
        reversed_at: n.reversed_at,
        reversed_by: n.reversed_by,
      };
    })
    .sort((a, b) => String(b.written_off_at).localeCompare(String(a.written_off_at)));
}

/** CSV: credit_note_number, credit_note_date, supplier, original_invoice_number, item, stock_item_code, quantity, unit, unit_price, vat_rate, treatment, write_off_reason */
export const CREDIT_NOTE_IMPORT_HEADERS = [
  "credit_note_number",
  "credit_note_date",
  "supplier",
  "original_invoice_number",
  "item",
  "stock_item_code",
  "quantity",
  "unit",
  "unit_price",
  "vat_rate",
  "treatment",
  "write_off_reason",
] as const;

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  const src = text.replace(/^﻿/, "");
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  if (cell !== "" || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim() !== ""));
}

const TREATMENT_WORDS: Record<string, StockTreatment> = {
  return_to_stock: "return_to_stock",
  "return to stock": "return_to_stock",
  return: "return_to_stock",
  write_off: "write_off",
  "write off": "write_off",
  "write-off": "write_off",
  discard: "write_off",
  no_goods: "no_goods",
  "no goods": "no_goods",
  "price credit": "no_goods",
};

export async function importSupplierCreditNotesCsv(supabase: SupabaseClient, companyId: string, csvText: string, actor: Actor) {
  const rows = parseCsv(String(csvText || ""));
  if (rows.length < 2) throw new SupplierCreditNoteError("The file has no credit note lines.");
  const header = rows[0].map((h) => h.trim().toLowerCase().replace(/\s+/g, "_"));
  const missing = ["credit_note_number", "credit_note_date", "supplier", "item", "quantity", "unit_price", "vat_rate"].filter((h) => !header.includes(h));
  if (missing.length) throw new SupplierCreditNoteError(`Missing column(s): ${missing.join(", ")}. Expected: ${CREDIT_NOTE_IMPORT_HEADERS.join(", ")}.`);
  const col = (r: string[], name: string) => {
    const i = header.indexOf(name);
    return i >= 0 ? String(r[i] ?? "").trim() : "";
  };

  const suppliers = ((await must(supabase.from("vyron_cost_suppliers").select("id, supplier_name").eq("company_id", companyId))) || []) as Array<{ id: string; supplier_name: string }>;
  const stock = ((await must(supabase.from("vyron_cost_stock_items").select("id, item_code, description").eq("company_id", companyId))) || []) as Array<{ id: string; item_code: string | null; description: string }>;
  const groups = new Map<string, { number: string; supplierName: string; rows: Array<{ row: string[]; line: number }> }>();
  rows.slice(1).forEach((r, i) => {
    const key = `${normName(col(r, "supplier"))}|${numberKey(col(r, "credit_note_number"))}`;
    if (!groups.has(key)) groups.set(key, { number: col(r, "credit_note_number"), supplierName: col(r, "supplier"), rows: [] });
    groups.get(key)!.rows.push({ row: r, line: i + 2 });
  });

  const created: Array<{ id: string; credit_note_number: string; supplier_name: string; lines: number; total: number }> = [];
  const skipped: Array<{ credit_note_number: string; supplier: string; reason: string }> = [];
  for (const g of groups.values()) {
    try {
      const matches = suppliers.filter((s) => normName(s.supplier_name) === normName(g.supplierName));
      if (matches.length !== 1) {
        throw new SupplierCreditNoteError(matches.length ? `supplier name "${g.supplierName}" matches ${matches.length} suppliers` : `supplier "${g.supplierName}" is not in VOLORA (create or rename the supplier first; suppliers are never matched approximately)`);
      }
      const supplier = matches[0];
      const first = g.rows[0].row;
      const dates = new Set(g.rows.map((x) => col(x.row, "credit_note_date")));
      if (dates.size > 1) throw new SupplierCreditNoteError("its lines carry different credit note dates");
      const invNumber = col(first, "original_invoice_number");
      let originalInvoice: CreditNoteInput["originalInvoice"] = null;
      if (invNumber) {
        const invs = ((await must(supabase.from("vyron_cost_supplier_invoices").select("id, invoice_number").eq("company_id", companyId).eq("supplier_id", supplier.id))) || []) as Array<{ id: string; invoice_number: string }>;
        const hit = invs.filter((v) => numberKey(v.invoice_number) === numberKey(invNumber));
        if (hit.length === 1) originalInvoice = { origin: "register", id: hit[0].id };
        else {
          const docs = ((await must(supabase.from("vyron_documents").select("id, invoice_number, supplier_name, approved_at").eq("tenant_id", companyId).eq("status", "archived"))) || []) as Array<{ id: string; invoice_number: string; supplier_name: string; approved_at: string | null }>;
          const dh = docs.filter((d) => d.approved_at && numberKey(d.invoice_number) === numberKey(invNumber) && normName(d.supplier_name) === normName(supplier.supplier_name));
          if (dh.length === 1) originalInvoice = { origin: "document", id: dh[0].id };
          else throw new SupplierCreditNoteError(`original invoice ${invNumber} was not found (or is ambiguous) for ${supplier.supplier_name}`);
        }
      }
      const lines: CreditNoteLineInput[] = g.rows.map(({ row, line }) => {
        const code = col(row, "stock_item_code");
        let stockItemId: string | null = null;
        if (code) {
          const hits = stock.filter((s) => numberKey(s.item_code) === numberKey(code));
          if (hits.length !== 1) throw new SupplierCreditNoteError(`row ${line}: stock item code ${code} ${hits.length ? "is ambiguous" : "was not found"}`);
          stockItemId = hits[0].id;
        }
        const t = col(row, "treatment").toLowerCase();
        const treatment = t ? TREATMENT_WORDS[t] : null;
        if (t && !treatment) throw new SupplierCreditNoteError(`row ${line}: treatment "${t}" is not one of return_to_stock, write_off, no_goods`);
        return {
          itemName: col(row, "item"),
          stockItemId,
          quantity: col(row, "quantity"),
          unit: col(row, "unit") || null,
          unitCost: col(row, "unit_price"),
          vatRate: col(row, "vat_rate"),
          stockTreatment: treatment ?? null,
          writeOffReason: col(row, "write_off_reason") || null,
        };
      });
      const result = await createSupplierCreditNote(
        supabase,
        companyId,
        { supplierId: supplier.id, creditNoteNumber: g.number, creditNoteDate: col(first, "credit_note_date"), originalInvoice, lines },
        actor,
        { source: "import" }
      );
      created.push({ id: result.creditNote.id, credit_note_number: result.creditNote.credit_note_number, supplier_name: result.creditNote.supplier_name, lines: result.lines.length, total: Number(result.creditNote.total) });
    } catch (error) {
      skipped.push({ credit_note_number: g.number, supplier: g.supplierName, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return { created, skipped };
}

/** What the capture screen offers: suppliers, stock items, and for a chosen supplier its invoices (with lines) and GRNs. */
export async function getSupplierCreditNoteOptions(supabase: SupabaseClient, companyId: string, supplierId?: string | null) {
  const suppliers = ((await must(supabase.from("vyron_cost_suppliers").select("id, supplier_name").eq("company_id", companyId).order("supplier_name", { ascending: true }))) || []) as Array<{ id: string; supplier_name: string }>;
  const stockItems = ((await must(
    supabase.from("vyron_cost_stock_items").select("id, item_code, description, unit, entity_type, current_cost").eq("company_id", companyId).order("description", { ascending: true }).limit(5000)
  )) || []) as Array<{ id: string; item_code: string | null; description: string; unit: string | null; entity_type: string; current_cost: number }>;
  if (!supplierId || !isUuid(supplierId)) return { suppliers, stockItems, invoices: [], goodsReceipts: [] };
  const supplier = suppliers.find((s) => s.id === supplierId);
  if (!supplier) return { suppliers, stockItems, invoices: [], goodsReceipts: [] };

  const register = ((await must(
    supabase.from("vyron_cost_supplier_invoices").select("id, invoice_number, invoice_date, total").eq("company_id", companyId).eq("supplier_id", supplierId).order("invoice_date", { ascending: false })
  )) || []) as Array<{ id: string; invoice_number: string; invoice_date: string | null; total: number | null }>;
  const registerLines = register.length
    ? (((await must(supabase.from("vyron_cost_supplier_invoice_lines").select("id, invoice_id, item_name, quantity, unit, unit_cost, vat_rate, ingredient_id").in("invoice_id", register.map((r) => r.id)))) || []) as Array<Record<string, unknown>>)
    : [];
  const docs = ((await must(
    supabase.from("vyron_documents").select("id, invoice_number, invoice_date, total, supplier_name, approved_at").eq("tenant_id", companyId).eq("status", "archived")
  )) || []) as Array<{ id: string; invoice_number: string; invoice_date: string | null; total: number | null; supplier_name: string; approved_at: string | null }>;
  const supplierDocs = docs.filter((d) => d.approved_at && normName(d.supplier_name) === normName(supplier.supplier_name));
  const docLines = supplierDocs.length
    ? (((await must(supabase.from("vyron_document_line_items").select("id, document_id, description, quantity, unit, unit_price, matched_entity_type, matched_entity_id, ignored").in("document_id", supplierDocs.map((d) => d.id)))) || []) as Array<Record<string, unknown>>)
    : [];
  const stockByEntity = new Map<string, string>();
  const allStock = ((await must(supabase.from("vyron_cost_stock_items").select("id, entity_id").eq("company_id", companyId).limit(5000))) || []) as Array<{ id: string; entity_id: string | null }>;
  for (const s of allStock) if (s.entity_id) stockByEntity.set(String(s.entity_id), s.id);

  const invoices = [
    ...register.map((r) => ({
      origin: "register" as const,
      id: r.id,
      invoice_number: r.invoice_number,
      invoice_date: r.invoice_date,
      total: r.total,
      lines: registerLines
        .filter((l) => l.invoice_id === r.id)
        .map((l) => ({
          id: String(l.id),
          item_name: String(l.item_name || ""),
          quantity: Number(l.quantity || 0),
          unit: (l.unit as string | null) ?? null,
          unit_cost: Number(l.unit_cost || 0),
          vat_rate: l.vat_rate === null || l.vat_rate === undefined ? null : Number(l.vat_rate),
          stock_item_id: l.ingredient_id ? stockByEntity.get(String(l.ingredient_id)) ?? null : null,
        })),
    })),
    ...supplierDocs.map((d) => ({
      origin: "document" as const,
      id: d.id,
      invoice_number: d.invoice_number,
      invoice_date: d.invoice_date,
      total: d.total,
      lines: docLines
        .filter((l) => l.document_id === d.id && !l.ignored)
        .map((l) => ({
          id: String(l.id),
          item_name: String(l.description || ""),
          quantity: Number(l.quantity || 0),
          unit: (l.unit as string | null) ?? null,
          unit_cost: Number(l.unit_price || 0),
          vat_rate: null,
          stock_item_id: l.matched_entity_id ? stockByEntity.get(String(l.matched_entity_id)) ?? null : null,
        })),
    })),
  ];
  const goodsReceipts = ((await must(
    supabase.from("vyron_cost_goods_receipts").select("id, grn_number, created_at, status").eq("company_id", companyId).eq("supplier_id", supplierId).order("created_at", { ascending: false }).limit(200)
  )) || []) as Array<{ id: string; grn_number: string | null; created_at: string; status: string | null }>;
  return { suppliers, stockItems, invoices, goodsReceipts };
}
