import { useEffect, useState, type ChangeEvent, type ReactNode } from 'react';
import { apiHref, call, claimNumber, day, money, moment, plural, type D } from './api';
import { Choice, Field, Form } from './parts';
import { go } from './app';
import { perDiemInput, PerDiemBreakdown, ProvidedMeals } from './per-diem';

function JournalDownload({ proposal }: { proposal: D }) {
  const [error, setError] = useState('');
  const date = proposal.payload.accrualJournal.date as string;
  async function download() {
    setError('');
    try {
      const response = await fetch(apiHref(`proposals/${encodeURIComponent(proposal.id)}/accrual.csv`));
      if (!response.ok) {
        const refusal = await response.json<{ error?: string }>().catch(() => null);
        throw new Error(refusal?.error || 'The accrual journal could not be downloaded');
      }
      const link = document.createElement('a');
      link.href = URL.createObjectURL(await response.blob());
      link.download = `coaster-accrual-${date}.csv`;
      link.click();
      URL.revokeObjectURL(link.href);
    } catch (e) {
      setError((e as Error).message);
    }
  }
  return <>
    <button className="link-button" type="button" onClick={download}>Download accrual journal for {day(date)} (CSV)</button>
    {error && <span className="form-error" role="alert"> {error}</span>}
  </>;
}

export function TravelPerkReview({ trip }: { trip: D }) {
  return <>
    <p>{trip.destination} · <time dateTime={trip.from}>{trip.from}</time> to <time dateTime={trip.to}>{trip.to}</time></p>
    {trip.sourceReceipt && <p><a href={apiHref(`receipt-inbox/${trip.sourceReceipt}/source`)} download>Download forwarded confirmation</a></p>}
    <p><strong>Matching card expenses</strong></p>
    {trip.cardExpenses.length ? <ul>{trip.cardExpenses.map((item: D) => <li key={item.id}>
      <a href={item.citation}>{item.date} · {item.merchant} · {money(item.amountMinor, item.currency)}</a>
    </li>)}</ul> : <p>No imported card expenses name this destination during the trip.</p>}
  </>;
}

/** The pick's agent strip: the mark, what each agent prepared for this person in one sentence, and the person's two
    choices. Nothing happens until they accept; agents never submit, approve or pay. */
