import { useState } from 'react';
import { apiHref, call, money, plural, type D } from './api';
import { Empty, Section } from './parts';

export function ExpensifyHistory({ history, title = 'Imported history' }: { history: D[]; title?: string }) {
  const expenses = new Map<string, D[]>();
  for (const entry of history.filter(row => row.kind === 'expense' && row.source === 'expensify')) {
    const report = expenses.get(entry.report) ?? [];
    report.push(entry);
    expenses.set(entry.report, report);
  }
  const reports = history.filter(row => row.kind === 'report' && row.source === 'expensify');
  return <Section title={title} label={title}>
    {reports.length ? <>
      <p>{plural(reports.length, 'report')}</p>
      <ul className="ruled-list">{reports.map(report => <li key={report.id}>
        <details>
          <summary><strong>{report.name}</strong> · {report.employee} · {report.displayStatus || report.sourceStatus} · {money(report.totalMinor, report.currency)}</summary>
          <p>Report {report.reportId}{report.manager && ` · Approver ${report.manager}`}
            {report.submitted && ` · Submitted ${report.submitted}`}{report.approved && ` · Approved ${report.approved}`}
            {report.reimbursed && ` · Paid ${report.reimbursed}`}</p>
          <ul className="ruled-list">{(expenses.get(report.reportId) ?? []).map(expense => <li key={expense.id}>
            <div><strong>{expense.merchant}</strong> · {expense.date} · {money(expense.amountMinor, expense.currency)}</div>
            <div>Expense {expense.transactionId}{expense.category && ` · ${expense.category}`}{expense.glCode && ` · GL ${expense.glCode}`}
              {expense.tag && ` · ${expense.tag}`} · {expense.reimbursable ? 'Reimbursable' : 'Non-reimbursable'}{expense.billable && ' · Billable'}</div>
            {expense.originalCurrency && expense.originalCurrency !== expense.currency && <div>Original {money(expense.originalAmountMinor, expense.originalCurrency)}
              {expense.currencyConversionRate && ` · Rate ${expense.currencyConversionRate}`}</div>}
            {expense.inserted && <div>Recorded {expense.inserted}</div>}
            {expense.distance && <div>Distance {expense.distance.count} · Rate {expense.distance.rate}</div>}
            {expense.comment && <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{expense.comment}</div>}
            {expense.receipt?.sha256 ? <a href={apiHref(`import/expensify/receipts/${encodeURIComponent(expense.transactionId)}`)}>{expense.receipt.name} · receipt retained</a>
              : (expense.receipt?.filename || expense.receipt?.id || expense.receipt?.url) && <div>Receipt file unavailable{expense.receipt.filename && ` · ${expense.receipt.filename}`}</div>}
          </li>)}</ul>
        </details>
      </li>)}</ul>
    </> : <Empty title="No imported reports">Your Expensify reports appear here as read-only history.</Empty>}
  </Section>;
}

export function MyExpensifyHistory() {
  const [history, setHistory] = useState<D[]>(), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const load = async () => {
    setBusy(true);
    setError('');
    try { setHistory((await call('import/expensify/history')).history); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };
  if (history) return <ExpensifyHistory history={history} />;
  return <><button className="button" disabled={busy} onClick={load}>View imported expense history</button>{error && <p role="alert">{error}</p>}</>;
}
