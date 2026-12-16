import type { Metadata } from 'next';
import { AuthGate } from '@/components/auth/auth-gate';
import { PracticeHost } from './practice-host';

export const metadata: Metadata = {
  title: 'Pruebas comerciales',
  robots: { index: false, follow: false, nocache: true },
};

export default function PracticePage() {
  return <AuthGate><PracticeHost /></AuthGate>;
}
