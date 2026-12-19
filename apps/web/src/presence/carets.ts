import {
  type Awareness,
  type PresenceOptions,
  type PresencePeer,
  readPresence,
} from '@mergeline/editor';
import { clientClass, createCaretElement, updateCaretElement } from '../ui';

/** A caret's name flag fades after this long without the caret moving. */
export const CARET_IDLE_MS = 3000;

interface AwarenessChanges {
  readonly added: number[];
  readonly updated: number[];
  readonly removed: number[];
}

/**
 * Draws collaborators' carets and selections from validated awareness states only, and fades
 * a caret's name flag once it has not moved for {@link CARET_IDLE_MS}. Carets are decorations:
 * hidden from assistive technology, so moving cursors are never announced.
 *
 * The editor keeps a caret's element while the collaborator stays (only its position changes),
 * so names, colours and the idle state are updated on that element in place.
 */
export class CaretRenderer {
  readonly options: PresenceOptions;
  readonly #awareness: Awareness;
  readonly #idleMs: number;
  readonly #carets = new Map<number, HTMLElement>();
  readonly #cursors = new Map<number, string>();
  readonly #timers = new Map<number, ReturnType<typeof setTimeout>>();
  readonly #active = new Set<number>();

  constructor(awareness: Awareness, options: { readonly idleMs?: number } = {}) {
    this.#awareness = awareness;
    this.#idleMs = options.idleMs ?? CARET_IDLE_MS;
    this.options = {
      awareness,
      cursor: (_user, clientId) => this.#build(clientId),
      selection: (_user, clientId) => ({
        class: `ml-sel ${clientClass(this.#peer(clientId).slot)}`,
      }),
      // Stale states are hidden (and redrawn when they expire or come back) by the editor.
    };
  }

  /** Follows awareness changes until the returned function is called. */
  attach(): () => void {
    for (const [clientId, state] of this.#awareness.getStates()) {
      if (clientId !== this.#awareness.clientID) this.#cursors.set(clientId, cursorKey(state));
    }
    this.#awareness.on('change', this.#onChange);
    return () => {
      this.#awareness.off('change', this.#onChange);
      for (const timer of this.#timers.values()) clearTimeout(timer);
      this.#timers.clear();
      this.#active.clear();
    };
  }

  /** Whether a collaborator's name flag is currently shown. */
  isActive(clientId: number): boolean {
    return this.#active.has(clientId);
  }

  #peer(clientId: number): PresencePeer {
    return readPresence(clientId, this.#awareness.getStates().get(clientId));
  }

  #build(clientId: number): HTMLElement {
    const peer = this.#peer(clientId);
    const caret = createCaretElement({
      slot: peer.slot,
      name: peer.name,
      idle: !this.#active.has(clientId),
    });
    this.#carets.set(clientId, caret);
    return caret;
  }

  #refresh(clientId: number): void {
    const caret = this.#carets.get(clientId);
    if (!caret) return;
    const peer = this.#peer(clientId);
    updateCaretElement(caret, {
      slot: peer.slot,
      name: peer.name,
      idle: !this.#active.has(clientId),
    });
  }

  readonly #onChange = ({ added, updated, removed }: AwarenessChanges): void => {
    const own = this.#awareness.clientID;
    for (const clientId of [...added, ...updated]) {
      if (clientId === own) continue;
      const key = cursorKey(this.#awareness.getStates().get(clientId));
      if (key !== this.#cursors.get(clientId)) {
        this.#cursors.set(clientId, key);
        if (key !== 'null') this.#activate(clientId);
      }
      this.#refresh(clientId);
    }
    for (const clientId of removed) {
      clearTimeout(this.#timers.get(clientId));
      this.#timers.delete(clientId);
      this.#active.delete(clientId);
      this.#cursors.delete(clientId);
      this.#carets.delete(clientId);
    }
  };

  #activate(clientId: number): void {
    this.#active.add(clientId);
    clearTimeout(this.#timers.get(clientId));
    this.#timers.set(
      clientId,
      setTimeout(() => {
        this.#timers.delete(clientId);
        this.#active.delete(clientId);
        this.#refresh(clientId);
      }, this.#idleMs),
    );
  }
}

function cursorKey(state: unknown): string {
  const cursor =
    typeof state === 'object' && state !== null
      ? (state as { cursor?: unknown }).cursor
      : undefined;
  try {
    return JSON.stringify(cursor ?? null);
  } catch {
    return 'null';
  }
}
