'use client';

import { useEffect, useRef } from 'react';
import { AirVent, Axis3d, Cable, Info, Package, PackageMinus, ShieldCheck, Snowflake, UserRound, Wrench } from 'lucide-react';
import { documentLabel, money, type DocumentType } from './documents-types';
import s from './document-editor.module.css';

const paths = {
  print: 'M6 9V3h12v6M6 17H3V9h18v8h-3M6 14h12v7H6zM17 11.5h1',
  chat: 'M21 11.5a9 9 0 0 1-13.3 7.9L3 21l1.5-4.8A9 9 0 1 1 21 11.5ZM8.5 8c0 3.8 3.6 7.5 7.2 7.5l1.1-2-2.4-1.2-1.1 1.1q-2-1-3-3l1-1L10 7Z',
  download: 'M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4',
  convert: 'M4 3h11l4 4v4M4 3v18h7M14 3v5h5M9 12h3m1 5h8m-3-3 3 3-3 3',
  eye: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Zm13 0a3 3 0 1 1-6 0 3 3 0 1 1 6 0Z',
  close: 'm6 6 12 12M18 6 6 18',
  chevron: 'm9 6 6 6-6 6',
  pin: 'M19 10c0 5-7 12-7 12s-7-7-7-12a7 7 0 1 1 14 0Zm-4.5 0a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0Z',
  trash: 'M3 6h18M9 6V3h6v3m4 0-1 15H6L5 6m5 4v7m4-7v7',
  arrow: 'M4 12h16m-6-6 6 6-6 6',
  plus: 'M5 12h14M12 5v14',
  refresh: 'M20 5v6h-6m6 0a8 8 0 1 0-1 6',
  payment: 'M4 5h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2ZM2 10h20M6 15h4',
  calendar: 'M5 5h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2ZM7 3v4M17 3v4M3 10h18M12 13v5M9.5 15.5h5',
  edit: 'm15 5 4 4M4 16l-1 5 5-1L21 7a2 2 0 0 0 0-3l-1-1a2 2 0 0 0-3 0Z',
};
export function Icon({ name }: { name: keyof typeof paths }) {
  return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[name]} /></svg>;
}

const lineIcons = {
  equipment: AirVent, service: Snowflake, product: Package, coating: ShieldCheck,
  installation: Wrench, support: Axis3d, removal: PackageMinus, conduit: Cable,
};

export function LineIcon({ visual = 'service' }: { visual?: keyof typeof lineIcons }) {
  const Glyph = lineIcons[visual];
  return <span aria-hidden className={s.lineIcon} data-kind={visual}><Glyph size={21} /></span>;
}

export type DisplayLine = {
  visual?: keyof typeof lineIcons;
  name: string; description: string; quantity: string; unitCents: number | null; totalCents: number | null;
  discountCents?: number | null; percent?: string;
};
type Amounts = { type: DocumentType; total: number | null; discount: number | null; received?: number };
export const numberText = (value: number | null) => value === null ? '—' : money(value).slice(4);

export function Totals({ type, total, discount, received }: Amounts) {
  return <dl className={s.totals}>
    <div><dt>Subtotal</dt><dd>{total === null || discount === null ? '—' : money(total + discount)}</dd></div>
    <div><dt>Discount</dt><dd>{discount === null ? '—' : money(discount)}</dd></div>
    <div className={s.grand}><dt>{documentLabel[type]} total</dt><dd>{total === null ? 'On review' : money(total)}</dd></div>
    {received !== undefined && <div><dt>Received at appointment</dt><dd>{money(received)}</dd></div>}
  </dl>;
}

const displayDate = (value: string) => value.replace(/^(\d{4})-(\d{2})-(\d{2})$/, '$2/$3/$1');

export function DraftPreview({ lines, customer, property, date, end, terms, close, ...amounts }: Amounts & {
  lines: DisplayLine[]; customer: string; property: string; date: string; end: string; terms: string; close: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = ref.current!;
    node.showModal();
    return () => node.close();
  }, []);
  return <dialog className={s.preview} ref={ref} aria-label="Draft preview" onCancel={close}>
    <div className={s.banner}>
      <div><strong>DEMAC &nbsp; / &nbsp; Draft preview</strong><h2>{documentLabel[amounts.type]}</h2></div>
      <button className={s.secondary} type="button" onClick={close}>Back to editor <Icon name="close" /></button>
    </div>
    <div className={s.paper}>
      <div className={s.previewMeta}>
        <span className={s.lineIcon}><UserRound aria-hidden size={20} /></span>
        <div><strong>{customer || 'Select a customer'}</strong><small>{property}</small></div>
        <div className={s.dates}>
          <div>Issue date<b>{displayDate(date)}</b></div>
          {end && <div>{amounts.type === 'estimate' ? 'Valid until' : 'Due date'}<b>{displayDate(end)}</b></div>}
        </div>
      </div>
      <div className={s.previewHead}>
        <span>Product / Service</span><span>Qty × Rate (Afl)</span><span>Amount (Afl)</span>
      </div>
      {lines.map((line, i) => <div key={i} className={s.previewLine}>
        <div className={s.previewItem}>
          <LineIcon visual={line.visual} /><div><strong>{line.name}</strong><small>{line.description}</small></div>
        </div>
        <div>{line.quantity} × {numberText(line.unitCents)}
          {!!line.discountCents && <div>−{money(line.discountCents)}{line.percent && ' (' + line.percent + '%)'}</div>}
        </div>
        <strong>{numberText(line.totalCents)}</strong>
      </div>)}
      <div className={s.summary}>
        {terms && <p className={s.note}>{terms}</p>}
        <Totals {...amounts} />
      </div>
      <small className={s.hint}><Info aria-hidden size={17} />Draft only. Verify prices and quantities before issuing.</small>
    </div>
  </dialog>;
}
