import { type KeyboardEvent, useRef } from 'react';
import { cx } from './cx';

export interface SegmentedOption<T extends string> {
  readonly value: T;
  readonly label: string;
  /** Accessible name when the visible label is too short to say what it picks. */
  readonly name?: string | undefined;
}

export interface SegmentedProps<T extends string> {
  /** Names the group for assistive technology. */
  readonly label: string;
  readonly options: readonly SegmentedOption<T>[];
  readonly value: T;
  readonly onChange: (value: T) => void;
  readonly disabled?: boolean | undefined;
  readonly className?: string | undefined;
  /**
   * `buttons` (default): a group of toggle buttons, each in the tab order. `radio`: a radio group
   * with one tab stop; arrow keys, Home and End move the choice.
   */
  readonly mode?: 'buttons' | 'radio' | undefined;
}

/** Small set of mutually exclusive choices, e.g. client count or whose state to follow. */
export function Segmented<T extends string>({
  label,
  options,
  value,
  onChange,
  disabled,
  className,
  mode = 'buttons',
}: SegmentedProps<T>) {
  const refs = useRef(new Map<T, HTMLButtonElement>());
  const radio = mode === 'radio';

  const move = (event: KeyboardEvent, index: number) => {
    let next: number;
    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowDown':
        next = (index + 1) % options.length;
        break;
      case 'ArrowLeft':
      case 'ArrowUp':
        next = (index - 1 + options.length) % options.length;
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = options.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    const option = options[next];
    if (!option) return;
    onChange(option.value);
    refs.current.get(option.value)?.focus();
  };

  return (
    <div
      className={cx('ml-seg', className)}
      role={radio ? 'radiogroup' : 'group'}
      aria-label={label}
      aria-disabled={radio && disabled ? true : undefined}
    >
      {options.map((option, index) => {
        const selected = option.value === value;
        return (
          <button
            key={option.value}
            ref={(node) => {
              if (node) refs.current.set(option.value, node);
              else refs.current.delete(option.value);
            }}
            type="button"
            className="ml-seg__opt"
            role={radio ? 'radio' : undefined}
            aria-checked={radio ? selected : undefined}
            aria-pressed={radio ? undefined : selected}
            aria-label={option.name}
            tabIndex={radio ? (selected ? 0 : -1) : undefined}
            disabled={disabled}
            onClick={() => onChange(option.value)}
            onKeyDown={radio ? (event) => move(event, index) : undefined}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
