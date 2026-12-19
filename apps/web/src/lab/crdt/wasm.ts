import { type CrdtGlue, initCrdt, isCrdtReady } from '@mergeline/crdt-wasm';

// The module is built from Rust (`pnpm --filter @mergeline/crdt-wasm build:wasm`). A checkout
// without the Rust toolchain has no build; the globs are then empty and the app runs on Yjs alone.
const glues = import.meta.glob<CrdtGlue>('../../../../../packages/crdt-wasm/dist/wasm/*.js');
const modules = import.meta.glob<string>('../../../../../packages/crdt-wasm/dist/wasm/*.wasm', {
  query: '?url',
  import: 'default',
});

/** Whether this build of the app includes the Mergeline CRDT. */
export const crdtIncluded = Object.keys(glues).length > 0 && Object.keys(modules).length > 0;

let loading: Promise<boolean> | undefined;

/**
 * Loads the WebAssembly CRDT once. Resolves to false when this build does not include it;
 * rejects when it is included but fails to load.
 */
export function loadCrdt(): Promise<boolean> {
  if (isCrdtReady()) return Promise.resolve(true);
  loading ??= (async () => {
    const importGlue = Object.values(glues)[0];
    const importUrl = Object.values(modules)[0];
    if (!importGlue || !importUrl) return false;
    try {
      await initCrdt(await importUrl(), importGlue);
      return true;
    } catch (error) {
      loading = undefined;
      throw error;
    }
  })();
  return loading;
}
