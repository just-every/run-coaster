import { useCallback, useEffect, useState } from 'react';
import { call, moment, type D } from './api';
import { Field, Form, Section } from './parts';

const root = 'accounting/pantry';
const accountLabel = (account: D) => [account.code, account.name].filter(Boolean).join(' · ');
const cardLabel = (card: D) => `${card.issuer} ending in ${card.last4}`;

export function Pantry({ state }: { state: D }) {
  const [status, setStatus] = useState<D>(), [accounts, setAccounts] = useState<D[]>([]);
  const [error, setError] = useState(''), [accountError, setAccountError] = useState(''), [notice, setNotice] = useState('');
  const roles = state.actor.roles, connect = roles.owner || roles.admin || roles.finance, map = roles.owner || roles.finance || roles.bookkeeper;
  const reload = useCallback(async () => { setStatus(await call(root)); setError(''); }, []);
  const loadAccounts = useCallback(async () => {
    try { setAccounts((await call(root + '/accounts')).accounts); setAccountError(''); }
    catch (failure) { setAccounts([]); setAccountError((failure as Error).message); }
  }, []);
  useEffect(() => { reload().catch(failure => setError(failure.message)); }, [reload]);
  const connected = status?.connected;
  useEffect(() => { if (connected && map) void loadAccounts(); }, [connected, map, loadAccounts]);

  const saveMapping = (kind: 'expense' | 'card') => async (values: D) => {
    setStatus(await call(root + '/mappings', { ...values, kind, version: status?.version }));
    setNotice('Mapping saved. Eligible purchases will post on the hourly run.');
  };
  const choices = (available: D[]) => available.map(account => ({ value: account.id, label: accountLabel(account) }));
  return <Section title="Pantry card purchases" label="Pantry card purchases">
    <p>Coaster sends final-approved company-card purchases and their original receipts to Pantry on the hourly run. Purchases wait for the receipt and every account mapping.</p>
    <p role="status" aria-live="polite">{notice}</p>
    {error && <p role="alert">{error}</p>}
    {status && !connected && <p>Pantry is disconnected.</p>}
    {status && !connected && connect && <Form label="Connect Pantry" onSubmit={async (values, form) => {
      setStatus(await call(root + '/connect', { ...values, currency: state.business.currency, version: status.version }));
      form.reset();
      setNotice('Pantry connected.');
    }}>
      <Field label="Pantry installation URL" name="origin" type="url" defaultValue={status.origin} readOnly={!!status.origin} />
      <Field label="Pantry integration credential" name="credential" type="password" autoComplete="off" maxLength={512}
        hint="In Pantry Settings → API and webhooks, create a credential with journals:write, documents:write and post." />
      <Field label={`I authorize sending approved card purchases and receipts to this Pantry company, which uses ${state.business.currency}`} name="consent" type="checkbox" required />
    </Form>}
    {status && connected && <>
      <p style={{ overflowWrap: 'anywhere' }}>Connected to {status.origin}.</p>
      {map && <>
        <button type="button" className="button small" onClick={() => void loadAccounts()}>Reload Pantry accounts</button>
        {accountError && <p role="alert">{accountError}</p>}
        {accounts.length > 0 && <>
          <Form label="Save expense mapping" onSubmit={saveMapping('expense')}>
            <Field label="Coaster expense or tax account code" name="source" maxLength={100} hint="Use the account code on the category or sales tax setting." />
            <Field label="Pantry debit account" name="accountId" options={choices(accounts)} />
          </Form>
          {status.cards.length > 0 && accounts.some(account => account.type === 'liability') && <Form label="Save card mapping" onSubmit={saveMapping('card')}>
            <Field label="Company card" name="source" options={status.cards.map((card: D) => ({ value: card.id, label: cardLabel(card) }))} />
            <Field label="Pantry card liability account" name="accountId" options={choices(accounts.filter(account => account.type === 'liability'))} />
          </Form>}
          {status.cards.length > 0 && !accounts.some(account => account.type === 'liability') && <p>Add an active liability account in Pantry, then reload the accounts.</p>}
        </>}
      </>}
      {status.mappings.length > 0 && <ul className="ruled-list" aria-label="Pantry account mappings">
        {status.mappings.map((m: D) => {
          const account = accounts.find(a => a.id === m.account_id), card = status.cards.find((c: D) => c.id === m.source);
          return <li key={m.kind + m.source} style={{ overflowWrap: 'anywhere' }}>
            {card ? cardLabel(card) : m.source} → {account ? accountLabel(account) : m.account_id}
          </li>;
        })}
      </ul>}
      {connect && <Form label="Disconnect Pantry" onSubmit={async values => {
        setStatus(await call(root + '/disconnect', { ...values, version: status.version }));
        setNotice('Pantry disconnected.');
      }}>
        <Field label="Stop sending purchases to Pantry" name="consent" type="checkbox" required />
      </Form>}
    </>}
    {status && status.postings.length > 0 && <details open={status.postings.some((p: D) => p.last_error)}>
      <summary>Recent Pantry postings</summary>
      <ul className="ruled-list">{status.postings.map((p: D) => <li key={`${p.charge_id}:${p.claim_id}:${p.revision}`} style={{ overflowWrap: 'anywhere' }}>
        {p.number ? 'CL-' + String(p.number).padStart(4, '0') : p.charge_id} · Revision {p.revision} · {
          p.last_error ?? (p.reversal_id ? 'Reversed' : p.unapproved_at
            ? p.journal_id ? 'Awaiting reversal' : 'Approval withdrawn'
            : p.posted_at ? `Posted ${moment(p.posted_at)}` : 'Posting in progress')}
        {p.journal_id && ` · Journal ${p.journal_id}`}{p.document_id && ` · Receipt ${p.document_id}`}
        {p.reversal_id && ` · Reversal ${p.reversal_id}`}
      </li>)}</ul>
    </details>}
  </Section>;
}
