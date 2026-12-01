export type QueuedReceipt = {
  account: string;
  id: string;
  name: string;
  source: 'upload' | 'camera';
  file: Blob | null;
  queuedAt: number;
};

async function access<T>(mode: IDBTransactionMode, operation: (store: IDBObjectStore) => IDBRequest<T> | void) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('coaster-receipt-uploads', 1);
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore('receipts', { keyPath: ['account', 'id'] });
      store.createIndex('account', 'account');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = db.transaction('receipts', mode);
      const result = operation(transaction.objectStore('receipts'));
      transaction.oncomplete = () => resolve(result?.result as T);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally { db.close(); }
}

export const storeUploads = (items: QueuedReceipt[]) => access('readwrite', store => {
  for (const item of items) store.add(item);
});
export const queuedUploads = async (account: string) =>
  (await access<QueuedReceipt[]>('readonly', store => store.index('account').getAll(account))).sort((a, b) => a.queuedAt - b.queuedAt);
export const removeUpload = (item: QueuedReceipt) => access('readwrite', store => store.delete([item.account, item.id]));
