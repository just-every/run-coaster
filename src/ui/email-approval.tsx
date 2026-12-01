import { useEffect, useState } from 'react';
import { call, day, money, RequestError, type D } from './api';
import { Decision } from './claim-panel';
import { PageHead, Warning } from './parts';
import { Rail, Work } from './shell';

export function EmailApproval({ token }: { token: string }) {
  const [review, setReview] = useState<D>();
  const [error, setError] = useState<RequestError>();
  const [attempt, setAttempt] = useState(0);
  const [recorded, setRecorded] = useState(false);
  useEffect(() => {
    let current = true;
    call('approvals/email', undefined, token)
      .then(result => { if (current) setReview(result); })
      .catch(problem => { if (current) setError(problem); });
    return () => { current = false; };
  }, [token, attempt]);

  return <div className="app"><Rail /><div className="workspace"><Work>
    <PageHead title="Review a claim from email" />
    <section className="panel section">
      {recorded ? <>
        <p role="status">Your decision on {review?.claim.number}, revision {review?.claim.revision}, was recorded.</p>
        <a href="/app#/approvals">Open Approvals</a>
      </> : error ? <>
        <p role="alert">{error.message}</p>
        {(error.status === 401 || error.status === 403) && <>
          <p>Sign in as the reviewer who received this email. Then return to this tab.</p>
          <p><a className="button" href="/signin?returnTo=%2Fapp" target="_blank" rel="noreferrer">Sign in (opens a new tab)</a>{' '}
            <button className="button" onClick={() => { setError(undefined); setAttempt(attempt + 1); }}>Retry review</button></p>
        </>}
        <a href="/app#/approvals">Open Approvals</a>
      </> : review ? <>
        <h2>{review.claim.title}</h2>
        <p>{review.claim.number} · Revision {review.claim.revision} · Submitted {day(review.submittedAt)} by {review.claim.employee}</p>
        <section className="panel-block" aria-label="Submitted expenses">
          <h3>Submitted expenses</h3>
          <ul className="ruled-list">{review.items.map((item: D) => <li key={item.id}>
            <strong>{item.merchant} · {money(item.amount_minor, review.claim.currency)}</strong>
            <p>{day(item.spent_on)}{item.description && ` · ${item.description}`}</p>
            {item.allocations?.map((part: D) => <p className="split-line" key={part.position}>{part.category_name}{part.cost_centre && ` · ${part.cost_centre}`} · {money(part.amount_minor, review.claim.currency)}</p>)}
            {item.receipt && <a href={`/api/coaster/receipts/${item.receipt.id}`} target="_blank" rel="noreferrer">{item.receipt.name}</a>}
          </li>)}</ul>
          <div className="total"><span>Claim total</span><span>{money(review.claim.total_minor, review.claim.currency)}</span></div>
        </section>
        <section className="panel-block" aria-label="Policy exceptions">
          <h3>Policy exceptions</h3>
          {review.exceptions.length ? <ul className="ruled-list">{review.exceptions.map((exception: D, index: number) => {
            const item = review.items.find((expense: D) => expense.id === exception.item);
            return <li key={index}><Warning>{exception.message}</Warning>{item && <p>{item.merchant}{item.explanation && ` · ${item.explanation}`}</p>}</li>;
          })}</ul> : <p>No policy exceptions on this revision.</p>}
        </section>
        <Decision claim={review.claim} items={[]} exceptions={review.exceptions} backHref="/app#/approvals"
          submit={input => call('approvals/email', input, token)} onDone={async () => { setRecorded(true); }} />
      </> : <p role="status">Opening the submitted revision…</p>}
    </section>
  </Work></div></div>;
}
