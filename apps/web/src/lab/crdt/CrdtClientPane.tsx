import type { CrdtItem } from '@mergeline/crdt-wasm';
import { useEffect, useMemo, useRef } from 'react';
import { PaneShell } from '../ClientPane';
import type { Slot } from '../scenarios';
import type { CrdtLabSession, CrdtReplicaSnapshot } from './session';
import { diffText, mapOffset } from './text';

export interface CrdtClientPaneProps {
  readonly session: CrdtLabSession;
  readonly snapshot: CrdtReplicaSnapshot;
  readonly compact: boolean;
  /** Items of the starting content per replica; later text is attributed to its author. */
  readonly baseline: ReadonlyMap<number, number>;
}

interface Run {
  readonly text: string;
  readonly slot: Slot | undefined;
}

/** Visible text in runs by author, for text written after the starting content. */
function attributionRuns(
  items: readonly CrdtItem[],
  baseline: ReadonlyMap<number, number>,
  slotOf: (replica: number) => Slot | undefined,
): Run[] {
  const runs: { text: string; slot: Slot | undefined }[] = [];
  for (const item of items) {
    if (item.deleted) continue;
    const fresh = item.id.seq >= (baseline.get(item.id.replica) ?? 0);
    const slot = fresh ? slotOf(item.id.replica) : undefined;
    const last = runs.at(-1);
    if (last && last.slot === slot) last.text += item.content;
    else runs.push({ text: item.content, slot });
  }
  return runs;
}

/**
 * One client on the Mergeline engine: a plain text field bound to its own WebAssembly replica.
 * Typing becomes inserts and deletes on the CRDT; changes from elsewhere rewrite the field and
 * keep the caret where it was relative to the text around it. Text written since the scenario
 * started is tinted in its author's colour by a layer drawn behind the field.
 */
export function CrdtClientPane({ session, snapshot, compact, baseline }: CrdtClientPaneProps) {
  const { replica } = snapshot;
  const field = useRef<HTMLTextAreaElement>(null);
  const layer = useRef<HTMLDivElement>(null);

  // Keep the field equal to the document after every change, whoever made it.
  useEffect(() => {
    const element = field.current;
    if (!element) return;
    const sync = () => {
      const text = replica.doc.text();
      if (element.value === text) return;
      const change = diffText(element.value, text);
      const focused = element.ownerDocument.activeElement === element;
      const { selectionStart, selectionEnd } = element;
      element.value = text;
      if (focused) {
        element.setSelectionRange(
          mapOffset(selectionStart, change),
          mapOffset(selectionEnd, change),
        );
      }
    };
    sync();
    return replica.doc.onUpdate(sync);
  }, [replica]);

  const runs = useMemo(
    () => attributionRuns(snapshot.items, baseline, (id) => session.slotOf(id)),
    [snapshot.items, baseline, session],
  );

  return (
    <PaneShell
      snapshot={snapshot}
      compact={compact}
      onCableChange={(connected) => session.setConnected(replica.slot, connected)}
      onNetworkChange={(change) => session.setNetwork(replica.slot, change)}
    >
      <div className="lab-plain">
        <div className="lab-plain__layer" ref={layer} aria-hidden="true">
          {runs.map((run, index) =>
            run.slot ? (
              <span key={index} className={`ml-run ml-c-${run.slot}`}>
                {run.text}
              </span>
            ) : (
              <span key={index}>{run.text}</span>
            ),
          )}
          {/* A trailing line break needs content after it to take up a line. */}
          {'\u200b'}
        </div>
        <textarea
          ref={field}
          className="lab-plain__field"
          aria-label={`${replica.name} document`}
          spellCheck={false}
          defaultValue={snapshot.text}
          onInput={(event) => {
            const element = event.currentTarget;
            const change = diffText(replica.doc.text(), element.value);
            if (change) session.edit(replica.slot, change.at, change.removed, change.inserted);
          }}
          onScroll={(event) => {
            if (layer.current) layer.current.scrollTop = event.currentTarget.scrollTop;
          }}
        />
      </div>
    </PaneShell>
  );
}
