import { commercialWorkspaceEnabled } from '@/lib/commercial-feature';
import { AccountingInactive } from '@/components/commercial/accounting-shell';
import { StockReplenishment } from '@/components/commercial/stock-replenishment';

export default function Page() {
  return commercialWorkspaceEnabled ? <StockReplenishment /> : <AccountingInactive />;
}
