// @vitest-environment jsdom
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { initCrdt, WasmTextDoc } from '@mergeline/crdt-wasm';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { type EditFn, usePlainTextBinding } from './binding';

// In a jsdom test, `new URL(path, import.meta.url)` resolves against the page's origin, so the
// module and its bindings are found by file path.
const dist = resolve(fileURLToPath(import.meta.url), '../../../../../../packages/crdt-wasm/dist');
const wasmPath = resolve(dist, 'wasm/mergeline_crdt_bg.wasm');
const gluePath = resolve(dist, 'wasm/mergeline_crdt.js');
const built = existsSync(wasmPath);

function Field({ doc, edit }: { readonly doc: WasmTextDoc; readonly edit: EditFn }) {
  const field = useRef<HTMLTextAreaElement>(null);
  const onInput = usePlainTextBinding(field, doc, edit);
  return <textarea aria-label="document" ref={field} onInput={onInput} />;
}

afterEach(cleanup);

describe.skipIf(!built)('usePlainTextBinding', () => {
  beforeAll(async () => {
    await initCrdt(
      readFileSync(wasmPath),
      () => import(/* @vite-ignore */ pathToFileURL(gluePath).href) as Promise<object>,
    );
  });

  /** What the browser does when the user types `typed` over the selection `from`–`to`. */
  function typeOver(element: HTMLTextAreaElement, from: number, to: number, typed: string) {
    element.setSelectionRange(from, to);
    fireEvent(element, new Event('beforeinput', { bubbles: true, cancelable: true }));
    element.value = element.value.slice(0, from) + typed + element.value.slice(to);
    element.setSelectionRange(from + typed.length, from + typed.length);
    fireEvent.input(element);
  }

  it('replaces a selection without rewriting the field in between, keeping the caret', () => {
    const doc = new WasmTextDoc(1);
    doc.insert(0, 'hello world, again');
    const seen: string[] = [];
    const edit: EditFn = (at, removed, inserted) => {
      if (removed > 0) doc.delete(at, removed);
      seen.push(element.value);
      if (inserted !== '') doc.insert(at, inserted);
    };
    render(<Field doc={doc} edit={edit} />);
    const element = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'document' });
    expect(element.value).toBe('hello world, again');
    element.focus();

    typeOver(element, 6, 11, 'there');
    // Between the deletion and the insertion the field still shows what the user typed.
    expect(seen).toEqual(['hello there, again']);
    expect(element.value).toBe('hello there, again');
    expect(doc.text()).toBe('hello there, again');
    expect([element.selectionStart, element.selectionEnd]).toEqual([11, 11]);
    doc.destroy();
  });

  it('rewrites the field for changes from elsewhere and maps the caret', () => {
    const doc = new WasmTextDoc(1);
    doc.insert(0, 'abc def');
    const edit: EditFn = () => undefined;
    render(<Field doc={doc} edit={edit} />);
    const element = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'document' });
    element.focus();
    element.setSelectionRange(5, 5);
    doc.insert(0, 'XY ');
    expect(element.value).toBe('XY abc def');
    expect([element.selectionStart, element.selectionEnd]).toEqual([8, 8]);
    doc.destroy();
  });

  it('records an insert before repeated text where it was typed', () => {
    const doc = new WasmTextDoc(1);
    doc.insert(0, 'aa');
    const edits: [number, number, string][] = [];
    const edit: EditFn = (at, removed, inserted) => {
      edits.push([at, removed, inserted]);
      if (removed > 0) doc.delete(at, removed);
      if (inserted !== '') doc.insert(at, inserted);
    };
    render(<Field doc={doc} edit={edit} />);
    const element = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'document' });
    element.focus();

    typeOver(element, 0, 0, 'a');
    expect(edits).toEqual([[0, 0, 'a']]);
    expect(doc.items().map((item) => item.id.seq)).toEqual([2, 0, 1]);
    expect([element.selectionStart, element.selectionEnd]).toEqual([1, 1]);
    doc.destroy();
  });

  it('keeps the caret between the same characters across a batch of changes', () => {
    const doc = new WasmTextDoc(1);
    doc.insert(0, 'abcd');
    const other = new WasmTextDoc(2);
    other.applyUpdate(doc.encodeUpdateSince());
    render(<Field doc={doc} edit={() => undefined} />);
    const element = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'document' });
    element.focus();
    element.setSelectionRange(2, 2);

    // Two edits made offline arrive as one update.
    const known = doc.encodeStateVector();
    other.insert(0, 'X');
    other.insert(5, 'Y');
    doc.applyUpdate(other.encodeUpdateSince(known));
    expect(element.value).toBe('XabcdY');
    expect([element.selectionStart, element.selectionEnd]).toEqual([3, 3]);
    doc.destroy();
    other.destroy();
  });
});
