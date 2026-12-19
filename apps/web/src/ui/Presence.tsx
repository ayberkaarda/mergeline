import type { ReactNode } from 'react';
import { type ClientSlot, clientClass } from './ClientChip';
import { cx } from './cx';

/**
 * Remote caret with its name flag, in the collaborator's colour. `idle` hides the flag
 * (after 3 s without movement); the caret itself stays until the awareness entry times out.
 */
export function PresenceCaret({
  slot,
  name,
  idle,
}: {
  readonly slot: ClientSlot;
  readonly name: string;
  readonly idle?: boolean | undefined;
}) {
  return (
    <span
      className={cx('ml-caret', clientClass(slot), idle && 'ml-caret--idle')}
      role="img"
      aria-label={`${name}'s cursor`}
    >
      <span className="ml-caret__flag" aria-hidden="true">
        {name}
      </span>
    </span>
  );
}

/** Text a collaborator has selected. */
export function PresenceSelection({
  slot,
  children,
}: {
  readonly slot: ClientSlot;
  readonly children: ReactNode;
}) {
  return <span className={cx('ml-sel', clientClass(slot))}>{children}</span>;
}

/** Text a replica inserted since the last sync; `quiet` keeps only the underline. */
export function AttributionRun({
  slot,
  quiet,
  children,
}: {
  readonly slot: ClientSlot;
  readonly quiet?: boolean | undefined;
  readonly children: ReactNode;
}) {
  return (
    <span className={cx('ml-run', quiet && 'ml-run--quiet', clientClass(slot))}>{children}</span>
  );
}

/**
 * DOM version of the caret for editor decorations (ProseMirror widgets), which need a plain
 * element rather than React. The name sits in a `data-name` attribute that CSS draws, so it is
 * never markup and never part of the document's text (copying, `innerText`, screen readers).
 */
export function createCaretElement(options: {
  readonly slot: ClientSlot;
  readonly name: string;
  readonly idle?: boolean | undefined;
}): HTMLElement {
  const caret = document.createElement('span');
  caret.setAttribute('aria-hidden', 'true');
  const flag = document.createElement('span');
  flag.className = 'ml-caret__flag';
  caret.append(flag);
  updateCaretElement(caret, options);
  return caret;
}

/** Updates a caret drawn by {@link createCaretElement} in place. */
export function updateCaretElement(
  caret: HTMLElement,
  options: {
    readonly slot: ClientSlot;
    readonly name: string;
    readonly idle?: boolean | undefined;
  },
): void {
  const className = cx('ml-caret', clientClass(options.slot), options.idle && 'ml-caret--idle');
  if (caret.className !== className) caret.className = className;
  const flag = caret.querySelector('.ml-caret__flag');
  if (flag && flag.getAttribute('data-name') !== options.name) {
    flag.setAttribute('data-name', options.name);
  }
}
