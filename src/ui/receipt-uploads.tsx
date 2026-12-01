import { useEffect, useRef, useState } from 'react';
import { plural, type D } from './api';
import { queuedUploads, removeUpload, storeUploads, type QueuedReceipt } from './receipt-upload-store';
import { CAPTURE_RECEIPT_LIMIT } from '../coaster/receipts/upload';

const formats = 'image/jpeg,image/png,image/webp,image/heic,application/pdf';
const storageError = 'This browser could not open or save the receipt queue. Check available storage and try again.';

/** Each selection is stored before the first request and kept until its upload is acknowledged. */
export function ReceiptUploads({ account, actingFor, onUploaded }: { account: string; actingFor: string; onUploaded: (receipt: D) => void }) {
  const [over, setOver] = useState(false), [busy, setBusy] = useState(false), [saving, setSaving] = useState(false);
  const [online, setOnline] = useState(true), [pending, setPending] = useState(0);
  const [progress, setProgress] = useState(''), [error, setError] = useState(''), [failures, setFailures] = useState<string[]>([]);
  const wake = useRef(() => {});

  useEffect(() => {
    const controller = new AbortController(), signal = controller.signal;
    const headers: Record<string, string> = { 'x-coaster-receipt-account': account };
    if (actingFor) headers['x-coaster-acting-for'] = actingFor;
    let running = false, requested = false, retryDelay = 1000, timer: number | undefined;

    async function sync() {
      if (signal.aborted) return;
      if (running) { requested = true; return; }
      window.clearTimeout(timer);
      running = true;
      try {
        const items = await queuedUploads(account);
        signal.throwIfAborted();
        setPending(items.length);
        if (!items.length || !navigator.onLine) return;
        setBusy(true); setError('');
        let saved = 0, settled = 0, blocked = false;
        const refused: string[] = [];
        for (const [index, item] of items.entries()) {
          if (!navigator.onLine) break;
          setProgress(`Uploading ${index + 1} of ${items.length}: ${item.name}`);
          let failure = '';
          if (!item.file) failure = 'Each receipt can be at most 10 MB';
          else {
            const body = new FormData(); body.set('file', item.file, item.name); body.set('source', item.source);
            let response: Response;
            try {
              response = await fetch('/api/coaster/receipt-inbox', { method: 'POST', headers: { ...headers, 'idempotency-key': item.id }, body, signal });
            } catch {
              signal.throwIfAborted();
              continue;
            }
            const value = await response.json().catch(() => null) as D | null;
            signal.throwIfAborted();
            if (response.ok && typeof value?.receipt?.id === 'string') {
              await removeUpload(item);
              signal.throwIfAborted();
              onUploaded(value.receipt);
              saved++; settled++;
              setPending(items.length - settled);
              continue;
            }
            if (response.status === 401 || response.status === 403) {
              setError('Sign in with the account that queued these files, then retry the uploads.');
              blocked = true;
              break;
            }
            if (![400, 413, 415, 422].includes(response.status)) continue;
            failure = value?.error || 'Upload refused; choose the file again';
          }
          await removeUpload(item);
          signal.throwIfAborted();
          refused.push(`${item.name}: ${failure}`);
          settled++;
          setPending(items.length - settled);
          setFailures(previous => [...previous, `${item.name}: ${failure}`]);
        }
        const remaining = items.length - settled;
        setProgress(remaining ? '' : `${saved} of ${items.length} receipts saved${refused.length ? `; ${refused.length} refused` : ''}.`);
        if (remaining && navigator.onLine && !blocked) {
          timer = window.setTimeout(sync, retryDelay);
          retryDelay = Math.min(retryDelay * 2, 30_000);
        } else retryDelay = 1000;
      } catch {
        if (!signal.aborted) setError(storageError);
      } finally {
        running = false;
        if (!signal.aborted) setBusy(false);
        if (requested) { requested = false; void sync(); }
      }
    }

    const connection = () => {
      setOnline(navigator.onLine);
      if (navigator.onLine) {
        retryDelay = 1000;
        void sync();
      } else window.clearTimeout(timer);
    };
    wake.current = () => { retryDelay = 1000; void sync(); };
    const foreground = () => { if (document.visibilityState === 'visible') connection(); };
    window.addEventListener('online', connection);
    window.addEventListener('offline', connection);
    document.addEventListener('visibilitychange', foreground);
    setOnline(navigator.onLine);
    void sync();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      window.removeEventListener('online', connection);
      window.removeEventListener('offline', connection);
      document.removeEventListener('visibilitychange', foreground);
    };
  }, [account, actingFor, onUploaded]);

  async function upload(files: File[], source: QueuedReceipt['source'] = 'upload') {
    if (saving || busy || !files.length) return;
    setSaving(true); setError(''); setFailures([]); setProgress('');
    try {
      const now = Date.now();
      await storeUploads(files.map((file, index) => ({
        account, id: crypto.randomUUID(), name: file.name, source,
        file: file.size <= CAPTURE_RECEIPT_LIMIT ? file : null, queuedAt: now + index,
      })));
      wake.current();
    } catch { setError(storageError); }
    finally { setSaving(false); }
  }

  return <>
    <div className={`receipt-drop${over ? ' receipt-drop-over' : ''}`} role="group" aria-label="Drop receipt files" aria-busy={busy || saving}
      onDragOver={e => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
      onDrop={e => { e.preventDefault(); setOver(false); void upload([...e.dataTransfer.files]); }}>
      <p>Drop receipt files here, or choose files below.</p>
      <label className="field"><span className="field-label">Upload receipts</span><input type="file" multiple accept={formats} disabled={busy || saving} onChange={e => { void upload([...(e.target.files ?? [])]); e.target.value = ''; }} /></label>
      <label className="field"><span className="field-label">Photograph a receipt</span><input type="file" accept="image/*" capture="environment" disabled={busy || saving} onChange={e => { void upload([...(e.target.files ?? [])], 'camera'); e.target.value = ''; }} /></label>
    </div>
    <p role="status" aria-live="polite">{busy ? progress : pending
      ? `${plural(pending, 'receipt')} queued on this device. ${online ? 'Waiting to upload.' : 'Uploads resume when you reconnect with this inbox open.'}`
      : online ? progress : 'You’re offline. Choose or photograph receipts to queue them on this device.'}</p>
    {error && <p role="alert" className="form-error">{error}</p>}
    {pending > 0 && online && !busy && <button type="button" className="button small" onClick={() => wake.current()}>Retry uploads</button>}
    {failures.length > 0 && <div role="alert"><ul>{failures.map((failure, index) => <li key={index}>{failure}</li>)}</ul><p>Saved receipts remain in your inbox. Choose the file again after correcting the upload error.</p></div>}
  </>;
}
