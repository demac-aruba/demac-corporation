'use client';

import { useEffect, useState } from 'react';
import { commercialRequest } from '@/lib/commercial-workspace';
import { salesTaxBpsOn } from '@/lib/catalog-allocation';
import { decimalCents, money, parseAmount } from './accounting-model';
import { errorText } from './accounting-shell';
import styles from './accounting.module.css';

const fields = [
  ['profitBps', 'Profit reserve (%)'],
  ['marketingBps', 'Marketing (%)'],
  ['operationsBps', 'Operations target (%)'],
  ['equipmentCostCents', 'Equipment replenishment (Afl)'],
  ['materialsCostCents', 'Materials replenishment (Afl)'],
  ['consumablesCostCents', 'Supplies replenishment (Afl)'],
] as const;
type Field = (typeof fields)[number][0];
type Values = Record<Field, string>;
type Amounts = Record<Exclude<Field, 'operationsBps'>, number> & { operationsBps?: number };
type Policy = Pick<Amounts, 'profitBps' | 'marketingBps' | 'operationsBps'> & {
  version: number;
  unitEquipmentCostCents: number;
  unitMaterialsCostCents: number;
  unitConsumablesCostCents: number;
};
type Item = {
  id: string;
  kind?: 'product' | 'service';
  label: string;
  quantity: number | string;
  totalCents: number;
  catalogItemId?: string;
  presetId?: string;
  frozenLine: (Amounts & { taxBps: number }) | null;
  policy: Policy | null;
  policyVersion: number;
};
type Invoice = { id: string; date: string; number: string; taxBps?: number; lines: Item[] };
type Read = { invoice: Invoice; snapshot: unknown | null; pendingReason?: string; generalSuppliesAtDispatch?: boolean };
function dispatchOnly(data: Read, item: Item) {
  return data.generalSuppliesAtDispatch && !item.frozenLine && (item.kind === 'service' || Boolean(item.presetId));
}
const unitField = {
  equipmentCostCents: 'unitEquipmentCostCents',
  materialsCostCents: 'unitMaterialsCostCents',
  consumablesCostCents: 'unitConsumablesCostCents',
} as const;
function initialFields(amounts?: Partial<Amounts> | null): Values {
  return Object.fromEntries(
    fields.map(([key]) => {
      const n = amounts?.[key];
      return [key, typeof n === 'number' ? decimalCents(n) : ''];
    }),
  ) as Values;
}
function submittedFields(draft: Values, requireOperations = false): Amounts {
  const out = {} as Amounts;
  for (const [key, label] of fields) {
    const value = draft[key].trim();
    if (key === 'operationsBps' && !value && !requireOperations) continue;
    const scaled = /^0+(?:[.,]0{1,2})?$/.test(value) ? 0 : parseAmount(value);
    if (scaled === null || (key.endsWith('Bps') && scaled > 10000))
      throw Error('Check the value for ' + label + '.');
    out[key] = scaled;
  }
  return out;
}
function AllocationFields({
  values,
  change,
  readOnly,
  requireOperations = false,
  showOperations = true,
  showSupplies = true,
}: {
  values: Values;
  change: (key: Field, val: string) => void;
  readOnly?: boolean;
  requireOperations?: boolean;
  showOperations?: boolean;
  showSupplies?: boolean;
}) {
  return (
    <div className={styles.fields}>
      {fields
        .filter(([key]) => showSupplies || key !== 'consumablesCostCents')
        .filter(([key]) => showOperations || key !== 'operationsBps')
        .map(([key, label]) => (
          <label key={key}>
            {label}
            <input
              type="text"
              inputMode="decimal"
              pattern="[0-9]+([.,][0-9]{1,2})?"
              required={key !== 'operationsBps' || requireOperations}
              placeholder={key === 'operationsBps' && !requireOperations ? 'Remainder' : undefined}
              readOnly={readOnly}
              value={values[key]}
              onChange={(e) => change(key, e.target.value)}
            />
          </label>
        ))}
    </div>
  );
}

