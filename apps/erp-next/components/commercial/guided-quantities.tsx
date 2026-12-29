'use client';

import { useState } from 'react';
import { MapPin, Minus, Plus } from 'lucide-react';
import { capacities, locations, type Location } from './guided-items';
import { FloorArt } from './selector-art';
import s from './guided-selector.module.css';

export function Count({ name, value, set, min = 0 }: {
  name: string; value: number; set: (n: number) => void; min?: number;
}) {
  // Let the operator replace a quantity by typing without deleting a focused
  // summary row between Backspace and the first digit of the new quantity.
  const [blank, setBlank] = useState(false);
  return <div className={s.count}>
    <button type="button" aria-label={'Subtract ' + name} disabled={value <= min} onClick={() => set(value - 1)}><Minus size={15} /></button>
    <input aria-label={name} type="number" min={min} max={999} step={1} inputMode="numeric"
      value={blank ? '' : value || ''} placeholder="0"
      onBlur={() => { if (blank) { setBlank(false); set(min); } }}
      onChange={e => {
        const empty = !e.target.value;
        setBlank(empty);
        if (!empty) set(Math.min(999, Math.max(min, Math.trunc(Number(e.target.value)))));
      }} />
    <button type="button" aria-label={'Add ' + name} disabled={value >= 999} onClick={() => set(value + 1)}><Plus size={15} /></button>
  </div>;
}

const floors = (Object.keys(locations) as Location[]).filter(k => k !== 'flat_roof');
const sizes = capacities.slice(0, 5);

export function OutdoorQuantities({ multiple, size, quantity, change }: {
  multiple: boolean; size?: number;
  quantity: (btu: number, floor: Location) => number;
  change: (btu: number, floor: Location, qty: number) => void;
}) {
  const count = (n: number, floor: Location) => <Count name={n / 1000 + 'K ' + locations[floor] + ' units'}
    value={quantity(n, floor)} set={q => change(n, floor, q)} />;
  return <div className={s.location}>
    <div className={s.locationTitle}>
      <b className={s.lineTitle}><MapPin size={19} />Outdoor location</b>
      <small>{multiple ? 'Enter quantities by capacity and location.' : size
        ? 'Choose one or more locations for ' + size / 1000 + 'K.' : 'Choose a capacity first.'}</small>
    </div>
    {multiple ? <div className={s.matrix}>
      <div className={s.matrixHead}><span>Location</span>{sizes.map(n => <b key={n}>{n / 1000}K</b>)}</div>
      {floors.map(k => <div key={k} className={s.matrixRow}>
        <b><FloorArt floor={k} selected={sizes.some(n => quantity(n, k) > 0)} />{locations[k]}</b>
        {sizes.map(n => <div key={n} className={s.cell} data-selected={quantity(n, k) > 0}>
          <b>{n / 1000}K</b>{count(n, k)}
        </div>)}
      </div>)}
    </div> : <div className={s.buildings}>{floors.map(k => {
      const qty = size ? quantity(size, k) : 0;
      return <div key={k} className={s.floor} data-selected={qty > 0}>
        <button type="button" aria-pressed={qty > 0} disabled={!size || qty >= 999}
          onClick={() => size && change(size, k, qty + 1)}>
          <FloorArt floor={k} selected={qty > 0} />{locations[k]}
        </button>
        {!!size && !!qty && count(size, k)}
      </div>;
    })}</div>}
  </div>;
}
