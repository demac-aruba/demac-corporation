import type { Metadata } from 'next';
import { AuthGate } from '@/components/auth/auth-gate';
import { PracticeHost } from './practice-host';

const production = process.env.VERCEL_ENV === 'production';

export const metadata: Metadata = {
  title: production ? 'Acceso al ERP' : 'Pruebas comerciales',
  robots: { index: false, follow: false, nocache: true },
};

export default function PracticePage() {
  if (production) {
    return (
      <main className="auth-lock-screen" lang="es">
        <div className="auth-lock-card">
          <div className="auth-brand-mark" aria-hidden="true">D</div>
          <h1>DEMAC ERP</h1>
          <p>Esta página ya no está disponible. El ERP utiliza datos reales.</p>
          <a className="btn primary" href="/dashboard/">Abrir el ERP de DEMAC</a>
        </div>
      </main>
    );
  }
  return <AuthGate><PracticeHost /></AuthGate>;
}
