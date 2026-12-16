import { useId, useRef, useState, type ReactNode } from 'react';
import { Icon } from './icons';

type ActionProps = {
  title: string;
  icon?: string;
  note?: string;
  inPanel?: boolean;
  className?: string;
  records?: ReactNode;
  children: ReactNode;
};

/** Keep the form mounted, including selected files and errors. Existing work stays visible. */
export function ClaimAction({ title, icon, note, inPanel, className = '', records, children }: ActionProps) {
  const id = useId(), trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const Heading = inPanel ? 'h3' : 'h2';
  return <section className={`claim-action ${inPanel ? 'panel-block' : 'panel'} ${className}`.trim()} aria-label={title}
    onKeyDown={event => {
      if (event.key !== 'Escape' || !open || event.defaultPrevented) return;
      const target = event.target as HTMLElement;
      if (target.closest('details') || (target !== trigger.current && !target.closest('.action-body'))) return;
      setOpen(false);
      trigger.current?.focus();
    }}>
    <Heading>
      <button type="button" ref={trigger} aria-expanded={open} aria-describedby={id + '-note'} aria-controls={id} onClick={() => setOpen(!open)}>
        {icon && <Icon name={icon} />}
        {title}
      </button>
    </Heading>
    <small className="action-note" id={id + '-note'}>{note && <span>{note}</span>}<span className="action-error">Check form</span></small>
    <div id={id} hidden={!open} className="action-body">{children}</div>
    {records}
  </section>;
}
