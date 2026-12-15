'use client';

import { Suspense, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useAuth } from '@/components/auth/auth-provider';
import { arubaDateKey } from '@/lib/aruba-date';
import { commercialRequest } from '@/lib/commercial-workspace';
import { Account, Expense, accountTypes, decimalCents, money, parseAmount } from './accounting-model';
import { SupplierBillEditor } from './supplier-bill-editor';
import { receivedUnits, pendingUnits } from './supplier-bill-model';
import { StockReceiptForm, SupplierStockReceiptForm } from './accounting-stock-receipt';
import { AccountingShell, errorText, useAccountList, useAccountingMutation } from './accounting-shell';
import styles from './accounting.module.css';

type DraftLine = {
  key: string;
  lineId?: string;
  accountId: string;
  description: string;
  amount: string;
  previous?: Expense['lines'][number]['account'];
};
type Draft = {
  id?: string;
  expectedVersion: number;
  date: string;
  supplier: string;
  reference: string;
  reason: string;
  lines: DraftLine[];
};
const emptyLine = (): DraftLine => ({ key: crypto.randomUUID(), accountId: '', description: '', amount: '' });

function ExpenseEditor({
  accounts,
  source,
  locked,
  save,
  cancel,
}: {
  accounts: Account[];
  source: Expense | null;
  locked: boolean;
  save: (data: object) => void;
  cancel: () => void;
}) {
  const [draft, setDraft] = useState<Draft>(() =>
    source
      ? {
          id: source.id,
          expectedVersion: source.version,
          date: source.date,
          supplier: source.supplier,
          reference: source.reference,
          reason: '',
          lines: source.lines.map((line) => ({
            key: line.lineId,
            lineId: line.lineId,
            accountId: line.accountId,
            description: line.description,
            amount: decimalCents(line.amountCents),
            previous: line.account,
          })),
        }
      : {
          expectedVersion: 0,
          date: arubaDateKey(),
          supplier: '',
          reference: '',
          reason: '',
          lines: [emptyLine()],
        },
  );
  const branchIds = new Set(accounts.filter((a) => a.active).map((a) => a.parentId));
  const eligible = accounts
    .filter((a) => a.active && a.type !== 'income' && !branchIds.has(a.id))
    .sort((a, b) => a.code.localeCompare(b.code));
  const [error, setError] = useState('');
  const patch = (change: Partial<Draft>) => setDraft((d) => ({ ...d, ...change }));
  const lineChange = (key: string, change: Partial<DraftLine>) =>
    setDraft((d) => ({
      ...d,
      lines: d.lines.map((line) => (line.key === key ? { ...line, ...change } : line)),
    }));
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setError('');
    const lines = draft.lines.map((line) => ({ ...line, amountCents: parseAmount(line.amount) }));
    if (lines.some((line) => !line.amountCents || !line.accountId)) {
      setError('Selecciona una cuenta y escribe un importe positivo con hasta dos decimales por línea.');
      return;
    }
    const total = lines.reduce((sum, line) => sum + Number(line.amountCents), 0);
    if (!Number.isSafeInteger(total)) {
      setError('El importe total supera el límite.');
      return;
    }
    save({
      ...draft,
      currency: 'AWG',
      lines: lines.map((line) => ({
        ...(line.lineId ? { lineId: line.lineId } : {}),
        accountId: line.accountId,
        description: line.description.trim(),
        amountCents: line.amountCents,
      })),
    });
  };
  const totals = draft.lines.reduce(
    (out, line) => {
      const cents = parseAmount(line.amount);
      if (cents === null) return { ...out, complete: false };
      const type = accounts.find((a) => a.id === line.accountId)?.type ?? line.previous?.type;
      if (type === 'inventory_asset') out.inventory += cents;
      if (type === 'expense') out.expense += cents;
      if (!type) out.complete = false;
      return out;
    },
    { expense: 0, inventory: 0, complete: true },
  );
  return (
    <form className={styles.panel} onSubmit={submit}>
      <h2>{source ? 'Corregir comprobante' : 'Nuevo comprobante'}</h2>
      <fieldset disabled={locked}>
        <div className={styles.fields}>
          <label>
            Fecha Aruba
            <input
              type="date"
              required
              value={draft.date}
              onChange={(e) => patch({ date: e.target.value })}
            />
          </label>
          <label>
            Proveedor
            <input
              maxLength={160}
              required
              value={draft.supplier}
              onChange={(e) => patch({ supplier: e.target.value })}
            />
          </label>
          <label>
            Factura o referencia del comprobante
            <input
              maxLength={160}
              required
              value={draft.reference}
              onChange={(e) => patch({ reference: e.target.value })}
            />
          </label>
        </div>
        {draft.lines.map((line, index) => (
          <div className={styles.line} key={line.key}>
            <label>
              Cuenta · línea {index + 1}
              <select
                required
                value={line.accountId}
                onChange={(e) => lineChange(line.key, { accountId: e.target.value })}
              >
                <option value="">Seleccionar cuenta</option>
                {line.previous && !eligible.some((a) => a.id === line.previous?.id) && (
                  <option value={line.previous.id}>
                    {line.previous.code} · {line.previous.name} (histórica)
                  </option>
                )}
                {(['expense', 'inventory_asset'] as const).map((type) => (
                  <optgroup key={type} label={accountTypes[type]}>
                    {eligible
                      .filter((a) => a.type === type)
                      .map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.code} · {a.name}
                        </option>
                      ))}
                  </optgroup>
                ))}
              </select>
            </label>
            <label>
              Descripción
              <input
                maxLength={300}
                required
                value={line.description}
                onChange={(e) => lineChange(line.key, { description: e.target.value })}
              />
            </label>
            <label>
              Importe (Afl)
              <input
                inputMode="decimal"
                required
                value={line.amount}
                onChange={(e) => lineChange(line.key, { amount: e.target.value })}
              />
            </label>
            <button
              type="button"
              disabled={draft.lines.length === 1}
              onClick={() => patch({ lines: draft.lines.filter((l) => l.key !== line.key) })}
              aria-label={'Eliminar línea ' + (index + 1)}
            >
              Quitar
            </button>
          </div>
        ))}
        <div>
          <button
            type="button"
            disabled={draft.lines.length >= 100}
            onClick={() => patch({ lines: [...draft.lines, emptyLine()] })}
          >
            Añadir línea
          </button>
        </div>
        {source && (
          <label>
            Motivo de la corrección
            <input
              required
              maxLength={500}
              value={draft.reason}
              onChange={(e) => patch({ reason: e.target.value })}
            />
          </label>
        )}
        {totals.complete && (
          <dl className={styles.totals}>
            <div>
              <dt>Gasto</dt>
              <dd>{money(totals.expense)}</dd>
            </div>
            <div>
              <dt>Compra de inventario</dt>
              <dd>{money(totals.inventory)}</dd>
            </div>
            <div>
              <dt>Total del comprobante</dt>
              <dd>{money(totals.expense + totals.inventory)}</dd>
            </div>
          </dl>
        )}
        {totals.inventory > 0 && (
          <p className={styles.hint}>
            Registra una línea por artículo que recibirás. Después podrás confirmar sus unidades y ubicación
            desde el comprobante.
          </p>
        )}
        {error && (
          <p role="alert" className={styles.error}>
            {error}
          </p>
        )}
        <div className={styles.actions}>
          <button type="button" onClick={cancel}>
            Cancelar
          </button>
          <button className={styles.primary}>
            {source ? 'Guardar corrección' : 'Registrar comprobante'}
          </button>
        </div>
      </fieldset>
    </form>
  );
}

