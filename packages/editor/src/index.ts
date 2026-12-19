export { Attribution, textRunsSince, type AttributionOptions, type TextRun } from './attribution';
export type { CollaborativeDocument, DocumentEngine, SaveState } from './document';
export { DocumentEditor, type DocumentEditorProps } from './DocumentEditor';
export {
  DEFAULT_META_DATABASE,
  DocumentStore,
  createDocumentId,
  type DocumentMeta,
  type DocumentStoreOptions,
} from './documentStore';
export { MemoryDocument, type MemoryDocumentOptions } from './memoryDocument';
export {
  Awareness,
  MAX_PRESENCE_NAME,
  PRESENCE_COLORS,
  PRESENCE_SLOTS,
  PRESENCE_TIMEOUT_MS,
  Presence,
  cleanPresenceName,
  fallbackName,
  hasValidCursor,
  isPresenceSlot,
  isRelativePosition,
  isStale,
  listPeers,
  presenceCaret,
  presenceSelection,
  presenceUser,
  readPresence,
  slotForClient,
  slotForColor,
  watchFreshness,
  type PresenceOptions,
  type PresencePeer,
  type PresenceSlot,
  type PresenceUser,
} from './presence';
export { MAX_TITLE_LENGTH, UNTITLED, normalizeTitle } from './title';
export {
  CONTENT_FIELD,
  DEFAULT_LOAD_TIMEOUT_MS,
  DEFAULT_REPLICA_ID,
  YjsDocument,
  contentDatabaseName,
  contentToPlainText,
  createYjsEngine,
  yjsEngine,
  type YjsDocumentOptions,
} from './yjsDocument';
