'use client';

import { useState } from 'react';
import type { InventoryItem } from '../../lib/inventory-authority';
import { rollAvailable, stockByRoll } from '../../lib/inventory-rolls';
import styles from './consolidated-inventory-workspace.module.css';

export function RollBalances({ item, locationId }: { item: InventoryItem; locationId: string }) {
  const { rolls, looseAvailable } = stockByRoll(item, locationId);
  if (!rolls.length) return null;
  const balances = rolls.map(roll => {
    const available = rollAvailable(roll);
    return <div className={styles.rollBalance} key={roll.id}>
      <span>Rollo · {roll.id}</span>
      <b>{roll.remaining} de {roll.capacity} m</b>
      <progress value={roll.remaining} max={roll.capacity} aria-label={'Saldo del rollo ' + roll.id} />
      {available < roll.remaining && <span>{available} m disponibles · con reserva</span>}
    </div>;
  });
  return <div className={styles.rollBalances}>
    {rolls.length <= 2 ? balances :
      <details><summary>{rolls.length} rollos · ver saldos</summary>{balances}</details>}
    {looseAvailable > 0 && <span>{looseAvailable} m sueltos disponibles</span>}
  </div>;
}

export function RollCountInput({ counts, change, currentCount }: {
  counts: number[];
  change: (value: number[]) => void;
  currentCount: number;
}) {
  const [size, setSize] = useState('50');
  const [amount, setAmount] = useState('1');
  const room = Math.max(0, 1000 - currentCount - counts.length);
  const valid = /^\d+$/.test(size) && +size > 0 && +size <= 100000 &&
    /^\d+$/.test(amount) && +amount > 0 && +amount <= room;
  return <div className={styles.countRolls}>
    <b>Rollos nuevos en este conteo</b>
    <span>Registra los rollos cerrados que aún no figuran en el saldo. Los metros se suman automáticamente.</span>
    <div className={styles.countInputs}>
      <label>Metros por rollo<input type="number" min="1" max="100000" step="1" value={size}
        onChange={e => setSize(e.target.value)} /></label>
      <label>N.º de rollos<input type="number" min="1" max={room} step="1" value={amount}
        onChange={e => setAmount(e.target.value)} /></label>
      <button type="button" disabled={!valid} onClick={() => {
        if (valid) change([...counts, ...Array<number>(+amount).fill(+size)]);
      }}>Agregar</button>
    </div>
    {room === 0 && <span>Se alcanzó el límite de rollos de este artículo.</span>}
    {[...new Set(counts)].map(length => {
      const count = counts.filter(n => n === length).length;
      return <div key={length} className={styles.countSummary}>
        <b>{count} × {length} m = {count * length} m</b>
        <button type="button" aria-label={'Quitar un rollo de ' + length + ' m'}
          onClick={() => change(counts.filter((_, index) => index !== counts.indexOf(length)))}>Quitar uno</button>
      </div>;
    })}
  </div>;
}
