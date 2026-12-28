'use client';

import { useMemo, useState } from 'react';
import type { CatalogItem } from '../../lib/service-catalog';
import { needsCapacity } from '../../lib/catalog-price-mode';
import type { Row } from './document-drafts';
import { catalogRateCents, priceLine } from './document-prices';
import { money, type CommercialDocument } from './documents-types';
import {
  answers, applySelection, capacities, configurable, families, isInstall, locations, objections,
  offerSummary, resolveSlots, selection, selectionProblem, split, supports, supportTip,
  type Answer, type Family, type Location, type Selection, type Start, type Support,
} from './guided-items';
import { guidedMatches } from './guided-catalog';
import s from './guided-selector.module.css';

export function QuickItems({ open, disabled, onOpen }: {
  open?: Family; disabled: boolean; onOpen: (f: Family) => void;
}) {
  return <div className={s.options} role="group" aria-label="Quick items">
    {(Object.keys(families) as Family[]).map(f =>
      <button key={f} type="button" aria-pressed={f === open} disabled={disabled}
        onClick={() => onOpen(f)}>{families[f]}</button>)}
  </div>;
}

function Count({ name, value, set, min = 0 }: {
  name: string; value: number; set: (n: number) => void; min?: number;
}) {
  return <div className={s.count}>
    <button type="button" aria-label={'Subtract ' + name} disabled={value <= min} onClick={() => set(value - 1)}>−</button>
    <input aria-label={name} type="number" min={min} max={999} step={1} inputMode="numeric"
      value={value || ''} placeholder="0" onChange={e => set(Math.min(999, Math.max(0, Math.trunc(Number(e.target.value)))))} />
    <button type="button" aria-label={'Add ' + name} disabled={value >= 999} onClick={() => set(value + 1)}>+</button>
  </div>;
}

