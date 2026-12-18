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
  opening: ['Opening Balances', 'Compare accounts receivable and inventory with the opening balance files.'],
  bank: ['Bank Reconciliation', 'Match your bank statement to ERP transactions. Review balances and discrepancies before closing.'],
  replenishment: ['Stock Replenishment', 'Reconcile stock issues, payments and transfers to replenishment funds.'],
  distribution: ['Cash Allocation', 'Compare invoiced amounts with payments received and review how each payment is allocated.'],
  expenses: [
    'Expenses',
    'Record expenses and purchases, then allocate each amount to the appropriate accounts.',
  ],
  accounts: ['Chart of Accounts', 'Organize income, expenses and inventory into accounts and subaccounts.'],
  report: [
    'Accounting Report',
    'Review invoiced sales, payments and disbursements for the period in Aruban florins.',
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
      <nav className={styles.tabs} aria-label="Finance">
        <Link href="/expenses/" aria-current={view === 'expenses' ? 'page' : undefined}>
          Expenses
        </Link>
        <Link href="/expenses/accounts/" aria-current={view === 'accounts' ? 'page' : undefined}>
          Chart of Accounts
        </Link>
        {canReport && (
          <Link href="/expenses/accountant-report/" aria-current={view === 'report' ? 'page' : undefined}
            onClick={view === 'report' ? (event) => event.preventDefault() : undefined}>
            Accounting Report
          </Link>
        )}
        {isAuthenticatedRouteAllowed('/payments', principal.role) && (
          <Link href="/payments/">Payments</Link>
        )}
        {canReport && (
          <Link href="/expenses/cash-distribution/" aria-current={view === 'distribution' ? 'page' : undefined}>
            Cash Allocation
          </Link>
        )}
        {canReport && (
          <Link href="/expenses/stock-replenishment/" aria-current={view === 'replenishment' ? 'page' : undefined}>
            Stock Replenishment
          </Link>
        )}
        {canReport && (
          <Link href="/expenses/bank-reconciliation/" aria-current={view === 'bank' ? 'page' : undefined}
            onClick={view === 'bank' ? (event) => event.preventDefault() : undefined}>
            Bank Reconciliation
          </Link>
        )}
        {canReport && (
          <Link href="/expenses/opening-review/" aria-current={view === 'opening' ? 'page' : undefined}>
            Opening Balances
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
          <h1>Finance</h1>
          <p>This module is awaiting activation.</p>
        </div>
      </div>
    </section>
  );
}

export const errorText = (e: unknown) =>
  e instanceof Error ? e.message : 'Could not complete the operation.';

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
        'Could not recover this tab’s previous state. Check browser storage before recording transactions.',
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
          'Could not save the request reference. Enable browser storage to record the transaction.',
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
          setSuccess('Transaction recorded.');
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
              ? 'No confirmation received. Check this request to retrieve its result.'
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
          <p>A transaction in this tab is awaiting confirmation.</p>
          <button type="button" disabled={busy} onClick={() => void execute(pending, true)}>
            Check Request Status
          </button>
        </div>
      )}
    </>
  );
  return { save, status, locked: !ready || busy || Boolean(pending) };
}
