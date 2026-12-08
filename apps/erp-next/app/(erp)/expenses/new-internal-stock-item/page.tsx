import { commercialWorkspaceEnabled } from '@/lib/commercial-feature';
import { AccountingInactive } from '@/components/commercial/accounting-shell';
import { InternalStockRegistration } from '@/components/inventory/internal-stock-registration';

export default function NewInternalStockItemPage() {
  return commercialWorkspaceEnabled ? <InternalStockRegistration /> : <AccountingInactive />;
}
