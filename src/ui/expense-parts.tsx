import { money, type D } from './api';

/** The same numbered parts appear on the claim, in the compact review and in each saved revision. */
export function ExpenseParts({ expense, currency, note }: { expense: D; currency: string; note?: string }) {
  const parts: D[] = expense.allocations ?? [];
  return <>
    {parts.map((part, index) => <span key={index} className="split-line expense-part">
      {parts.length > 1 && <span className="block">Part {index + 1} · {money(part.amount_minor, currency)}{part.description && ` · ${part.description}`}</span>}
      {parts.length === 1 && part.description && `${part.description} · `}Category: {part.category_name}
      {part.cost_centre && ` · Cost center: ${part.cost_centre}`}
    </span>)}
    {note && <span className="split-line expense-change">{note}</span>}
  </>;
}
