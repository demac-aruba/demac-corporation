import { commercialWorkspaceEnabled } from '@/lib/commercial-feature';
import { BrowserLiveCommandCenter } from '../../../components/dashboard/browser-live-command-center';

export default function DashboardLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  if (commercialWorkspaceEnabled || process.env.VERCEL_ENV === 'production') return children;
  return <><BrowserLiveCommandCenter />{children}</>;
}
