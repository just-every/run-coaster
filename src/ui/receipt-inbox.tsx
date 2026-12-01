import { useCallback, useEffect, useRef, useState } from 'react';
import { apiHref, call, type D } from './api';
import { Badge, Details, Empty, Field, Form, Section } from './parts';
import { ReceiptCardMatch } from './receipt-card-match';
import { ReceiptAttachment } from './receipt-attachment';
import { ReceiptCoding } from './receipt-coding';
import { ReceiptReading } from './receipt-reading';
import { ReceiptEmailAddress, ReceiptEmailProvenance } from './receipt-email';
import { ReceiptUploads } from './receipt-uploads';

const bytes = (size: number) => `${size.toLocaleString()} bytes`;

function ReceiptLifecycle({ receipt, receipts }: { receipt: D; receipts: D[] }) {
  return <ol>{receipt.lifecycle.map((event: D) => <li key={event.sequence} value={event.sequence}>
    {event.kind}{event.survivorId ? ` into ${receipts.find(other => other.id === event.survivorId)?.name ?? 'another receipt'}` : ''}
    {event.claimId && <> · <a href={`#/claims/${event.claimId}`}>{event.itemId ? 'Claim expense' : 'Claim'}</a></>}
    {' · '}{event.at} · {event.actorEmail}{event.onBehalfOf ? ` for ${event.onBehalfOf}` : ''} · {event.channel}
    {event.reason ? <p>{event.reason}</p> : event.kind === 'merged' ? <p>Identical file</p> : null}
  </li>)}</ol>;
}

