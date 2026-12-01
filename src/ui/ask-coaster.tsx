import { useRef, useState, type ChangeEvent } from 'react';
import { call, fileBase64, money, type D } from './api';
import { Field, Form } from './parts';

export function AskCoaster({ state, reload }: { state: D; reload: () => Promise<D> }) {
  const { roles, delegate } = state.actor;
  const canAsk = roles.manager || roles.finance || roles.owner;
  const [answer, setAnswer] = useState<D>();
  if (delegate || (!roles.employee && !canAsk)) return null;
  return <details className="panel-block">
    <summary>Ask Coaster</summary>
    {canAsk && <>
      <Form label="Ask" onSubmit={async v => { setAnswer(undefined); setAnswer(await call('conversation', v)); }}>
        <Field label="Spend or budget question" name="message" type="textarea" maxLength={500}
          hint="Try “What did Sales spend on Travel in Q3 compared with Q2 2026?” or “How much of the Travel budget is left this month?”" />
      </Form>
      {answer?.kind === 'question' && <p role="status">{answer.question}</p>}
      {answer?.kind === 'spend' && <SpendAnswer answer={answer} visibleClaims={new Set(state.claims.map((claim: D) => claim.id))} />}
      {answer?.kind === 'budget' && <BudgetAnswer answer={answer} />}
    </>}
    {roles.employee && <TripProposal state={state} reload={reload} />}
  </details>;
}

function TripProposal({ state, reload }: { state: D; reload: () => Promise<D> }) {
  const [photos, setPhotos] = useState<File[]>([]);
  const [selection, setSelection] = useState(0);
  const [notice, setNotice] = useState('');
  const [locations, setLocations] = useState<{ id: string; label: string }[]>([]);
  const [locationError, setLocationError] = useState('');
  const trip = useRef<HTMLDetailsElement>(null);
  const currency = state.business.currency;
  const categories = state.categories.filter((c: D) => c.active).map((c: D) => ({ value: c.id, label: c.name }));
  function choosePhotos(e: ChangeEvent<HTMLInputElement>) {
    setPhotos(Array.from(e.currentTarget.files ?? []));
    setSelection(n => n + 1);
  }
  return <>
    <details className="disclosure" ref={trip} onToggle={async e => {
      if (!e.currentTarget.open || locations.length) return;
      setLocationError('');
      try { setLocations((await call('per-diem/locations?method=gsa')).locations); }
      catch (error) { setLocationError((error as Error).message); }
    }}>
      <summary>Prepare a trip from receipt photos</summary>
      {locationError && <p role="alert">{locationError} Close and reopen this section to retry.</p>}
      <Form label="Prepare photo proposal" onSubmit={async (v, form) => {
        setNotice('');
        if (photos.length < 1 || photos.length > 20) throw new Error('Choose between 1 and 20 receipt photos.');
        if (photos.some(photo => photo.size > 1_500_000) || photos.reduce((size, photo) => size + photo.size, 0) > 5_900_000) {
          throw new Error('Choose photos up to 1.5 MB each and 5.9 MB total.');
        }
        const receipts = await Promise.all(photos.map(async (photo, i) => ({
          date: v[`date:${i}`], merchant: v[`merchant:${i}`], amount: v[`amount:${i}`], category: v[`category:${i}`],
          receipt: { name: photo.name, base64: await fileBase64(photo) },
        })));
        await call('conversation', {
          trip: { locationId: v.destination, from: v.from, to: v.to, allowanceCategory: v.allowanceCategory },
          receipts, purpose: v.purpose.trim() || undefined, manualRate: v.manualRate || undefined,
        });
        form.reset();
        setPhotos([]);
        await reload();
        setNotice('Review the receipts and meal allowance under Prepared for you, then decide whether to accept the draft.');
        if (trip.current) {
          trip.current.open = false;
          trip.current.querySelector('summary')?.focus();
        }
      }}>
        <Field label="Published destination" name="destination" options={locations.map(l => ({ value: l.id, label: l.label }))} />
        <Field label="Travel start date" name="from" type="date" />
        <Field label="Travel end date" name="to" type="date" />
        <Field label="Meal allowance category" name="allowanceCategory" options={categories} defaultValue={categories.find((c: { value: string; label: string }) => c.label.toLowerCase() === 'travel')?.value} />
        <Field label="Business purpose" name="purpose" required={false} maxLength={500} />
        {currency !== 'USD' && <Field label="Allowance exchange rate" name="manualRate" inputMode="decimal" required={false}
          hint={`Enter the value of 1 USD in ${currency} for the GSA meal allowance. ${state.business.fx_enabled ? 'Leave blank to use the ECB rate.' : 'Enter the rate by hand.'}`} />}
        <Field label="Receipt photos" name="photos" type="file" multiple onChange={choosePhotos}
          accept=".jpg,.jpeg,.png,.webp,.heic,.heif" hint="Select up to 20 photos. Each can be up to 1.5 MB, with up to 5.9 MB total. Enter the details from each photo below." />
        {photos.slice(0, 20).map((photo, i) => <fieldset className="field-wide" key={`${selection}:${i}`}>
          <legend className="machine">Receipt {i + 1} · {photo.name}</legend>
          <Field label="Purchase date" name={`date:${i}`} type="date" />
          <Field label="Merchant" name={`merchant:${i}`} maxLength={200} />
          <Field label={`Amount in ${currency}`} name={`amount:${i}`} inputMode="decimal" />
          <Field label="Category" name={`category:${i}`} options={categories} />
        </fieldset>)}
      </Form>
    </details>
    {notice && <p role="status">{notice}</p>}
  </>;
}

