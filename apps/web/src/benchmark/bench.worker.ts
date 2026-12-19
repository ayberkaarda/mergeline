/// <reference lib="webworker" />
// Runs the in-browser benchmark off the main thread, so the page stays responsive and timers
// are not throttled by rendering.
import { loadCrdt } from '../lab/crdt/wasm';
import { type BenchResponse, handleRequest } from './protocol';

const scope = self as unknown as DedicatedWorkerGlobalScope;

scope.onmessage = (event: MessageEvent<unknown>) => {
  void handleRequest(
    event.data,
    (response: BenchResponse) => scope.postMessage(response),
    loadCrdt,
  );
};
