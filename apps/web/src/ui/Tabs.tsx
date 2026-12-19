import { type KeyboardEvent, type ReactNode, useRef } from 'react';
import { cx } from './cx';

export interface TabItem<T extends string> {
  readonly id: T;
  readonly label: string;
  /** Optional count shown after the label in mono. */
  readonly count?: number | undefined;
}

export interface TabsProps<T extends string> {
  /** Names the tab list for assistive technology. */
  readonly label: string;
  readonly tabs: readonly TabItem<T>[];
  readonly selected: T;
  readonly onSelect: (id: T) => void;
  /** Prefix for tab and panel ids; panels use `tabPanelId(idPrefix, tab)`. */
  readonly idPrefix: string;
  readonly className?: string | undefined;
}

export const tabId = (prefix: string, id: string) => `${prefix}-tab-${id}`;
export const tabPanelId = (prefix: string, id: string) => `${prefix}-panel-${id}`;

/**
 * Tab list with roving focus: arrow keys, Home and End move between tabs and select them,
 * only the selected tab is in the tab order.
 */
export function Tabs<T extends string>({
  label,
  tabs,
  selected,
  onSelect,
  idPrefix,
  className,
}: TabsProps<T>) {
  const refs = useRef(new Map<T, HTMLButtonElement>());

  const move = (event: KeyboardEvent, index: number) => {
    let next: number;
    switch (event.key) {
      case 'ArrowRight':
        next = (index + 1) % tabs.length;
        break;
      case 'ArrowLeft':
        next = (index - 1 + tabs.length) % tabs.length;
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = tabs.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    const tab = tabs[next];
    if (!tab) return;
    onSelect(tab.id);
    refs.current.get(tab.id)?.focus();
  };

  return (
    <div className={cx('ml-tabs', className)} role="tablist" aria-label={label}>
      {tabs.map((tab, index) => {
        const active = tab.id === selected;
        return (
          <button
            key={tab.id}
            ref={(node) => {
              if (node) refs.current.set(tab.id, node);
              else refs.current.delete(tab.id);
            }}
            type="button"
            role="tab"
            id={tabId(idPrefix, tab.id)}
            className="ml-tab"
            aria-selected={active}
            aria-controls={tabPanelId(idPrefix, tab.id)}
            tabIndex={active ? 0 : -1}
            onClick={() => onSelect(tab.id)}
            onKeyDown={(event) => move(event, index)}
          >
            {tab.label}
            {tab.count !== undefined && <span className="ml-tab__count">{tab.count}</span>}
          </button>
        );
      })}
    </div>
  );
}

export interface TabPanelProps {
  readonly idPrefix: string;
  readonly id: string;
  readonly selected: boolean;
  readonly className?: string | undefined;
  readonly children: ReactNode;
}

/** Panel labelled by its tab; hidden while another tab is selected. */
export function TabPanel({ idPrefix, id, selected, className, children }: TabPanelProps) {
  return (
    <div
      role="tabpanel"
      id={tabPanelId(idPrefix, id)}
      aria-labelledby={tabId(idPrefix, id)}
      hidden={!selected}
      tabIndex={0}
      className={className}
    >
      {selected && children}
    </div>
  );
}
