import { useState, type ChangeEvent } from 'react';
import { call, fileBase64, today, type D } from './api';
import { Field, Form, Section } from './parts';
import { CodingFields } from './coding';
import { go } from './app';

/** An expense added without choosing a claim files itself into this month's report, or its trip's (AUTO-001). */
export function QuickExpense({ state, reload, initial, receipt, title = 'Add an expense' }: { state: D; reload: () => Promise<unknown>; initial?: D; receipt?: D; title?: string }) {
  const categories = state.categories.filter((c: D) => c.active === 1).map((c: D) => ({ value: c.id, label: c.name }));
  const trips = state.requests.filter((r: D) => r.employee_email === state.actor.email && r.status === 'approved').map((r: D) => ({ value: r.id, label: r.title }));
  const schedule = state.business.auto_submit;
  const [currency, setCurrency] = useState(initial?.currency ?? state.business.currency);
  const [category, setCategory] = useState('');
  const [coding, setCoding] = useState<Record<string, string>>({});
  const cashDraft = receipt?.cashDraft?.claim_status === 'draft' ? receipt.cashDraft : null;
  return <Section title={title}>
    {receipt
      ? <p className="muted">{cashDraft ? 'This expense will use the cash draft already prepared for this receipt.' : 'This expense will open in a new draft claim.'} Approvers and finance can see this receipt once the expense is submitted.</p>
      : <p className="muted">It goes into your report for its month, or for the trip you link it to{schedule ? `, and submits ${schedule === 'twice-monthly' ? 'twice a month' : schedule === 'daily' ? 'each business day' : schedule === 'weekly' ? 'each week' : 'each month'} once it is complete` : ''}.</p>}
    <Form label={receipt ? 'Save draft expense' : 'Add to report'} onSubmit={async (v, form) => {
      const fields = { date: v.date, merchant: v.merchant, amount: v.amount, request: v.request || null, currency: v.currency || state.business.currency, manualRate: v.manualRate || undefined, salesTax: v.salesTax || undefined };
      let claim;
      if (receipt) {
        claim = await call(`receipt-inbox/${receipt.id}/expense`, { ...fields, category: v.category, coding, expectedSequence: receipt.lifecycleSequence });
      } else {
        const file = v.receiptFile as File | undefined;
        claim = await call('expenses', { ...fields, kind: 'receipt', allocations: [{ category: v.category }], receiptFile: file?.size ? { name: file.name, base64: await fileBase64(file), source: 'upload' } : undefined });
      }
      form.reset(); await reload(); go('claims', claim.id);
    }}>
      <Field label="Expense date" name="date" type="date" defaultValue={initial?.date ?? cashDraft?.expense_date ?? today()} />
      <Field label="Paid to" name="merchant" defaultValue={initial?.merchant} />
      <Field label="Amount paid" name="amount" inputMode="decimal" placeholder="0.00" defaultValue={initial?.amount ?? initial?.total} hint={currency} />
      {receipt && <Field label="Expense currency" name="currency" value={currency} onChange={(e: ChangeEvent<HTMLInputElement>) => setCurrency(e.target.value.toUpperCase())} maxLength={3} />}
      {receipt && currency && currency !== state.business.currency && <Field label="Conversion rate" name="manualRate" required={false} inputMode="decimal" hint={`${state.business.currency} for one ${currency}; needed when automatic conversion is off`} />}
      {receipt && state.business.sales_tax_account && <Field label="Expense sales tax" name="salesTax" required={false} inputMode="decimal" defaultValue={initial?.salesTax} />}
      <Field label="Expense category" name="category" options={categories} onChange={(e: ChangeEvent<HTMLSelectElement>) => setCategory(e.target.value)} />
      {receipt && <CodingFields catalog={state.coding} value={coding} categories={[category]} onChange={setCoding} allowSuggested />}
      {trips.length > 0 && <Field label="Trip" name="request" required={false} options={trips} hint={receipt ? undefined : "Its report collects the trip's expenses"} />}
      {!receipt && <label className="field field-wide"><span className="field-label">Its receipt (photo or PDF)</span><input type="file" name="receiptFile" accept="image/jpeg,image/png,image/webp,image/heic,application/pdf" /></label>}
    </Form>
  </Section>;
}
