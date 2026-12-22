import type { DocumentRead } from './documents-detail';
import { customerDates, customerText, invoiceBrand, remainingTerms } from './document-pdf';
import { documentLabel, money, paymentStatus, saleQuantity, saleRate } from './documents-types';
import styles from './documents.module.css';
import sheet from './invoice-sheet.module.css';

type Props = { result: DocumentRead; canClassify: boolean; discountCents: number };

function DocumentHeading({ result }: Pick<Props, 'result'>) {
  const doc = result.document;
  const label = documentLabel[doc.type];
  const status = paymentStatus({ ...doc, ...result.paymentSummary, paymentWarning: result.paymentWarning });
  const tone = status === 'Issued' ? 'issued'
    : ['Approved', 'Invoiced', 'Paid', 'Fully credited', 'No charge'].includes(status) ? 'paid'
    : status.startsWith('Overdue') || status === 'Check balance' ? 'alert' : 'open';
  const dates = customerDates({ ...doc, draft: false });
  return <>
    <div className={sheet.letterhead}>
      {invoiceBrand.logoSrc
        ? <img src={invoiceBrand.logoSrc} alt={invoiceBrand.logoAlt} width="1006" height="267" />
        : <strong>{invoiceBrand.logoAlt}</strong>}
      <address>{invoiceBrand.address}<br />{invoiceBrand.phone}<br />{invoiceBrand.email}</address>
    </div>
    <div className={sheet.heading}>
      <div>
        <div className={sheet.title}>
          <span>{label}</span>
          <span className={sheet.status} data-tone={tone}>{status}</span>
        </div>
        <div className={sheet.billTo}>Bill to</div>
        <strong>{customerText(doc.customerName)}</strong>
        {doc.propertyName && <p>{customerText(doc.propertyName)}</p>}
      </div>
      <div className={sheet.dates}>
        <div><span>{label} no.</span><h2>{doc.number}</h2></div>
        {dates.map(field => <div key={field.label}><span>{field.label}</span><b>{field.value}</b></div>)}
      </div>
    </div>
  </>;
}

export function DocumentBody({ result, canClassify, discountCents }: Props) {
  const { document: doc, paymentSummary: summary } = result;
  const invoice = doc.type === 'invoice';
  const terms = remainingTerms({ ...doc, draft: false });
  const transfer = invoice && invoiceBrand.account && summary && summary.balanceCents > 0 &&
    !result.paymentWarning && !doc.paymentWarning && paymentStatus({ ...doc, ...summary }) !== 'Check balance';
  const items = (
    <div className={styles.scroll}>
      <table className={sheet.items}>
        <thead>
          <tr>
            <th>Product / Service</th>
            <th>Qty.</th>
            <th>Rate</th>
            {discountCents > 0 && <th>Discount</th>}
            <th>Amount</th>
          </tr>
        </thead>
        <tbody>
          {doc.lines.map(line => {
            const account = line.account ? line.account.code + ' · ' + line.account.name : line.accountId;
            return <tr key={line.id}>
              <td>
                <strong>{customerText(line.label)}</strong>
                {line.description && <small>{customerText(line.description)}</small>}
                {canClassify && account && <small className={sheet.account}>Income account · {account}</small>}
              </td>
              <td data-label="Qty.">{saleQuantity(line)}</td>
              <td data-label="Rate">{saleRate(line)}</td>
              {discountCents > 0 && <td data-label="Discount">{line.discountCents ? money(line.discountCents) : '—'}</td>}
              <td data-label="Amount">{money(line.totalCents)}</td>
            </tr>;
          })}
        </tbody>
      </table>
    </div>
  );
  const totals = (
    <div className={sheet.totals}>
      {discountCents > 0 && <>
        <span>Subtotal <b>{money(doc.totalCents + discountCents)}</b></span>
        <span>Discounts <b>−{money(discountCents)}</b></span>
      </>}
      <strong className={!invoice && (!summary || doc.status === 'converted') ? sheet.balance : undefined}>Total <b>{money(doc.totalCents)}</b></strong>
      {!!doc.creditedCents && <>
        <span>Credit notes <b>−{money(doc.creditedCents)}</b></span>
        <strong>Net sales <b>{money(doc.totalCents - doc.creditedCents)}</b></strong>
      </>}
      {summary && <>
        <span>{invoice ? 'Received' : 'Deposits'} <b>{money(summary.receivedCents)}</b></span>
        {!!doc.refundedCents && <span>Refunded <b>{money(doc.refundedCents)}</b></span>}
        {!!doc.refundDueCents && <strong>Refund due <b>{money(doc.refundDueCents)}</b></strong>}
        {!invoice && doc.status === 'converted'
          ? <p className={sheet.linked}>See the linked invoice for the current balance.</p>
          : <strong className={sheet.balance}>
              {summary.balanceCents < 0 ? 'Credit' : 'Balance'} <b>{money(Math.abs(summary.balanceCents))}</b>
            </strong>}
      </>}
      {result.paymentWarning && <p role="alert">{result.paymentWarning}</p>}
    </div>
  );
  return (
    <article className={sheet.paper} aria-label={documentLabel[doc.type] + ' details'}>
      <DocumentHeading result={result} />
      {items}
      <div className={sheet.bottom}>
        <div className={sheet.notes}>
          {terms && <p>{terms}</p>}
          {transfer && <div className={sheet.bank}>
            <div className={sheet.caption}>Bank transfer</div>
            <strong>{invoiceBrand.bank} · {invoiceBrand.beneficiary} · {invoiceBrand.account}</strong>
            <p>Payment reference <b>{doc.number}</b></p>
          </div>}
        </div>
        {totals}
      </div>
      <footer className={sheet.footer}>
        <strong>{invoiceBrand.legal}</strong>
        {invoiceBrand.registration && <span>{invoiceBrand.registration} &nbsp; | &nbsp; {invoiceBrand.tax}</span>}
      </footer>
    </article>
  );
}
