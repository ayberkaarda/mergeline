// Reads Yjs internals for the inspector: operations decoded from updates, the item list with
// origins and tombstones, the tie between concurrent inserts, state vectors and delete sets.
export {
  deficits,
  deleteDelta,
  deleteRanges,
  gapSize,
  rangesCover,
  stateVectorOf,
  unionVector,
  vectorDelta,
  type ClockGap,
  type DeleteRanges,
  type StateVector,
  type VectorDelta,
} from './clocks';
export { decisiveTie, findTies, type Tie } from './decisive';
export {
  clip,
  head,
  idText,
  printable,
  rangeText,
  sameId,
  type ClientLabel,
  type StructId,
} from './ids';
export {
  countTextItems,
  indexItems,
  itemAt,
  ROOT_PARENT,
  walkItems,
  type ItemBlock,
  type ItemIndex,
  type ItemWalk,
  type StoreItem,
} from './items';
export {
  decodeOps,
  describeContent,
  extendRun,
  OP_LOG_CAPACITY,
  OP_PREVIEW_CHARS,
  OpLog,
  storedText,
  transactionOps,
  type ContentKind,
  type DecodedOp,
  type NewOp,
  type OpKind,
  type OpRecord,
  type OpSource,
} from './oplog';
export { RingBuffer } from './ring';
