import { NextRequest, NextResponse } from "next/server";
import {
  createSupplierCreditNote,
  getSupplierCreditNoteOptions,
  importSupplierCreditNotesCsv,
  listStockWriteOffs,
  listSupplierCreditNotes,
} from "@/lib/vyron-supplier-credit-notes";
import { creditNoteContext, creditNoteErrorResponse } from "@/lib/vyron-supplier-credit-notes-route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const csvCell = (v: unknown) => {
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\n\r]/.test(s) || /^[=+\-@]/.test(s) ? `"${(/^[=+\-@]/.test(s) ? "'" : "") + s.replace(/"/g, '""')}"` : s;
};

/** GET: the list; ?options=1[&supplierId=] the capture choices; ?writeOffs=1[&from&to][&format=csv] the stock write-off register. */
export async function GET(request: NextRequest) {
  try {
    const ctx = await creditNoteContext("suppliers.view");
    if (!ctx.ok) return ctx.response;
    const params = request.nextUrl.searchParams;
    if (params.get("options")) {
      const options = await getSupplierCreditNoteOptions(ctx.supabase, ctx.companyId, params.get("supplierId"));
      return NextResponse.json({ ok: true, ...options }, { headers: { "Cache-Control": "no-store" } });
    }
    if (params.get("writeOffs")) {
      const rows = await listStockWriteOffs(ctx.supabase, ctx.companyId, { from: params.get("from"), to: params.get("to") });
      if (params.get("format") === "csv") {
        const header = ["Written off", "By", "Credit note", "Supplier", "Original invoice", "Item", "Quantity", "Unit", "Unit cost", "Value", "Reason", "Reversed", "Reversed at", "Reversed by"];
        const body = rows.map((r) =>
          [r.written_off_at?.slice(0, 10), r.written_off_by, r.credit_note_number, r.supplier_name, r.original_invoice_number, r.item_name, r.quantity, r.unit, r.unit_cost, r.value.toFixed(2), r.reason, r.reversed ? "Yes" : "No", r.reversed_at?.slice(0, 10), r.reversed_by].map(csvCell).join(",")
        );
        return new NextResponse([header.join(","), ...body].join("\r\n"), {
          headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="supplier-credit-note-write-offs.csv"', "Cache-Control": "no-store" },
        });
      }
      return NextResponse.json({ ok: true, writeOffs: rows }, { headers: { "Cache-Control": "no-store" } });
    }
    const list = await listSupplierCreditNotes(ctx.supabase, ctx.companyId);
    return NextResponse.json({ ok: true, ...list }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return creditNoteErrorResponse(error, "Could not load supplier credit notes.");
  }
}

/** POST: capture a draft, or { action: "import", csv } to load a CSV of credit notes as drafts. Never moves stock. */
export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => ({}));
  try {
    const ctx = await creditNoteContext("suppliers.edit");
    if (!ctx.ok) return ctx.response;
    if (body?.action === "import") {
      const result = await importSupplierCreditNotesCsv(ctx.supabase, ctx.companyId, String(body.csv || ""), ctx.actor);
      return NextResponse.json({ ok: true, ...result });
    }
    const result = await createSupplierCreditNote(ctx.supabase, ctx.companyId, body, ctx.actor, { source: "manual" });
    return NextResponse.json({ ok: true, ...result }, { status: 201 });
  } catch (error) {
    return creditNoteErrorResponse(error, "Could not save the credit note.");
  }
}
