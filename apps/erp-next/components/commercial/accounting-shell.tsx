'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import Link from 'next/link';
import { useAuth } from '@/components/auth/auth-provider';
import { commercialRequest, CommercialRequestError } from '@/lib/commercial-workspace';
import { isAuthenticatedRouteAllowed } from '@/lib/role-routing';
import type { Account } from './accounting-model';
import styles from './accounting.module.css';

export type View = 'expenses' | 'accounts' | 'report' | 'distribution' | 'replenishment' | 'bank' | 'opening';
const titles = {
  opening: ['Saldos iniciales', 'Compara las cuentas por cobrar y las existencias con los archivos de apertura.'],
  bank: ['Conciliación bancaria', 'Compara el extracto y los movimientos del ERP. Revisa los saldos y las diferencias antes de cerrar.'],
  replenishment: ['Reposición de inventario', 'Concilia las salidas de stock, los cobros y las transferencias a los fondos de reposición.'],
  distribution: ['Distribución de cobros', 'Compara lo facturado con el efectivo recibido y revisa cuánto corresponde a cada destino.'],
  expenses: [
    'Gastos y compras',
    'Registra el comprobante y distribuye su importe entre las cuentas correspondientes.',
  ],
  accounts: ['Plan de cuentas', 'Organiza ingresos, gastos e inventario en cuentas y subcuentas.'],
  report: [
    'Reporte para contabilidad',
    'Consulta las ventas facturadas, los cobros y los desembolsos del período en florines.',
  ],
};

export function AccountingShell({ view, children }: { view: View; children: ReactNode }) {
  const { principal } = useAuth();
  const canReport = ['super_admin', 'finance', 'auditor'].includes(principal.role);
  return (
    <div className={styles.page}>
      <header className={styles.head}>
        <div>
          <h1>{titles[view][0]}</h1>
          <p>{titles[view][1]}</p>
        </div>
      </header>
      <nav className={styles.tabs} aria-label="Finanzas comerciales">
        <Link href="/expenses/" aria-current={view === 'expenses' ? 'page' : undefined}>
          Gastos
        </Link>
        <Link href="/expenses/accounts/" aria-current={view === 'accounts' ? 'page' : undefined}>
          Plan de cuentas
        </Link>
        {canReport && (
          <Link href="/expenses/accountant-report/" aria-current={view === 'report' ? 'page' : undefined}
            onClick={view === 'report' ? (event) => event.preventDefault() : undefined}>
            Reporte contable
          </Link>
        )}
        {isAuthenticatedRouteAllowed('/payments', principal.role) && (
          <Link href="/payments/">Cobros y anticipos</Link>
        )}
        {canReport && (
          <Link href="/expenses/cash-distribution/" aria-current={view === 'distribution' ? 'page' : undefined}>
            Distribución de cobros
          </Link>
        )}
        {canReport && (
          <Link href="/expenses/stock-replenishment/" aria-current={view === 'replenishment' ? 'page' : undefined}>
            Reposición
          </Link>
        )}
        {canReport && (
          <Link href="/expenses/bank-reconciliation/" aria-current={view === 'bank' ? 'page' : undefined}
            onClick={view === 'bank' ? (event) => event.preventDefault() : undefined}>
            Conciliación bancaria
          </Link>
        )}
        {canReport && (
          <Link href="/expenses/opening-review/" aria-current={view === 'opening' ? 'page' : undefined}>
            Saldos iniciales
          </Link>
        )}
        <Link href="/estimates/">Estimates</Link>
        <Link href="/invoices/">Invoices</Link>
      </nav>
      {children}
    </div>
  );
}

export function AccountingInactive() {
  return (
    <section className="panel">
      <div className="panel-head">
        <div>
          <h1>Finanzas comerciales</h1>
          <p>La activación del módulo está pendiente.</p>
        </div>
      </div>
    </section>
  );
}

export const errorText = (e: unknown) =>
  e instanceof Error ? e.message : 'No se pudo completar la operación.';

