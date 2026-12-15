import { CommercialAccountantReport } from '@/components/commercial/accounting-report';
import { commercialWorkspaceEnabled } from '@/lib/commercial-feature';
import { FinanceCommand } from '../../../components/finance/finance-command';

export default function FinancePage() {
  return commercialWorkspaceEnabled ? <CommercialAccountantReport /> : <FinanceCommand />;
}
