import type { InventoryItem, InventoryRoll } from './inventory-authority';
import { isMeterUnit, isPieceUnit } from '../../../functions/inventoryUnits.js';

const millis = (value: number) => Math.round(value * 1000);

export function meteredProduct(item: InventoryItem) {
  return item.itemKind === 'product' && item.inventoryUse === 'material' && isMeterUnit(item.unit);
}

export function rollAvailable(roll: InventoryRoll) {
  const reserved = roll.reservedQuantity ?? (roll.reservationId ? roll.remaining : 0);
  return Math.max(0, millis(roll.remaining) - millis(reserved)) / 1000;
}

// The base quantity already includes all rolls. Only the unreserved remainder
// outside those rolls may be entered manually as loose stock.
export function stockByRoll(item: InventoryItem, locationId: string) {
  const balance = item.balances?.[locationId];
  const rolls = (item.rolls ?? []).filter(roll => roll.locationId === locationId && roll.remaining > 0);
  const available = Math.max(0, millis(balance?.onHand ?? 0) - millis(balance?.reserved ?? 0));
  const inRolls = rolls.reduce((total, roll) => total + millis(rollAvailable(roll)), 0);
  return { rolls, available: available / 1000, looseAvailable: Math.max(0, available - inRolls) / 1000 };
}

export function stockUnitLabel(unit?: string) {
  return isMeterUnit(unit) ? 'm' : isPieceUnit(unit) ? 'ea' : unit?.trim() ?? '';
}

export function rollLabel(roll: InventoryRoll) {
  return roll.remaining + ' of ' + roll.capacity + ' m · ' + roll.id;
}
