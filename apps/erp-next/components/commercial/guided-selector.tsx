'use client';

import { useMemo, useState, type ReactNode } from 'react';
import {
  AirVent, ArrowRight, Axis3d, Brackets, Check, ChevronDown, CircleArrowRight, CircleArrowUp,
  Clock3, Gauge, Lightbulb, MapPin, Minus, PackagePlus, Plus, ShieldCheck, Snowflake, Wrench, X,
} from 'lucide-react';
import type { CatalogItem } from '../../lib/service-catalog';
import type { Row } from './document-drafts';
import { catalogRateCents, priceLine } from './document-prices';
import { money } from './documents-types';
import {
  applySelection, capacities, configurable, families, isInstall, locations, objections,
  resolveSlots, selection, selectionProblem, split, supports, supportTip,
  type Answer, type Family, type Location, type Selection, type Slot, type Start, type Support,
} from './guided-items';
import { guidedMatches } from './guided-catalog';
import { FloorArt, MountArt } from './selector-art';
import s from './guided-selector.module.css';

export { OfferHistory } from './offer-history';

const art: Record<Family, string> = {
  standard: 'standard', deep: 'deep', sale: 'sale', install: 'install',
  cassette: 'cassette', floor_ceiling: 'ceiling', air_handler: 'handler',
};

function Selected() {
  return <span aria-hidden="true" className={s.checked}><Check size={12} strokeWidth={3} /></span>;
}

export function QuickItems({ open, disabled, onOpen }: {
  open?: Family; disabled: boolean; onOpen: (f: Family) => void;
}) {
  return <div className={s.cards} role="group" aria-label="Quick items">
    {(Object.keys(families) as Family[]).map(f =>
      <button key={f} type="button" data-art={art[f]} aria-pressed={f === open} disabled={disabled}
        onClick={() => onOpen(f)}>
        <img src={'/commercial/' + art[f] + '.svg'} width={45} height={38} alt="" />
        {families[f]}{f === open && <Selected />}
      </button>)}
  </div>;
}

function Count({ name, value, set, min = 0 }: {
  name: string; value: number; set: (n: number) => void; min?: number;
}) {
  return <div className={s.count}>
    <button type="button" aria-label={'Subtract ' + name} disabled={value <= min} onClick={() => set(value - 1)}><Minus size={15} /></button>
    <input aria-label={name} type="number" min={min} max={999} step={1} inputMode="numeric"
      value={value || ''} placeholder="0" onChange={e => set(Math.min(999, Math.max(0, Math.trunc(Number(e.target.value)))))} />
    <button type="button" aria-label={'Add ' + name} disabled={value >= 999} onClick={() => set(value + 1)}><Plus size={15} /></button>
  </div>;
}

