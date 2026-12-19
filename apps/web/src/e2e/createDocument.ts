import { createDocumentId, type DocumentMeta, type DocumentStore } from '@mergeline/editor';
import { createKey, deleteKey } from './keyStore';

/**
 * The one way this app creates a document: end-to-end encrypted. The key is stored before the
 * document exists, so the document is never listed (and never opened, or synced) without its
 * key; if the document cannot be created after all, the key goes again.
 */
export async function createEncryptedDocument(
  store: Pick<DocumentStore, 'ensure'>,
  title = '',
): Promise<DocumentMeta> {
  const id = createDocumentId();
  await createKey(id);
  try {
    return await store.ensure(id, title);
  } catch (error) {
    await deleteKey(id).catch(() => undefined);
    throw error;
  }
}
