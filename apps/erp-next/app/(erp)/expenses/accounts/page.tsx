import { commercialWorkspaceEnabled } from '@/lib/commercial-feature';
import { AccountingInactive } from '@/components/commercial/accounting-shell';
import { CommercialAccounts } from '@/components/commercial/accounting-accounts';

export default function Page() {
  return commercialWorkspaceEnabled ? <CommercialAccounts /> : <AccountingInactive />;
}
