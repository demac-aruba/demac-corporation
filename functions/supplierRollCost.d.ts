import type { BillDraft, BillLine, purchaseCost, saleQuote } from './supplierBillCosting';
type Cost = ReturnType<typeof purchaseCost>;
export declare function evaluateRollPurchase(bill: BillDraft, line: BillLine & { unit: string }, rollLength: number): {
  cost: Cost | null;
  roll: { count: number; metres: number; full: Cost } | null;
  quote: ReturnType<typeof saleQuote>;
  error: string;
};
export declare function evaluatePackPurchase(bill: BillDraft, line: BillLine & { unit: string }, packSize: number): {
  cost: Cost | null;
  pack: { count: number; units: number; full: Cost } | null;
  quote: ReturnType<typeof saleQuote>;
  error: string;
};
