import { useEffect, useState } from 'react';
import { apiHref, call, day, fileBase64, money, plural, type D } from './api';
import { Choice, Empty, PageHead, Section } from './parts';
import { Work } from './shell';
import type { ViewProps } from './claims';
import { CardHistory } from './card-history';
import { EmburseConfiguration } from './emburse-configuration';
import { CutoverReport } from './cutover-report';
import { ConcurImport } from './concur-import';

const HISTORY = [['open', 'Open (not submitted)'], ['submitted', 'Submitted'], ['approved', 'Approved'], ['reimbursed', 'Reimbursed'], ['closed', 'Closed']];
const JOB_WORDS: Record<string, string> = { completed: 'Imported', undone: 'Undone', queued: 'Waiting to import', applying: 'Importing', failed: 'Stopped part way', undoing: 'Undoing' };
const SOURCE_NAMES: Record<string, string> = { sage: 'Sage Expense Management', expensify: 'Expensify', ramp: 'Ramp', brex: 'Brex', navan: 'Navan', certify: 'Certify', chromeriver: 'Chrome River', abacus: 'Abacus', nexonia: 'Nexonia', concur: 'SAP Concur' };
const GUESS: Record<string, string> = { open: 'open', processing: 'submitted', approved: 'approved', reimbursed: 'reimbursed', closed: 'closed', archived: 'closed', paid: 'reimbursed' };