export function AgentStrip({ proposals, reload, claims = [], idle, currency = 'USD', categories = [] }: { proposals: D[]; reload: () => Promise<D>; claims?: D[]; idle?: ReactNode; currency?: string; categories?: D[] }) {
  const [error, setError] = useState('');
  async function decide(p: D, accept: boolean) {
    setError('');
    try {
      const result = await call(`proposals/${p.id}/${accept ? 'accept' : 'decline'}`, {});
      await reload();
      if (accept && result.claim) go('claims', result.claim.id);
      else if (accept && result.batch) go('batches', result.batch.id);
    } catch (e) { setError((e as Error).message); }
  }
  if (!proposals.length && !idle) return null;
  return <section className="agent" aria-label="Prepared for you">
    {proposals.length ? proposals.map(p => {
      const batched = p.kind === 'batch' ? claims.filter(c => p.payload.claims.includes(c.id)) : [];
      const preparation = p.payload.preparation;
      const cardTrip = preparation === 'card-trip';
      const proposalCurrency = p.payload.nativeConversation ? p.payload.currency ?? currency : currency;
      const total = p.kind === 'claim' ? p.payload.items.reduce((n: number, i: D) => n + i.amountMinor, 0) : batched.reduce((n, c) => n + c.total_minor, 0);
      const count = p.kind === 'claim' ? p.payload.items.length : p.payload.claims.length;
      return <div className="agent-row" key={p.id}>
        <img className="agent-mark" src="/brand/mark.svg" alt="" />
        <div className="agent-text"><p><strong>{p.agent_label}:</strong> {preparation ? <>prepared “{p.payload.title}” for your review.</> : p.kind === 'claim'
          ? <>prepared “{p.payload.title}”, {plural(count, 'expense')} for {money(total, proposalCurrency)}, for you to check.</>
          : <>proposed a batch of {plural(count, 'approved claim')} ({batched.map(c => claimNumber(c.number)).join(', ')}) for {money(total, currency)}.</>}
          {' '}<span className="muted">{p.payload.note ? `“${p.payload.note}” · ` : ''}{moment(p.created_at)}</span></p>
          {preparation === 'travelperk' ? <details><summary>Review itinerary</summary>
            <TravelPerkReview trip={p.payload} />
            {p.payload.perDiem ? <>
              <p><strong>GSA meals and incidentals</strong> · {money(p.payload.perDiem.totalMinor, 'USD')} USD</p>
              <PerDiemBreakdown trip={p.payload.perDiem} />
              <p>{p.payload.prefillCategory
                ? <>Accepting adds the allowance under {p.payload.prefillCategory}. Review furnished meals in the draft.</>
                : 'Add the allowance by hand in the draft. Prefill requires a USD business with an active Travel category.'}</p>
            </> : <p>No published GSA rate was found for this destination and dates.</p>}
          </details> : preparation && <details><summary>Review proposal and citations</summary>
            {preparation === 'close' && <>
              <p>Proposed pending accrual: {money(p.payload.accrualMinor, p.payload.currency)}. Owner acceptance records review only.</p>
              {p.payload.accrualJournal && (p.payload.accrualJournal.lines.length
                ? <p><JournalDownload proposal={p} /></p>
                : <p>No eligible expenses for the selected period.</p>)}
            </>}
            {cardTrip && <CardTripAllowance payload={p.payload} cardSpend={total} />}
            <ul>{(p.payload.checklist ?? p.payload.items).map((item: D, i: number) => <li key={i}>
              <a href={item.citation}>{item.label ?? `${item.date} · ${item.merchant} · ${money(item.amountMinor, p.payload.currency ?? currency)}`}</a>
              {typeof item.amountMinor === 'number' && preparation === 'close' && <> · {money(item.amountMinor, p.payload.currency)}</>}
              {item.statement && <>
                <p>Native balance: {money(item.statement.coasterMinor, p.payload.currency)} · Statement balance: {money(item.statement.statementMinor, p.payload.currency)} · Balance difference: {money(item.statement.differenceMinor, p.payload.currency)}</p>
                {item.statement.differences.length > 0 && <ul>{item.statement.differences.map((d: D) => <li key={d.line}>{d.descriptor} · {money(d.amountMinor, p.payload.currency)} · {d.resolution ? 'Resolved' : 'Unresolved'}</li>)}</ul>}
                <p>{item.statement.ledger ? `Native card ledger ${item.statement.ledger.matches ? 'matches' : 'does not match'} the statement.` : 'Native card ledger not closed.'} External ledger clearance unverified.</p>
              </>}
              {item.missingReconciliation && <p>Imported spend: {money(item.missingReconciliation.amountMinor, p.payload.currency)}. Balance difference unknown; external ledger clearance unverified.</p>}
              {cardTrip ? <> · {item.liability === 'company' ? 'Company paid' : 'Individually liable'} · {item.receipt
                ? <a href={apiHref(`receipts/${item.receipt.id}?inline=1`)} target="_blank" rel="noreferrer">Receipt: {item.receipt.name}</a>
                : 'Receipt missing'}</> : item.receipt && <> · Receipt {item.receipt.id} · SHA-256 {item.receipt.sha256}</>}
              {item.allocations && <span> · {item.allocations.map((a: D) => a.category_name).join(', ')}</span>}
              {item.coding && <span> · Coding: {item.coding.map((a: D) => a.category_name).join(', ')}</span>}
              {item.proposedCoding?.fields?.category && <span> · Proposed category: {item.proposedCoding.categoryName ?? item.proposedCoding.fields.category}</span>}
              {item.proposedCoding?.evidence?.length > 0 && <ul>{item.proposedCoding.evidence.map((e: D, i: number) => <li key={i}>Coding proposal: {e.field} · {e.source} · {e.reason}</li>)}</ul>}
              {item.issues?.length > 0 && <ul>{item.issues.map((issue: string) => <li key={issue}>{issue}</li>)}</ul>}
            </li>)}</ul>
          </details>}
          {p.payload.nativeConversation && <details>
            <summary>Review receipts and meal allowance</summary>
            <ul>{p.payload.items.map((item: D, i: number) => <li key={i}>
              {item.kind === 'per_diem' ? <>GSA meals and incidentals · {day(item.date)} to {day(item.perDiem.endDate)}</> : <>{item.merchant} · {day(item.date)}</>}
              {' · '}{money(item.amountMinor, proposalCurrency)} · {categories.find(c => c.id === item.category)?.name ?? item.category}
              {item.receiptId && <> · <a href={apiHref(`receipts/${item.receiptId}?inline=1`)} target="_blank" rel="noreferrer">Open receipt for {item.merchant}</a></>}
            </li>)}</ul>
            <p>Review the business purpose and any furnished meals before submitting the draft.</p>
          </details>}
        </div>
        <div className="agent-actions"><button className="agent-pill" onClick={() => decide(p, true)}>{preparation === 'close' ? 'Accept checklist' : preparation === 'expense' ? 'Accept review plan' : 'Accept as draft' + (p.kind === 'batch' ? ' batch' : '')}</button><button className="link-button" onClick={() => decide(p, false)}>Decline</button></div>
      </div>;
    }) : <div className="agent-row"><img className="agent-mark" src="/brand/mark.svg" alt="" /><p className="agent-text">{idle}</p></div>}
    {error && <p className="form-error" role="alert">{error}</p>}
  </section>;
}