type Save = (action: string, data: object) => void;
function CatalogPolicy({ item, locked, save }: { item: Item; locked: boolean; save: Save }) {
  const policy = item.policy;
  const service = item.kind === 'service' || Boolean(item.presetId);
  const [operationsMode, setOperationsMode] = useState(
    !policy ? '' : policy.operationsBps == null ? 'residual' : 'target',
  );
  const requireOperations = operationsMode === 'target';
  const [draft, setDraft] = useState<Values>(() =>
    initialFields(
      policy && {
        ...policy,
        equipmentCostCents: policy.unitEquipmentCostCents,
        materialsCostCents: policy.unitMaterialsCostCents,
        consumablesCostCents: policy.unitConsumablesCostCents,
      },
    ),
  );
  const [reason, setReason] = useState(''),
    [error, setError] = useState('');
  if (!item.catalogItemId && !item.presetId) return null;
  return (
    <details className={styles.distributionInvoice}>
      <summary>Rules for future invoices · {item.label}</summary>
      <form
        className={styles.distributionBody}
        onSubmit={(event) => {
          event.preventDefault();
          setError('');
          try {
            if (!operationsMode) throw Error('Choose how to allocate money to operations.');
            const a = submittedFields(
              { ...draft, ...(requireOperations ? {} : { operationsBps: '' }), ...(service ? { consumablesCostCents: '0' } : {}) },
              requireOperations,
            );
            save('save_allocation_policy', {
              ...(item.catalogItemId ? { catalogItemId: item.catalogItemId } : { presetId: item.presetId }),
              expectedVersion: item.policyVersion,
              reason: reason.trim(),
              profitBps: a.profitBps,
              marketingBps: a.marketingBps,
              operationsBps: requireOperations ? a.operationsBps : null,
              unitEquipmentCostCents: a.equipmentCostCents,
              unitMaterialsCostCents: a.materialsCostCents,
              unitConsumablesCostCents: a.consumablesCostCents,
            });
          } catch (e) {
            setError(errorText(e));
          }
        }}
      >
        <p className={styles.hint}>
          Enter the unit replenishment costs and allocation percentages for this product or service. The overall sales tax rate is {(salesTaxBpsOn() / 100).toLocaleString('en-US')}%.
        </p>
        <fieldset disabled={locked}>
          {service && <p>Once you save this rule, general supplies will count toward replenishment only when dispatched to a van.</p>}
          <label>
            Operations rule
            <select
              required
              value={operationsMode}
              onChange={(event) => setOperationsMode(event.target.value)}
            >
              <option value="" disabled>
                Select a rule
              </option>
              <option value="residual">Remainder after reserves</option>
              <option value="target">Target percentage of sales</option>
            </select>
          </label>
          <AllocationFields
            values={draft}
            showSupplies={!service}
            requireOperations={requireOperations}
            showOperations={requireOperations}
            change={(key, value) => setDraft((v) => ({ ...v, [key]: value }))}
          />
          <label>
            Reason for catalog change
            <textarea required value={reason} onChange={(e) => setReason(e.target.value)} />
          </label>
          <div>
            <button className={styles.primary} disabled={!reason.trim()}>
              Save Rule for Future Invoices
            </button>
          </div>
        </fieldset>
        {error && (
          <p className={styles.error} role="alert">
            {error}
          </p>
        )}
      </form>
    </details>
  );
}

