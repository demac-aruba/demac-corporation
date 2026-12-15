import { commercialWorkspaceEnabled } from '@/lib/commercial-feature';
import { AccountingInactive } from '@/components/commercial/accounting-shell';
import { BankReconciliation } from '@/components/commercial/bank-reconciliation';

export default function Page() {
  return commercialWorkspaceEnabled ? <BankReconciliation /> : <AccountingInactive />;
}
