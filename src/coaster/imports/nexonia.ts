/** Labels for a detailed Expenses report in Nexonia's Reporting module. */
export const NEXONIA_SOURCE = {
  label: 'Nexonia',
  id: 'ID',
  report: 'Expense Report - ID',
  date: 'Transaction Date',
  employee: 'User - Email Address',
  merchant: 'Card Transaction Vendor',
  amount: 'Original Amount',
  currency: 'Item Currency',
  memo: 'Memo',
  category: 'Expense Category - Name',
  gl: 'Account - Code',
} as const;

export const NEXONIA_HISTORY_COLUMNS = {
  reportName: 'Expense Report - Title',
  sourceStatus: 'Status',
  paidBy: 'Paid By',
} as const;

/** Normalize an unambiguous grouping separator or excess zeroes after the cents. */
export function nexoniaAmount(value: string): string {
  const amount = /^(-?)(\d+|\d{1,3}(?:,\d{3})+)(?:(\.\d{1,2})0*)?$/.exec(value);
  if (amount) return amount[1] + amount[2].replaceAll(',', '') + (amount[3] ?? '');
  return value;
}
