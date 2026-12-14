'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { commercialRequest } from '@/lib/commercial-workspace';
import { getFirestoreDocument, listFirestoreCollection } from '@/lib/firebase/firestore-rest';
import type { LiveCrmClient, LiveCrmProperty } from '@/lib/live-crm';
import type { CatalogItem } from '@/lib/service-catalog';
import { isMeterUnit, isPieceUnit } from '../../../../functions/inventoryUnits.js';
import {
  arubaDate,
  discountTotal,
  documentLabel,
  incomeChoices,
  money,
  parseAfl,
  saleQuantity,
  saleRate,
  type AppointmentSource,
  type DocumentType,
  type CommercialDocument,
  type IncomeAccount,
  type QuotedSale,
} from './documents-types';
import styles from './documents.module.css';

export type SubmitCommand = (action: string, data: Record<string, unknown>) => Promise<void>;
type Row = {
  key: string;
  catalogItemId: string;
  quantity: string;
  discount: string;
  accountId: string;
  btu: string;
  description: string;
};
function blankRow(): Row {
  return {
    key: crypto.randomUUID(),
    catalogItemId: '',
    quantity: '1',
    discount: '',
    accountId: '',
    btu: '',
    description: '',
  };
}
type Directories = {
  customers: LiveCrmClient[];
  properties: LiveCrmProperty[];
  catalog: CatalogItem[];
  accounts: IncomeAccount[];
};
const byName = (a: { name?: string }, b: { name?: string }) => (a.name || '').localeCompare(b.name || '');
const customerName = (c: LiveCrmClient) => c.name || c.legalName || c.company || c.id;

