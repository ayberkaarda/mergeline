import type { AnyExtension } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import type * as Y from 'yjs';
import { Attribution, type AttributionOptions } from './attribution';
import type { CollaborativeDocument, SaveState } from './document';
import { Presence, type PresenceOptions } from './presence';
import { CONTENT_FIELD, contentToPlainText } from './yjsDocument';

export interface MemoryDocumentOptions {
  /** Shows collaborators' carets and publishes this editor's selection. */
  readonly presence?: PresenceOptions;
  /** Marks text written since a state vector in its author's colour. */
  readonly attribution?: Omit<AttributionOptions, 'fragment'>;
}

/**
 * A document that lives only in memory, bound to a Yjs document owned by the caller. Used by the
 * lab, where every simulated replica keeps its own copy and nothing may leak into the browser's
 * storage or into another replica.
 */
export class MemoryDocument implements CollaborativeDocument {
  readonly whenLoaded = Promise.resolve();
  readonly saveState: SaveState = 'saved';

  constructor(
    readonly id: string,
    readonly ydoc: Y.Doc,
    private readonly options: MemoryDocumentOptions = {},
  ) {}

  onSaveStateChange(): () => void {
    return () => undefined;
  }

  flush(): Promise<void> {
    return Promise.resolve();
  }

  retrySave(): void {}

  editorBinding(): AnyExtension[] {
    const extensions: AnyExtension[] = [
      Collaboration.configure({ document: this.ydoc, field: CONTENT_FIELD }),
    ];
    if (this.options.presence) extensions.push(Presence.configure(this.options.presence));
    if (this.options.attribution) {
      extensions.push(
        Attribution.configure({
          ...this.options.attribution,
          fragment: this.ydoc.getXmlFragment(CONTENT_FIELD),
        }),
      );
    }
    return extensions;
  }

  toPlainText(): string {
    return contentToPlainText(this.ydoc);
  }

  /** The Yjs document belongs to the caller, so there is nothing to release here. */
  destroy(): Promise<void> {
    return Promise.resolve();
  }
}
