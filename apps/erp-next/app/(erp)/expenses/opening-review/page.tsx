import { commercialWorkspaceEnabled } from '@/lib/commercial-feature';
import { AccountingInactive } from '@/components/commercial/accounting-shell';
import { OpeningReview } from '@/components/commercial/opening-review';

export default function Page() {
  return commercialWorkspaceEnabled ? <OpeningReview /> : <AccountingInactive />;
}
