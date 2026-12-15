import { commercialWorkspaceEnabled } from '@/lib/commercial-feature';
import { AccountingInactive } from '@/components/commercial/accounting-shell';
import { CommercialAccountantReport } from '@/components/commercial/accounting-report';

export default function Page() {
  return commercialWorkspaceEnabled ? <CommercialAccountantReport /> : <AccountingInactive />;
}
