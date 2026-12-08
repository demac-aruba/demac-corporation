function canonicalVanIdFromValue(value: unknown) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return '';
  const compact = raw.toLowerCase().replace(/[^a-z0-9]/g, '');
  const match = compact.match(/^(?:van|v)(\d+)$/);
  return match ? `VAN-${Number(match[1])}` : raw;
}

/**
 * Resolve the operational Van lane without mistaking a legacy Firestore document ID
 * (for example VAN-1783801335935) for the canonical scheduling lane. When the value
 * is an actual Van document ID, the record's human/canonical name (Van 1, Van 2, ...)
 * owns the lane identity. Direct references such as VAN-1 or future VAN-5 remain valid.
 */
export function canonicalVanId(value: unknown, vans: readonly { id: string; name?: string }[] = []) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return '';

  const record = vans.find((van) => van.id === raw);
  if (record) {
    const fromName = canonicalVanIdFromValue(record.name);
    if (/^VAN-\d+$/.test(fromName)) return fromName;
  }

  return canonicalVanIdFromValue(raw);
}
