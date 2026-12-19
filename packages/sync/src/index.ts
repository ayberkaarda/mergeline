export { backoffDelay, type BackoffOptions } from './backoff.js';
export {
  DecryptError,
  DocumentCipher,
  SealedKind,
  decodeSecret,
  encodeSecret,
  generateSecret,
  readEnvelope,
  type OpenedUpdate,
  type SealContext,
} from './e2e.js';
export { ChunkAssembler, encodeFrames, type ChunkAssemblerOptions } from './chunking.js';
export {
  SimulatedLink,
  type AcceptFn,
  type FrameOutcome,
  type LinkFrame,
  type LinkConditions,
  type LinkStats,
  type SimulatedLinkOptions,
} from './memory-transport.js';
export * from './protocol.js';
export {
  RotationOutcomeUnknownError,
  RotationRefusedError,
  SyncProvider,
  type LockReason,
  type SyncError,
  type SyncProviderEvents,
  type SyncProviderOptions,
  type SyncStatus,
  type TokenSource,
} from './provider.js';
export { MemoryQueueStore, type OutboundQueueStore, type QueuedUpdate } from './queue.js';
export {
  webSocketTransport,
  type CloseInfo,
  type Transport,
  type TransportFactory,
  type TransportHandlers,
  type WebSocketConstructor,
  type WebSocketLike,
  type WebSocketTransportOptions,
} from './transport.js';