function Decision({ name, value, update, coating = false, price }: {
  name: string; value: Answer; update: (a: Answer) => void; coating?: boolean; price?: string;
}) {
  const declined = Object.hasOwn(objections, value);
  return <div className={s.decision} data-answer={declined ? 'declined' : value}>
    <span className={s.symbol}>{coating ? <ShieldCheck size={24} /> : <CircleArrowUp size={23} />}</span>
    <div><b>{name}</b>
      <small>{coating ? price ? price + ' per unit · Workshop' : 'Offer salt-air protection in the workshop.'
        : 'Why did the customer keep the standard brackets?'}</small>
    </div>
    <div className={s.answers}>
      {coating && <button type="button" aria-pressed={value === 'accepted'} onClick={() => update('accepted')}>
        {value === 'accepted' && <Check size={16} />}Accepted</button>}
      <label className={s.reason}>
        {declined ? objections[value as keyof typeof objections] : 'Declined'}<ChevronDown size={16} />
        <select aria-label={name + ' decline reason'} value={declined ? value : ''}
          onChange={e => update(e.target.value as Answer)}>
          <option value="" disabled>Declined · reason</option>
          {Object.entries(objections).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
        </select>
      </label>
      <button type="button" aria-pressed={value === 'pending'} onClick={() => update('pending')}><Clock3 size={17} />Pending</button>
      {coating && <button type="button" aria-pressed={value === 'not_applicable'} onClick={() => update('not_applicable')}>N/A</button>}
    </div>
  </div>;
}

function Progress({ v, hasSize }: { v: Selection; hasSize: boolean }) {
  const steps = [{ label: 'Capacity', done: hasSize }];
  if (v.family === 'sale') steps.push({ label: 'Coating', done: v.coating !== 'pending' });
  if (split(v.family)) steps.push({ label: 'Location', done: !!v.location });
  else steps.push(
    { label: 'Installation', done: !!v.installation && (!isInstall(v) || !!v.location) },
    { label: 'Support', done: !!v.support && (v.support !== 'standard' || v.upgrade !== 'pending') },
  );
  const next = steps.findIndex(step => !step.done);
  return <ol className={s.progress} aria-label="Selection progress">
    {steps.map(({ label, done }, i) =>
      <li key={label} data-done={done} aria-current={next === i ? 'step' : undefined}>
        <span>{done ? <Check size={15} aria-label="Complete" /> : i + 1}</span>{label}
      </li>)}
  </ol>;
}

function Option({ active, children, onClick }: { active: boolean; children: ReactNode; onClick: () => void }) {
  return <button type="button" className={s.option} aria-pressed={active} onClick={onClick}>
    {active && <Check aria-hidden size={16} strokeWidth={2.6} />}{children}
  </button>;
}

function CatalogChoice({ slot, amount, family, choose }: {
  slot: Slot; amount: number | null; family: Family; choose: (id: string) => void;
}) {
  const { item, role, label, qty } = slot;
  const kind = role !== 'main' ? role : family === 'sale' ? 'equipment' : family === 'install' ? 'installation' : 'service';
  const Icon = { equipment: AirVent, service: Snowflake, installation: Wrench, coating: ShieldCheck,
    support: Axis3d, conduit: PackagePlus, removal: Wrench }[kind];
  const manual = item && !slot.matches.includes(item);
  return <div className={s.trayLine}>
    <span className={s.symbol} data-kind={kind}><Icon size={18} /></span>
    {slot.options.length ? <>
      <div>
        <label className={s.choice}>
          <span>{(!item || qty !== 1 || (split(family) && !item.name.includes(label))) && <small>{label} × {qty}</small>}
            {item ? item.name : 'Select catalog item'}{manual && item.sku && ' · ' + item.sku}</span>
          <ChevronDown size={16} aria-hidden />
          <select aria-label={label + ' catalog item'} value={item?.id || ''} onChange={e => choose(e.target.value)}>
            <option value="" disabled>Select catalog item</option>
            {slot.options.map(i => <option key={i.id} value={i.id}>
              {i.name}{i.sku ? ' · ' + i.sku : ''}{slot.matches.includes(i) ? '' : ' · Verify fit'}
            </option>)}
          </select>
        </label>
        {manual && <small>Generic or manually selected item. Verify the scope, fit and price before adding.</small>}
      </div>
      {item && <b>{amount === null ? 'On review' : money(amount)}</b>}
    </> : <span className={s.warning}>{label} · No matching active item. Check Services &amp; Products or use the regular search.</span>}
  </div>;
}

export function GuidedSelector({ start, catalog, rows, onApply, onClose }: {
  start: Start; catalog: CatalogItem[]; rows: Row[]; onApply: (rows: Row[]) => void; onClose: () => void;
}) {
  const [v, set] = useState(() => selection(start, rows, catalog));
  const [error, setError] = useState('');
  const f = v.family, unit = configurable(f), sale = f === 'sale', maintenance = split(f);
  const sizes = capacities.filter(n => v.sizes[n] > 0);
  const btu = sizes[0];
  const slots = useMemo(() => resolveSlots(v, catalog), [v, catalog]);
  const issue = selectionProblem(v, slots);
  const coating = useMemo(() => sale && btu ? guidedMatches(catalog, { kind: 'coating', btu }) : [], [catalog, sale, btu]);
  const treatment = slots.find(slot => slot.role === 'coating')?.item || (coating.length === 1 ? coating[0] : undefined);
  const rate = treatment ? catalogRateCents(treatment, String(btu)) : null;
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
  function setLocation(k: Location) {
    if (v.location !== k) update({ location: k, ...(unit ? { support: undefined, upgrade: 'pending' } : {}) },
      ['support', 'installation', ...(sale ? [] : ['main']), ...Object.keys(v.picks).filter(key => key.startsWith('split'))]);
  }
  const amounts = slots.map(slot => {
    const original = start.copy ? undefined : start.row && rows.find(r => (r.key === start.row?.key ||
      !!r.guided && r.guided.group === start.row?.guided?.group) && r.catalogItemId === slot.item?.id &&
      (r.guided?.role || 'main') === slot.role);
    const { totalCents } = priceLine(slot.item, { quantity: String(slot.qty), btu: String(slot.btu || ''),
      discount: original?.discount || '', discountMode: original?.discountMode });
    return totalCents;
  });
  const total = amounts.reduce<number | null>((sum, n) => sum === null || n === null ? null : sum + n, 0);
  const equipment = sale && slots.find(slot => slot.role === 'main')?.item;
  const title = (equipment && equipment.name.replace(/\s+\d+(?:,000|K)\s*(?:BTU)?$/i, '')) || families[f];
  const Icon = sale ? AirVent : f === 'install' ? Wrench : Snowflake;

  return <div className={s.workspace} role="group" aria-label="Configure items">
    <div className={s.selector} data-split={maintenance}>
      <div className={s.bar}>
        <h2><span className={s.symbol}><Icon size={21} /></span>{families[f]}{!unit && !maintenance && ' · Deep Cleaning'}</h2>
        <button className={s.link} type="button" onClick={onClose}>Close selector<X size={15} /></button>
      </div>
      {(maintenance || unit) && <>
        <Progress v={v} hasSize={!!btu} />
        <div className={s.capacity}>
          <b className={s.lineTitle}><Gauge size={19} />Capacity (BTU)</b>
          <div className={s.choices}>
            {capacities.slice(0, unit ? 6 : 5).map(n => v.multiple ?
              <div key={n} className={s.size}><b>{n / 1000}K</b>
                <Count name={n / 1000 + 'K units'} value={v.sizes[n] || 0} set={q => update({ sizes: { ...v.sizes, [n]: q } })} /></div> :
              <Option key={n} active={btu === n}
                onClick={() => { if (n !== btu) update({ sizes: { [n]: 1 },
                  picks: sale && v.picks.main ? { main: v.picks.main } : {}, coating: 'pending',
                  support: undefined, upgrade: 'pending', conduit: 0, removal: 0 }); }}>{n / 1000}K</Option>)}
            {maintenance && <Option active={v.multiple} onClick={() =>
              update({ multiple: !v.multiple, sizes: v.multiple ? {} : btu ? { [btu]: v.qty } : {}, qty: 1, picks: {} })}>Multiple sizes</Option>}
          </div>
        </div>
      </>}
      {sale && !!btu && <Decision name="Anti-corrosive coating" value={v.coating} coating
        price={rate === null ? undefined : money(rate)} update={coating => update({ coating }, ['coating'])} />}
      {unit && <div className={s.row}><b className={s.lineTitle}><Wrench size={19} />Installation</b>
        <div className={s.choices}>{(['none', 'standard', 'extended'] as const).map(k => k === 'none' && !sale ? null :
          <Option key={k} active={v.installation === k} onClick={() => {
            if (v.installation !== k) update({ installation: k, ...(k === 'none' ? { location: undefined, removal: 0 } : {}) },
              sale ? ['installation', 'removal'] : ['main', 'removal']);
          }}>{k === 'none' ? 'No installation' : k === 'standard' ? 'Standard · back-to-back' : 'Extended'}</Option>)}</div>
      </div>}
      {(maintenance || isInstall(v)) && <div className={maintenance ? s.location : s.outdoor}>
        <b className={s.lineTitle}><MapPin size={19} />Outdoor location</b>
        <div className={maintenance ? s.buildings : s.choices}>{(Object.keys(locations) as Location[]).map(k =>
          maintenance ? k === 'flat_roof' ? null :
            <button key={k} type="button" aria-pressed={v.location === k} onClick={() => setLocation(k)}>
              <FloorArt floor={k} selected={v.location === k} />{locations[k]}{v.location === k && <Selected />}
            </button> :
            <Option key={k} active={v.location === k} onClick={() => setLocation(k)}>{locations[k]}</Option>)}</div>
      </div>}
      {unit && !!btu && <>
        <div className={s.bracket}><b className={s.lineTitle}><Brackets size={19} />Support</b>
          <div className={s.mounts}>{(Object.keys(supports) as Support[]).map(k =>
            <button key={k} type="button" aria-pressed={v.support === k} onClick={() => {
              if (v.support !== k) update({ support: k, upgrade: 'pending' }, ['support']);
            }}><MountArt support={k} />{supports[k]}{k === 'heavy' && <span className={s.upgrade}>Upgrade</span>}
              {v.support === k && <Selected />}</button>)}</div>
          <small className={s.tip}><Lightbulb size={16} />{supportTip(v)}</small>
        </div>
        {v.support === 'standard' && <Decision name="Heavy Duty upgrade" value={v.upgrade}
          update={upgrade => update({ upgrade })} />}
        <div className={s.row}><b className={s.lineTitle}><PackagePlus size={19} />Extras</b>
          <div className={s.extras}>Kabelgoot <Count name="Kabelgoot quantity" value={v.conduit} set={conduit => update({ conduit })} /></div>
          {isInstall(v) && <div className={s.extras}>Remove old AC <Count name="Removal quantity" value={v.removal} set={removal => update({ removal })} /></div>}
        </div>
        {v.installation === 'extended' && <small>Check the route and access. Add extra materials by meter or piece with Add line. No automatic surcharges.</small>}
      </>}
    </div>
    <div className={s.summary}>
      <div className={s.hero}>
        <div><span>{sale ? 'Equipment' : maintenance ? 'Split unit' : 'Service'}</span><h3>{title}</h3>
          <small>{v.multiple ? 'Multiple sizes' : btu ? btu.toLocaleString('en-US') + ' BTU'
            : unit || maintenance ? 'Select capacity' : 'Deep Cleaning'}</small></div>
        <img src={'/commercial/' + (unit || maintenance ? 'ac' : art[f]) + '.svg'} alt="" />
      </div>
      <div className={s.tray}>
        <h3>Selection summary</h3>
        {slots.length ? slots.map((slot, i) =>
          <CatalogChoice key={slot.key} slot={slot} amount={amounts[i]} family={f}
            choose={id => update({ picks: { ...v.picks, [slot.key]: id } })} />) :
          <div className={s.empty}><span className={s.symbol}><Icon size={22}/></span>
            {sale ? 'Choose a capacity to see available equipment.' : f === 'install'
              ? 'Choose capacity, installation and outdoor location to see the rate.'
              : btu ? 'Choose the outdoor location to see the service rate.' : 'Choose capacity and location to see the service rate.'}</div>}
        {!v.multiple && <div className={s.countLine}>Quantity <Count min={1} name="Group quantity" value={v.qty} set={qty => update({ qty })} /></div>}
        <div className={s.sum} aria-live="polite">
          <b>{issue ? 'Subtotal' : 'Selection total'}</b>
          <strong>{!slots.length ? '—' : total === null ? 'Final price on review' : money(total)}</strong>
        </div>
        {issue && <small className={s.tip} role="status"><CircleArrowRight size={16} />{issue}</small>}
        {error && <p className={s.warning} role="alert">{error}</p>}
        <button type="button" className={s.apply} disabled={!!issue} onClick={apply}>
          {start.row && !start.copy ? 'Apply changes' : 'Add selection'}<ArrowRight size={18} /></button>
      </div>
    </div>
  </div>;
}
