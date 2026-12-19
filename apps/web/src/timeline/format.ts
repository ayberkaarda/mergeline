import { clip, idText, rangeText, type StructId } from '@mergeline/inspector';
import type { TimelineOp } from './derive';
import type { OpSummary } from './replay';

/** `01:12.0`: minutes, seconds and tenths. */
export function formatTime(ms: number): string {
  const tenths = Math.max(0, Math.round(ms / 100));
  const minutes = Math.floor(tenths / 600);
  const seconds = Math.floor((tenths % 600) / 10);
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${tenths % 10}`;
}

/** `01:12` for the time axis; with tenths (`00:01.6`) when the whole run is short. */
export function formatAxis(ms: number, duration = Infinity): string {
  if (duration < 30_000) return formatTime(ms);
  const total = Math.max(0, Math.round(ms / 1000));
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

export interface OpDescription {
  /** `inserted`, `deleted` or `replaced`. */
  readonly verb: string;
  /** Id range of what was inserted, e.g. `B:52–75`, or what was deleted, e.g. `3 units`. */
  readonly range: string | null;
  /** Quoted text or node names; `null` when there is nothing to show. */
  readonly content: string | null;
  readonly origins: readonly [StructId | null, StructId | null] | null;
  /** Units that went with a deleted block while it was applied, e.g. `2 units went with a deleted block: "ok"`. */
  readonly cascade: string | null;
}

const quote = (text: string) => `"${clip(text, 72)}"`;

/** What an operation did, in the words and notation of the inspector. */
export function describeOp(
  op: TimelineOp,
  summary: OpSummary | undefined,
  label: (client: number) => string,
): OpDescription {
  const inserted = summary?.inserted ?? null;
  const deleted = summary?.deleted ?? null;
  const cascaded = summary?.cascaded ?? null;
  const cascade = cascaded
    ? `${cascaded.units} ${cascaded.units === 1 ? 'unit' : 'units'} went with a deleted block${
        cascaded.text ? `: ${quote(cascaded.text)}` : ''
      }`
    : null;
  if (inserted) {
    const content = inserted.text
      ? quote(inserted.text)
      : inserted.nodes.length > 0
        ? clip(inserted.nodes.join(''), 72)
        : null;
    return {
      verb: deleted ? 'replaced' : 'inserted',
      range: rangeText(inserted.client, inserted.clock, inserted.length, label),
      content: deleted ? `${quote(deleted.text)} → ${content ?? ''}` : content,
      origins: [inserted.origin, inserted.rightOrigin],
      cascade,
    };
  }
  if (deleted) {
    return {
      verb: 'deleted',
      range: `${deleted.units} ${deleted.units === 1 ? 'unit' : 'units'}`,
      content: deleted.text ? quote(deleted.text) : null,
      origins: null,
      cascade,
    };
  }
  return {
    verb: op.kind === 'edit' ? 'edited' : 'changed',
    range: null,
    content: null,
    origins: null,
    cascade,
  };
}

/** `◂ A:8` and `A:9 ▸` around an insert. */
export const originTexts = (
  origins: readonly [StructId | null, StructId | null],
  label: (client: number) => string,
) => [`◂ ${idText(origins[0], label)}`, `${idText(origins[1], label)} ▸`] as const;