export function ReceiptInbox({ state, onChanged }: { state: D; onChanged: () => Promise<D> }) {
  const [receipts, setReceipts] = useState<D[]>([]), [error, setError] = useState('');
  const uploadsDuringLoad = useRef<Set<string> | undefined>(undefined);
  const readInbox = async () => {
    const uploaded = new Set<string>();
    uploadsDuringLoad.current = uploaded;
    const data = await call('receipt-inbox');
    if (uploadsDuringLoad.current !== uploaded) return;
    uploadsDuringLoad.current = undefined;
    const listed = new Set(data.receipts.map((receipt: D) => receipt.id));
    setReceipts(previous => [...previous.filter(receipt => uploaded.has(receipt.id) && !listed.has(receipt.id)), ...data.receipts]);
    setError('');
  };
  const reload = async () => { await Promise.all([readInbox(), onChanged()]); };
  useEffect(() => {
    const refresh = () => { if (navigator.onLine) readInbox().catch(e => setError(e.message)); };
    refresh();
    window.addEventListener('online', refresh);
    return () => window.removeEventListener('online', refresh);
  }, [state.claims]);
  const onUploaded = useCallback((receipt: D) => {
    uploadsDuringLoad.current?.add(receipt.id);
    setReceipts(previous => previous.some(row => row.id === receipt.id) ? previous : [receipt, ...previous]);
  }, []);
  const cards = (rows: D[]) => <ul className="receipt-inbox-list">{rows.map(receipt => <li key={receipt.id}>
      <div className="section-head"><a href={apiHref(`receipt-inbox/${receipt.id}`)}>{receipt.name}</a><Badge status={receipt.state} words={receipt.state === 'needs-attention' ? 'Needs attention' : receipt.state === 'read' ? 'Read' : receipt.state === 'reading' ? 'Reading' : 'Received'} tone={receipt.state === 'read' ? 'done' : receipt.state === 'needs-attention' ? 'wait' : 'quiet'} /></div>
      <p className="muted">{receipt.attentionReason}</p>
      {receipt.emailSource && <ReceiptEmailProvenance source={receipt.emailSource} />}
      {receipt.cashDraft && <p>Cash draft · {receipt.cashDraft.needs_details ? 'needs details' : receipt.cashDraft.claim_status ?? 'claim expired'} · expense date {receipt.cashDraft.expense_date} (UTC upload date). {receipt.cashDraft.claim_status && <a href={`#/claims/${receipt.cashDraft.claim_id}`}>Open draft claim</a>} No amount was inferred; this original remains in your inbox{receipt.attachment ? ' and is attached to an expense.' : ' and is currently unattached.'}</p>}
      <Details label="File provenance"><dl><dt>Size and format</dt><dd>{bytes(receipt.size)} · {receipt.mediaType}</dd><dt>Uploaded by</dt><dd>{receipt.uploadedBy}</dd><dt>Received</dt><dd>{receipt.uploadedAt}</dd><dt>Source</dt><dd>{receipt.emailSource ? 'Email' : receipt.source}</dd><dt>SHA-256</dt><dd className="receipt-fingerprint">{receipt.sha256}</dd></dl><ol>{receipt.history.map((event: D) => <li key={event.sequence} value={event.sequence}>{event.state.replaceAll('-', ' ')} · {event.at} · {event.actorEmail}{event.onBehalfOf ? ` for ${event.onBehalfOf}` : ''} · {event.channel}{event.reason ? ` · ${event.reason}` : ''}</li>)}</ol></Details>
      {receipt.disposition === 'active' && <ReceiptAttachment key={`${receipt.id}:${receipt.lifecycleSequence}`} receipt={receipt} claims={state.claims} employee={state.actor.email} reload={reload} />}
      {receipt.disposition === 'active' && <ReceiptCardMatch key={`match:${receipt.id}:${receipt.lifecycleSequence}`} receipt={receipt} currency={state.business?.currency??'USD'} reload={reload} />}
      {receipt.disposition === 'active' && <ReceiptReading receipt={receipt} state={state} reload={reload} />}
      {receipt.disposition === 'active' && <ReceiptCoding receipt={receipt} state={state} reload={reload} />}
      {receipt.disposition === 'active' && receipt.lifecycle.length > 0 && <Details label="Private receipt history"><ReceiptLifecycle receipt={receipt} receipts={receipts} /></Details>}
      {receipt.disposition === 'active' ? !receipt.attachment && <>
        <Details label={`Discard ${receipt.name}`}><p>The original and your reason stay in your private history. This cannot be undone.</p><Form label="Discard receipt" onSubmit={async values => { await call(`receipt-inbox/${receipt.id}/discard`, { reason: values.reason, expectedSequence: receipt.lifecycleSequence }); await reload(); }}><Field label="Reason" name="reason" type="textarea" maxLength={1000} /></Form></Details>
        {receipts.some(other => other.id !== receipt.id && other.disposition === 'active') && <Details label={`Merge ${receipt.name} into another receipt`}><p>This receipt is retired as a duplicate and stays in your private history; the receipt you keep is not changed. A reason is needed unless both files are identical. This cannot be undone.</p><Form label="Merge receipt" onSubmit={async values => { await call(`receipt-inbox/${receipt.id}/merge`, { survivorId: values.survivorId, reason: values.reason, expectedSequence: receipt.lifecycleSequence }); await reload(); }}><Field label="Receipt to keep" name="survivorId" options={receipts.filter(other => other.id !== receipt.id && other.disposition === 'active').map(other => ({ value: other.id, label: `${other.name} · ${other.uploadedAt}${other.sha256 === receipt.sha256 ? ' · identical file' : ''}` }))} /><Field label="Reason for merging" name="reason" type="textarea" required={false} maxLength={1000} /></Form></Details>}
      </> : <section aria-label={`Disposition of ${receipt.name}`}><h4>{receipt.disposition === 'merged' ? 'Merged' : 'Discarded'}</h4><ReceiptLifecycle receipt={receipt} receipts={receipts} /></section>}
    </li>)}</ul>;
  const active = receipts.filter(receipt => receipt.disposition === 'active'), discarded = receipts.filter(receipt => receipt.disposition === 'discarded'), merged = receipts.filter(receipt => receipt.disposition === 'merged');
  return <Section title="Receipt inbox" className="receipt-inbox" label="Receipt inbox">
    <p className="muted">Keep receipts here before you enter their expenses. JPEG, PNG, WebP, HEIC and multi-page PDF, up to 10 MB each. Enter expense details by hand, or explicitly choose receipt reading when your business enables it.</p>
    <Details label="Email receipts"><ReceiptEmailAddress /></Details>
    <ReceiptUploads account={state.receiptQueueAccount} actingFor={state.actor.delegate ? state.actor.email : ''} onUploaded={onUploaded} />
    {error && <p role="alert" className="form-error">{error} <button className="button small" onClick={() => reload().catch(e => setError(e.message))}>Reload inbox</button></p>}
    <section aria-label="Active receipts">{active.length ? cards(active) : <Empty title="Your inbox is empty">Upload or photograph a receipt to keep its original here.</Empty>}</section>
    {discarded.length > 0 && <section aria-label="Discarded receipts"><h3>Discarded receipts</h3><p className="muted">Originals remain downloadable. Discarded receipts stay here as history and cannot return to the active inbox.</p>{cards(discarded)}</section>}
    {merged.length > 0 && <section aria-label="Merged receipts"><h3>Merged receipts</h3><p className="muted">Originals remain downloadable. A merged duplicate stays here as history and cannot return to the active inbox.</p>{cards(merged)}</section>}
  </Section>;
}
