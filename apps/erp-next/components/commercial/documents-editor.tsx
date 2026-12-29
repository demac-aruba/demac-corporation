'use client';

import { useErpDecision } from '../use-erp-decision';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { CalendarClock, CalendarDays, Check, CircleDashed, CornerDownRight, FileText, ReceiptText, Save, UserRound } from 'lucide-react';
import { commercialRequest } from '@/lib/commercial-workspace';
import type { LiveCrmClient } from '@/lib/live-crm';
import type { CatalogItem } from '@/lib/service-catalog';
import { hasCatalogCapacity, needsCapacity } from '../../lib/catalog-price-mode';
import { isMeterUnit, isPieceUnit } from '../../../../functions/inventoryUnits.js';
import {
  arubaDate, discountTotal, documentLabel, billingName, invoiceDueDate, money, saleQuantity,
  saleUnit, saleRate, type DocumentType, type CommercialDocument, type QuotedSale,
} from './documents-types';
import { useDocumentDirectories } from './document-directories';
import { blankRow, discardDraft, paymentTerms, readDraft, type FormData, type Row, type Term } from './document-drafts';
import { catalogRateCents, discountValue, priceLine, quotedDiscounts } from './document-prices';
import { DraftPreview, Icon, LineIcon, Totals, numberText, type DisplayLine } from './document-presentation';
import { DocumentProperty } from './document-property';
import { DocumentSearch } from './document-search';
import { DocumentActions, type NextAction } from './document-actions';
import { GuidedSelector, QuickItems } from './guided-selector';
import { isGuidedEquipment } from './guided-catalog';
import { answers, type Answer, type Start } from './guided-items';
import g from './guided-selector.module.css';
import s from './document-editor.module.css';

export type SubmitCommand = (action: string, data: Record<string, unknown>, next?: NextAction) => Promise<void>;
const keyOf = (item: { id: string }) => item.id;
const customerTitle = (c: LiveCrmClient) => billingName(c) || c.id;
const customerDetails = (c: LiveCrmClient) =>
  [c.name?.trim() !== billingName(c) ? c.name : '', c.phone || c.whatsapp].filter(Boolean).join(' · ');
const customerSearch = (c: LiveCrmClient) =>
  [c.name, c.company, c.legalName, c.displayName, c.companyName, c.phone, c.whatsapp, c.email].filter(Boolean).join(' ');
const itemTitle = (i: CatalogItem) => i.name || i.sku || i.id;
const itemDetails = (i: CatalogItem) => [i.sku, i.category].filter(Boolean).join(' · ');
function itemRate(item: CatalogItem) {
  const cents = catalogRateCents(item);
  return cents === null ? 'On review' : money(cents);
}

function OfferBadge({ name, answer }: { name: string; answer: Answer }) {
  const accepted = answer === 'accepted';
  return <span className={s.offer} data-state={answer}>
    {accepted && <Check aria-hidden size={14} />}
    {name}{accepted ? ' accepted' : ' · ' + answers[answer]}
  </span>;
}

function initialValues(initial: CommercialDocument | null): FormData {
  return {
    customerId: initial?.customerId || '', propertyId: initial?.propertyId || '',
    date: initial?.date || arubaDate(),
    manualDueDate: initial?.type === 'invoice' && initial.dueDate === invoiceDueDate(initial.date, initial.terms)
      ? '' : initial?.dueDate || '',
    term: initial?.type === 'invoice'
      ? paymentTerms.find(t => t === initial.terms) || 'custom' : 'Due on delivery',
    notes: initial?.terms || '',
    rows: initial?.lines.map(line => ({
      key: line.id, catalogItemId: line.catalogItemId, quantity: String(line.quantity), guided: line.guided,
      discount: line.discountBps ? String(line.discountBps / 100) :
        line.discountCents ? (line.discountCents / 100).toFixed(2) : '',
      discountMode: line.discountBps ? 'percent' as const : 'amount' as const,
      btu: line.btu ? String(line.btu) : '', description: line.description || '',
    })) || [blankRow()],
  };
}

