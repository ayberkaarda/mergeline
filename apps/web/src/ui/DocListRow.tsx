import type { ComponentPropsWithoutRef, ElementType, ReactNode } from 'react';
import { cx } from './cx';
import { Icon } from './Icon';

type DocListRowOwnProps<E extends ElementType> = {
  /** Element to render, e.g. an app link component; defaults to `a`. */
  readonly as?: E | undefined;
  readonly title: string;
  /** Short relative time, e.g. `now`, `12 min`, `Tue`. */
  readonly time?: ReactNode | undefined;
  /** One line of the document's text, or a fact about it. */
  readonly snippet?: ReactNode | undefined;
  /** Right column under the time: faces, queued count. */
  readonly meta?: ReactNode | undefined;
  /** End-to-end encrypted: a lock before the title. */
  readonly encrypted?: boolean | undefined;
  /** The document open in the editor. */
  readonly current?: boolean | undefined;
  readonly className?: string | undefined;
};

export type DocListRowProps<E extends ElementType = 'a'> = DocListRowOwnProps<E> &
  Omit<ComponentPropsWithoutRef<E>, keyof DocListRowOwnProps<E>>;

/** One document in the documents list. */
export function DocListRow<E extends ElementType = 'a'>({
  as,
  title,
  time,
  snippet,
  meta,
  encrypted,
  current,
  className,
  ...rest
}: DocListRowProps<E>) {
  const Component: ElementType = as ?? 'a';
  return (
    <Component
      className={cx('ml-docrow', !snippet && !meta && 'ml-docrow--single', className)}
      aria-current={current ? 'page' : undefined}
      {...rest}
    >
      <span className="ml-docrow__title">
        {encrypted && <Icon name="lock" size="sm" />}
        <span className="ml-docrow__name">{title}</span>
      </span>
      <span className="ml-docrow__time">{time}</span>
      {(snippet || meta) && (
        <>
          <span className="ml-docrow__snippet">{snippet}</span>
          <span className="ml-docrow__meta">{meta}</span>
        </>
      )}
    </Component>
  );
}
