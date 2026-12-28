'use client';

import { useMemo } from 'react';
import {
  ChartColumnIncreasing, ChevronDown, ChevronsUp, CircleCheck, CircleSlash, CircleX,
  Clock3, Info, LockKeyhole, ShieldCheck,
} from 'lucide-react';
import type { CommercialDocument } from './documents-types';
import { answers, objections, offerSummary, supports } from './guided-items';
import s from './offer-history.module.css';

const offers = [
  { key: 'coating', name: 'Anti-corrosive coating', Icon: ShieldCheck },
  { key: 'upgrade', name: 'Heavy Duty upgrade', Icon: ChevronsUp },
] as const;
const reasons = Object.keys(objections) as (keyof typeof objections)[];

export function OfferHistory({ records, single = false }: { records: CommercialDocument[]; single?: boolean }) {
  const counts = useMemo(() => offerSummary(records), [records]);
  const rows = records.flatMap(doc => (doc.lines || []).filter(line => line.guided?.role === 'main'));
  if (!rows.length) return null;

  if (single) return <details className={s.single}>
    <summary>Internal · Add-on history</summary>
    {rows.map(({ id, label, quantity, guided: g }) => <p key={id}>
      <b>{label} × {quantity}</b>{g?.coating && ' · Coating: ' + answers[g.coating]}
      {g?.support && ' · ' + supports[g.support]}{g?.upgrade && ' · Heavy Duty: ' + answers[g.upgrade]}
    </p>)}
  </details>;

  return <details className={s.history}>
    <summary aria-label="Internal · Add-on history">
      <span className={s.title}>
        <span className={s.icon}><ChartColumnIncreasing size={20} aria-hidden /></span>
        Add-on history
        <ChevronDown className={s.toggle} size={17} aria-hidden />
      </span>
      <span className={s.internal}><LockKeyhole size={14} aria-hidden />Internal only</span>
    </summary>
    <div className={s.report}>
      {offers.map(({ key, name, Icon }) => {
        const c = counts[key];
        const stats = [
          { label: 'Accepted', value: c.accepted, StatIcon: CircleCheck, tone: s.accepted },
          { label: 'Declined', value: reasons.reduce((n, reason) => n + c[reason], 0), StatIcon: CircleX, tone: s.declined },
          { label: 'Pending', value: c.pending, StatIcon: Clock3, tone: s.pending },
          { label: 'N/A', value: c.not_applicable, StatIcon: CircleSlash, tone: undefined },
        ];
        return <section className={s.card} aria-label={name} key={key}>
          <h3><span className={s.icon}><Icon size={22} aria-hidden /></span>{name}</h3>
          <dl className={s.stats}>
            {stats.map(({ label, value, StatIcon, tone }) =>
              <div key={label} className={value ? tone : undefined}>
                <dt><StatIcon size={19} aria-hidden />{label}</dt>
                <dd>{value}</dd>
              </div>)}
          </dl>
          <dl className={s.reasons}>
            {reasons.map(reason => <div key={reason} className={c[reason] ? s.hot : undefined}>
              <dt>{objections[reason]}</dt><dd>{c[reason]}</dd>
            </div>)}
          </dl>
        </section>;
      })}
    </div>
    <div className={s.note}>
      <Info size={17} aria-hidden />
      <span>Units on {records.length} loaded {records[0].type}{records.length === 1 ? '' : 's'}. Converted invoices are counted only in Estimates.</span>
    </div>
  </details>;
}
