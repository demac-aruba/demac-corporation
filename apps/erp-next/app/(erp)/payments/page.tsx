import { CommercialPayments } from '@/components/commercial/documents';
import { commercialWorkspaceEnabled } from '@/lib/commercial-feature';
import { BankingCommand } from '../../../components/banking/banking-command';

export default function PaymentsPage() {
  return commercialWorkspaceEnabled ? <CommercialPayments /> : <BankingCommand mode="payments" />;
}
