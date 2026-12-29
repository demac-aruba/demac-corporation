'use client';

import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  AirVent, ArrowRight, Axis3d, Brackets, Check, ChevronDown, CircleArrowRight, CircleArrowUp,
  Clock3, Gauge, Lightbulb, MapPin, PackagePlus, Plus, ShieldCheck, Snowflake, Trash2, Wrench, X,
} from 'lucide-react';
import type { CatalogItem } from '../../lib/service-catalog';
import type { Row } from './document-drafts';
import { catalogRateCents } from './document-prices';
import { money } from './documents-types';
import {
  capacities, coatingLabel, configurable, families, installationFloors, isInstall, kabelgootKit, locations, objections,
  pieceSupport, selection, slotResolver, split, supportPieces, supports, supportTip,
  type Answer, type Family, type Selection, type Slot, type Start, type Support,
} from './guided-items';
import { guidedMatches } from './guided-catalog';
import { MountArt } from './selector-art';
import { Count, OutdoorQuantities } from './guided-quantities';
import { applyGroups, groupName, putGroup, reviewGroups, sizeOf, splitId, splitQuantity, type Group } from './guided-basket';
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

function Progress({ v, hasSize, located }: { v: Selection; hasSize: boolean; located: boolean }) {
  const steps = [{ label: 'Capacity', done: hasSize }];
  if (v.family === 'sale') steps.push({ label: 'Coating', done: v.coating !== 'pending' });
  if (split(v.family)) steps.push({ label: 'Location', done: located });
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
          <span>{(!split(family) && (!item || qty !== 1)) && <small>{label} × {qty}</small>}
            {item ? item.name : 'Select catalog item'}{manual && item.sku && ' · ' + item.sku}</span>
          <ChevronDown size={16} aria-hidden />
          <select aria-label={label + ' catalog item'} value={item?.id || ''} onChange={e => choose(e.target.value)}>
            <option value="" disabled>Select catalog item</option>
            {slot.options.map(i => <option key={i.id} value={i.id}>
              {i.name}{i.sku ? ' · ' + i.sku : ''}{slot.matches.includes(i) ? '' : ' · Verify fit'}
            </option>)}
          </select>
        </label>
        {manual && <small>Verify scope and price for this item.</small>}
      </div>
      {item && <b>{amount === null ? 'On review' : money(amount)}</b>}
    </> : <span className={s.warning}>{role !== 'main' && label + ' · '}No matching active item. Check Services &amp; Products.</span>}
  </div>;
}

