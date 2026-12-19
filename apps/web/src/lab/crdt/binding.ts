import type { CrdtItem, ItemId, WasmTextDoc } from '@mergeline/crdt-wasm';
import { type FormEvent, type RefObject, useCallback, useEffect, useRef } from 'react';
import { diffText, mapOffset, offsetAfter } from './text';

/** Applies one replacement typed into the field to the document (a delete, then an insert). */
export type EditFn = (at: number, removed: number, inserted: string) => void;

/**
 * Binds a plain text field (`ref`) to a CRDT document and returns its input handler. Typing becomes one replacement on the document;
 * changes from elsewhere rewrite the field and keep the selection after the same character it
 * followed, however many changes arrived at once. While the field's own edit is applied, the document passes through states the
 * field never showed (a replacement deletes, then inserts): those are not written back, so the
 * browser's selection after typing or replacing a selection stays as it is.
 */
export function usePlainTextBinding(
  ref: RefObject<HTMLTextAreaElement | null>,
  doc: WasmTextDoc,
  edit: EditFn,
): (event: FormEvent<HTMLTextAreaElement>) => void {
  const applyingInput = useRef(false);
  const sync = useRef<() => void>(() => undefined);
  // Selection start just before the field's pending edit, to place ambiguous edits.
  const editFrom = useRef<number | undefined>(undefined);

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const onBeforeInput = () => {
      editFrom.current = element.selectionStart;
    };
    element.addEventListener('beforeinput', onBeforeInput);
    // Item ids of the characters the field shows, one per UTF-16 unit of its value.
    let shown: ItemId[] = [];
    const visibleIds = (items: readonly CrdtItem[]) =>
      items.filter((item) => !item.deleted).map((item) => item.id);
    sync.current = () => {
      if (applyingInput.current) return;
      const text = doc.text();
      const items = doc.items();
      if (element.value === text) {
        shown = visibleIds(items);
        return;
      }
      const before = element.value;
      // Where a selection edge lands: just after the item it followed, wherever that moved.
      const place = (offset: number) => {
        if (shown.length === before.length) {
          const at = offsetAfter(items, offset === 0 ? null : (shown[offset - 1] ?? null));
          if (at !== undefined) return at;
        }
        return mapOffset(offset, diffText(before, text));
      };
      const focused = element.ownerDocument.activeElement === element;
      const selection = focused
        ? ([place(element.selectionStart), place(element.selectionEnd)] as const)
        : undefined;
      element.value = text;
      shown = visibleIds(items);
      if (selection) element.setSelectionRange(...selection);
    };
    sync.current();
    const stop = doc.onUpdate(() => sync.current());
    return () => {
      stop();
      element.removeEventListener('beforeinput', onBeforeInput);
      sync.current = () => undefined;
    };
  }, [ref, doc]);

  return useCallback(
    (event: FormEvent<HTMLTextAreaElement>) => {
      const element = event.currentTarget;
      const from = editFrom.current;
      editFrom.current = undefined;
      const change = diffText(doc.text(), element.value, {
        from,
        caret: element.selectionStart === element.selectionEnd ? element.selectionEnd : undefined,
      });
      if (!change) return;
      applyingInput.current = true;
      try {
        edit(change.at, change.removed, change.inserted);
      } finally {
        applyingInput.current = false;
      }
      // Normally the document now reads exactly as the field and this changes nothing.
      sync.current();
    },
    [doc, edit],
  );
}
