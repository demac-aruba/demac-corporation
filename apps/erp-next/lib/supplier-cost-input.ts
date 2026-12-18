// Input convenience only: the costing engine still receives one decimal amount.
// Match its existing limits (nine integer digits, two decimals, no grouping).
export function totalSupplierCostInput(raw: string): string {
  if (!raw.includes('+')) return raw;
  if (raw.length > 240) throw new Error('The sum is too long (maximum 240 characters).');
  let cents = 0n;
  for (const part of raw.split('+')) {
    const value = part.trim().replace(',', '.');
    if (!/^\d{1,9}(?:\.\d{1,2})?$/.test(value)) {
      throw new Error('Separate amounts with +. Use up to two decimal places and omit thousands separators.');
    }
    const [whole, fraction = ''] = value.split('.');
    cents += BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
  }
  if (cents > 99999999999n) throw new Error('The total cannot exceed 999999999.99.');
  return (cents / 100n).toString() + '.' + (cents % 100n).toString().padStart(2, '0');
}
