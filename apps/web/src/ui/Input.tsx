import { type InputHTMLAttributes, type ReactNode, useId } from 'react';
import { cx } from './cx';
import { Icon, type IconName } from './Icon';

export interface InputProps extends InputHTMLAttributes<HTMLInputElement> {
  /** Monospace text, for URLs, keys and ids. */
  readonly mono?: boolean | undefined;
  readonly invalid?: boolean | undefined;
}

export function Input({ mono, invalid, className, ...rest }: InputProps) {
  return (
    <input
      className={cx('ml-input', mono && 'ml-input--mono', className)}
      aria-invalid={invalid || undefined}
      {...rest}
    />
  );
}

export interface FieldProps extends Omit<InputProps, 'id'> {
  readonly label: ReactNode;
  readonly hint?: ReactNode | undefined;
  /** Replaces the hint and marks the input invalid. */
  readonly error?: ReactNode | undefined;
}

/** Labelled input with an optional hint or error line below it. */
export function Field({ label, hint, error, className, ...rest }: FieldProps) {
  const id = useId();
  const noteId = `${id}-note`;
  const note = error ?? hint;
  return (
    <div className={cx('ml-field', className)}>
      <label className="ml-field__label" htmlFor={id}>
        {label}
      </label>
      <Input
        id={id}
        invalid={Boolean(error)}
        aria-describedby={note ? noteId : undefined}
        {...rest}
      />
      {note && (
        <span
          id={noteId}
          className={cx('ml-field__hint', Boolean(error) && 'ml-field__hint--error')}
        >
          {note}
        </span>
      )}
    </div>
  );
}

export interface InputGroupProps extends InputHTMLAttributes<HTMLInputElement> {
  readonly icon: IconName;
  /** Without a visible label the input needs a name. */
  readonly 'aria-label': string;
}

/** Input with a leading icon, such as the document search. */
export function InputGroup({ icon, className, ...rest }: InputGroupProps) {
  return (
    <div className={cx('ml-inputgroup', className)}>
      <Icon name={icon} />
      <input {...rest} />
    </div>
  );
}