function CardTripAllowance({ payload, cardSpend }: { payload: D; cardSpend: number }) {
  const { allowance, currency, from, to } = payload;
  const individuallyLiable = payload.items.reduce((sum: number, item: D) => sum + (item.liability === 'individual' ? item.amountMinor : 0), 0);
  return <>
    <p>{from} to {to} · {allowance.per_diem.location}</p>
    <p>Card spend: {money(cardSpend, currency)} · GSA meals and incidentals: {money(allowance.amount_minor, currency)} · To reimburse: {money(allowance.amount_minor + individuallyLiable, currency)}</p>
    <PerDiemBreakdown trip={allowance.per_diem} />
    <p>Review the charges and any provided meals before submitting your draft.</p>
  </>;
}

function CardTripForm({ state, reload }: { state: D; reload: () => Promise<D> }) {
  const [open, setOpen] = useState(false), [locations, setLocations] = useState<D[]>([]);
  const [search, setSearch] = useState(''), [destination, setDestination] = useState('');
  const [from, setFrom] = useState(''), [to, setTo] = useState('');
  const [error, setError] = useState(''), [notice, setNotice] = useState('');
  const active = state.categories.filter((c: D) => c.active);
  const travel = active.find((c: D) => c.name.toLowerCase() === 'travel');
  const currency = state.business?.currency ?? 'USD';
  useEffect(() => {
    if (!open) return;
    let current = true;
    setError('');
    call('per-diem/locations?method=gsa').then(r => { if (current) setLocations(r.locations); })
      .catch(e => { if (current) setError(e.message); });
    return () => { current = false; };
  }, [open]);
  const options = locations.filter(l => l.id === destination || l.label.toLowerCase().includes(search.trim().toLowerCase()));
  return <details className="panel-block" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>Assemble a trip from card spend</summary>
    <Form label="Prepare card trip proposal" onSubmit={async values => {
      const { from, to, destination, category, manualRate } = values;
      setNotice('');
      await call('preparations/trip', { from, to, destination, category, manualRate, providedMeals: perDiemInput({}, values).providedMeals });
      await reload();
      setNotice('Trip proposal ready under Prepared for you.');
    }}>
      <Field label="Trip start" name="from" type="date" value={from} onChange={(e: ChangeEvent<HTMLInputElement>) => setFrom(e.target.value)} />
      <Field label="Trip end" name="to" type="date" value={to} onChange={(e: ChangeEvent<HTMLInputElement>) => setTo(e.target.value)} />
      <Field label="Find a destination" type="search" required={false} value={search} onChange={(e: ChangeEvent<HTMLInputElement>) => setSearch(e.target.value)} />
      <Choice label="GSA destination" name="destination" required value={destination} onChange={(e: ChangeEvent<HTMLSelectElement>) => setDestination(e.target.value)}>
        <option value="">Choose…</option>{options.map(l => <option key={l.id} value={l.id}>{l.label}</option>)}
      </Choice>
      <Field label="Per diem category" name="category" defaultValue={travel?.id} options={active.map((c: D) => ({ value: c.id, label: c.name }))} />
      {currency !== 'USD' && <Field label="Exchange rate" name="manualRate" inputMode="decimal" required={!state.business.fx_enabled}
        hint={`1 USD in ${currency}.${state.business.fx_enabled ? ' Leave blank to use the enabled ECB rate.' : ''}`} />}
      <ProvidedMeals from={from} to={to} />
    </Form>
    {error && <p className="form-error" role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
  </details>;
}

/** Existing form controls keep preparation inside the current claims and batch screens. */
export function PrepareNativeWork({ state, reload, close = false }: { state: D; reload: () => Promise<D>; close?: boolean }) {
  const own = state.claims.filter((c: D) => c.employee_email === state.actor.email && ['draft','returned'].includes(c.status));
  const [notice, setNotice] = useState('');
  if (state.actor.delegate || (close ? !state.actor.roles.owner : !state.actor.roles.employee)) return null;
  const reviewed = close && state.proposals.find((p: D) => p.status === 'accepted' && p.payload.accrualJournal?.lines.length);
  const prepared = async (path: string, body: D) => { await call(path, body); await reload(); setNotice('Proposal prepared for your review.'); };
  return <>
  {!close && <CardTripForm state={state} reload={reload} />}
  <details className="panel-block"><summary>{close ? 'Prepare month-end checklist' : 'Prepare a trip or expense review'}</summary>
    {close ? <>
      <Form label="Prepare checklist" onSubmit={v => prepared(['preparations','close'].join('/'), v)}>
        <Field label="Close period start" name="from" type="date" /><Field label="Close period end" name="to" type="date" />
      </Form>
      {reviewed && <p>Reviewed checklist for {day(reviewed.payload.from)} to {day(reviewed.payload.to)} · <JournalDownload key={reviewed.id} proposal={reviewed} /></p>}
    </> : <>
      <Form label="Prepare trip proposal" onSubmit={async (v, form) => { await prepared(['preparations','trip'].join('/'), { title: v.title, from: v.from, to: v.to, claims: new FormData(form).getAll('sources') }); }}>
        <Field label="Proposed trip title" name="title" /><Field label="Trip start" name="from" type="date" /><Field label="Trip end" name="to" type="date" />
        <fieldset className="field-wide"><legend>Source drafts</legend>{own.filter((c: D) => c.status === 'draft' && c.revision === 0).map((c: D) => <label className="check" key={c.id}><input name="sources" type="checkbox" value={c.id} /> {claimNumber(c.number)} · {c.title}</label>)}</fieldset>
      </Form>
      <Form label="Prepare expense review" onSubmit={v => prepared(`${['preparations','expenses'].join('/')}/${v.claim}`, {})}>
        <Field label="Claim to review" name="claim" options={own.map((c: D) => ({ value: c.id, label: `${claimNumber(c.number)} · ${c.title}` }))} />
      </Form>
    </>}
    {notice && <p role="status">{notice}</p>}
  </details></>;
}
