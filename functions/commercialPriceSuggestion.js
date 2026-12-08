'use strict';

// All amounts are cents and all rates are basis points of the selling price.
function suggestedPriceCents(costCents, ratesBps) {
  const denominator = 10000n;
  const costShare = denominator - ratesBps.reduce((sum, rate) => sum + rate, 0n);
  if (costCents < 0n || ratesBps.some(rate => rate < 0n) || costShare <= 0n)
    throw new RangeError('El costo y los porcentajes deben permitir cubrir la reposición.');
  let price = (costCents * denominator + costShare - 1n) / costShare;
  // Reserve each fund to whole cents, as it will be on an issued invoice.
  // Raising the price by 10,000 cents always increases coverage by costShare.
  while (price - ratesBps.reduce((sum, rate) => sum + (price * rate + 5000n) / denominator, 0n) < costCents)
    price++;
  return price;
}

module.exports = { suggestedPriceCents };
