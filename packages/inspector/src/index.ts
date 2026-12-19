// Reads Yjs internals for the inspector: operations decoded from updates, the item list with
// origins and tombstones, the tie between concurrent inserts, state vectors and delete sets.
export {
  deficits,
  deleteRanges,
  gapSize,
  stateVectorOf,
  unionVector,
  vectorDelta,
  type ClockGap,
  type StateVector,
  type VectorDelta,
} from './clocks';
export { decisiveTie, findTies, type Tie } from './decisive';
export { clip, idText, printable, rangeText, sameId, type ClientLabel, type StructId } from './ids';
export {
  itemAt,
  ROOT_PARENT,
  walkItems,
  type ItemBlock,
  type ItemWalk,
  type StoreItem,
} from './items';
export {
  decodeOps,
  describeContent,
  extendRun,
  OP_LOG_CAPACITY,
  OpLog,
  storedText,
  type ContentKind,
  type DecodedOp,
  type NewOp,
  type OpKind,
  type OpRecord,
  type OpSource,
} from './oplog';
export { RingBuffer } from './ring';
