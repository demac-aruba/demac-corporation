import type { DocumentRead } from './documents-detail';
import { customerDates, customerText, invoiceBrand, remainingTerms } from './document-pdf';
import { money, paymentStatus, saleQuantity, saleRate } from './documents-types';
import styles from './documents.module.css';
import sheet from './invoice-sheet.module.css';

type Props = { result: DocumentRead; canClassify: boolean; discountCents: number };

function InvoiceHeading({ result }: Pick<Props, 'result'>) {
  const doc = result.document;
  const status = paymentStatus({ ...doc, ...result.paymentSummary, paymentWarning: result.paymentWarning });
  const tone = ['Paid', 'Fully credited', 'No charge'].includes(status) ? 'paid'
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
          <span>Invoice</span>
          <span className={sheet.status} data-tone={tone}>{status}</span>
        </div>
        <div className={sheet.billTo}>Bill to</div>
        <strong>{customerText(doc.customerName)}</strong>
        {doc.propertyName && <p>{customerText(doc.propertyName)}</p>}
      </div>
      <div className={sheet.dates}>
        <div><span>Invoice no.</span><h2>{doc.number}</h2></div>
        {dates.map(field => <div key={field.label}><span>{field.label}</span><b>{field.value}</b></div>)}
      </div>
    </div>
  </>;
}

export function DocumentBody({ result, canClassify, discountCents }: Props) {
  const { document: doc, paymentSummary: summary } = result;
  const invoice = doc.type === 'invoice';
  const terms = invoice ? remainingTerms({ ...doc, draft: false }) : doc.terms;
  const transfer = invoice && invoiceBrand.account && summary && summary.balanceCents > 0 &&
    !result.paymentWarning && !doc.paymentWarning && paymentStatus({ ...doc, ...summary }) !== 'Check balance';
  const items = (
    <div className={styles.scroll}>
      <table className={invoice ? sheet.items : undefined}>
        <thead>
          <tr>
            <th>{invoice ? 'Product / Service' : 'Item'}</th>
            {!invoice && canClassify && <th>Income account</th>}
            <th>Qty.</th>
            <th>{invoice ? 'Rate' : 'Price'}</th>
            {discountCents > 0 && <th>Discount</th>}
            <th>Amount</th>
          </tr>
        </thead>
        <tbody>
          {doc.lines.map(line => {
            const account = line.account ? line.account.code + ' · ' + line.account.name : line.accountId;
            return <tr key={line.id}>
              <td>
                {invoice ? <strong>{customerText(line.label)}</strong> : line.label}
                {line.description && <small>{invoice ? customerText(line.description) : line.description}</small>}
                {invoice && canClassify && account && <small className={sheet.account}>Income account · {account}</small>}
              </td>
              {!invoice && canClassify && <td>{account}</td>}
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
    <div className={invoice ? sheet.totals : styles.summary}>
      {discountCents > 0 && <>
        <span>Subtotal <b>{money(doc.totalCents + discountCents)}</b></span>
        <span>Discounts <b>−{money(discountCents)}</b></span>
      </>}
      <strong>Total <b>{money(doc.totalCents)}</b></strong>
      {!!doc.creditedCents && <>
        <span>Credit notes <b>−{money(doc.creditedCents)}</b></span>
        <strong>Net sales <b>{money(doc.totalCents - doc.creditedCents)}</b></strong>
      </>}
      {summary && <>
        <span>{invoice ? 'Received' : 'Deposits'} <b>{money(summary.receivedCents)}</b></span>
        {!!doc.refundedCents && <span>Refunded <b>{money(doc.refundedCents)}</b></span>}
        {!!doc.refundDueCents && <strong>Refund due <b>{money(doc.refundDueCents)}</b></strong>}
        {!invoice && doc.status === 'converted'
          ? <p>See the linked invoice for the current balance.</p>
          : <strong className={invoice ? sheet.balance : undefined}>
              {summary.balanceCents < 0 ? 'Credit' : 'Balance'} <b>{money(Math.abs(summary.balanceCents))}</b>
            </strong>}
      </>}
      {result.paymentWarning && <p role="alert">{result.paymentWarning}</p>}
    </div>
  );
  if (!invoice) return <>
    <div className={styles.meta}>
      <span>Customer<strong>{doc.customerName}</strong></span>
      {doc.propertyName && <span>Property<strong>{doc.propertyName}</strong></span>}
      <span>Issue date<strong>{doc.date}</strong></span>
      {doc.dueDate && <span>Valid until<strong>{doc.dueDate}</strong></span>}
    </div>
    {items}
    {totals}
    {terms && <p>{terms}</p>}
  </>;
  return (
    <article className={sheet.paper} aria-label="Invoice details">
      <InvoiceHeading result={result} />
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