function SpendAnswer({ answer, visibleClaims }: { answer: D; visibleClaims: Set<string> }) {
  const first = answer.periods[0], second = answer.periods[1];
  return <section className="panel-block" aria-label="Spend answer">
    <p role="status"><strong>{answer.department} · {answer.category} · {answer.year}</strong><br />
      Difference (Q{first.quarter} minus Q{second.quarter}) {money(answer.differenceMinor, answer.currency)}</p>
    {answer.periods.map((period: D, i: number) => <div key={i}>
      <p><strong>Q{period.quarter} {money(period.totalMinor, answer.currency)}</strong>{' · '}
        <a href={period.reportLink} target="_blank" rel="noreferrer">Q{period.quarter} spend report</a></p>
      {period.expenses.length > 0 && <ul className="ruled-list">{period.expenses.map((expense: D, row: number) => <li key={row}>
        {visibleClaims.has(expense.claim) ? <a href={expense.link}>{expense.merchant || 'Open claim'}</a> : expense.merchant}
        {' · '}{money(expense.amountMinor, answer.currency)}
      </li>)}</ul>}
    </div>)}
  </section>;
}

function BudgetAnswer({ answer }: { answer: D }) {
  const figures = (row: D) => `Budget ${money(row.budgetMinor, answer.currency)} · Actual ${money(row.actualMinor, answer.currency)} · Remaining ${money(row.remainingMinor, answer.currency)}`;
  return <section className="panel-block" aria-label="Budget answer">
    <p role="status">Monthly budgets for {answer.month}</p>
    <ul className="ruled-list">{answer.budgets.map((budget: D) => <li key={budget.id}>
      <a href={budget.link} target="_blank" rel="noreferrer">{budget.name} budget report</a>
      {budget.members ? <>
        {budget.members.length ? <ul>{budget.members.map((member: D) => <li key={member.member}>
          {member.member} · {figures(member)}
        </li>)}</ul> : <p>{figures({ budgetMinor: budget.budgetMinor, actualMinor: 0, remainingMinor: budget.budgetMinor })} per member</p>}
      </> : <p>{figures(budget)}</p>}
    </li>)}</ul>
  </section>;
}
