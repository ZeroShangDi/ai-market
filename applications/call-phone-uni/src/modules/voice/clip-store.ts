// H5 audio lives in the browser's local database, outside the chat payload.
function store(mode: IDBTransactionMode, action: (table: IDBObjectStore) => IDBRequest) {
  return new Promise<any>((resolve, reject) => {
    const open = indexedDB.open('local-call-clips', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('wav');
    open.onerror = open.onblocked = () => reject(new Error('clip-store'));
    open.onsuccess = () => {
      const db = open.result;
      try {
        const tx = db.transaction('wav', mode);
        const request = action(tx.objectStore('wav'));
        tx.oncomplete = () => resolve(request.result);
        tx.onabort = () => reject(tx.error);
      } catch (error) { reject(error); }
      finally { db.close(); }
    };
  });
}
export async function saveBrowserClip(key: string, wav: Uint8Array) {
  await store('readwrite', table => table.put(new Blob([wav.slice().buffer], {type:'audio/wav'}), key));
  return 'idb:' + key;
}
export async function readBrowserClip(key: string): Promise<Blob> {
  const result = await store('readonly', table => table.get(key));
  if (!(result instanceof Blob)) throw new Error('clip-missing');
  return result;
}
