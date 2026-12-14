'use client';
import { useEffect, useState } from 'react';
import { money, type Expense } from './accounting-model';
import { isMeterUnit, pendingUnits, receivedUnits, supplierReceiptUnits } from './supplier-bill-model';
import { errorText } from './accounting-shell';
import { getInventorySnapshot, type InventoryItem, type InventoryLocation } from '@/lib/inventory-authority';
import styles from './accounting.module.css';

export function StockReceiptForm({
  expense,
  line,
  disabled,
  submit,
  cancel,
}: {
  expense: Expense;
  line: Expense['lines'][number];
  disabled: boolean;
  submit: (data: object) => void;
  cancel: () => void;
}) {
  const [items, setItems] = useState<InventoryItem[] | null>(null);
  const [locations, setLocations] = useState<InventoryLocation[]>([]);
  const [selection, setSelection] = useState('');
  const [locationId, setLocationId] = useState('');
  const [quantity, setQuantity] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    getInventorySnapshot()
      .then((snapshot) => {
        if (!active) return;
        setItems(snapshot.items.filter((item) => item.active !== false));
        const current = snapshot.locations.filter((l) => l.active && !l.readOnly && l.type !== 'legacy');
        setLocations(current);
        if (current.some((l) => l.id === 'WH-MAIN')) setLocationId('WH-MAIN');
      })
      .catch((e) => {
        if (active) setError(errorText(e));
      });
    return () => {
      active = false;
    };
  }, []);
  const item = items?.find((record) => record.itemKind + '/' + record.id === selection);
  return (
    <form
      className={styles.panel}
      onSubmit={(e) => {
        e.preventDefault();
        if (!item || !locationId) return;
        const raw = quantity.trim().replace(',', '.');
        if (
          !/^\d+(?:\.\d{1,3})?$/.test(raw) ||
          Number(raw) <= 0 ||
          (item.itemKind === 'product' && !Number.isSafeInteger(Number(raw)))
        ) {
          setError('Indica unidades enteras para productos y hasta tres decimales para materiales.');
          return;
        }
        submit({
          expenseId: expense.id,
          lineId: line.lineId,
          expectedExpenseVersion: expense.version,
          itemKind: item.itemKind,
          itemId: item.id,
          locationId,
          quantity: Number(raw),
        });
      }}
    >
      <h2>Recepción física de mercancía</h2>
      <p>
        {expense.supplier} · {expense.reference} · {line.description}
      </p>
      <p className={styles.hint}>
        Confirma toda la cantidad recibida de esta línea. La recepción registra una entrada de stock y cierra
        las correcciones del comprobante.
      </p>
      {error && (
        <p role="alert" className={styles.error}>
          {error}
        </p>
      )}
      {!items && !error && <p role="status">Cargando artículos y ubicaciones…</p>}
      <fieldset disabled={disabled}>
        <div className={styles.fields}>
          <label>
            Artículo físico
            <select required value={selection} onChange={(e) => setSelection(e.target.value)}>
              <option value="">Seleccionar artículo</option>
              {items?.map((i) => (
                <option key={i.itemKind + '/' + i.id} value={i.itemKind + '/' + i.id}>
                  {i.sku ? i.sku + ' · ' : ''}
                  {i.name} · {i.itemKind === 'product' ? 'Producto' : 'Material'}
                </option>
              ))}
            </select>
          </label>
          <label>
            Ubicación
            <select required value={locationId} onChange={(e) => setLocationId(e.target.value)}>
              <option value="">Seleccionar ubicación</option>
              {locations.map((l) => (
                <option value={l.id} key={l.id}>
                  {l.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Cantidad recibida{item?.unit ? ' · ' + item.unit : ''}
            <input
              inputMode="decimal"
              required
              value={quantity}
              onChange={(e) => setQuantity(e.target.value)}
            />
          </label>
        </div>
        <div className={styles.actions}>
          <button type="button" onClick={cancel}>
            Cancelar
          </button>
          <button className={styles.primary} disabled={!item || !locationId}>
            Confirmar entrada a stock
          </button>
        </div>
      </fieldset>
    </form>
  );
}


export function SupplierStockReceiptForm({
  expense, line, disabled, submit, cancel,
}: {
  expense: Expense;
  line: Expense['lines'][number];
  disabled: boolean;
  submit: (data: object) => void;
  cancel: () => void;
}) {
  const pending = pendingUnits(expense, line);
  const roll = line.purchase?.rollLength;
  const pack = line.purchase?.packSize;
  const [quantity, setQuantity] = useState(() => String(roll ? Math.min(1000, pending / roll) : pack ? pending / pack : pending));
  const [error, setError] = useState('');
  const purchase = line.purchase;
  if (!purchase) return null;
  const reference = purchase.presentationOf ? expense.lines[purchase.presentationOf - 1]?.purchase : null;
  const roundedPack = pack && purchase.packLandedCostCents != null &&
    BigInt(purchase.packLandedCostCents) !== BigInt(purchase.unitLandedCostCents) * BigInt(pack);
  return (
    <form className={styles.panel} onSubmit={e => {
      e.preventDefault();
      let units;
      try { units = supplierReceiptUnits(purchase, pending, quantity); }
      catch (err) { setError(errorText(err)); return; }
      submit({ expenseId: expense.id, expectedExpenseVersion: expense.version, lineId: line.lineId,
        itemId: purchase.itemId, itemKind: purchase.itemKind, locationId: 'WH-MAIN', quantity: units });
    }}>
      <h2>Recibir en depósito principal</h2>
      <p>{expense.supplier} · {expense.reference} · {line.description}</p>
      <p className={styles.hint}>Facturado {purchase.quantity} · Recibido {receivedUnits(expense, line.lineId)} · Pendiente {pending} {purchase.unit}</p>
      <fieldset disabled={disabled}>
        <label>{roll ? 'Rollos recibidos de ' + roll + ' m'
          : pack ? 'Empaques recibidos de ' + pack + ' piezas' : 'Cantidad que llegó al depósito (' + purchase.unit + ')'}
          <input required inputMode={roll || pack ? 'numeric' : 'decimal'} value={quantity} onChange={e => {setError(''); setQuantity(e.target.value);}} />
        </label>
        {(pack || reference && !roll) && <p className={styles.hint}>
          Esta recepción fijará el costo de reposición de {isMeterUnit(purchase.unit) ? 'los metros sueltos' : 'las piezas sueltas'}.
          {roundedPack && purchase.packLandedCostCents != null && <>
            {' '}El costo unitario de {money(purchase.unitLandedCostCents)} está redondeado. La reposición se calcula
            con {money(purchase.packLandedCostCents)} por {pack} piezas.
          </>}
          {reference && reference.unitLandedCostCents !== purchase.unitLandedCostCents &&
            <> La presentación base de esta factura cuesta {money(reference.unitLandedCostCents)} por {isMeterUnit(purchase.unit) ? 'metro' : 'pieza'}.</>}
        </p>}
        {pack && <p className={styles.hint}>Pendientes {pending / pack} empaques.
          {/^[0-9]+$/.test(quantity) && Number(quantity) > 0 && Number(quantity) * pack <= pending &&
            ' Entrarán ' + (Number(quantity) * pack) + ' piezas al depósito. Quedarán ' + (pending - Number(quantity) * pack) + ' piezas por recibir.'}
        </p>}
        {roll && <p className={styles.hint}>
          Pendientes {pending / roll} rollos.
          {/^[0-9]+$/.test(quantity) && Number(quantity) > 0 && Number(quantity) <= 1000 && Number(quantity) * roll <= pending &&
            ' Entrarán ' + (Number(quantity) * roll) + ' m al depósito. Quedarán ' + (pending - Number(quantity) * roll) + ' m por recibir.'}
        </p>}
        {error && <p role="alert" className={styles.error}>{error}</p>}
        <div className={styles.actions}>
          <button type="button" onClick={cancel}>Cancelar</button>
          <button className={styles.primary}>Confirmar recepción</button>
        </div>
      </fieldset>
    </form>
  );
}
