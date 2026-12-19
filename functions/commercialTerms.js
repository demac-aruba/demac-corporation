'use strict';

// Shared, calendar-only arithmetic. Never infer credit terms from unrelated
// free-text notes or use an estimate's own expiration as the invoice due date.
function invoiceDueDate(date, terms) {
  if (typeof terms !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return '';
  const text = terms.trim();
  const net = /^net[ \t]*(\d{1,3})(?:[ \t]+days?)?$/i.exec(text);
  if (!net && !/^due on receipt$/i.test(text)) return '';
  const day = new Date(date + 'T00:00:00Z');
  if (!Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== date) return '';
  day.setUTCDate(day.getUTCDate() + (net ? Number(net[1]) : 0));
  return day.getUTCFullYear() <= 9999 ? day.toISOString().slice(0, 10) : '';
}

function billingName(client) {
  for (const key of ['billingName', 'legalName', 'company', 'companyName', 'name', 'displayName']) {
    if (typeof client[key] === 'string' && client[key].trim()) return client[key].trim();
  }
  return '';
}

module.exports = { invoiceDueDate, billingName };
