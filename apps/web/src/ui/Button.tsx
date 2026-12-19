import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { cx } from './cx';
import { Icon, type IconName } from './Icon';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';

interface BaseProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'> {
  /** One primary button per view. */
  readonly variant?: ButtonVariant | undefined;
  readonly size?: 'md' | 'sm' | undefined;
  readonly icon?: IconName | undefined;
}

interface LabelledProps extends BaseProps {
  readonly children: ReactNode;
  readonly iconOnly?: false | undefined;
}

interface IconOnlyProps extends BaseProps {
  readonly iconOnly: true;
  readonly icon: IconName;
  /** Icon-only buttons have no visible text, so the name is required. */
  readonly 'aria-label': string;
  readonly children?: never | undefined;
}

export type ButtonProps = LabelledProps | IconOnlyProps;

export function Button({
  variant = 'secondary',
  size = 'md',
  icon,
  iconOnly,
  className,
  children,
  type = 'button',
  ...rest
}: ButtonProps) {
  return (
    <button
      type={type}
      className={cx(
        'ml-btn',
        variant !== 'secondary' && `ml-btn--${variant}`,
        size === 'sm' && 'ml-btn--sm',
        iconOnly && 'ml-btn--icon',
        className,
      )}
      {...rest}
    >
      {icon && <Icon name={icon} />}
      {children}
    </button>
  );
}
