import { BankReconciliation } from '@/components/commercial/bank-reconciliation';
import { commercialWorkspaceEnabled } from '@/lib/commercial-feature';
import { BankingCommand } from '../../../components/banking/banking-command';

export default function BankingPage() {
  return commercialWorkspaceEnabled ? <BankReconciliation /> : <BankingCommand mode="banking" />;
}