/** The Expensify move-in kit: preview writes nothing, import applies exactly what was previewed, undo reverses it. */
export function MoveIn({ state, reload }: ViewProps) {
  const [file, setFile] = useState<{ name: string; csv: string }>(), [date, setDate] = useState('YYYY-MM-DD'), [statuses, setStatuses] = useState<Record<string, string>>({});
  const [format, setFormat] = useState('report-template'), [employees, setEmployees] = useState<Record<string, string>>({});
  const [confirmedCurrency, setConfirmedCurrency] = useState(false), [needsReview, setNeedsReview] = useState(false);
  const [receipts, setReceipts] = useState<D[]>([]);
  const [preview, setPreview] = useState<D>(), [jobs, setJobs] = useState<D>(), [cutover, setCutover] = useState<D>(), [error, setError] = useState(''), [busy, setBusy] = useState(false), [notice, setNotice] = useState('');
  const refresh = async () => { const [imports, report] = await Promise.all([call('import'), call('import/cutover')]); setJobs(imports); setCutover(report); await reload(); };
  useEffect(() => { refresh().catch(e => setError(e.message)); }, []);
  const currentView = format === 'current-view', currency = state.business?.currency ?? 'USD';
  const input = () => ({
    csv: file?.csv, filename: file?.name,
    ...(currentView ? { mapping: { format, date, employees, ...(confirmedCurrency ? { currency } : {}) } } :
      { mapping: { date, statuses }, ...(receipts.length ? { receipts } : {}) }),
  });
  async function run(work: () => Promise<void>) { setBusy(true); setError(''); setNotice(''); try { await work(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); } }
  async function downloadSageCsv(job: D) {
    const { originals } = await call('import/status', { source: job.source, id: job.id, mappingVersion: job.mappingVersion });
    const artifact = originals.find((original: D) => original.kind === 'artifact');
    if (artifact?.original.status !== 'retained') throw new Error('The original CSV is no longer available.');
    const bytes = Uint8Array.from(atob(artifact.original.base64), character => character.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([bytes], { type: 'text/csv' }));
    const link = document.createElement('a');
    link.href = url; link.download = artifact.name; link.click();
    URL.revokeObjectURL(url);
  }
  async function undoImport(j: D) {
    const { job } = await call('import/undo', { source: j.source, id: j.id, mappingVersion: j.mappingVersion });
    setNotice(job.state === 'undone' ? 'Import undone.' : 'Undo is in progress. Continue undo in Imports.');
    await refresh();
  }
  async function look(mapping = statuses) {
    if (currentView) {
      setPreview(await call('import/preview', input()));
      setNeedsReview(false);
      return;
    }
    const result = await call('import/preview', { ...input(), mapping: { date, statuses: mapping } });
    const filled = { ...mapping };
    for (const s of result.summary.statuses) if (!filled[s] && GUESS[s.toLowerCase()]) filled[s] = GUESS[s.toLowerCase()];
    if (JSON.stringify(filled) !== JSON.stringify(mapping)) { setStatuses(filled); return look(filled); }
    setPreview(result);
  }
  const s = preview?.summary;
  const currentExpenses = (jobs?.history ?? []).filter((h: D) => h.source === 'expensify' && h.format === 'current-view');
  async function commit() {
    const r = await call('import/commit', { ...input(), fingerprint: preview!.fingerprint });
    const records = currentView ? plural(s.expenses, 'expense') : `${plural(s.reports, 'report')} with ${plural(s.expenses, 'expense')}`;
    setNotice(r.job.state === 'completed' ? `Imported ${records}.` : `Imported ${r.job.checkpoint} of ${r.job.total} records; resume to finish.`);
    setPreview(undefined);
    await refresh();
  }
  return <Work className="move-in">
    <PageHead title="Move in" line="Bring in expense history from your previous tool. Coaster keeps it read-only and uses it to flag possible duplicate claims." />
    <div className="cards">
      <div className="cards-2">
        <Section title="Import a file" label="Import a file">
          {currentView ?
            <p className="muted">In Expensify Spend → Expenses, add Transaction ID, Date, From, Merchant and Amount under Display → Edit columns. Select the expenses and <a href="https://help.expensify.com/articles/new-expensify/reports-and-expenses/How-to-Export-Expenses" target="_blank" rel="noreferrer">export Current view</a>.</p> :
            <p className="muted">Build the file with the <a href="https://integrations.expensify.com/Integration-Server/doc/export_report_template.html" target="_blank" rel="noreferrer">Expensify report export template</a>. Preview writes nothing. Import applies the reviewed file and mapping.</p>}
          <div className="record-form">
            <Choice label="Expensify export format" value={format} disabled={busy} onChange={(e: any) => { setFormat(e.target.value); setPreview(undefined); }}>
              <option value="report-template">Report template CSV</option><option value="current-view">Current view expense CSV</option>
            </Choice>
            <label className="field field-wide"><span className="field-label">Expensify CSV</span><input type="file" accept=".csv,text/csv" disabled={busy} onChange={e => {
              const f = e.target.files?.[0];
              setPreview(undefined); setFile(undefined); setEmployees({}); setConfirmedCurrency(false);
              if (f) void run(async () => {
                if (f.size > 2_000_000) throw new Error('Choose an Expensify CSV of at most 2 MB');
                const bytes = await f.arrayBuffer();
                let csv: string;
                try { csv = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
                catch { throw new Error('Choose a UTF-8 Expensify CSV'); }
                setFile({ name: f.name, csv });
              });
            }} /></label>
            {!currentView && <label className="field field-wide"><span className="field-label">Expensify receipt files</span><input type="file" multiple accept="image/jpeg,image/png,image/webp,image/heic,application/pdf" onChange={async e => { setPreview(undefined); setReceipts(await Promise.all([...(e.target.files ?? [])].map(async f => ({ name: f.name, base64: await fileBase64(f) })))); }} /></label>}
            <Choice label="Dates in the file" value={date} disabled={busy} onChange={(e: any) => { setDate(e.target.value); setPreview(undefined); }}><option value="YYYY-MM-DD">2026-03-31</option><option value="MM/DD/YYYY">03/31/2026</option><option value="DD/MM/YYYY">31/03/2026</option></Choice>
            {currentView && <label className="field field-wide"><span><input type="checkbox" checked={confirmedCurrency} disabled={busy} onChange={e => { setConfirmedCurrency(e.target.checked); setNeedsReview(true); }} /> Amounts without a currency code are in {currency}</span></label>}
            <div className="form-end"><button className="button primary" disabled={!file || busy} onClick={() => run(() => look())}>Preview</button></div>
          </div>
          {error && <p className="form-error" role="alert">{error}</p>}
          {notice && <p className="reconciled" role="status">{notice}</p>}
          {s && <div className="preview">
            <h3>Preview · nothing imported yet</h3>
            <p>{currentView ? plural(s.expenses, 'expense') : `${s.reports} reports · ${s.expenses} expenses · ${s.receipts} receipts`} · {money(s.totalMinor, currency)}</p>
            {currentView && s.employeeNames?.length > 0 && <div className="record-form">
              {s.employeeNames.map((name: string) => <label className="field" key={name}><span className="field-label">Employee email for {name}</span>
                <input type="email" disabled={busy} value={Object.hasOwn(employees, name) ? employees[name] : ''} onChange={e => { setEmployees({ ...employees, [name]: e.target.value }); setNeedsReview(true); }} />
              </label>)}
            </div>}
            <div className="record-form">{s.statuses.map((status: string) => <Choice key={status} label={`Expensify “${status}” becomes`} value={statuses[status] ?? ''} onChange={(e: any) => setStatuses({ ...statuses, [status]: e.target.value })}><option value="">Choose…</option>{HISTORY.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</Choice>)}</div>
            <div className="actions"><button className="button" disabled={busy} onClick={() => run(() => look())}>Preview again with this mapping</button>
            <button className="button primary" disabled={busy || s.errors.length > 0 || (currentView && needsReview)} onClick={() => run(commit)}>Import {currentView ? plural(s.expenses, 'expense') : plural(s.reports, 'report')}</button></div>
            {s.errors.length > 0 && <><h3>Fix these first</h3><ul className="ruled-list">{s.errors.map((m: string) => <li key={m} className="form-error">{m}</li>)}</ul></>}
            {s.warnings.map((m: string) => <p key={m} className="muted">{m}</p>)}
          </div>}
        </Section>
        <Section title="Imports" label="Imports">
          {jobs?.jobs.length ? <ul className="ruled-list">{jobs.jobs.map((j: D) => <li key={j.id} className="job">
            <span>{SOURCE_NAMES[j.source] ?? j.source} · {JOB_WORDS[j.state] ?? 'Import'} · {['completed', 'undoing', 'undone'].includes(j.state) ? `${j.total} records` : `${j.checkpoint} of ${j.total} records`}</span>
            <span className="actions">{j.source === 'nexonia' && <a className="button small" href={apiHref(`import/nexonia/${j.id}/original.csv`)} download>Download original CSV</a>}
              {j.source === 'sage' && j.state === 'completed' && <button className="button small" disabled={busy} onClick={() => run(() => downloadSageCsv(j))}>Download original CSV</button>}
              {['queued', 'applying', 'failed'].includes(j.state) && <button className="button small" disabled={busy} onClick={() => run(async () => { await call('import/resume', { source: j.source, id: j.id, mappingVersion: j.mappingVersion }); await refresh(); })}>Resume</button>}
              {['completed', 'undoing'].includes(j.state) && <button className="button small" disabled={busy} onClick={() => run(() => undoImport(j))}>{j.state === 'undoing' ? 'Continue undo' : 'Undo import'}</button>}</span>
          </li>)}</ul> : <Empty title="Nothing imported yet">Each import is listed here with its records, and can be undone.</Empty>}
        </Section>
      </div>
      <Section title="Imported history" label="Imported history">
        {jobs?.history.filter((h: D) => h.kind === 'report').length ? <table className="plain"><thead><tr><th>Report</th><th>Employee</th><th>Status</th><th className="figure">Total</th></tr></thead><tbody>
          {jobs.history.filter((h: D) => h.kind === 'report').map((r: D) => <tr key={r.id}><td>{r.name}{jobs.history.filter((h: D) => h.source === 'expensify' && h.kind === 'expense' && h.report === r.reportId && h.receipt?.sha256).map((e: D) => <small className="split-line" key={e.id}>{e.merchant} · {e.receipt.name} · receipt retained</small>)}</td><td>{r.employee}</td><td>{HISTORY.find(([v]) => v === r.status)?.[1] ?? r.status}{r.reimbursed ? ` · ${day(r.reimbursed)}` : ''}</td><td className="figure">{money(r.totalMinor, r.currency)}</td></tr>)}
        </tbody></table> : !currentExpenses.length && <Empty title="No imported reports">Reports you import from Expensify appear here, read-only.</Empty>}
        {currentExpenses.length > 0 && <table className="plain"><thead><tr><th>Expense</th><th>Employee</th><th>Date</th><th className="figure">Amount</th></tr></thead><tbody>
          {currentExpenses.map((expense: D) => <tr key={expense.id}><td>{expense.merchant}</td><td>{expense.employee}</td><td>{day(expense.date)}</td><td className="figure">{money(expense.amountMinor, expense.currency)}</td></tr>)}
        </tbody></table>}
      </Section>
      <EmburseConfiguration expensify state={state} onImported={refresh} />
      <CutoverReport report={cutover} />
      <CardHistory kind="card" history={jobs?.history ?? []} currency={currency} onImported={refresh} />
      <EmburseConfiguration state={state} onImported={refresh} />
      <CardHistory kind="emburse" history={jobs?.history ?? []} currency={currency} onImported={refresh} />
      <ConcurImport state={state} history={jobs?.history??[]} onImported={refresh}/>
      <CardHistory kind="sage" history={jobs?.history ?? []} currency={currency} onImported={refresh} />
    </div>
  </Work>;
}
