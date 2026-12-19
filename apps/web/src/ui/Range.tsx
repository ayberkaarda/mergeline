import { type CSSProperties, useId } from 'react';
import { cx } from './cx';

export interface RangeProps {
  readonly label: string;
  readonly value: number;
  readonly min?: number | undefined;
  readonly max?: number | undefined;
  readonly step?: number | undefined;
  /** Text after the track and for assistive technology, e.g. `120 ms`. */
  readonly format?: ((value: number) => string) | undefined;
  readonly onChange?: ((value: number) => void) | undefined;
  readonly disabled?: boolean | undefined;
  readonly className?: string | undefined;
}

/** Labelled slider with its value in mono, used for latency and packet drop. Neutral on purpose. */
export function Range({
  label,
  value,
  min = 0,
  max = 100,
  step = 1,
  format = String,
  onChange,
  disabled,
  className,
}: RangeProps) {
  const id = useId();
  const span = max - min;
  const pct = span > 0 ? ((Math.min(Math.max(value, min), max) - min) / span) * 100 : 0;
  const text = format(value);
  return (
    <div className={cx('ml-range', className)}>
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        className="ml-range__input"
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        aria-valuetext={text}
        style={{ '--pct': `${pct}%` } as CSSProperties}
        onChange={(event) => onChange?.(Number(event.target.value))}
      />
      <output className="ml-range__value" htmlFor={id}>
        {text}
      </output>
    </div>
  );
}