export function useAccountList(revision: number) {
  const [accounts, setAccounts] = useState<Account[] | null>(null);
  const [error, setError] = useState('');
  const [canManageStock, setCanManageStock] = useState(false);
  const [canRegisterSupplierBill, setCanRegisterSupplierBill] = useState(false);
  useEffect(() => {
    let active = true;
    setError('');
    setAccounts(null);
    setCanManageStock(false);
    setCanRegisterSupplierBill(false);
    commercialRequest<{ accounts: Account[]; permissions?: { canManageStock?: boolean; canRegisterSupplierBill?: boolean } }>('list_accounts')
      .then((response) => {
        if (active) {
          setAccounts(response.accounts);
          setCanManageStock(response.permissions?.canManageStock === true);
          setCanRegisterSupplierBill(response.permissions?.canRegisterSupplierBill === true);
        }
      })
      .catch((e) => {
        if (active) setError(errorText(e));
      });
    return () => {
      active = false;
    };
  }, [revision]);
  return { accounts, error, canManageStock, canRegisterSupplierBill };
}

type Pending = { action: string; data: object; requestId: string };
export function useAccountingMutation<T = unknown>(view: View | 'internal-stock-item', userId: string, onSaved: (result: T) => void) {
  const key = 'demac.commercial.' + view + '.pending.v1.' + userId;
  const [pending, setPending] = useState<Pending | null>(null);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const running = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    try {
      const stored = sessionStorage.getItem(key);
      const saved = stored ? (JSON.parse(stored) as Pending) : null;
      const allowed =
        view === 'internal-stock-item'
          ? ['create_internal_stock_item', 'set_initial_internal_cost']
          : view === 'replenishment'
          ? ['save_replenishment_opening', 'save_replenishment_transfer', 'void_replenishment_transfer']
          : view === 'expenses'
          ? ['save_expense', 'save_supplier_bill', 'void_expense', 'receive_expense_stock']
          : view === 'distribution'
            ? ['freeze_invoice_allocation', 'save_allocation_policy']
            : ['save_account', 'archive_account'];
      if (
        saved &&
        (!allowed.includes(saved.action) ||
          typeof saved.requestId !== 'string' ||
          typeof saved.data !== 'object' ||
          !saved.data)
      )
        throw new Error();
      setPending(saved);
      setReady(true);
    } catch {
      setError(
        'No se puede recuperar el estado de esta pestaña. Revisa el almacenamiento del navegador antes de registrar operaciones.',
      );
    }
    return () => {
      mounted.current = false;
    };
  }, [key, view]);
  const execute = useCallback(
    async (cmd: Pending, recovered = false) => {
      if (!ready || running.current) return;
      running.current = true;
      setBusy(true);
      setError('');
      setSuccess('');
      try {
        sessionStorage.setItem(key, JSON.stringify(cmd));
      } catch {
        setError(
          'El navegador no pudo guardar la referencia del envío. Habilita el almacenamiento para registrar la operación.',
        );
        running.current = false;
        setBusy(false);
        return;
      }
      try {
        const result = await commercialRequest<T>(cmd.action, cmd.data, cmd.requestId, userId);
        sessionStorage.removeItem(key);
        if (mounted.current) {
          setPending(null);
          setSuccess('Operación registrada.');
          onSaved(result);
        }
      } catch (e) {
        const accessUnknown =
          e instanceof CommercialRequestError &&
          ['disabled', 'module-disabled', 'unauthenticated', 'permission-denied', 'session-changed'].includes(
            e.code,
          );
        const uncertain =
          !(e instanceof CommercialRequestError) || e.uncertain || (recovered && accessUnknown);
        if (!uncertain) sessionStorage.removeItem(key);
        if (mounted.current) {
          setPending(uncertain ? cmd : null);
          setError(
            uncertain
              ? 'No llegó la confirmación. Comprueba este mismo envío para recuperar su resultado.'
              : errorText(e),
          );
        }
      } finally {
        running.current = false;
        if (mounted.current) setBusy(false);
      }
    },
    [key, onSaved, ready, userId],
  );
  const save = (action: string, data: object) => {
    if (!pending) void execute({ action, data, requestId: crypto.randomUUID() });
  };
  const status = (
    <>
      {error && (
        <p role="alert" className={styles.error}>
          {error}
        </p>
      )}
      {success && (
        <p role="status" className={styles.ok}>
          {success}
        </p>
      )}
      {pending && (
        <div className={styles.notice}>
          <p>Hay una operación pendiente de confirmación en esta pestaña.</p>
          <button type="button" disabled={busy} onClick={() => void execute(pending, true)}>
            Comprobar el envío
          </button>
        </div>
      )}
    </>
  );
  return { save, status, locked: !ready || busy || Boolean(pending) };
}
