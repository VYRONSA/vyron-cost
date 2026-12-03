import VyronCostAiShell from "@/components/VyronCostAiShell";
import SupplierCreditNotesClient from "@/components/vyron-cost/suppliers/SupplierCreditNotesClient";

export default function SupplierCreditNotesPage() {
  return (
    <VyronCostAiShell hidePageHeader wide title="Supplier Credit Notes" subtitle="CAPTURE SUPPLIER CREDIT NOTES AND DECIDE, LINE BY LINE, WHAT HAPPENS TO RETURNED STOCK.">
      <SupplierCreditNotesClient />
    </VyronCostAiShell>
  );
}
