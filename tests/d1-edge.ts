/** Reads a test can hold at the D1 edge: the start of the statement's SQL, the read method and the barrier path it calls. */
const gates = [
  { sql: 'SELECT receipt_id,sequence,reason FROM c_capture_lifecycle WHERE', method: 'all', path: 'after-reason-read' },
  { sql: 'SELECT COALESCE(SUM(i.amount_minor),0) AS n FROM c_items i JOIN c_claims c ON c.id=i.claim_id WHERE i.allowance_id=?', method: 'first', path: 'after-allowance-read' },
];

/** Pass-through D1 network-edge barrier; results still come from real SQLite. */
export function databaseAtEdge(env: any): D1Database {
  if (!env.DB_GATE) return env.DB;
  const queries = new WeakMap<object, string>();
  const statement = (prepared: any, sql: string): any => {
    const proxy = new Proxy(prepared, {
    get(target, key) {
      if (key === 'bind') return (...args: any[]) => statement(target.bind(...args), sql);
      if (key === 'first' && sql.includes('c_bank_accounts WHERE id=? AND member_email=?')) return async (...args: any[]) => {
        await env.DB_GATE.fetch('https://d1-edge.test/before-bank-notice');
        return target[key](...args);
      };
      const gate = gates.find(g => g.method === key && sql.startsWith(g.sql));
      if (gate) return async (...args: any[]) => {
        const result = await target[key](...args);
        await env.DB_GATE.fetch(`https://d1-edge.test/${gate.path}`);
        return result;
      };
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
    });
    queries.set(proxy, sql);
    return proxy;
  };
  return new Proxy(env.DB, {
    get(target, key) {
      if (key === 'prepare') return (sql: string) => statement(target.prepare(sql), sql);
      if (key === 'batch') return async (prepared: D1PreparedStatement[]) => {
        const statements = prepared.map(item => ({ sql: queries.get(item) ?? '' }));
        if (statements.some(item => /INSERT INTO c_(?:program_feeds|gusto_connection)\b/.test(item.sql)))
          await env.DB_GATE.fetch('https://d1-edge.test/before-provider-connection', { method: 'POST', body: JSON.stringify({ statements }) });
        if (statements.some(item => /INSERT OR IGNORE INTO c_qbd_requests/.test(item.sql)))
          await env.DB_GATE.fetch('https://d1-edge.test/before-desktop-queue');
        if (statements.some(item => /INSERT INTO c_coding_corrections/.test(item.sql)))
          await env.DB_GATE.fetch('https://d1-edge.test/before-coding-correction');
        if (statements.some(item => /INSERT INTO c_proposals|UPDATE c_proposals SET status='accepted'/.test(item.sql)))
          await env.DB_GATE.fetch('https://d1-edge.test/before-close-review');
        if (statements.some(item => /INSERT INTO c_account_corrections\b/.test(item.sql)))
          await env.DB_GATE.fetch('https://d1-edge.test/before-account-correction');
        const result = await target.batch(prepared);
        if (env.TEST_RECEIPT_COMMIT_ACK && statements.some(item => item.sql.startsWith('INSERT INTO c_capture_receipts('))) {
          const acknowledgment = await env.DB_GATE.fetch('https://d1-edge.test/after-receipt-commit');
          if (!acknowledgment.ok) throw new Error('Receipt commit acknowledgment lost');
        }
        return result;
      };
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
