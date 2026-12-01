import { useState } from 'react';
import { call, type D } from './api';
import { Field, Form, Section } from './parts';

export function LegalEntities({ state, saved }: { state: D; saved: (message: string) => Promise<void> }) {
  const { entities, assignments } = state.legalEntitySettings, business = state.business;
  const [removing, setRemoving] = useState(false), [error, setError] = useState('');
  const employees = state.members.filter((m: D) => m.active &&
    (m.is_employee || m.is_admin || m.is_finance || m.is_card_admin || m.is_manager || m.email === state.actor.email));
  const change = async (entityId: string, employee: string, assigned: boolean) => {
    await call(`settings/entities/${entityId}/members`, { employee, assigned });
    await saved(assigned ? 'Legal entity assigned.' : 'Legal entity assignment removed.');
  };
  const remove = async (entityId: string, employee: string) => {
    setRemoving(true);
    setError('');
    try { await change(entityId, employee, false); }
    catch (err) { setError((err as Error).message); }
    finally { setRemoving(false); }
  };
  return <Section title="Legal entities">
    <p className="muted">Everyone who files claims can use {business.name}, the primary entity. Assign employees to any additional entities they should file for. All entities use {business.currency}.</p>
    {entities.map((entity: D) => <div className="sub-form" key={entity.id}>
      <h3>{entity.name}</h3>
      {assignments.some((a: D) => a.entity_id === entity.id) ? <ul className="ruled-list">
        {assignments.filter((a: D) => a.entity_id === entity.id).map((a: D) => <li className="job" key={a.employee_email}>
          <span>{state.names[a.employee_email] ?? a.employee_email}</span>
          <button type="button" className="button small" disabled={removing} onClick={() => remove(entity.id, a.employee_email)}
            aria-label={`Remove ${state.names[a.employee_email] ?? a.employee_email} from ${entity.name}`}>Remove</button>
        </li>)}
      </ul> : <p className="muted">No employees assigned.</p>}
    </div>)}
    {error && <p className="form-error" role="alert">{error}</p>}
    {entities.length > 0 && employees.length > 0 && <Form label="Assign employee" onSubmit={v => change(v.entityId, v.employee, true)}>
      <Field label="Legal entity" name="entityId" options={entities.map((e: D) => ({ value: e.id, label: e.name }))} />
      <Field label="Employee" name="employee" options={employees.map((m: D) => ({ value: m.email, label: `${m.name} (${m.email})` }))} />
    </Form>}
    <Form label="Add legal entity" onSubmit={async (v, form) => { await call('settings/entities', v); form.reset(); await saved('Legal entity added.'); }}>
      <Field label="Legal entity name" name="name" maxLength={200} />
    </Form>
  </Section>;
}
