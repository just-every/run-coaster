import { call, moment, type D } from './api';
import { Empty, Field, Form, Section } from './parts';

const LEVELS = [{ value: 'submit', label: 'Submit only: capture, build and submit claims' }, { value: 'full', label: 'Full: everything you can do, except your delegates, agent keys and sign-in' }];

/** Delegate access (ADMIN-005): who may act in a person's name, at which level; the person, the delegate, the owner or an
 * admin (for anyone but the owner, ADMIN-001) ends it. */
export function Delegates({ state, reload, onNotice }: { state: D; reload: () => Promise<unknown>; onNotice: (text: string) => void }) {
  const me = state.actor.email, owner = state.actor.roles.owner, forOthers = owner || state.actor.roles.admin, name = (address: string) => state.names[address] ?? address;
  const people = Object.keys(state.names).map(address => ({ value: address, label: name(address) }));
  const { programs, grants } = state.cardClassification;
  const programLabel = (id: string, issuer: string) => programs.some((p: D) => p.id !== id && p.issuer === issuer) ? `${issuer} (${id})` : issuer;
  return <Section title="Delegates">
    <p className="muted">A delegate is a colleague who works in your name, such as an assistant who files your receipts. Everything they do is recorded as theirs, on your behalf. They never approve their own claims or yours.</p>
    {state.delegates.length ? <ul className="ruled-list">{state.delegates.map((g: D) => <li key={g.id} className="job">
      <span>{g.grantor_email === me ? 'You' : name(g.grantor_email)} → {g.delegate_email === me ? 'you' : name(g.delegate_email)} · {g.level === 'full' ? 'Full' : 'Submit only'} · since {moment(g.created_at)}</span>
      <button className="button small" onClick={async () => { try { await call(`delegates/${g.id}/revoke`, {}); onNotice('Delegate access ended.'); await reload(); } catch (e) { onNotice((e as Error).message); } }}>End access</button>
    </li>)}</ul> : <Empty title="No delegates" />}
    <div className="sub-form"><h3>Give delegate access</h3><Form label="Give access" onSubmit={async (v, form) => { const grant = await call('delegates', v); form.reset(); onNotice(`${name(grant.delegate)} can now act for ${grant.grantor === me ? 'you' : name(grant.grantor)}.`); await reload(); }}>
      {forOthers && <Field label="For" name="grantor" required={false} options={people} hint={owner ? 'Leave empty for yourself; the owner can grant for anyone' : 'Leave empty for yourself; an admin can grant for anyone but the owner'} />}
      <Field label="Delegate" name="delegate" options={people.filter(p => p.value !== me)} />
      <Field label="Access" name="level" options={LEVELS} defaultValue="submit" />
    </Form></div>
    {(programs.length > 0 || grants.length > 0) && <div className="sub-form">
      <h3>Card charge classification</h3>
      <p className="muted">Your colleague can mark your draft charges as business or personal for the program you choose. They’ll find those charges on their Claims page.</p>
      {grants.length > 0 && <ul className="ruled-list">{grants.map((g: D) => <li className="job" key={g.id}>
        <span>{name(g.delegate)} · {programLabel(g.program, g.issuer)}</span>
        <button className="button small" onClick={async () => {
          try { await call(`card-classification-grants/${g.id}/revoke`, {}); onNotice('Card classification access ended.'); await reload(); }
          catch (e) { onNotice((e as Error).message); }
        }}>Revoke classification access</button>
      </li>)}</ul>}
      {programs.length > 0 && <Form label="Grant classification access" onSubmit={async (v, form) => {
        await call('card-classification-grants', v); form.reset(); onNotice(`Classification access granted to ${name(v.delegate)}.`); await reload();
      }}>
        <Field label="Card program" name="program" options={programs.map((p: D) => ({ value: p.id, label: programLabel(p.id, p.issuer) }))} />
        <Field label="Classification colleague" name="delegate" options={people.filter(p => p.value !== me)} />
      </Form>}
    </div>}
  </Section>;
}
