import { useEffect, useState } from 'react';
import { call } from './api';
import { Form, Section } from './parts';

type Connection = { enabled: boolean; baseUrl: string; token?: string };

export function ScimSettings() {
  const [connection, setConnection] = useState<Connection>();
  const [error, setError] = useState('');
  useEffect(() => {
    call('settings/scim').then(setConnection).catch(e => setError(e.message));
  }, []);

  const configure = async (enabled: boolean) => setConnection(await call('settings/scim', { enabled }));
  return <Section title="SCIM employee provisioning">
    <p className="muted">Connect your directory to create employee accounts and end their access when they leave. Manage employee sign-in in <a href="/auth/settings/identity">Identity provider settings</a>.</p>
    {error && <p role="alert">{error}</p>}
    {connection && <>
      <p role="status">{connection.enabled ? 'Provisioning enabled' : 'Provisioning off'}</p>
      <label htmlFor="scim-base-url">SCIM base URL</label>
      <input id="scim-base-url" className="key-field" readOnly value={connection.baseUrl} onFocus={e => e.currentTarget.select()} />
      {connection.token && <div className="notice key-once" role="status">
        <label htmlFor="scim-token">Copy the bearer token to your directory now. Coaster shows it once.</label>
        <input id="scim-token" className="key-field" readOnly value={connection.token} onFocus={e => e.currentTarget.select()} />
        <button type="button" className="button small" onClick={() => setConnection({ enabled: connection.enabled, baseUrl: connection.baseUrl })}>Hide token</button>
      </div>}
      <Form label={connection.enabled ? 'Rotate SCIM token' : 'Enable SCIM and issue token'} onSubmit={() => configure(true)}>
        {connection.enabled && <p className="muted field-wide">Rotation immediately invalidates the previous token.</p>}
      </Form>
      {connection.enabled && <Form label="Disable SCIM" onSubmit={() => configure(false)}>
        <p className="muted field-wide">Disabling provisioning leaves existing employee access in place.</p>
      </Form>}
    </>}
  </Section>;
}