type View = { multiple?: boolean; size?: number; active?: string };
export function GuidedSelector({ start, catalog, rows, onApply, onClose, onOpen }: {
  start: Start & { minimized?: boolean }; catalog: CatalogItem[]; rows: Row[]; onApply: (rows: Row[]) => void;
  onClose: (keep?: boolean) => void; onOpen: (family: Family) => void;
}) {
  const [groups, setGroups] = useState<Group[]>(() =>
    start.row ? [{ ...selection(start, rows, catalog), id: start.row.key }] : []);
  const [views, setViews] = useState<Partial<Record<Family, View>>>({});
  const [error, setError] = useState('');
  const f = start.family, unit = configurable(f), sale = f === 'sale', maintenance = split(f);
  const view = views[f] || {};
  const multiple = !!view.multiple;
  const here = groups.filter(g => g.family === f);
  const current = here.find(g => g.id === view.active) ?? (view.active === 'new' ? undefined : here[0]);
  const v = current || selection({ family: f }, [], []);
  const btu = maintenance ? view.size : sizeOf(v);
  const sizes = sale && btu !== 9000 ? capacities.slice(1) : capacities.slice(0, unit ? 6 : 5);
  const resolve = useMemo(() => slotResolver(catalog), [catalog]);
  const { entries, problem, total } = useMemo(() => reviewGroups(groups, resolve, rows, start),
    [groups, resolve, rows, start]);
  const tray = useRef<HTMLDivElement>(null);
  const previousLength = useRef(0);
  useLayoutEffect(() => {
    // Reveal a newly added group without moving the page or interrupting edits.
    if (tray.current && groups.length > previousLength.current)
      tray.current.scrollTop = tray.current.scrollHeight;
    previousLength.current = groups.length;
  }, [groups.length]);
  const issue = problem ? groupName(problem.group) + ' · ' + problem.issue : '';
  const slots = entries.find(e => e.group === current)?.slots || [];
  // Preview the same eligible item as the selector without putting a charge in the basket.
  const kit = unit && btu && kabelgootKit(v, (v.conduit ? slots : resolve({ ...v, conduit: 1 }))
    .find(slot => slot.role === 'conduit')?.item);
  const coating = useMemo(() => sale && btu ? guidedMatches(catalog, { kind: 'coating', btu }) : [], [catalog, sale, btu]);
  const treatment = slots.find(slot => slot.role === 'coating')?.item || (coating.length === 1 ? coating[0] : undefined);
  const rate = treatment ? catalogRateCents(treatment, String(btu)) : null;
  const equipment = sale && slots.find(slot => slot.role === 'main')?.item;
  const title = (equipment && equipment.name.replace(/\s+\d+(?:,000|K)\s*(?:BTU)?$/i, '')) || families[f];
  const Icon = sale ? AirVent : f === 'install' ? Wrench : Snowflake;

  function show(patch: View, family = f) {
    setViews(old => ({ ...old, [family]: { ...old[family], ...patch } }));
  }
  function saveGroup(group: Group) {
    setError('');
    setGroups(old => putGroup(old, group));
  }
  function update(patch: Partial<Selection>, clear: string[] = []) {
    const picks = { ...v.picks };
    for (const key of clear) delete picks[key];
    const id = current?.id || crypto.randomUUID();
    saveGroup({ ...v, id, picks, ...patch });
    show({ active: id });
  }
  function chooseSize(n: number) {
    if (maintenance) { show({ size: n, multiple: false }); return; }
    if (btu === n) return;
    if (start.row) {
      update({ sizes: { [n]: 1 }, picks: sale && v.picks.main ? { main: v.picks.main } : {},
        coating: 'pending', support: undefined, previousSupport: undefined, piecesPerUnit: undefined,
        upgrade: 'pending', conduit: 0, removal: 0 });
      return;
    }
    const existing = view.active !== 'new' && here.find(g => sizeOf(g) === n);
    if (existing) { show({ active: existing.id }); return; }
    const id = crypto.randomUUID();
    saveGroup({ ...selection({ family: f }, [], []), id, sizes: { [n]: 1 } });
    show({ active: id });
  }
  function apply() {
    try { onApply(applyGroups(start, entries, rows)); }
    catch (e) { setError(e instanceof Error ? e.message : 'Review the selected items.'); }
  }
  const keep = !start.row && !!groups.length;
  if (start.minimized) return <div className={s.resume}>
    <b>Selection pending · {groups.length}</b>
    <button className={s.link} type="button" onClick={() => onOpen(f)}>Resume selection<ArrowRight size={15} /></button>
  </div>;

  return <div className={s.workspace} role="group" aria-label="Configure items">
    <div className={s.selector} data-split={maintenance}>
      <div className={s.bar}>
        <h2><span className={s.symbol}><Icon size={21} /></span>{families[f]}{!unit && !maintenance && ' · Deep Cleaning'}</h2>
        <button className={s.link} type="button" onClick={() => onClose(keep)}>{keep ? 'Hide' : 'Close'} selector<X size={15} /></button>
      </div>
      {(maintenance || unit) && <>
        <Progress v={v} hasSize={multiple ? !!here.length : !!btu}
          located={here.some(g => multiple || sizeOf(g) === btu)} />
        {unit && !!here.length && !start.row && <div className={s.configs}>
          {here.map((g, i) => <Option key={g.id} active={g === current} onClick={() => show({ active: g.id })}>
            #{i + 1} · {Number(sizeOf(g)) / 1000}K{g.location && ' · ' + locations[g.location]}
          </Option>)}
          <button type="button" className={s.link} onClick={() => show({ active: 'new' })}>
            <Plus size={15} />{sale ? 'Add another AC' : 'Add another installation'}</button>
        </div>}
        <div className={s.capacity}>
          <b className={s.lineTitle}><Gauge size={19} />Capacity (BTU)</b>
          <div className={s.choices}>
            {sizes.map(n =>
              <Option key={n} active={!multiple && btu === n} onClick={() => chooseSize(n)}>{n / 1000}K</Option>)}
            {maintenance && <Option active={multiple} onClick={() => show({
              multiple: !multiple, size: btu || (here[0] && sizeOf(here[0])),
            })}>Multiple sizes</Option>}
          </div>
        </div>
      </>}
      {maintenance && <OutdoorQuantities key={f} multiple={multiple} size={btu}
        quantity={(n, k) => here.find(g => g.id === splitId(f, n, k))?.qty || 0}
        change={(n, k, qty) => {
          setError('');
          setGroups(old => splitQuantity(old, f, n, k, qty));
          show({ size: n });
        }} />}
      {!maintenance && (!unit || !!btu) && <div className={s.row}>
        <b className={s.lineTitle}>{unit ? 'Quantity' : 'Deep Cleaning'}</b>
        <Count name={families[f] + ' units'} value={current?.qty || 0} min={start.row ? 1 : 0} set={qty => update({ qty })} />
      </div>}
      {sale && !!btu && <Decision name={coatingLabel} value={v.coating} coating
        price={rate === null ? undefined : money(rate)} update={coating => update({ coating }, ['coating'])} />}
      {unit && !!btu && <div className={s.row}><b className={s.lineTitle}><Wrench size={19} />Installation</b>
        <div className={s.choices}>{(['none', 'standard', 'extended'] as const).map(k => k === 'none' && !sale ? null :
          <Option key={k} active={v.installation === k} onClick={() => {
            if (v.installation !== k) update({ installation: k, ...(k === 'none' ? { location: undefined, removal: 0 } : {}) },
              sale ? ['installation', 'removal'] : ['main', 'removal']);
          }}>{k === 'none' ? 'No installation' : k === 'standard' ? 'Standard · back-to-back' : 'Extended'}</Option>)}</div>
      </div>}
      {unit && !!btu && isInstall(v) && <div className={s.outdoor}>
        <b className={s.lineTitle}><MapPin size={19} />Outdoor location</b>
        <div className={s.choices}>{installationFloors.map(k =>
          <Option key={k} active={v.location === k} onClick={() => {
            // A floor change requires confirming the support again. Keep its ratio if reselected.
            if (v.location !== k) update({ location: k, previousSupport: v.support ?? v.previousSupport,
              support: undefined, upgrade: 'pending' },
              ['support', 'installation', 'removal', ...(sale ? [] : ['main'])]);
          }}>{locations[k]}</Option>)}</div>
      </div>}
      {unit && !!btu && <>
        <div className={s.bracket}><b className={s.lineTitle}><Brackets size={19} />Support</b>
          <div className={s.mounts}>{(Object.keys(supports) as Support[]).map(k =>
            <button key={k} type="button" aria-pressed={v.support === k} onClick={() => {
              if (v.support !== k) update({ support: k, previousSupport: undefined,
                piecesPerUnit: v.previousSupport === k ? v.piecesPerUnit : undefined, upgrade: 'pending' }, ['support']);
            }}><MountArt support={k} />{supports[k]}{k === 'heavy' && <span className={s.upgrade}>Upgrade</span>}
              {v.support === k && <Selected />}</button>)}</div>
          <small className={s.tip}><Lightbulb size={16} />{supportTip(v)}</small>
        </div>
        {pieceSupport(v.support) && <div className={s.row}>
          <b className={s.lineTitle}>{v.support === 'rubber' ? 'Rubber supports' : 'PVC risers'} per unit</b>
          <Count name="Support pieces per unit" min={1} value={supportPieces(v)}
            set={piecesPerUnit => update({ piecesPerUnit })} />
          <small>{v.qty * supportPieces(v)} total</small>
        </div>}
        {v.support === 'standard' && <Decision name="Heavy Duty upgrade" value={v.upgrade}
          update={upgrade => update({ upgrade })} />}
        <div className={s.row}><b className={s.lineTitle}><PackagePlus size={19} />Extras</b>
          <div className={s.extras}>Kabelgoot <Count name="Kabelgoot quantity" value={v.conduit} set={conduit => update({ conduit })} /></div>
          {isInstall(v) && <div className={s.extras}>Remove old AC <Count name="Removal quantity" value={v.removal} set={removal => update({ removal })} /></div>}
          {kit && <div className={s.kit}>
            <small>Kabelgoot is priced per box of 3 × 1 m lengths and accessories.
              {kit.boxes > 0 && ` Extended installation uses 2 boxes per AC (${kit.boxes} total).`}</small>
            {kit.canApply &&
              <button className={s.link} type="button" onClick={() => update({ conduit: kit.boxes })}>Use 2 boxes per AC</button>}
          </div>}
        </div>
        {v.installation === 'extended' && <small>Check the route and access. Add extra materials by meter or piece with Add line. No automatic surcharges.</small>}
      </>}
    </div>
    <div className={s.summary}>
      <div className={s.hero}>
        <div><span>{sale ? 'Equipment' : maintenance ? 'Split unit' : 'Service'}</span><h3>{title}</h3>
          <small>{multiple ? 'Multiple sizes' : btu ? btu.toLocaleString('en-US') + ' BTU'
            : unit || maintenance ? 'Select capacity' : 'Deep Cleaning'}</small></div>
        <img src={'/commercial/' + (unit || maintenance ? 'ac' : art[f]) + '.svg'} alt="" />
      </div>
      <div className={s.tray}>
        <div className={s.trayHeading}>
          <h3>Selection summary</h3>
          {!!groups.length && <small>{groups.length} {groups.length === 1 ? 'selection' : 'selections'}</small>}
        </div>
        {entries.length ? <div ref={tray} className={s.entries}>{entries.map(({ group, slots: lines, amounts, issue: problemText }) => {
          const isUnit = configurable(group.family);
          const siblings = isUnit ? groups.filter(g => g.family === group.family) : [];
          const number = siblings.length > 1 ? ' #' + (siblings.indexOf(group) + 1) : '';
          const name = groupName(group) + number;
          const size = sizeOf(group);
          return <div key={group.id} className={s.entry} role="group" aria-label={name}>
            <div className={s.entryHead}>
              <div>
                <b>{families[group.family]}{number}</b>
                <small>{[size && size / 1000 + 'K',
                  group.location && locations[group.location], !isUnit && !split(group.family) && 'Deep Cleaning'].filter(Boolean).join(' · ')}</small>
              </div>
              <Count name={name + ' quantity'} value={group.qty} min={start.row ? 1 : 0}
                set={qty => saveGroup({ ...group, qty })} />
              {!start.row && <button type="button" className={s.remove} aria-label={'Remove ' + name}
                onClick={() => saveGroup({ ...group, qty: 0 })}><Trash2 size={16} /></button>}
            </div>
            {isUnit && group !== current && <button type="button" className={s.link} onClick={() => {
              show({ active: group.id }, group.family);
              onOpen(group.family);
            }}>{problemText || 'Edit configuration'}<ArrowRight size={14} /></button>}
            {lines.map((slot, i) =>
              <CatalogChoice key={slot.key} slot={slot} amount={amounts[i]} family={group.family}
                choose={id => saveGroup({ ...group, picks: { ...group.picks, [slot.key]: id } })} />)}
          </div>;
        })}</div> :
          <div className={s.empty}><span className={s.symbol}><Icon size={22}/></span>
            {unit ? 'Choose a capacity to get started.' : maintenance
              ? 'Select the quantity for each capacity and outdoor location.' : 'Enter the number of units to clean.'}</div>}
        <div className={s.sum} aria-live="polite">
          <b>{issue ? 'Subtotal' : 'Selection total'}</b>
          <strong>{!entries.some(entry => entry.slots.length) ? '—' : total === null ? 'Final price on review' : money(total)}</strong>
        </div>
        {issue && <small className={s.tip} role="status"><CircleArrowRight size={16} />{issue}</small>}
        {error && <p className={s.warning} role="alert">{error}</p>}
        <button type="button" className={s.apply} disabled={!!issue || !entries.length} onClick={apply}>
          {start.row && !start.copy ? 'Apply changes' : 'Add selection'}<ArrowRight size={18} /></button>
      </div>
    </div>
  </div>;
}
