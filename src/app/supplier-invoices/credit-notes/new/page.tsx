import VyronCostAiShell from "@/components/VyronCostAiShell";
import SupplierCreditNoteClient from "@/components/vyron-cost/suppliers/SupplierCreditNoteClient";

export default function NewSupplierCreditNotePage() {
  return (
    <VyronCostAiShell hidePageHeader wide title="New Supplier Credit Note" subtitle="CAPTURE A SUPPLIER CREDIT NOTE AS A DRAFT.">
      <SupplierCreditNoteClient />
    </VyronCostAiShell>
  );
}