function Decision({ name, value, update, coating = false, price }: {
  name: string; value: Answer; update: (a: Answer) => void; coating?: boolean; price?: string;
}) {
  const declined = Object.hasOwn(objections, value);
  return <div className={s.offer}>
    <div><b>{name}</b>{price && <span> · {price} each</span>}
      <small>{coating ? 'Offer salt-air protection in the workshop.' : 'Why did the customer keep the standard brackets?'}</small>
    </div>
    <div className={s.options}>
      {coating && <button type="button" aria-pressed={value === 'accepted'} onClick={() => update('accepted')}>Accepted</button>}
      <select aria-label={name + ' decline reason'} value={declined ? value : ''}
        data-chosen={declined} onChange={e => update(e.target.value as Answer)}>
        <option value="" disabled>Declined · reason</option>
        {Object.entries(objections).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
      </select>
      <button type="button" aria-pressed={value === 'pending'} onClick={() => update('pending')}>Pending</button>
      {coating && <button type="button" aria-pressed={value === 'not_applicable'} onClick={() => update('not_applicable')}>N/A</button>}
    </div>
  </div>;
}

export function GuidedSelector({ start, catalog, rows, onApply, onClose }: {
  start: Start; catalog: CatalogItem[]; rows: Row[]; onApply: (rows: Row[]) => void; onClose: () => void;
}) {
  const [v, set] = useState(() => selection(start, rows, catalog));
  const [error, setError] = useState('');
  const f = v.family, unit = configurable(f), sale = f === 'sale', maintenance = split(f);
  const btu = Number(Object.keys(v.sizes)[0]);
  const slots = useMemo(() => resolveSlots(v, catalog), [v, catalog]);
  const issue = selectionProblem(v, slots);
  const coating = useMemo(() => sale && btu ? guidedMatches(catalog, { kind: 'coating', btu }) : [], [catalog, sale, btu]);
  const rate = coating.length === 1 ? catalogRateCents(coating[0], String(btu)) : null;
  function update(patch: Partial<Selection>, clear: string[] = []) {
    setError('');
    const picks = { ...v.picks };
    for (const key of clear) delete picks[key];
    set({ ...v, picks, ...patch });
  }
  function apply() {
    try { onApply(applySelection(start, v, slots, rows)); }
    catch (e) { setError(e instanceof Error ? e.message : 'Review the selected items.'); }
  }
  const total = slots.reduce<number | null>((amount, slot) => {
    const original = start.copy ? undefined : start.row && rows.find(r => (r.key === start.row?.key ||
      !!r.guided && r.guided.group === start.row?.guided?.group) && r.catalogItemId === slot.item?.id &&
      (r.guided?.role || 'main') === slot.role);
    const { totalCents } = priceLine(slot.item, { quantity: String(slot.qty), btu: String(slot.btu || ''),
      discount: original?.discount || '', discountMode: original?.discountMode });
    return amount === null || totalCents === null ? null : amount + totalCents;
  }, 0);
  return <div className={s.box} role="group" aria-label="Configure items">
    <div className={s.bar}><strong>{families[f]}{!unit && !maintenance && ' · Deep Cleaning'}</strong>
      <button className={s.link} type="button" onClick={onClose}>Close selector</button>
    </div>
    {(maintenance || unit) && <div className={s.line}>
      <b>Capacity (BTU)</b>
      <div className={s.options}>
        {capacities.slice(0, unit ? 6 : 5).map(n => v.multiple ?
          <div key={n} className={s.size}><b>{n / 1000}K</b>
            <Count name={n / 1000 + 'K units'} value={v.sizes[n] || 0} set={q => update({ sizes: { ...v.sizes, [n]: q } })} /></div> :
          <button key={n} type="button" aria-pressed={btu === n}
            onClick={() => { if (n !== btu) update({ sizes: { [n]: 1 },
              picks: sale && v.picks.main ? { main: v.picks.main } : {}, coating: 'pending',
              support: undefined, upgrade: 'pending', conduit: 0, removal: 0 }); }}>{n / 1000}K</button>)}
        {maintenance && <button type="button" aria-pressed={v.multiple} onClick={() =>
          update({ multiple: !v.multiple, sizes: v.multiple ? {} : btu ? { [btu]: v.qty } : {}, qty: 1, picks: {} })}>Multiple sizes</button>}
      </div>
    </div>}
    {sale && !!btu && <Decision name="Anti-corrosive coating" value={v.coating} coating
      price={rate === null ? undefined : money(rate)} update={coating => update({ coating }, ['coating'])} />}
    {unit && <div className={s.line}><b>Installation</b>
      <div className={s.options}>{(['none', 'standard', 'extended'] as const).map(k => k === 'none' && !sale ? null :
        <button key={k} type="button" aria-pressed={v.installation === k} onClick={() => {
          if (v.installation !== k) update({ installation: k, ...(k === 'none' ? { location: undefined, removal: 0 } : {}) },
            sale ? ['installation', 'removal'] : ['main', 'removal']);
        }}>{k === 'none' ? 'No installation' : k === 'standard' ? 'Standard · back-to-back' : 'Extended'}</button>)}</div>
    </div>}
    {(maintenance || isInstall(v)) && <div className={s.line}><b>Outdoor location</b>
      <div className={s.options}>{(Object.keys(locations) as Location[]).map(k => maintenance && k === 'flat_roof' ? null :
        <button key={k} type="button" aria-pressed={v.location === k} onClick={() => {
          if (v.location !== k) update({ location: k, ...(unit ? { support: undefined, upgrade: 'pending' } : {}) },
            ['support', 'installation', ...(sale ? [] : ['main']), ...Object.keys(v.picks).filter(key => key.startsWith('split'))]);
        }}>{locations[k]}</button>)}</div>
    </div>}
    {unit && !!btu && <>
      <div className={s.line}><b>Support</b><div>
        <div className={s.options}>{(Object.keys(supports) as Support[]).map(k =>
          <button key={k} type="button" aria-pressed={v.support === k} onClick={() => {
            if (v.support !== k) update({ support: k, upgrade: 'pending' }, ['support']);
          }}>{supports[k]}{k === 'heavy' && <span className={s.upgrade}>Upgrade</span>}</button>)}</div>
        <small>{supportTip(v)}</small>
      </div></div>
      {v.support === 'standard' && <Decision name="Heavy Duty upgrade" value={v.upgrade}
        update={upgrade => update({ upgrade })} />}
      <div className={s.line}><b>Extras</b><div className={s.options}>
        Kabelgoot <Count name="Kabelgoot quantity" value={v.conduit} set={conduit => update({ conduit })} />
        {isInstall(v) && <>Remove old AC <Count name="Removal quantity" value={v.removal} set={removal => update({ removal })} /></>}
      </div></div>
      {v.installation === 'extended' && <small>Check the route and access. Add extra materials by meter or piece with Add line. No automatic surcharges.</small>}
    </>}
    {slots.map(slot => {
      const amount = slot.item && catalogRateCents(slot.item, slot.btu ? String(slot.btu) : '');
      const manual = slot.item && !slot.matches.includes(slot.item);
      return <div className={s.line} key={slot.key}><b>{slot.label} × {slot.qty}</b>
        {slot.options.length ? <div className={s.match}>
          <select aria-label={slot.label + ' catalog item'} value={slot.item?.id || ''}
            onChange={e => update({ picks: { ...v.picks, [slot.key]: e.target.value } })}>
            <option value="" disabled>Select catalog item</option>
            {slot.options.map(item => <option key={item.id} value={item.id}>
              {item.name}{item.sku ? ' · ' + item.sku : ''}{slot.matches.includes(item) ? '' : ' · Verify fit'}
            </option>)}
          </select>
          {slot.item && <strong>{amount == null ? 'On review' : money(amount)}</strong>}
          {manual && <small>Generic or manually selected item. Verify the scope, fit and price before adding.</small>}
        </div> : <span className={s.warning}>No matching active item. Check Services &amp; Products or use the regular search.</span>}
      </div>;
    })}
    {error && <p className={s.warning} role="alert">{error}</p>}
    <div className={s.finish}>
      {!v.multiple && <div className={s.options}>Qty <Count min={1} name="Group quantity" value={v.qty} set={qty => update({ qty })} /></div>}
      <strong aria-live="polite">{issue || (total === null ? 'Final price on review' : money(total))}</strong>
      <button type="button" className={s.apply} disabled={!!issue} onClick={apply}>
        {start.row && !start.copy ? 'Apply changes' : 'Add selection'}</button>
    </div>
  </div>;
}

export function OfferHistory({ records, single = false }: { records: CommercialDocument[]; single?: boolean }) {
  const counts = useMemo(() => offerSummary(records), [records]);
  const rows = records.flatMap(doc => (doc.lines || []).filter(l => l.guided?.role === 'main'));
  if (!rows.length) return null;
  return <details className={s.history}>
    <summary>Internal · Add-on history</summary>
    {single ? rows.map(({ id, label, quantity, guided: g }) => <p key={id}>
      <b>{label} × {quantity}</b>{g?.coating && ' · Coating: ' + answers[g.coating]}
      {g?.support && ' · ' + supports[g.support]}{g?.upgrade && ' · Heavy Duty: ' + answers[g.upgrade]}
    </p>) : <>
      <small>Units on the {records.length} loaded documents. Invoices converted from estimates are counted only in Estimates.</small>
      {(['coating', 'upgrade'] as const).map(k => {
        const c = counts[k];
        return <p key={k}><strong>{k === 'coating' ? 'Anti-corrosive coating' : 'Heavy Duty upgrade'}</strong>
          {' · Accepted ' + c.accepted + ' · Declined ' + (c.budget + c.unwanted + c.already_covered) +
            ' · Pending ' + c.pending + ' · N/A ' + c.not_applicable}
          <small>Over budget {c.budget} · Not interested {c.unwanted} · Already has it {c.already_covered}</small>
        </p>;
      })}
    </>}
  </details>;
}
