import type { Editor } from '@tiptap/core';
import { Selection } from '@tiptap/pm/state';
import { EditorContent, useEditor, useEditorState } from '@tiptap/react';
import { useEffect } from 'react';
import StarterKit from '@tiptap/starter-kit';
import type { CollaborativeDocument } from './document';
import { Presence, type PresenceOptions } from './presence';

export interface DocumentEditorProps {
  /** A loaded document (await `whenLoaded` before rendering). */
  readonly document: CollaborativeDocument;
  readonly className?: string;
  readonly autoFocus?: boolean;
  /** Shows the block format bar above the text (default `true`). */
  readonly toolbar?: boolean;
  /** Accessible name of the editable area. */
  readonly label?: string;
  /**
   * Collaborators' carets and selections. Keep the object stable: a new one rebuilds the editor.
   */
  readonly presence?: PresenceOptions | undefined;
}

/** Schema kept deliberately small: paragraphs, headings, lists, bold and italic. */
function baseExtensions() {
  return [
    StarterKit.configure({
      // The CRDT binding provides its own history that only undoes local changes.
      undoRedo: false,
      heading: { levels: [1, 2, 3] },
      blockquote: false,
      code: false,
      codeBlock: false,
      horizontalRule: false,
      link: false,
      strike: false,
      underline: false,
      // Each replica would append its own trailing paragraph, duplicating them after a merge.
      trailingNode: false,
    }),
  ];
}

/** Whether the focus is in a text field, which an editor appearing later must not take. */
function typingElsewhere(): boolean {
  const active = globalThis.document?.activeElement;
  return (
    active instanceof HTMLInputElement ||
    active instanceof HTMLTextAreaElement ||
    (active instanceof HTMLElement && active.isContentEditable)
  );
}

/** Rich-text-light editor bound to a {@link CollaborativeDocument}. */
export function DocumentEditor({
  document,
  className,
  autoFocus = false,
  toolbar = true,
  label = 'Document content',
  presence,
}: DocumentEditorProps) {
  const editor = useEditor(
    {
      extensions: [
        ...baseExtensions(),
        ...document.editorBinding(),
        ...(presence ? [Presence.configure(presence)] : []),
      ],
      // Focused below instead, where the check against other fields can run at the last moment.
      autofocus: false,
      editorProps: {
        attributes: {
          class: 'ml-editor__content',
          role: 'textbox',
          'aria-multiline': 'true',
          'aria-label': label,
          spellcheck: 'true',
        },
      },
    },
    [document, presence],
  );

  useEffect(() => {
    if (!editor || !autoFocus) return;
    // After the editor is mounted (as Tiptap's own autofocus does), with the check made in the
    // same task that moves the focus: never take it from a field the user started typing in
    // meanwhile, such as the title.
    const frame = requestAnimationFrame(() => {
      if (editor.isDestroyed || typingElsewhere()) return;
      const { state, view } = editor;
      view.dispatch(state.tr.setSelection(Selection.atEnd(state.doc)));
      view.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [editor, autoFocus]);

  return (
    <div className={className ? `ml-editor ${className}` : 'ml-editor'}>
      {toolbar && <EditorToolbar editor={editor} />}
      <EditorContent editor={editor} className="ml-editor__surface" />
    </div>
  );
}

type BlockKind = 'paragraph' | 'h1' | 'h2' | 'h3' | 'bullet' | 'ordered';

const BLOCKS: readonly { kind: BlockKind; label: string; title: string }[] = [
  { kind: 'paragraph', label: 'P', title: 'Paragraph' },
  { kind: 'h1', label: 'H1', title: 'Heading 1' },
  { kind: 'h2', label: 'H2', title: 'Heading 2' },
  { kind: 'h3', label: 'H3', title: 'Heading 3' },
  { kind: 'bullet', label: '•', title: 'Bulleted list' },
  { kind: 'ordered', label: '1.', title: 'Numbered list' },
];

function isActive(editor: Editor, kind: BlockKind): boolean {
  switch (kind) {
    case 'paragraph':
      return (
        editor.isActive('paragraph') &&
        !editor.isActive('bulletList') &&
        !editor.isActive('orderedList')
      );
    case 'h1':
      return editor.isActive('heading', { level: 1 });
    case 'h2':
      return editor.isActive('heading', { level: 2 });
    case 'h3':
      return editor.isActive('heading', { level: 3 });
    case 'bullet':
      return editor.isActive('bulletList');
    case 'ordered':
      return editor.isActive('orderedList');
  }
}

function apply(editor: Editor, kind: BlockKind): void {
  const chain = editor.chain().focus();
  switch (kind) {
    case 'paragraph':
      chain.setParagraph().run();
      return;
    case 'h1':
      chain.toggleHeading({ level: 1 }).run();
      return;
    case 'h2':
      chain.toggleHeading({ level: 2 }).run();
      return;
    case 'h3':
      chain.toggleHeading({ level: 3 }).run();
      return;
    case 'bullet':
      chain.toggleBulletList().run();
      return;
    case 'ordered':
      chain.toggleOrderedList().run();
      return;
  }
}

function EditorToolbar({ editor }: { editor: Editor | null }) {
  const active = useEditorState({
    editor,
    selector: ({ editor: current }) =>
      current
        ? Object.fromEntries(BLOCKS.map((block) => [block.kind, isActive(current, block.kind)]))
        : {},
  });

  return (
    <div className="ml-toolbar" role="toolbar" aria-label="Block format">
      {BLOCKS.map((block) => (
        <button
          key={block.kind}
          type="button"
          className={`ml-toolbar__button ml-toolbar__button--${block.kind}`}
          title={block.title}
          aria-label={block.title}
          aria-pressed={Boolean(active?.[block.kind])}
          disabled={!editor}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => editor && apply(editor, block.kind)}
        >
          {block.label}
        </button>
      ))}
    </div>
  );
}