export function DocumentEditor({ type, initial, uid, authorized, canDiscount, appointmentId, locked, onSubmit, onCancel }: {
  type: DocumentType; initial: CommercialDocument | null; uid: string; authorized: boolean;
  canDiscount: boolean; appointmentId: string; locked: boolean; onSubmit: SubmitCommand; onCancel: () => void;
}) {
  const ask = useErpDecision(`${uid}:${initial?.id}:${authorized}`);
  const invoice = type === 'invoice';
  const label = documentLabel[type];
  const title = appointmentId ? 'Invoice Appointment' : initial ? 'Edit ' + initial.number : 'New ' + label;
  const standalone = !appointmentId && !initial;
  const [form, setForm] = useState(() => initialValues(initial));
  const { rows, date, customerId, propertyId, term, notes, manualDueDate } = form;
  const [draft, setDraft] = useState<FormData | 'unreadable' | null>(null);
  const [selector, setSelector] = useState<Start & { minimized?: boolean }>();
  const quick = useRef<HTMLDivElement>(null);
  const [progress, setProgress] = useState('');
  const [confirmPrice, setConfirmPrice] = useState(false);
  const [preview, setPreview] = useState(false);
  const [quote, setQuote] = useState<QuotedSale | null>(null);
  const [next, setNext] = useState<NextAction>();
  const editorForm = useRef<HTMLFormElement>(null);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState('');
  const [focusRow, setFocusRow] = useState('');
  const guard = useRef(false);
  const dirs = useDocumentDirectories(uid, appointmentId, customerId);
  const { catalog, source, properties, customers, loading } = dirs;
  const resolvedCustomerId = source?.customerId ?? customerId;
  const resolvedPropertyId = source?.propertyId ?? propertyId;
  const customer = useMemo(() => customers.find(c => c.id === resolvedCustomerId), [resolvedCustomerId, customers]);
  const property = properties.find(p => p.id === resolvedPropertyId);
  const itemIndex = useMemo(() => new Map(catalog.map(item => [item.id, item])), [catalog]);
  const terms = !invoice || term === 'custom' ? notes : term;
  const dueDate = manualDueDate || (invoice ? invoiceDueDate(date, terms) : '');
  const discountLocked = !canDiscount && (!!initial?.lines.some(line => line.discountCents) || rows.some(row => row.discount !== ''));
  const overlongDescription = rows.some(r => r.description.length > 1000);
  const busy = locked || checking;
  const blocked = busy || !!selector || !authorized || !!dirs.error || !!draft || discountLocked || overlongDescription ||
    (appointmentId ? !source : loading.properties);
  const selectedRows = rows.map(row => itemIndex.get(row.catalogItemId));
  const estimates = rows.map((row, i) => priceLine(selectedRows[i], row));
  const incomplete = estimates.some((p, i) => rows[i].catalogItemId && p.totalCents === null);
  const discount = quote ? discountTotal(quote.lines) : estimates.some(p => p.discountCents === null)
    ? null : estimates.reduce((sum, p) => sum + (p.discountCents ?? 0), 0);
  const total = source?.totalCents ?? quote?.totalCents ??
    (incomplete ? null : estimates.reduce((sum, p) => sum + (p.totalCents ?? 0), 0));
  const amounts = { type, discount, total, received: source?.receivedCents };
  const party = source?.customerName || (customer ? customerTitle(customer) : '');
  const site = source?.propertyName || property?.name || property?.address || '';
  const lines: DisplayLine[] = source ? source.lines.map(line => ({
    name: line.label || line.catalogItemId, quantity: saleQuantity(line), description: line.description || '',
    unitCents: line.unitCents, totalCents: line.totalCents,
  })) : rows.map((r, i) => {
    const confirmed = quote?.lines[i];
    return {
      visual: r.guided?.role === 'main' ? r.guided.coating ? 'equipment' : 'installation' :
        r.guided?.role ?? (selectedRows[i]?.itemType === 'Producto' ? 'product' : 'service'),
      name: confirmed?.label || selectedRows[i]?.name || '', description: confirmed?.description ?? r.description,
      quantity: confirmed ? saleQuantity(confirmed) : [r.quantity, saleUnit(selectedRows[i]?.inventoryUnit)].filter(Boolean).join(' '),
      unitCents: confirmed?.unitCents ?? estimates[i].unitCents, totalCents: confirmed?.totalCents ?? estimates[i].totalCents,
      discountCents: confirmed ? confirmed.discountCents ?? 0 : estimates[i].discountCents,
      percent: r.discountMode === 'percent' ? r.discount : undefined,
    };
  });

  useEffect(() => {
    if (!standalone || !authorized || locked) return;
    try { setDraft(readDraft(window.sessionStorage, uid, type)); }
    catch { setDraft('unreadable'); }
  }, [standalone, authorized, uid, type]); // A pending submission must never be replaced by a draft.

  function change(values: Partial<FormData>) {
    setConfirmPrice(false);
    setQuote(null);
    setNext(undefined);
    setError('');
    setProgress('');
    setForm(old => ({ ...old, ...values }));
  }
  function updateRow(index: number, fields: Partial<Row>) {
    change({ rows: rows.map((r, i) => i === index ? { ...r, ...fields } : r) });
  }
  function configure(row: Row, copy = false) {
    setSelector({ row, copy, family: row.guided && !row.guided.coating ? 'install' : 'sale' });
    requestAnimationFrame(() => quick.current?.scrollIntoView({ block: 'start' }));
  }
  async function removeRow(row: Row) {
    const group = row.guided?.group;
    if (group && !await ask('Remove the equipment or installation and all of its linked items?')) return;
    const rest = rows.filter(r => group ? r.guided?.group !== group : r.key !== row.key);
    change({ rows: rest.length ? rest : [blankRow()] });
  }
  function discard() {
    try { discardDraft(window.sessionStorage, uid, type); setDraft(null); }
    catch { setError('Could not clear the draft. Check browser storage.'); }
  }
  function addLine() {
    if (rows.length >= 60 || busy) return;
    const row = blankRow();
    setFocusRow(row.key);
    change({ rows: [...rows, row] });
  }

  // Only an explicit operator action can issue a document. Enter and Preview never write.
  async function run(intent: 'save' | 'review' | NextAction) {
    if (blocked || guard.current || !editorForm.current?.reportValidity()) return;
    if (quote && confirmPrice && intent !== 'review') {
      setNext(intent === 'save' ? undefined : intent);
      return;
    }
    const reviewOnly = intent === 'review' && !quote && !source;
    const followUp = intent === 'review' ? next : intent === 'save' ? undefined : intent;
    if (intent === 'convert' && quote) {
      setNext('convert');
      return;
    }
    guard.current = true;
    setChecking(true);
    setError('');
    setProgress(reviewOnly || intent === 'convert' ? 'Checking prices…' :
      followUp === 'share' ? 'Saving ' + type + ' and preparing WhatsApp…' :
      followUp === 'output' ? 'Saving ' + type + ' and preparing the PDF…' : 'Saving ' + type + '…');
    setNext(followUp);
    try {
      if (appointmentId) {
        if (!source) throw Error('Reload the confirmed appointment closeout.');
        await onSubmit('create_appointment_invoice', {
          appointmentId, expectedChargeVersion: source.chargeVersion, date, dueDate, terms,
        }, followUp);
        return;
      }
      if (!customer) throw Error('Choose a customer from the search results.');
      if (propertyId && !property) throw Error('Choose an active property for this customer.');
      const data = {
        customerId, propertyId, date, dueDate, terms, guidedVersion: 1,
        lines: rows.map((row, index) => {
          const { catalogItemId, quantity, btu, description } = row;
          const selected = selectedRows[index];
          if (!selected) throw Error('Choose a product or service on line ' + (index + 1) + '.');
          if (discountValue(row) === null) throw Error('Check the discount on line ' + (index + 1) +
            '. Use up to two decimal places.' + (row.discountMode === 'percent' ? ' Enter 0 to 100%.' : ''));
          const cents = quote ? quote.lines[index].discountCents : estimates[index].discountCents;
          // Keep a previous document's manually recorded capacity only on its original line.
          const original = initial?.lines.find(line => line.id === row.key);
          const retainBtu = original?.catalogItemId === catalogItemId && original.btu === Number(btu) &&
            !hasCatalogCapacity(selected);
          return { catalogItemId, quantity: Number(quantity), ...(row.guided ? { guided: row.guided } : {}), ...(cents ? { discountCents: cents } : {}),
            ...(btu && (needsCapacity(selected) || retainBtu) ? { btu: Number(btu) } : {}), description };
        }),
      };
      // Use one review for known rates. If a server-only or updated rate changes
      // a percentage, re-quote the corrected cents once before offering Issue.
      for (let attempt = 0; attempt < 2; attempt++) {
        const reviewed = quote ?? (await commercialRequest<{ quote: QuotedSale }>('quote_document', data, undefined, uid)).quote;
        const amounts = quotedDiscounts(rows, data.lines, reviewed);
        // A stale writer must not silently discard internal decisions on issue.
        if (data.lines.some(({ guided }, i) => guided && Object.entries(guided).some(([k, value]) =>
          reviewed.lines[i].guided?.[k as keyof typeof guided] !== value)))
          throw Error('Add-on decisions could not be confirmed. Refresh before saving.');
        if (amounts.every((amount, i) => amount === (data.lines[i].discountCents ?? 0))) {
          if (!quote) {
            const changed = total !== reviewed.totalCents || reviewed.lines.some((line, i) => {
              const original = initial?.lines.find(l => l.id === rows[i].key);
              return line.unitCents !== estimates[i].unitCents || line.totalCents !== estimates[i].totalCents ||
                (original?.catalogItemId === line.catalogItemId && original.unitCents !== line.unitCents);
            });
            if (reviewOnly || intent === 'convert' || changed) {
              setQuote(reviewed);
              setConfirmPrice(changed && !reviewOnly && intent !== 'convert');
              if (changed && !reviewOnly && intent !== 'convert')
                setError('The confirmed prices differ or were unavailable. Review the updated amounts and confirm to save.');
              return;
            }
          }
          await onSubmit((initial ? 'update_' : 'create_') + type, {
            ...data, quoteToken: reviewed.quoteToken,
            lines: data.lines.map((line, i) => {
              const bps = rows[i].discountMode === 'percent' && discountValue(rows[i]);
              return bps && line.discountCents ? { ...line, discountBps: bps } : line;
            }),
            ...(initial ? { [type + 'Id']: initial.id, expectedVersion: initial.version, supportQuantityVersion: 1 } : {}),
          }, followUp);
          return;
        }
        if (quote || attempt) throw Error('Prices changed. Review the updated discounts before issuing.');
        data.lines = data.lines.map((line, i) => ({ ...line, discountCents: amounts[i] }));
      }
    } catch (e) {
      setQuote(null);
      setNext(undefined);
      setError(e instanceof Error ? e.message : 'Could not complete the request.');
    } finally {
      guard.current = false;
      setChecking(false);
      setProgress('');
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (event.target === event.currentTarget && (event.nativeEvent as SubmitEvent).submitter) void run('review');
  }

  return <section className={s.editor}>
    <header className={s.heading}>
      <button type="button" className={s.docIcon} aria-label={label + 's'} title={'Back to ' + label + 's'}
        disabled={busy} onClick={onCancel}>{invoice ? <ReceiptText size={25} /> : <FileText size={25} />}</button>
      <h1>{title}</h1><span className={s.badge}><CircleDashed aria-hidden size={14} />{initial ? 'Revision' : 'Unsaved'}</span>
      <div className={s.actions}>
        <button className={s.secondary} type="button" disabled={busy || !!draft || !authorized || !!selector}
          onClick={() => setPreview(true)}><Icon name="eye" />Preview</button>
        <button className={s.close} type="button" aria-label="Close" disabled={busy} onClick={onCancel}><Icon name="close" /></button>
      </div>
    </header>
    {draft ? <div className={s.panel}>
      <div className={s.heading}>
        <strong>{draft === 'unreadable' ? 'This saved draft could not be read.' : 'You have a draft in this tab.'}</strong>
        <div className={s.actions}>
          <button type="button" disabled={busy} className={s.secondary} onClick={discard}>Discard draft</button>
          {draft !== 'unreadable' && <button type="button" className={s.primary} disabled={busy}
            onClick={() => { change(draft); setDraft(null); }}>Resume draft</button>}
        </div>
      </div>
      {error && <p role="alert">{error}</p>}
    </div> : <form ref={editorForm} className={s.form} onSubmit={submit} onKeyDown={event => {
      if (event.key === 'Enter' && event.target instanceof HTMLInputElement) event.preventDefault();
    }}>
      {dirs.error && <div className={s.error} role="alert">{dirs.error}
        <button type="button" className={s.secondary} disabled={busy} onClick={() => { setQuote(null); setNext(undefined); dirs.refresh(); }}>Refresh Data</button>
      </div>}
      <fieldset className={s.fields} disabled={busy}>
        <div className={s.panel}>
          <div className={s.meta}>
            <div className={s.field}>
              <span>Customer</span>
              {appointmentId ? <strong>{party || (loading.source ? 'Loading…' : '—')}</strong> :
                <div className={s.customer}><UserRound aria-hidden size={17} />
                <DocumentSearch label="Customer" placeholder="Search by name or phone" items={customers} selected={customer}
                  keyOf={keyOf} titleOf={customerTitle} detailOf={customerDetails} searchText={customerSearch}
                  loading={loading.customers} disabled={!!initial || busy || (!!customerId && !customer && loading.customers)}
                  onSelect={c => { if (c?.id !== customerId) change({ customerId: c?.id || '', propertyId: '' }); }} /></div>}
            </div>
            <div className={s.field}>
              <div className={s.propertyTitle}><label htmlFor="doc-property">Property</label>
                {!initial && !appointmentId && <DocumentProperty key={customerId} customerId={customerId} customerName={party}
                  disabled={busy || !authorized || !customer || loading.properties || !!dirs.error}
                  onCreated={p => { dirs.addProperty(p); change({ propertyId: p.id }); }} />}</div>
              {appointmentId ? <strong>{site || '—'}</strong> : <div className={s.property}>
                <Icon name="pin" />
                <select className={s.input} id="doc-property" disabled={!customer || !!initial || loading.properties}
                  value={propertyId} onChange={e => change({ propertyId: e.target.value })}>
                  <option value="">{loading.properties ? 'Loading properties…' : 'No property assigned'}</option>
                  {propertyId && !property && <option value={propertyId} disabled>{loading.properties ? 'Loading…' : 'Unavailable property'}</option>}
                  {properties.map(p => <option key={p.id} value={p.id}>{p.name || p.address || p.id}</option>)}
                </select>
              </div>}
            </div>
            <label className={s.field}>Issue date
              <CalendarDays aria-hidden size={17} />
              <input className={s.input} type="date" required disabled={!!initial} max={arubaDate()} value={date}
                onChange={e => change({ date: e.target.value })} />
            </label>
            {invoice ? <label className={s.field}>Terms
              <CalendarClock aria-hidden size={17} />
              <select className={s.input} value={term} onChange={e => {
                const next = e.target.value as Term;
                change({ term: next, ...(next === 'Due on delivery' ? { manualDueDate: '' } : {}) });
              }}>
                {paymentTerms.map(value => <option key={value} value={value}>{value === 'custom' ? 'Custom' : value}</option>)}
              </select>
            </label> : <label className={s.field}>Valid until
              <CalendarDays aria-hidden size={17} />
              <input className={s.input} type="date" min={date} value={manualDueDate} onChange={e => change({ manualDueDate: e.target.value })} />
            </label>}
          </div>
          {invoice && term !== 'Due on delivery' && <div className={s.terms}>
            {term === 'custom' && <label className={s.field}>Custom terms
              <textarea className={s.input} maxLength={1500} value={notes} rows={1} onChange={e => change({ notes: e.target.value })} />
            </label>}
            <label className={s.field}>Due date
              <input className={s.input} type="date" min={date} value={dueDate} onChange={e => change({ manualDueDate: e.target.value })} />
            </label>
          </div>}
        </div>
        <div className={s.panel + ' ' + s.categories} ref={quick}>
          <div className={s.heading}>
            <h2>Products &amp; services</h2>
            {!appointmentId && <button type="button" className={s.secondary} aria-label="Add Line" disabled={rows.length >= 60 || !!selector}
              onClick={addLine}><Icon name="plus" />Add line</button>}
          </div>
          {!appointmentId && <QuickItems open={selector?.family} disabled={busy || loading.catalog || !authorized || !!selector?.row}
            onOpen={family => setSelector({ family })} />}
        </div>
        {selector && <GuidedSelector key={selector.row?.key || 'new'}
          start={selector} catalog={catalog} rows={rows}
          onOpen={family => setSelector({ family })}
          onClose={keep => setSelector(keep ? { ...selector, minimized: true } : undefined)}
          onApply={updated => { change({ rows: updated }); setSelector(undefined); }} />}
        <div className={s.panel + ' ' + s.sheet} hidden={!!selector} inert={!!selector}>
          {appointmentId ? <div className={s.fixedLines}>
            {source?.lines.map(line => <div className={s.previewLine} key={line.id}>
              <strong>{line.label || line.description || line.catalogItemId}</strong>
              <span>{saleQuantity(line)} × {saleRate(line)}</span><strong>{money(line.totalCents)}</strong>
            </div>)}
            {loading.source && <p role="status">Loading confirmed work…</p>}
          </div> : <div className={s.grid} data-discount={canDiscount}>
            <div className={s.headers} aria-hidden="true">
              <span>#</span><span>Product / Service</span><span>Description</span>
              <span>Qty</span><span>Rate (Afl)</span>{canDiscount && <span>Discount</span>}<span>Amount (Afl)</span><span />
            </div>
            {rows.map((row, i) => {
              const selected = selectedRows[i], line = lines[i];
              const percent = row.discountMode === 'percent';
              const whole = selected?.itemType === 'Producto' && (isPieceUnit(selected.inventoryUnit) ||
                (selected.inventoryUse !== 'material' && selected.inventoryUse !== 'consumable'));
              const metered = selected?.itemType === 'Producto' && !whole && isMeterUnit(selected.inventoryUnit);
              const qtyLabel = metered ? (invoice ? 'Meters used' : 'Estimated meters') :
                'Quantity' + (selected?.inventoryUnit ? ' (' + saleUnit(selected.inventoryUnit) + ')' : '');
              return <div className={s.row} key={row.key}>
                <div className={s.index}>{i + 1}</div>
                <div className={s.item}>
                  {row.catalogItemId && <LineIcon visual={line.visual} />}
                  <div className={s.itemBody}>
                  {row.guided ? <strong className={g.name}>{selected?.name || 'Review catalog item'}</strong> :
                  <DocumentSearch label={'Item ' + (i + 1)} placeholder="Search by name or SKU" items={catalog} selected={selected}
                    keyOf={keyOf} titleOf={itemTitle} detailOf={itemDetails} priceOf={itemRate}
                    inline autoFocus={focusRow === row.key} loading={loading.catalog}
                    disabled={busy || (!!row.catalogItemId && !selected && loading.catalog)}
                    onSelect={item => updateRow(i, {
                      catalogItemId: item?.id || '', discount: '', discountMode: 'amount', btu: '', description: item?.description || '',
                    })} />}
                  {row.guided?.role === 'main' && <>
                    <div className={s.offers}>
                      {row.guided.coating && <OfferBadge name="Coating" answer={row.guided.coating} />}
                      {row.guided.upgrade && row.guided.upgrade !== 'not_applicable' &&
                        <OfferBadge name="Heavy Duty" answer={row.guided.upgrade} />}
                    </div>
                    <div><button type="button" className={g.link} onClick={() => configure(row)}>Edit group</button>
                      <button type="button" className={g.link} onClick={() => configure(row, true)}>Duplicate &amp; change</button></div>
                  </>}
                  {row.guided && row.guided.role !== 'main' && <small><CornerDownRight aria-hidden size={14} /> Linked to line {rows.findIndex(r =>
                    r.guided?.group === row.guided?.group && r.guided?.role === 'main') + 1}</small>}
                  {!row.guided && selected && isGuidedEquipment(selected) &&
                    <button className={g.link} type="button" onClick={() => configure(row)}>Review coating, supports &amp; installation</button>}
                  {row.catalogItemId && !selected && !loading.catalog && <small role="alert">Select an active item.</small>}
                  {selected && needsCapacity(selected) && <label className={s.btu}>
                    Capacity (BTU)<input type="number" min="1" max="10000000" step="1" value={row.btu}
                      readOnly={!!row.guided} required onChange={e => updateRow(i, { btu: e.target.value })} />
                  </label>}
                  {metered && <small>Price per meter. One line per roll.</small>}
                  </div>
                </div>
                <div className={s.description}><textarea aria-label="Customer-facing description" rows={1} maxLength={1000}
                  placeholder="Description" value={row.description} onChange={e => updateRow(i, { description: e.target.value })} />
                  {row.description.length > 1000 && <small role="alert">Shorten this description to 1,000 characters or fewer.</small>}
                </div>
                <div className={s.qty} data-label="Qty">
                  <input type="number" required readOnly={!!row.guided} aria-label={qtyLabel} inputMode={whole ? 'numeric' : 'decimal'}
                    min={whole ? '1' : '0.001'} step={whole ? '1' : '0.001'} value={row.quantity}
                    onChange={e => updateRow(i, { quantity: e.target.value })} />
                  {selected?.inventoryUnit && <small>{saleUnit(selected.inventoryUnit)}</small>}
                </div>
                <div className={s.value} data-label="Rate (Afl)">{numberText(line.unitCents)}</div>
                {canDiscount && <div className={s.discount} data-label="Discount">
                  <input aria-label={percent ? 'Line discount (%)' : 'Line discount (Afl)'} type="number"
                    inputMode="decimal" min="0" max={percent ? 100 : undefined} step="0.01"
                    placeholder="0.00" disabled={!row.catalogItemId} value={row.discount}
                    onChange={e => updateRow(i, { discount: e.target.value })} />
                  <div className={s.discountMode} role="group" aria-label={'Discount type for line ' + (i + 1)}>
                    <button type="button" aria-pressed={!percent} disabled={!row.catalogItemId}
                      onClick={() => percent && updateRow(i, { discountMode: 'amount' })}>Afl</button>
                    <button type="button" aria-pressed={percent} disabled={!row.catalogItemId}
                      onClick={() => !percent && updateRow(i, { discountMode: 'percent' })}>%</button>
                  </div>
                  {percent && !!line.discountCents && <small>−{money(line.discountCents)}</small>}
                </div>}
                <div className={s.amount} data-label="Amount (Afl)">{numberText(line.totalCents)}</div>
                <div className={s.remove}>
                  {(!row.guided || row.guided.role === 'main') && <button type="button"
                    aria-label={row.guided ? 'Remove group' : 'Remove Line'} title={row.guided ? 'Remove group' : 'Remove line'}
                    disabled={!row.guided && rows.length === 1} onClick={() => removeRow(row)}><Icon name="trash" /></button>}
                </div>
              </div>;
            })}
          </div>}
          {!appointmentId && rows.some((r, i) => r.guided?.coating === 'pending' || r.guided?.upgrade === 'pending' ||
            (!r.guided && selectedRows[i] && isGuidedEquipment(selectedRows[i]))) &&
            <p className={g.reminder} role="status">Review pending add-ons before sending. Only selected catalog lines are billed.</p>}
          <div className={s.bottom}>
            <div className={s.tools}>
              {!invoice && <details><summary>Terms &amp; notes</summary>
                <textarea aria-label="Terms" className={s.input} rows={3} maxLength={1500} value={notes}
                  onChange={e => change({ notes: e.target.value })} /></details>}
              <button type="button" className={s.refresh} disabled={busy || loading.source}
                onClick={() => { setQuote(null); setNext(undefined); setError(''); dirs.refresh(); }}>
                <Icon name="refresh" />{appointmentId ? 'Refresh appointment' : 'Refresh directory'}</button>
              {incomplete && !quote && <small>Final rates and totals are confirmed at review.</small>}
            </div>
            {(!appointmentId || source) && <Totals {...amounts} />}
          </div>
          {quote && <div className={s.review} aria-live="polite">
            <strong>Reviewed Amounts</strong>
            {quote.lines.map((l, i) => <p key={l.id || i}>
              {l.label} · {saleQuantity(l)} × {saleRate(l)}
              {!!l.discountCents && ' − ' + money(l.discountCents) + ' discount'}
              {!!l.discountCents && lines[i].percent && ' (' + lines[i].percent + '%)'}
              {' = ' + money(l.totalCents)}
            </p>)}
            {!!discount && <span>Subtotal {money(quote.totalCents + discount)} · Discounts −{money(discount)}</span>}
            <strong>Total {money(quote.totalCents)}</strong>
          </div>}
        </div>
      </fieldset>
      {discountLocked && <p className={s.error} role="alert">You need Finance permissions to edit this discounted {type}.</p>}
      <footer className={s.footer}>
        {error && <p className={s.error} role="alert">{error}</p>}
        {progress ? <div role="status" className={s.next}>{progress}</div> :
          next && (quote || source) && <div role="status" className={s.next}>
          <span>{initial ? 'Save this revision' : 'Issue this ' + type} {next === 'share'
            ? 'to confirm the WhatsApp recipient and send the PDF.'
            : next === 'output' ? 'to print or download the numbered copy.'
            : 'to record customer approval before creating the invoice.'}</span>
          <button className={s.refresh} type="button" disabled={busy} onClick={() => setNext(undefined)}>Clear action</button>
        </div>}
        <button className={s.secondary} type="button" disabled={busy} onClick={onCancel}>Cancel</button>
        <div className={s.outputs}>
          <DocumentActions onOutput={() => void run('output')} disabled={!!blocked} canSell={authorized}
            onShare={() => void run('share')} />
          {!invoice && <button type="button" className={s.secondary} disabled={!!blocked} onKeyDown={event => { if (event.repeat) event.preventDefault(); }}
            onClick={event => { if (event.detail <= 1) void run('convert'); }}>
            <Icon name="convert" />Convert to Invoice
          </button>}
        </div>
        <div className={s.actions}>
          {!appointmentId && !(quote && confirmPrice) && <button type="button" className={quote ? s.secondary : s.primary} disabled={!!blocked}
            title={initial ? 'Save changes to ' + initial.number : 'Save and issue this ' + type}
            onKeyDown={event => { if (event.repeat) event.preventDefault(); }}
            onClick={event => { if (event.detail <= 1) void run('save'); }}><Save aria-hidden size={18} />Save</button>}
          <button type="submit" className={quote || source ? s.primary : s.secondary} disabled={!!blocked}
            onClick={event => { if (event.detail > 1) event.preventDefault(); }}
            onKeyDown={event => { if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault(); }}>
            {checking ? 'Checking…' : quote || source ? initial ? 'Save Revision' : 'Issue ' + label : 'Review ' + type}
            <Icon name="arrow" />
          </button>
        </div>
        {!selector && !progress && !error && !next && <small>
          {initial ? 'Save updates ' + initial.number + '.' : 'Save issues a numbered ' + type + '.'}
          {' '}Print and WhatsApp save first. Confirm the recipient before sending.
        </small>}
      </footer>
    </form>}
    {preview && <DraftPreview {...amounts} customer={party} property={site} date={date} end={dueDate} terms={terms}
      lines={lines.filter(l => l.name)} close={() => setPreview(false)} />}
  </section>;
}