type ExpensePage = { expenses: Expense[]; nextCursor: string | null };
function Expenses({
  userId,
  canCreate,
  canCorrect,
  canStock,
}: {
  userId: string;
  canCreate: boolean;
  canCorrect: boolean;
  canStock: boolean;
}) {
  const [revision, setRevision] = useState(0);
  const { accounts, error: accountError, canManageStock, canRegisterSupplierBill } = useAccountList(revision);
  const supplierView = useSearchParams().get('view') === 'supplier-bills';
  const [supplierEditor, setSupplierEditor] = useState(false);
  const [rows, setRows] = useState<Expense[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState<Expense | 'new' | null>(null);
  const [voiding, setVoiding] = useState<Expense | null>(null);
  const [reason, setReason] = useState('');
  const [receiving, setReceiving] = useState<{ expense: Expense; line: Expense['lines'][number] } | null>(
    null,
  );
  const [expanded, setExpanded] = useState<string | null>(null);
  const [lastRegistered, setLastRegistered] = useState<Expense | null>(null);
  const generation = useRef(0);
  const reading = useRef(false);
  const mutation = useAccountingMutation<{ expense?: Expense }>('expenses', userId, (result) => {
    setSupplierEditor(false);
    if (result?.expense?.type === 'supplier_bill') {
      setLastRegistered(result.expense);
      setExpanded(result.expense.id);
    }
    setEditing(null);
    setVoiding(null);
    setReceiving(null);
    setRevision((r) => r + 1);
  });
  useEffect(() => {
    const id = ++generation.current;
    setRows([]);
    setCursor(null);
    setLoading(true);
    setError('');
    reading.current = false;
    commercialRequest<ExpensePage>('list_expenses', { limit: 40, ...(supplierView ? { supplierBillsOnly: true } : {}) })
      .then((page) => {
        if (generation.current === id) {
          setRows(page.expenses);
          setCursor(page.nextCursor);
        }
      })
      .catch((e) => {
        if (generation.current === id) setError(errorText(e));
      })
      .finally(() => {
        if (generation.current === id) setLoading(false);
      });
    return () => {
      generation.current++;
    };
  }, [revision, supplierView]);
  async function more() {
    if (!cursor || reading.current) return;
    const id = generation.current;
    reading.current = true;
    setLoading(true);
    setError('');
    try {
      const page = await commercialRequest<ExpensePage>('list_expenses', { limit: 40, cursor, ...(supplierView ? { supplierBillsOnly: true } : {}) });
      if (id === generation.current) {
        setRows((list) => [...new Map([...list, ...page.expenses].map((row) => [row.id, row])).values()]);
        setCursor(page.nextCursor);
      }
    } catch (e) {
      if (id === generation.current) setError(errorText(e));
    } finally {
      if (id === generation.current) {
        reading.current = false;
        setLoading(false);
      }
    }
  }
  // A just-registered bill may fall beyond the current page, which is ordered by ID.
  const visibleRows = lastRegistered && !rows.some(row => row.id === lastRegistered.id)
    ? [lastRegistered, ...rows] : rows;
  const formOpen = !!editing || !!voiding || !!receiving || supplierEditor;
  const ReceiptForm = receiving?.line.purchase ? SupplierStockReceiptForm : StockReceiptForm;
  function selectView(supplier: boolean) {
    const url = new URL(window.location.href);
    if (supplier) url.searchParams.set('view', 'supplier-bills');
    else url.searchParams.delete('view');
    window.history.replaceState(null, '', url);
    setExpanded(null);
    setLastRegistered(null);
  }
  return (
    <AccountingShell view="expenses">
      {mutation.status}
      <nav aria-label="Tipo de comprobante" className={styles.actions}>
        <button className={supplierView === false ? styles.primary : ''} disabled={formOpen || mutation.locked}
          aria-pressed={supplierView === false} onClick={() => selectView(false)}>Todos los comprobantes</button>
        <button className={supplierView ? styles.primary : ''} disabled={formOpen || mutation.locked}
          aria-pressed={supplierView === true} onClick={() => selectView(true)}>Facturas de proveedor</button>
      </nav>
      {(error || accountError) && (
        <div className={styles.error} role="alert">
          {error || accountError} <button onClick={() => setRevision((r) => r + 1)}>Actualizar</button>
        </div>
      )}
      {supplierEditor && accounts && canRegisterSupplierBill && (
        <SupplierBillEditor accounts={accounts} userId={userId} locked={mutation.locked}
          cancel={() => setSupplierEditor(false)} save={data => mutation.save('save_supplier_bill', data)} />
      )}
      {editing && accounts && (
        <ExpenseEditor
          key={editing === 'new' ? 'new' : editing.id}
          source={editing === 'new' ? null : editing}
          accounts={accounts}
          locked={mutation.locked}
          cancel={() => setEditing(null)}
          save={(data) => mutation.save('save_expense', data)}
        />
      )}
      {receiving && (
        <ReceiptForm key={receiving.line.lineId}
          expense={receiving.expense}
          line={receiving.line}
          cancel={() => setReceiving(null)}
          disabled={mutation.locked}
          submit={(data) => mutation.save('receive_expense_stock', data)}
        />
      )}
      {voiding && (
        <form
          className={styles.panel}
          onSubmit={(e) => {
            e.preventDefault();
            mutation.save('void_expense', {
              id: voiding.id,
              expectedVersion: voiding.version,
              reason: reason.trim(),
            });
          }}
        >
          <h2>Anular {voiding.reference}</h2>
          <p>
            {voiding.supplier} · {money(voiding.totalCents)}
          </p>
          {voiding.type === 'supplier_bill' && <p>Al anular se cancela la recepción pendiente. Puedes revisar los precios y reglas aprobados en el catálogo.</p>}
          <fieldset disabled={mutation.locked}>
            <label>
              Motivo de anulación
              <input required maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
            </label>
            <div className={styles.actions}>
              <button type="button" onClick={() => setVoiding(null)}>
                Cancelar
              </button>
              <button className={styles.danger}>Confirmar anulación</button>
            </div>
          </fieldset>
        </form>
      )}
      <section className={styles.panel}>
        <header className={styles.head}>
          <h2>{supplierView ? 'Facturas de proveedor' : 'Comprobantes registrados'}</h2>
          <div className={styles.actions}>
            {canStock && <Link href="/inventory/">Inventario físico</Link>}
            {supplierView && canRegisterSupplierBill && (
              <button className={styles.primary} disabled={!accounts || formOpen || mutation.locked}
                onClick={() => setSupplierEditor(true)}>Nueva factura de proveedor</button>
            )}
            {canCreate && supplierView === false && (
              <button
                className={styles.primary}
                disabled={!accounts || formOpen || mutation.locked}
                onClick={() => setEditing('new')}
              >
                Registrar gasto o compra
              </button>
            )}
          </div>
        </header>
        {visibleRows.length > 0 && (
          <div className={styles.scroll}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>Fecha</th>
                  <th>Proveedor y comprobante</th>
                  <th>Estado</th>
                  <th className={styles.number}>Total</th>
                  <th>Detalle</th>
                </tr>
              </thead>
              <tbody>
                {visibleRows.map((row) => (
                  <tr key={row.id}>
                    <td>{row.date}</td>
                    <td>
                      {row.supplier}
                      <small>{row.reference}</small>
                    </td>
                    <td>{row.status === 'void' ? 'Anulado' : row.receiptStatus ? {
                      pending: 'Pendiente de recibir', partial: 'Recepción parcial', received: 'Recibido',
                    }[row.receiptStatus] : 'Registrado'}</td>
                    <td className={styles.number}>{money(row.totalCents)}</td>
                    <td>
                      <button
                        aria-expanded={expanded === row.id}
                        onClick={() => setExpanded(expanded === row.id ? null : row.id)}
                      >
                        {expanded === row.id ? 'Cerrar' : 'Ver líneas'}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {!loading && !error && !visibleRows.length && <p>{supplierView ? 'Aún no hay facturas de proveedor registradas.' : 'Aún no hay gastos ni compras registrados.'}</p>}
        {loading && <p role="status">Cargando comprobantes…</p>}
        {cursor && (
          <div>
            <button disabled={loading} onClick={() => void more()}>
              Ver más comprobantes
            </button>
          </div>
        )}
      </section>
      {visibleRows
        .filter((row) => row.id === expanded)
        .map((row) => (
          <article className={styles.panel} key={row.id}>
            <header className={styles.head}>
              <h2>
                {row.supplier} · {row.reference}
              </h2>
              <span>
                {row.date} · Versión {row.version}
              </span>
            </header>
            <div className={styles.scroll}>
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th>Cuenta registrada</th>
                    <th>Concepto</th>
                    <th className={styles.number}>Importe</th>
                    <th>Recepción</th>
                  </tr>
                </thead>
                <tbody>
                  {row.lines.map((line) => (
                    <tr key={line.lineId}>
                      <td>
                        {line.account.code} · {line.account.name}
                      </td>
                      <td>{line.description}{line.purchase && <small>
                        {line.purchase.rollLength
                          ? line.purchase.rollCount + ' × ' + line.purchase.rollLength + ' m = ' + line.purchase.quantity + ' m'
                          : line.purchase.packSize
                            ? line.purchase.packCount + ' × ' + line.purchase.packSize + ' piezas = ' + line.purchase.quantity + ' piezas'
                            : line.purchase.quantity + ' ' + line.purchase.unit}
                        {line.purchase.packLandedCostCents != null && ' · ' + money(line.purchase.packLandedCostCents) + ' por empaque'}
                        {line.purchase.presentationOf && ' · Otra presentación de la línea ' + line.purchase.presentationOf}
                        {' · '}{money(line.purchase.unitLandedCostCents)} puesto en Aruba por {line.purchase.rollLength ? 'metro' : 'unidad'}
                      </small>}</td>
                      <td className={styles.number}>{money(line.amountCents)}</td>
                      <td>
                        {line.account.type === 'inventory_asset' &&
                          row.status === 'active' &&
                          (() => {
                            if (line.purchase) {
                              const pending = pendingUnits(row, line);
                              return <>
                                <span>{receivedUnits(row, line.lineId)} {line.purchase.unit} recibidos · {pending} {line.purchase.unit} pendientes</span>
                                {pending > 0 && canManageStock && <button disabled={formOpen || mutation.locked}
                                  onClick={() => setReceiving({ expense: row, line })}>Recibir en depósito</button>}
                              </>;
                            }
                            const receipt = row.stockReceipts?.find((item) => item.lineId === line.lineId);
                            if (receipt)
                              return (
                                <span>
                                  {receipt.quantity} · {receipt.locationId}
                                </span>
                              );
                            return canManageStock ? (
                              <button
                                disabled={formOpen || mutation.locked}
                                onClick={() => setReceiving({ expense: row, line })}
                              >
                                Recibir en stock
                              </button>
                            ) : (
                              'Por recibir'
                            );
                          })()}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {row.type === 'supplier_bill' ? (
              <dl className={styles.totals}>
                <div><dt>Factura del proveedor</dt><dd>{row.supplierCurrency === 'USD' ? 'USD' : 'Afl'} {decimalCents(row.supplierTotalMinor ?? row.totalCents)}</dd></div>
                <div><dt>Equivalente en florines</dt><dd>{money(row.totalCents)}</dd></div>
                <div><dt>Mercancía puesta en Aruba</dt><dd>{money(row.landedTotalCents ?? row.totalCents)}</dd></div>
              </dl>
            ) : <dl className={styles.totals}>
              <div>
                <dt>Gasto</dt>
                <dd>{money(row.expenseCents)}</dd>
              </div>
              <div>
                <dt>Compra de inventario</dt>
                <dd>{money(row.inventoryCents)}</dd>
              </div>
            </dl>}
            {canCorrect && row.status === 'active' && !row.stockReceipts?.length && (
              <div className={styles.actions}>
                <button
                  disabled={formOpen || mutation.locked}
                  onClick={() => {
                    setVoiding(row);
                    setReason('');
                  }}
                >
                  Anular
                </button>
                {row.type !== 'supplier_bill' && <button disabled={formOpen || mutation.locked} onClick={() => setEditing(row)}>
                  Corregir comprobante
                </button>}
              </div>
            )}
          </article>
        ))}
    </AccountingShell>
  );
}

export function CommercialExpenses() {
  const { principal } = useAuth();
  return (
    <Suspense fallback={<p role="status">Cargando comprobantes…</p>}>
    <Expenses
      key={principal.userId}
      userId={principal.userId}
      canCreate={principal.role !== 'auditor'}
      canCorrect={['super_admin', 'finance'].includes(principal.role)}
      canStock={['operations', 'super_admin'].includes(principal.role)}
    />
    </Suspense>
  );
}
