export function invoiceDueDate(date: string, terms?: string): string;
export function billingName(client: {
  billingName?: string; legalName?: string; company?: string;
  companyName?: string; name?: string; displayName?: string;
}): string;
