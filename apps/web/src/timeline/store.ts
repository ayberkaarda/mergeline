import { useSyncExternalStore } from 'react';
import * as Y from 'yjs';
import type { Slot } from '../lab/scenarios';
import type { CableEvent, History, HistoryClient, RecordedUpdate } from './history';

/** Session storage key of the recording the timeline shows; it survives a reload of the tab. */
const STORAGE_KEY = 'mergeline:timeline';

/** Stored format; a recording in any other format is not read. */
export const HISTORY_FORMAT = 'mergeline-timeline';
export const HISTORY_VERSION = 1;

/** Limits a stored recording must keep to be read. */
export const HISTORY_LIMITS = {
  /** Characters of the stored JSON. */
  text: 8 * 1024 * 1024,
  updates: 100_000,
  cables: 10_000,
  clients: 16,
  /** Bytes of one update, and of the starting content. */
  updateBytes: 1024 * 1024,
  /** Characters of the title and the room name. */
  name: 500,
} as const;

/** The recording the timeline shows, and whether a reload of the tab keeps it. */
export interface TimelineRecording {
  readonly history: History;
  /** `false` when it could not be stored: it lives in this page's memory only. */
  readonly persisted: boolean;
}

const listeners = new Set<() => void>();
let current: TimelineRecording | null | undefined;

const toBase64 = (bytes: Uint8Array) => {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
};

/** Stored JSON for a recording; update bytes as base64. */
export function serializeHistory(history: History): string {
  return JSON.stringify({
    format: HISTORY_FORMAT,
    version: HISTORY_VERSION,
    title: history.title,
    room: history.room,
    startedAt: history.startedAt,
    duration: history.duration,
    base: toBase64(history.base),
    clients: history.clients,
    updates: history.updates.map((update) => ({ ...update, update: toBase64(update.update) })),
    cables: history.cables,
  });
}

/** Client slots of the lab. */
const SLOTS: readonly Slot[] = ['a', 'b', 'c', 'd'];

class Invalid extends Error {}

const fail = (what: string): never => {
  throw new Invalid(what);
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function record(value: unknown, what: string): Record<string, unknown> {
  return isRecord(value) ? value : fail(what);
}

function text(value: unknown, what: string, max: number = HISTORY_LIMITS.name): string {
  return typeof value === 'string' && value.length <= max ? value : fail(what);
}

function time(value: unknown, what: string): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fail(what);
}

function optionalTime(value: unknown, what: string): number | undefined {
  return value === undefined || value === null ? undefined : time(value, what);
}

function count(value: unknown, what: string): number {
  return Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : fail(what);
}

function slot(value: unknown, what: string): Slot {
  return (SLOTS as readonly unknown[]).includes(value) ? (value as Slot) : fail(what);
}

function list(value: unknown, what: string, max: number): unknown[] {
  return Array.isArray(value) && value.length <= max ? value : fail(what);
}

/** Base64 that decodes to a Yjs update. */
function updateBytes(value: unknown, what: string): Uint8Array {
  // Base64 is 4 characters per 3 bytes.
  const encoded = text(value, what, Math.ceil(HISTORY_LIMITS.updateBytes / 3) * 4);
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0));
    Y.decodeUpdate(bytes);
  } catch {
    return fail(what);
  }
  return bytes;
}

/**
 * Reads {@link serializeHistory} output. Returns `null` unless it is a recording of this format
 * and version whose every field has the right type, every update decodes, times never go back,
 * every update and cable event belongs to a listed client, and it keeps to {@link HISTORY_LIMITS}.
 * Whether the updates replay is checked when they are replayed.
 */
export function parseHistory(input: string): History | null {
  if (input.length > HISTORY_LIMITS.text) return null;
  try {
    const raw = record(JSON.parse(input), 'recording');
    if (raw.format !== HISTORY_FORMAT || raw.version !== HISTORY_VERSION) fail('version');
    const clients = list(raw.clients, 'clients', HISTORY_LIMITS.clients).map(
      (value): HistoryClient => {
        const entry = record(value, 'client');
        return {
          slot: slot(entry.slot, 'client slot'),
          letter: text(entry.letter, 'client letter', 4),
          name: text(entry.name, 'client name'),
          clientId: count(entry.clientId, 'client id'),
          leftAt: optionalTime(entry.leftAt, 'client left'),
        };
      },
    );
    const slotOf = new Map(clients.map((client) => [client.clientId, client.slot]));
    if (slotOf.size !== clients.length) fail('client ids');
    const owner = (entry: Record<string, unknown>, what: string) => {
      const client = count(entry.client, what);
      const expected = slotOf.get(client) ?? fail(what);
      if (slot(entry.slot, what) !== expected) fail(what);
      return { client, slot: expected };
    };
    let last = 0;
    const updates = list(raw.updates, 'updates', HISTORY_LIMITS.updates).map(
      (value): RecordedUpdate => {
        const entry = record(value, 'update');
        const at = time(entry.at, 'update time');
        if (at < last) fail('update order');
        last = at;
        return {
          ...owner(entry, 'update client'),
          at,
          update: updateBytes(entry.update, 'update bytes'),
          reachedAt: optionalTime(entry.reachedAt, 'update delivery'),
        };
      },
    );
    const cables = list(raw.cables, 'cables', HISTORY_LIMITS.cables).map((value): CableEvent => {
      const entry = record(value, 'cable');
      if (typeof entry.online !== 'boolean') fail('cable state');
      const position = count(entry.position, 'cable position');
      if (position > updates.length) fail('cable position');
      return {
        ...owner(entry, 'cable client'),
        at: time(entry.at, 'cable time'),
        online: entry.online as boolean,
        position,
      };
    });
    return {
      title: text(raw.title, 'title'),
      room: text(raw.room, 'room'),
      startedAt: time(raw.startedAt, 'start'),
      duration: time(raw.duration, 'duration'),
      base: updateBytes(raw.base, 'base'),
      clients,
      updates,
      cables,
    };
  } catch {
    return null;
  }
}

function storage(): Storage | undefined {
  try {
    return sessionStorage;
  } catch {
    return undefined;
  }
}

/** The recording the timeline shows now, read from session storage the first time. */
export function timelineRecording(): TimelineRecording | null {
  if (current !== undefined) return current;
  let history: History | null = null;
  try {
    const stored = storage()?.getItem(STORAGE_KEY);
    history = stored ? parseHistory(stored) : null;
    // Something unreadable, from another version or tampered with: drop it.
    if (stored && !history) storage()?.removeItem(STORAGE_KEY);
  } catch {
    // Storage is off.
  }
  current = history ? { history, persisted: true } : null;
  return current;
}

/**
 * Hands a recording to the timeline. It is kept in session storage for a reload; when it does
 * not fit (or storage is off), whatever was stored before is removed, so a reload never brings
 * back an older run, and the recording is marked as kept in memory only.
 */
export function setTimelineHistory(history: History): void {
  const store = storage();
  let persisted = false;
  if (store) {
    try {
      const serialized = serializeHistory(history);
      if (serialized.length <= HISTORY_LIMITS.text) {
        store.setItem(STORAGE_KEY, serialized);
        persisted = true;
      }
    } catch {
      // Over the quota.
    }
    if (!persisted) {
      try {
        store.removeItem(STORAGE_KEY);
      } catch {
        // Nothing stored to remove.
      }
    }
  }
  current = { history, persisted };
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The recording the timeline shows, or `null` before one was handed over. */
export function useTimelineRecording(): TimelineRecording | null {
  return useSyncExternalStore(subscribe, timelineRecording, () => null);
}