export function DistributionPolicyEditor({
  invoiceId,
  userId,
  locked,
  save,
  close,
}: {
  invoiceId: string;
  userId: string;
  locked: boolean;
  save: Save;
  close: () => void;
}) {
  const [result, setResult] = useState<Read | null>(null),
    [error, setError] = useState('');
  const [drafts, setDrafts] = useState<Record<string, Values>>({}),
    [reason, setReason] = useState('');
  useEffect(() => {
    let current = true;
    commercialRequest<Read>('get_invoice_allocation', { invoiceId }, undefined, userId)
      .then((data) => {
        if (!current) return;
        if (data.invoice?.id !== invoiceId || !data.invoice.lines?.length)
          throw Error('Could not verify the invoice.');
        setDrafts(
          Object.fromEntries(data.invoice.lines.map((line) => [
            line.id, initialFields(dispatchOnly(data, line) ? { consumablesCostCents: 0 } : line.frozenLine),
          ])),
        );
        setResult(data);
      })
      .catch((e) => {
        if (current) setError(errorText(e));
      });
    return () => {
      current = false;
    };
  }, [invoiceId, userId]);
  const items = result?.invoice.lines || [];
  const uniqueItems = new Map<string, Item>();
  for (const item of items) {
    const id = item.catalogItemId
      ? 'item/' + item.catalogItemId
      : item.presetId
        ? 'preset/' + item.presetId
        : '';
    if (id) uniqueItems.set(id, item);
  }
  return (
    <section className={styles.panel}>
      <header className={styles.head}>
        <h2>Allocation Rules{result ? ' · ' + result.invoice.number : ''}</h2>
        <button type="button" onClick={close}>
          Close Rules
        </button>
      </header>
      {!result && !error && <p role="status">Loading invoice classification…</p>}
      {error && (
        <p role="alert" className={styles.error}>
          {error}
        </p>
      )}
      {result && (
        <>
          {result.pendingReason === 'no_cash_base' && (
            <p className={styles.notice}>
              This zero-value invoice has no cash to allocate. You can update the catalog rules for future sales.
            </p>
          )}
          {!result.snapshot && result.pendingReason !== 'no_cash_base' && (
            <form
              className={styles.distributionBody}
              onSubmit={(event) => {
                event.preventDefault();
                setError('');
                try {
                  const lines = items.map((item) => ({
                    lineId: item.id,
                    ...submittedFields(drafts[item.id]),
                  }));
                  save('freeze_invoice_allocation', { invoiceId, lines, reason: reason.trim() });
                } catch (e) {
                  setError(errorText(e));
                }
              }}
            >
              <p className={styles.hint}>
                Confirm the marketing, profit and operations percentages of the sale price and the replenishment cost for the full quantity on each line. Leave the operations target blank if the original rule assigned the remainder to operations. Enter 0% for a zero target. These rules apply to all payments on this invoice.
              </p>
              <fieldset disabled={locked}>
                {items.map((item) => (
                  <fieldset className={styles.distributionInvoice} key={item.id}>
                    <legend>
                      {item.label} · Quantity {item.quantity} · {money(item.totalCents)}
                    </legend>
                    {item.frozenLine && <small>Rules saved when the invoice was issued.</small>}
                    <p className={styles.hint}>
                      {item.frozenLine ? 'Tax rate at issue' : 'Overall tax rate on the invoice date'}
                      {' · '}
                      {((item.frozenLine?.taxBps ?? result.invoice.taxBps ?? salesTaxBpsOn(result.invoice.date)) / 100).toLocaleString('en-US')}%
                    </p>
                    <AllocationFields
                      values={drafts[item.id]}
                      showSupplies={!dispatchOnly(result, item)}
                      readOnly={Boolean(item.frozenLine)}
                      change={(key, value) =>
                        setDrafts((prev) => ({ ...prev, [item.id]: { ...prev[item.id], [key]: value } }))
                      }
                    />
                  </fieldset>
                ))}
                <label>
                  Reason for historical costs and percentages
                  <textarea required value={reason} onChange={(e) => setReason(e.target.value)} />
                </label>
                <div>
                  <button className={styles.primary} disabled={!reason.trim()}>
                    Confirm Invoice Classification
                  </button>
                </div>
              </fieldset>
            </form>
          )}
          {Boolean(result.snapshot) && <p>This invoice already has a confirmed classification.</p>}
          {[...uniqueItems.entries()].map(([id, item]) => (
            <CatalogPolicy key={id} item={item} locked={locked} save={save} />
          ))}
        </>
      )}
    </section>
  );
}
