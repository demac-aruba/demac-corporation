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
  saleUnit,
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
        if (current) setError(e instanceof Error ? e.message : 'Could not load document details.');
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
              e instanceof Error ? e.message : 'Could not load default accounts.',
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
      setError(e instanceof Error ? e.message : 'Could not save the account.');
    }
  }
  const updateRow = (index: number, fields: Partial<Row>) =>
    setRows((all) => all.map((v, i) => (i === index ? { ...v, ...fields } : v)));
  const options = incomeChoices(dirs?.accounts || []);
  const accountSelect = (value: string, change: (value: string) => void) => (
    <label>
      Income account
      <select aria-label="Income account" required value={value} onChange={(e) => change(e.target.value)}>
        <option value="">Select an account</option>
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
        if (!source) throw Error('Reload the confirmed appointment closeout.');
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
            throw Error(`Check the discount on line ${index + 1}. Use up to two decimal places.`);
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
        )) throw Error('Some discounts are unconfirmed. Review the amounts before issuing the document.');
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
      setError(e instanceof Error ? e.message : 'Could not complete the request.');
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
            ? 'Invoice Appointment'
            : initial
              ? 'Edit ' + initial.number
              : 'New ' + documentLabel[type]}
        </h2>
        <button type="button" className="btn" disabled={locked || loading} onClick={onCancel}>
          Close
        </button>
      </header>
      {error && (
        <p role="alert" className={styles.error}>
          {error}{' '}
          <button className="btn" disabled={locked || loading} onClick={() => setRefresh((x) => x + 1)}>
            Refresh Data
          </button>
        </p>
      )}
      {discountLocked ? (
        <p role="alert" className={styles.error}>
          You need Finance permissions to edit this discounted estimate.
        </p>
      ) : !dirs ? (
        <p role="status">{loading ? 'Loading document details…' : 'Waiting for document details.'}</p>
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
                  Find customer
                  <input
                    value={customerQuery}
                    onChange={(e) => setCustomerQuery(e.target.value)}
                    placeholder="Name or phone number"
                  />
                </label>
                <label>
                  Customer
                  <select
                    disabled={!!initial}
                    aria-label="Customer"
                    required
                    value={customerId}
                    onChange={(e) => {
                      setCustomer(e.target.value);
                      setProperty('');
                    }}
                  >
                    <option value="">Select a customer</option>
                    {clients.map((c) => (
                      <option key={c.id} value={c.id}>
                        {customerName(c)}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Property
                  <select
                    disabled={!!initial}
                    aria-label="Property"
                    value={propertyId}
                    onChange={(e) => setProperty(e.target.value)}
                  >
                    <option value="">No property assigned</option>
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
                Issue date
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
                {type === 'estimate' ? 'Valid until' : 'Due date'}
                <input type="date" min={date} value={dueDate} onChange={(e) => setDue(e.target.value)} />
              </label>
            </div>
            <h3>Products, Services and Labor</h3>
            {!source && canDiscount && (
              <p>Each discount in Afl applies once to the line total.</p>
            )}
            {!source && (
              <label>
                Search catalog
                <input
                  value={itemQuery}
                  onChange={(e) => setItemQuery(e.target.value)}
                  placeholder="Name or SKU"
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
                          Item {index + 1}
                          <select
                            aria-label={`Item ${index + 1}`}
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
                            <option value="">Select an item</option>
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
                          {metered ? (type === 'invoice' ? 'Meters used' : 'Estimated meters')
                            : 'Quantity' + (selected?.inventoryUnit ? ' (' + saleUnit(selected.inventoryUnit) + ')' : '')}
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
                            Capacity (BTU)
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
                            Line discount (Afl)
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
                        <small>This item is priced per meter. Add a separate line for each roll.</small>
                      )}
                      <label>
                        Customer-facing description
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
                            Use this account for future sales of this item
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
                        Remove Line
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
                Add Line
              </button>
            )}
            <label>
              Terms
              <textarea value={terms} rows={2} maxLength={1500} onChange={(e) => setTerms(e.target.value)} />
            </label>
            {quote && (
              <div className={styles.summary} aria-live="polite">
                <h3>Reviewed Amounts</h3>
                {quote.lines.map((l, i) => (
                  <p key={l.id || i}>
                    {l.label} · {saleQuantity(l)} × {saleRate(l)}
                    {!!l.discountCents && ' − ' + money(l.discountCents) + ' discount'}
                    {' = ' + money(l.totalCents)}
                  </p>
                ))}
                {discountCents > 0 && (
                  <span>Subtotal {money(quote.totalCents + discountCents)} · Discounts −{money(discountCents)}</span>
                )}
                <strong>Total {money(quote.totalCents)}</strong>
              </div>
            )}
            {source && (
              <div className={styles.summary}>
                <strong>Total {money(source.totalCents)}</strong>
                <span>Received at appointment {money(source.receivedCents)}</span>
              </div>
            )}
            <button type="submit" className="btn primary" disabled={!!appointmentId && !source}>
              {loading
                ? 'Checking…'
                : source || quote
                  ? initial
                    ? 'Save Revision'
                    : 'Issue ' + documentLabel[type]
                  : 'Review Amounts'}
            </button>
          </fieldset>
        </form>
      )}
    </section>
  );
}
