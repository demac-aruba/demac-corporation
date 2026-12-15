import { commercialWorkspaceEnabled } from '@/lib/commercial-feature';
import { BrowserPaymentAllocation } from '../../../components/finance/browser-payment-allocation';

export default function PaymentsLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <>{commercialWorkspaceEnabled ? null : <BrowserPaymentAllocation />}{children}</>;
}
