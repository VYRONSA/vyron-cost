import VyronCostAiShell from "@/components/VyronCostAiShell";
import SupplierCreditNoteClient from "@/components/vyron-cost/suppliers/SupplierCreditNoteClient";

export default async function SupplierCreditNotePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return (
    <VyronCostAiShell hidePageHeader wide title="Supplier Credit Note" subtitle="REVIEW, POST OR REVERSE A SUPPLIER CREDIT NOTE.">
      <SupplierCreditNoteClient id={id} />
    </VyronCostAiShell>
  );
}
