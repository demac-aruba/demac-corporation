import { commercialWorkspaceEnabled } from '@/lib/commercial-feature';
import { LiveOverview } from '@/components/dashboard/live-overview';
import { KpiCommandCenter } from '@/components/kpi-command-center';

export default function KpisPage() {
  if (commercialWorkspaceEnabled || process.env.VERCEL_ENV === 'production') return <LiveOverview monthly />;
  return <KpiCommandCenter />;
}