export function DocumentEditor({
  type,
  initial,
  canClassify,
  canDiscount,
  appointmentId,
  locked,
  onSubmit,
  onCancel,
}: {
  type: DocumentType;
  canClassify: boolean;
  canDiscount: boolean;
  initial: CommercialDocument | null;
  appointmentId: string;
  locked: boolean;
  onSubmit: SubmitCommand;
  onCancel: () => void;
}) {
  const [defaults, setDefaults] = useState<Record<string, { accountId: string; version: number }>>({});
  const [defaultRefresh, setDefaultRefresh] = useState(0);
  const [dirs, setDirs] = useState<Directories | null>(null),
    [source, setSource] = useState<AppointmentSource | null>(null);
  const [loading, setLoading] = useState(false),
    [error, setError] = useState(''),
    [refresh, setRefresh] = useState(0);
  const [customerId, setCustomer] = useState(initial?.customerId || ''),
    [propertyId, setProperty] = useState(initial?.propertyId || '');
  const [customerQuery, setCustomerQuery] = useState(''),
    [itemQuery, setItemQuery] = useState('');
  const [date, setDate] = useState(initial?.date || arubaDate()),
    [dueDate, setDue] = useState(initial?.dueDate || ''),
    [terms, setTerms] = useState(initial?.terms || '');
  const [rows, setRows] = useState<Row[]>(
      () =>
        initial?.lines.map((line) => ({
          key: line.id,
          catalogItemId: line.catalogItemId,
          quantity: String(line.quantity),
          discount: line.discountCents ? (line.discountCents / 100).toFixed(2) : '',
          accountId: line.accountId,
          btu: line.btu ? String(line.btu) : '',
          description: line.description || '',
        })) || [],
    ),
    [quote, setQuote] = useState<QuotedSale | null>(null);
  const [classifications, setClassifications] = useState<Record<string, string>>({});
  const discountCents = quote ? discountTotal(quote.lines) : 0;
  const discountLocked = !canDiscount && (!!initial?.lines.some((line) => line.discountCents)
    || rows.some((row) => row.discount !== ''));
  useEffect(() => {
    let current = true;
    setError('');
    setLoading(true);
    setQuote(null);
    const sourceRead = appointmentId
      ? commercialRequest<{ source: AppointmentSource }>('get_appointment_source', { appointmentId })
      : Promise.resolve(null);
    void Promise.all([
      appointmentId
        ? sourceRead.then(async (r) => {
            const c = r && (await getFirestoreDocument<LiveCrmClient>('clients', r.source.customerId));
            return c ? [c] : [];
          })
        : listFirestoreCollection<LiveCrmClient>('clients', 1000),
      appointmentId
        ? sourceRead.then(async (r) => {
            const p =
              r?.source.propertyId &&
              (await getFirestoreDocument<LiveCrmProperty>('properties', r.source.propertyId));
            return p ? [p] : [];
          })
        : listFirestoreCollection<LiveCrmProperty>('properties', 1000),
      appointmentId
        ? Promise.resolve([] as CatalogItem[])
        : listFirestoreCollection<CatalogItem>('services', 1000),
      commercialRequest<{ accounts: IncomeAccount[] }>('list_accounts'),
      sourceRead,
    ])
      .then(([customers, properties, catalog, { accounts }, response]) => {
        if (!current) return;
        setDirs({
          customers: customers.filter((c) => c.active !== false).sort(byName),
          properties: properties.filter((p) => p.active !== false).sort(byName),
          catalog: catalog.filter((i) => i.active !== false).sort(byName),
          accounts,
        });
        if (response) {
          setSource(response.source);
          setClassifications({});
        } else setRows((prev) => (prev.length ? prev : [blankRow()]));
      })
      .catch((e) => {
        if (current) setError(e instanceof Error ? e.message : 'No se pudieron cargar los datos de emisión.');
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [appointmentId, refresh]);
  const ids = JSON.stringify(
    [...new Set([...(source?.lines || []), ...rows].map((l) => l.catalogItemId).filter(Boolean))].sort(),
  );
  useEffect(() => {
    let current = true;
    const selected: string[] = JSON.parse(ids);
    if (selected.length) {
      void commercialRequest<{ items: { catalogItemId: string; accountId: string; version: number }[] }>(
        'get_item_accounts',
        { catalogItemIds: selected },
      )
        .then(({ items }) => {
          if (!current) return;
          const found = Object.fromEntries(items.map((i) => [i.catalogItemId, i]));
          setDefaults(found);
          const active = new Set(incomeChoices(dirs?.accounts || []).map((account) => account.id));
          const preferred = (id: string) => (active.has(found[id]?.accountId) ? found[id].accountId : '');
          setRows((old) =>
            old.map((row) =>
              row.accountId || !preferred(row.catalogItemId)
                ? row
                : { ...row, accountId: preferred(row.catalogItemId) },
            ),
          );
          if (source)
            setClassifications((old) =>
              Object.fromEntries(
                source.lines.map((line) => [line.id, old[line.id] || preferred(line.catalogItemId)]),
              ),
            );
        })
        .catch((e) => {
          if (current)
            setError(
              e instanceof Error ? e.message : 'No se pudieron consultar las cuentas predeterminadas.',
            );
        });
    }
    return () => {
      current = false;
    };
  }, [ids, defaultRefresh, dirs, source]);
  async function saveDefault(row: Row) {
    try {
      await onSubmit('save_item_account', {
        catalogItemId: row.catalogItemId,
        accountId: row.accountId,
        expectedVersion: defaults[row.catalogItemId]?.version || 0,
      });
      setDefaultRefresh((n) => n + 1);
      setQuote(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'No se pudo guardar la cuenta.');
    }
  }
  const updateRow = (index: number, fields: Partial<Row>) =>
    setRows((all) => all.map((v, i) => (i === index ? { ...v, ...fields } : v)));
  const options = incomeChoices(dirs?.accounts || []);
  const accountSelect = (value: string, change: (value: string) => void) => (
    <label>
      Cuenta de ingresos
      <select aria-label="Cuenta de ingresos" required value={value} onChange={(e) => change(e.target.value)}>
        <option value="">Seleccionar cuenta</option>
        {options.map((a) => (
          <option key={a.id} value={a.id}>
            {a.label}
          </option>
        ))}
      </select>
    </label>
  );
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!dirs || locked || loading || discountLocked) return;
    setError('');
    try {
      if (appointmentId) {
        if (!source) throw Error('Recarga el cierre confirmado de la cita.');
        await onSubmit('create_appointment_invoice', {
          appointmentId,
          expectedChargeVersion: source.chargeVersion,
          date,
          dueDate,
          terms,
          lineAccounts: source.lines.map((line) => ({
            lineId: line.id,
            accountId: classifications[line.id],
          })),
        });
        return;
      }
      const data = {
        customerId,
        propertyId,
        date,
        dueDate,
        terms,
        lines: rows.map(({ catalogItemId, quantity, accountId, btu, description, discount }, index) => {
          const cents = discount === '' ? 0 : parseAfl(discount);
          if (cents === null)
            throw Error(`Revisa el descuento de la línea ${index + 1}. Usa hasta dos decimales.`);
          return {
            catalogItemId,
            quantity: Number(quantity),
            accountId,
            ...(cents ? { discountCents: cents } : {}),
            ...(btu ? { btu: Number(btu) } : {}),
            description,
          };
        }),
      };
      if (!quote) {
        setLoading(true);
        const result = await commercialRequest<{ quote: QuotedSale }>('quote_document', data);
        if (result.quote.lines.length !== data.lines.length || result.quote.lines.some(
          (line, i) => (line.discountCents ?? 0) !== (data.lines[i].discountCents ?? 0),
        )) throw Error('La cotización no confirmó todos los descuentos. Actualiza los importes antes de emitir.');
        setQuote(result.quote);
      } else {
        await onSubmit(initial ? 'update_estimate' : 'create_' + type, {
          ...data,
          quoteToken: quote.quoteToken,
          ...(initial ? { estimateId: initial.id, expectedVersion: initial.version } : {}),
        });
      }
    } catch (e) {
      setQuote(null);
      setError(e instanceof Error ? e.message : 'No se pudo completar la solicitud.');
    } finally {
      setLoading(false);
    }
  }
  const clients =
    dirs?.customers.filter(
      (c) =>
        c.id === customerId ||
        (customerName(c) + ' ' + (c.phone || ''))
          .toLocaleLowerCase()
          .includes(customerQuery.toLocaleLowerCase()),
    ) || [];
  const catalog =
    dirs?.catalog.filter((i) =>
      (i.name + ' ' + (i.sku || '')).toLocaleLowerCase().includes(itemQuery.toLocaleLowerCase()),
    ) || [];
  return (
    <section className={styles.panel}>
      <header className={styles.panelHead}>
        <h2>
          {appointmentId
            ? 'Facturar trabajo de la cita'
            : initial
              ? 'Editar ' + initial.number
              : 'Nueva ' + documentLabel[type].toLowerCase()}
        </h2>
        <button type="button" className="btn" disabled={locked || loading} onClick={onCancel}>
          Cerrar
        </button>
      </header>
      {error && (
        <p role="alert" className={styles.error}>
          {error}{' '}
          <button className="btn" disabled={locked || loading} onClick={() => setRefresh((x) => x + 1)}>
            Actualizar datos
          </button>
        </p>
      )}
      {discountLocked ? (
        <p role="alert" className={styles.error}>
          Para editar esta cotización con descuentos se requiere permiso de Finanzas.
        </p>
      ) : !dirs ? (
        <p role="status">{loading ? 'Cargando datos de emisión…' : 'Datos de emisión pendientes.'}</p>
      ) : (
        <form onSubmit={submit} onChange={() => setQuote(null)}>
          <fieldset disabled={locked || loading} className={styles.fields}>
            {source ? (
              <div className={styles.summary}>
                <strong>
                  {source.customerName ||
                    customerName(
                      dirs.customers.find((c) => c.id === source.customerId) || { id: source.customerId },
                    )}
                </strong>
                <span>
                  {source.propertyName || dirs.properties.find((p) => p.id === source.propertyId)?.name}
                </span>
              </div>
            ) : (
              <div className={styles.grid}>
                <label>
                  Buscar cliente
                  <input
                    value={customerQuery}
                    onChange={(e) => setCustomerQuery(e.target.value)}
                    placeholder="Nombre o teléfono"
                  />
                </label>
                <label>
                  Cliente
                  <select
                    disabled={!!initial}
                    aria-label="Cliente"
                    required
                    value={customerId}
                    onChange={(e) => {
                      setCustomer(e.target.value);
                      setProperty('');
                    }}
                  >
                    <option value="">Seleccionar cliente</option>
                    {clients.map((c) => (
                      <option key={c.id} value={c.id}>
                        {customerName(c)}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Propiedad
                  <select
                    disabled={!!initial}
                    aria-label="Propiedad"
                    value={propertyId}
                    onChange={(e) => setProperty(e.target.value)}
                  >
                    <option value="">Sin propiedad asignada</option>
                    {dirs.properties
                      .filter((p) => p.clientId === customerId)
                      .map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name || p.address || p.id}
                        </option>
                      ))}
                  </select>
                </label>
              </div>
            )}
            <div className={styles.grid}>
              <label>
                Emisión
                <input
                  type="date"
                  max={arubaDate()}
                  disabled={!!initial}
                  required
                  value={date}
                  onChange={(e) => setDate(e.target.value)}
                />
              </label>
              <label>
                {type === 'estimate' ? 'Válida hasta' : 'Vencimiento'}
                <input type="date" min={date} value={dueDate} onChange={(e) => setDue(e.target.value)} />
              </label>
            </div>
            <h3>Productos, servicios y mano de obra</h3>
            {!source && canDiscount && (
              <p>El descuento en Afl se aplica una sola vez al total de cada línea.</p>
            )}
            {!source && (
              <label>
                Buscar en el catálogo
                <input
                  value={itemQuery}
                  onChange={(e) => setItemQuery(e.target.value)}
                  placeholder="Nombre o SKU"
                />
              </label>
            )}
            {source
              ? source.lines.map((line) => (
                  <div className={styles.entry} key={line.id}>
                    <strong>{line.label || line.description || line.catalogItemId}</strong>
                    <span>
                      {saleQuantity(line)} × {saleRate(line)} · {money(line.totalCents)}
                    </span>
                    {accountSelect(classifications[line.id] || '', (accountId) =>
                      setClassifications((prev) => ({ ...prev, [line.id]: accountId })),
                    )}
                  </div>
                ))
              : rows.map((row, index) => {
                  const selected = dirs.catalog.find((item) => item.id === row.catalogItemId);
                  const wholeUnits = selected?.itemType === 'Producto'
                    && (isPieceUnit(selected.inventoryUnit)
                      || (selected.inventoryUse !== 'material' && selected.inventoryUse !== 'consumable'));
                  const metered = selected?.itemType === 'Producto' && !wholeUnits && isMeterUnit(selected.inventoryUnit);
                  return (
                    <div key={row.key} className={styles.entry}>
                      <div className={styles.grid}>
                        <label>
                          Artículo {index + 1}
                          <select
                            aria-label={`Artículo ${index + 1}`}
                            value={row.catalogItemId}
                            required
                            onChange={(e) =>
                              updateRow(index, {
                                catalogItemId: e.target.value,
                                discount: '',
                                btu: '',
                                accountId:
                                  options.find((a) => a.id === defaults[e.target.value]?.accountId)?.id || '',
                              })
                            }
                          >
                            <option value="">Seleccionar artículo</option>
                            {selected && !catalog.includes(selected) && (
                              <option value={selected.id}>{selected.name}</option>
                            )}
                            {catalog.map((i) => (
                              <option key={i.id} value={i.id}>
                                {i.name}
                                {i.sku ? ' · ' + i.sku : ''}
                              </option>
                            ))}
                          </select>
                        </label>
                        {accountSelect(row.accountId, (accountId) => updateRow(index, { accountId }))}
                        <label>
                          {metered ? (type === 'invoice' ? 'Metros utilizados' : 'Metros previstos')
                            : 'Cantidad' + (selected?.inventoryUnit ? ' (' + selected.inventoryUnit + ')' : '')}
                          <input
                            type="number"
                            inputMode={wholeUnits ? 'numeric' : 'decimal'}
                            min={wholeUnits ? '1' : '0.001'}
                            step={wholeUnits ? '1' : '0.001'}
                            required
                            value={row.quantity}
                            onChange={(e) => updateRow(index, { quantity: e.target.value })}
                          />
                        </label>
                        {selected?.pricingDefinition?.mode === 'tiered_btu' || selected?.serviceDefinition ? (
                          <label>
                            Capacidad (BTU)
                            <input
                              type="number"
                              min="1"
                              step="1"
                              value={row.btu}
                              required={selected?.pricingDefinition?.mode === 'tiered_btu'}
                              onChange={(e) => updateRow(index, { btu: e.target.value })}
                            />
                          </label>
                        ) : null}
                        {canDiscount && (
                          <label>
                            Descuento de la línea (Afl)
                            <input
                              type="number"
                              inputMode="decimal"
                              min="0"
                              step="0.01"
                              placeholder="0.00"
                              disabled={!row.catalogItemId}
                              value={row.discount}
                              onChange={(e) => updateRow(index, { discount: e.target.value })}
                            />
                          </label>
                        )}
                      </div>
                      {metered && (
                        <small>Se cobra por metro. Si se usan varios rollos, añade una línea por rollo.</small>
                      )}
                      <label>
                        Descripción para el cliente
                        <input
                          value={row.description}
                          maxLength={500}
                          onChange={(e) => updateRow(index, { description: e.target.value })}
                        />
                      </label>
                      {canClassify &&
                        row.catalogItemId &&
                        row.accountId &&
                        defaults[row.catalogItemId]?.accountId !== row.accountId && (
                          <button type="button" className="btn" onClick={() => void saveDefault(row)}>
                            Usar esta cuenta en futuras ventas de este artículo
                          </button>
                        )}
                      <button
                        className="btn"
                        type="button"
                        disabled={rows.length === 1}
                        onClick={() => {
                          setQuote(null);
                          setRows((all) => all.filter((r) => r.key !== row.key));
                        }}
                      >
                        Quitar línea
                      </button>
                    </div>
                  );
                })}
            {!source && (
              <button
                type="button"
                className="btn"
                disabled={rows.length >= 60}
                onClick={() => {
                  setQuote(null);
                  setRows((all) => [...all, blankRow()]);
                }}
              >
                Añadir línea
              </button>
            )}
            <label>
              Condiciones
              <textarea value={terms} rows={2} maxLength={1500} onChange={(e) => setTerms(e.target.value)} />
            </label>
            {quote && (
              <div className={styles.summary} aria-live="polite">
                <h3>Importes revisados</h3>
                {quote.lines.map((l, i) => (
                  <p key={l.id || i}>
                    {l.label} · {saleQuantity(l)} × {saleRate(l)}
                    {!!l.discountCents && ' − ' + money(l.discountCents) + ' de descuento'}
                    {' = ' + money(l.totalCents)}
                  </p>
                ))}
                {discountCents > 0 && (
                  <span>Subtotal {money(quote.totalCents + discountCents)} · Descuentos −{money(discountCents)}</span>
                )}
                <strong>Total {money(quote.totalCents)}</strong>
              </div>
            )}
            {source && (
              <div className={styles.summary}>
                <strong>Total {money(source.totalCents)}</strong>
                <span>Recibido en la cita {money(source.receivedCents)}</span>
              </div>
            )}
            <button type="submit" className="btn primary" disabled={!!appointmentId && !source}>
              {loading
                ? 'Consultando…'
                : source || quote
                  ? initial
                    ? 'Guardar revisión'
                    : 'Emitir ' + documentLabel[type].toLowerCase()
                  : 'Revisar importes'}
            </button>
          </fieldset>
        </form>
      )}
    </section>
  );
}
