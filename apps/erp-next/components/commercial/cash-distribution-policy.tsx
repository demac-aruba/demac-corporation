'use client';

import { useEffect, useState } from 'react';
import { commercialRequest } from '@/lib/commercial-workspace';
import { salesTaxBpsOn } from '@/lib/catalog-allocation';
import { decimalCents, money, parseAmount } from './accounting-model';
import { errorText } from './accounting-shell';
import styles from './accounting.module.css';

const fields = [
  ['profitBps', 'Reserva de ganancia (%)'],
  ['marketingBps', 'Marketing (%)'],
  ['operationsBps', 'Objetivo de operaciones (%)'],
  ['equipmentCostCents', 'Reposición de equipos (Afl)'],
  ['materialsCostCents', 'Reposición de materiales (Afl)'],
  ['consumablesCostCents', 'Reposición de insumos (Afl)'],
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
      throw Error('Revisa el valor de ' + label + '.');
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
              placeholder={key === 'operationsBps' && !requireOperations ? 'Remanente' : undefined}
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
      <summary>Reglas para próximas facturas · {item.label}</summary>
      <form
        className={styles.distributionBody}
        onSubmit={(event) => {
          event.preventDefault();
          setError('');
          try {
            if (!operationsMode) throw Error('Selecciona cómo asignar el importe para operaciones.');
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
          Introduce los costos de reposición por unidad y los porcentajes de este producto o servicio.
          El impuesto global sobre ventas es del {(salesTaxBpsOn() / 100).toLocaleString('es-AW')} %.
        </p>
        <fieldset disabled={locked}>
          {service && <p>Al guardar esta regla, la reposición de insumos generales se calculará solo por despacho a la van.</p>}
          <label>
            Regla de operaciones
            <select
              required
              value={operationsMode}
              onChange={(event) => setOperationsMode(event.target.value)}
            >
              <option value="" disabled>
                Selecciona la regla
              </option>
              <option value="residual">Remanente después de los apartados</option>
              <option value="target">Objetivo porcentual sobre la venta</option>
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
            Motivo del cambio en el catálogo
            <textarea required value={reason} onChange={(e) => setReason(e.target.value)} />
          </label>
          <div>
            <button className={styles.primary} disabled={!reason.trim()}>
              Guardar regla para próximas facturas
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
          throw Error('La factura no se pudo verificar.');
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
        <h2>Reglas de distribución{result ? ' · ' + result.invoice.number : ''}</h2>
        <button type="button" onClick={close}>
          Cerrar reglas
        </button>
      </header>
      {!result && !error && <p role="status">Consultando la clasificación de la factura…</p>}
      {error && (
        <p role="alert" className={styles.error}>
          {error}
        </p>
      )}
      {result && (
        <>
          {result.pendingReason === 'no_cash_base' && (
            <p className={styles.notice}>
              La factura tiene importe cero y no genera efectivo para distribuir. Las reglas del catálogo
              pueden modificarse para próximas ventas.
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
                Confirma marketing, ganancia y operaciones sobre el precio de venta y los costos de reposición de la cantidad
                completa de cada línea. Si la regla histórica dejaba el remanente para operaciones, conserva
                vacío ese objetivo. Un 0 % indica un objetivo explícito de cero. La clasificación queda fija
                para todos los abonos.
              </p>
              <fieldset disabled={locked}>
                {items.map((item) => (
                  <fieldset className={styles.distributionInvoice} key={item.id}>
                    <legend>
                      {item.label} · Cantidad {item.quantity} · {money(item.totalCents)}
                    </legend>
                    {item.frozenLine && <small>Reglas conservadas al emitir la factura.</small>}
                    <p className={styles.hint}>
                      {item.frozenLine ? 'Impuesto conservado al emitir' : 'Impuesto global a la fecha de la factura'}
                      {' · '}
                      {((item.frozenLine?.taxBps ?? result.invoice.taxBps ?? salesTaxBpsOn(result.invoice.date)) / 100).toLocaleString('es-AW')} %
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
                  Justificación de los costos y porcentajes históricos
                  <textarea required value={reason} onChange={(e) => setReason(e.target.value)} />
                </label>
                <div>
                  <button className={styles.primary} disabled={!reason.trim()}>
                    Confirmar clasificación de esta factura
                  </button>
                </div>
              </fieldset>
            </form>
          )}
          {Boolean(result.snapshot) && <p>Esta factura ya conserva una clasificación confirmada.</p>}
          {[...uniqueItems.entries()].map(([id, item]) => (
            <CatalogPolicy key={id} item={item} locked={locked} save={save} />
          ))}
        </>
      )}
    </section>
  );
}
