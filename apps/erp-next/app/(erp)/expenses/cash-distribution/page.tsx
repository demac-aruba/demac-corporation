import { commercialWorkspaceEnabled } from '@/lib/commercial-feature';
import { AccountingInactive } from '@/components/commercial/accounting-shell';
import { CommercialCashDistribution } from '@/components/commercial/cash-distribution';

export default function Page() {
  return commercialWorkspaceEnabled ? <CommercialCashDistribution /> : <AccountingInactive />;
}
