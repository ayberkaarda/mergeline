import {
  cleanPresenceName,
  isPresenceSlot,
  PRESENCE_SLOTS,
  type PresenceSlot,
} from '@mergeline/editor';

/** How this browser appears to collaborators: a display name and a colour slot. */
export interface Identity {
  readonly name: string;
  readonly slot: PresenceSlot;
}

/** Local storage key of the identity, shared by every tab of the browser profile. */
export const IDENTITY_KEY = 'mergeline:identity';

type IdentityStorage = Pick<Storage, 'getItem' | 'setItem'>;

/** A new guest identity with a random four-digit number and colour. */
export function createIdentity(random: () => number = Math.random): Identity {
  const number = Math.floor(random() * 9000) + 1000;
  const slot = PRESENCE_SLOTS[Math.floor(random() * PRESENCE_SLOTS.length)] ?? 'a';
  return { name: `Guest ${number}`, slot };
}

/** Reads a stored identity; `null` when there is none or it is not valid. */
export function parseIdentity(raw: string | null): Identity | null {
  if (raw === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Record<string, unknown>;
  const name = cleanPresenceName(record.name);
  if (!name || !isPresenceSlot(record.slot)) return null;
  return { name, slot: record.slot };
}

/**
 * The identity stored in this browser, or a new one that is stored for next time. Works without
 * storage (private windows, blocked storage): the identity then lasts as long as the page.
 */
export function loadIdentity(
  storage: IdentityStorage | null,
  random: () => number = Math.random,
): Identity {
  let stored: Identity | null = null;
  try {
    stored = parseIdentity(storage?.getItem(IDENTITY_KEY) ?? null);
  } catch {
    // Storage that throws on read behaves like empty storage.
  }
  if (stored) return stored;
  const identity = createIdentity(random);
  saveIdentity(storage, identity);
  return identity;
}

/** Stores an identity; storage failures are ignored (the identity still applies to this page). */
export function saveIdentity(storage: IdentityStorage | null, identity: Identity): void {
  try {
    storage?.setItem(IDENTITY_KEY, JSON.stringify(identity));
  } catch {
    // Quota or privacy settings: keep the identity in memory only.
  }
}

/** Applies a change; an empty name keeps the previous one. */
export function updateIdentity(
  current: Identity,
  change: { readonly name?: string; readonly slot?: PresenceSlot },
): Identity {
  const name = change.name === undefined ? current.name : cleanPresenceName(change.name);
  return {
    name: name || current.name,
    slot: change.slot && isPresenceSlot(change.slot) ? change.slot : current.slot,
  };
}

function browserStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

/**
 * Identity of this browser with change notifications. Other tabs of the same profile follow a
 * rename through the `storage` event.
 */
export class IdentityStore {
  readonly #storage: IdentityStorage | null;
  readonly #listeners = new Set<() => void>();
  #identity: Identity;

  constructor(storage: IdentityStorage | null = browserStorage(), random?: () => number) {
    this.#storage = storage;
    this.#identity = loadIdentity(storage, random);
  }

  get = (): Identity => this.#identity;

  set(change: { readonly name?: string; readonly slot?: PresenceSlot }): void {
    const next = updateIdentity(this.#identity, change);
    if (next.name === this.#identity.name && next.slot === this.#identity.slot) return;
    this.#identity = next;
    saveIdentity(this.#storage, next);
    this.#emit();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    if (this.#listeners.size === 1 && typeof window !== 'undefined') {
      window.addEventListener('storage', this.#onStorage);
    }
    return () => {
      this.#listeners.delete(listener);
      if (this.#listeners.size === 0 && typeof window !== 'undefined') {
        window.removeEventListener('storage', this.#onStorage);
      }
    };
  };

  /** Another tab of this profile changed the identity. */
  readonly #onStorage = (event: StorageEvent): void => {
    if (event.key !== IDENTITY_KEY) return;
    const next = parseIdentity(event.newValue);
    if (!next || (next.name === this.#identity.name && next.slot === this.#identity.slot)) return;
    this.#identity = next;
    this.#emit();
  };

  #emit(): void {
    for (const listener of this.#listeners) listener();
  }
}

let shared: IdentityStore | undefined;

/** The identity store of this page, created on first use. */
export function identityStore(): IdentityStore {
  shared ??= new IdentityStore();
  return shared;
}
