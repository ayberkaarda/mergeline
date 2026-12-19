import type { ReactNode } from 'react';

/** 16 × 16 stroke icons drawn for the interface. Colour follows `currentColor`. */
const PATHS = {
  plus: <path d="M8 3.5v9M3.5 8h9" />,
  search: (
    <>
      <circle cx="7" cy="7" r="4" />
      <path d="M10 10l3.5 3.5" />
    </>
  ),
  document: (
    <>
      <path d="M4 2.5h5l3 3v8H4z" />
      <path d="M9 2.5v3h3" />
    </>
  ),
  lab: (
    <>
      <rect x="2.5" y="3" width="11" height="10" rx="1.5" />
      <path d="M8 3v10" />
    </>
  ),
  timeline: (
    <>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 5v3l2 1.5" />
    </>
  ),
  benchmark: <path d="M3 13V8M8 13V3M13 13V6" />,
  compare: (
    <>
      <path d="M2.5 5h8M8 2.5L10.5 5 8 7.5" />
      <path d="M13.5 11h-8M8 8.5L5.5 11 8 13.5" />
    </>
  ),
  share: (
    <>
      <path d="M8 2.5v8M5 5.5l3-3 3 3" />
      <path d="M3.5 9.5v3.5h9V9.5" />
    </>
  ),
  lock: (
    <>
      <rect x="3.5" y="7" width="9" height="6.5" rx="1.5" />
      <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" />
    </>
  ),
  unlock: (
    <>
      <rect x="3.5" y="7" width="9" height="6.5" rx="1.5" />
      <path d="M5.5 7V5a2.5 2.5 0 0 1 4.9-.7" />
    </>
  ),
  key: (
    <>
      <circle cx="5.5" cy="10.5" r="2.5" />
      <path d="M7.3 8.7L13 3M11 5l1.6 1.6" />
    </>
  ),
  check: <path d="M3.5 8.5l3 3 6-7" />,
  close: <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />,
  refresh: (
    <>
      <path d="M13 8a5 5 0 1 1-1.5-3.5" />
      <path d="M13 2.5V5h-2.5" />
    </>
  ),
  chevronRight: <path d="M6.5 4.5L10 8l-3.5 3.5" />,
  chevronDown: <path d="M4.5 6.5L8 10l3.5-3.5" />,
  chevronUp: <path d="M4.5 9.5L8 6l3.5 3.5" />,
  inspect: (
    <>
      <path d="M2.5 4h11M2.5 8h5M2.5 12h4" />
      <circle cx="11" cy="10.5" r="2.25" />
      <path d="M12.6 12.1l1.9 1.9" />
    </>
  ),
  database: (
    <>
      <ellipse cx="8" cy="4" rx="4.5" ry="1.8" />
      <path d="M3.5 4v8c0 1 2 1.8 4.5 1.8s4.5-.8 4.5-1.8V4M3.5 8c0 1 2 1.8 4.5 1.8s4.5-.8 4.5-1.8" />
    </>
  ),
  pencil: (
    <>
      <path d="M10.5 3l2.5 2.5-7 7H3.5V10z" />
      <path d="M9 4.5L11.5 7" />
    </>
  ),
  trash: (
    <>
      <path d="M3 4.5h10M6.5 4.5V3h3v1.5" />
      <path d="M4.5 4.5l.6 8.5h5.8l.6-8.5" />
    </>
  ),
  copy: (
    <>
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
      <path d="M3 10.5V4a1 1 0 0 1 1-1h6.5" />
    </>
  ),
  more: (
    <>
      <circle cx="4" cy="8" r=".6" fill="currentColor" />
      <circle cx="8" cy="8" r=".6" fill="currentColor" />
      <circle cx="12" cy="8" r=".6" fill="currentColor" />
    </>
  ),
  fuzz: (
    <>
      <path d="M2.5 4.5h2c3 0 4 7 7 7h2" />
      <path d="M2.5 11.5h2c1.2 0 2-1 2.7-2.3M9.8 6.8c.7-1.3 1.5-2.3 2.7-2.3h1" />
      <path d="M12 2.5l2 2-2 2M12 9.5l2 2-2 2" />
    </>
  ),
  warning: (
    <>
      <path d="M8 2.5l6 10.5H2z" />
      <path d="M8 6.5v3M8 11.3v.2" />
    </>
  ),
  relay: (
    <>
      <rect x="2.5" y="3" width="11" height="4" rx="1" />
      <rect x="2.5" y="9" width="11" height="4" rx="1" />
      <path d="M5 5h.5M5 11h.5" />
    </>
  ),
  sun: (
    <>
      <circle cx="8" cy="8" r="2.75" />
      <path d="M8 1.75v1.5M8 12.75v1.5M1.75 8h1.5M12.75 8h1.5M3.6 3.6l1 1M11.4 11.4l1 1M3.6 12.4l1-1M11.4 4.6l1-1" />
    </>
  ),
  play: <path d="M5 3.5v9l7.5-4.5z" />,
  pause: <path d="M5.5 3.5v9M10.5 3.5v9" />,
  stepBack: <path d="M4 3.5v9M12 3.5L6.5 8 12 12.5z" />,
  stepForward: <path d="M12 3.5v9M4 3.5L9.5 8 4 12.5z" />,
  moon: <path d="M13 9.5A5.5 5.5 0 0 1 6.5 3a5.5 5.5 0 1 0 6.5 6.5z" />,
} satisfies Record<string, ReactNode>;

export type IconName = keyof typeof PATHS;

export interface IconProps {
  readonly name: IconName;
  /** `sm` draws at 14px, for dense rows. */
  readonly size?: 'md' | 'sm' | undefined;
  readonly className?: string | undefined;
}

/** Decorative icon; give the surrounding control its accessible name. */
export function Icon({ name, size = 'md', className }: IconProps) {
  const classes = ['ml-icon', size === 'sm' ? 'ml-icon--sm' : '', className ?? '']
    .filter(Boolean)
    .join(' ');
  return (
    <svg className={classes} viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      {PATHS[name]}
    </svg>
  );
}

/** Mergeline mark: two strands that merge into one line. */
export function BrandMark({ size = 20 }: { readonly size?: number }) {
  return (
    <svg
      className="ml-brandmark"
      width={size}
      height={size}
      viewBox="0 0 20 20"
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M4 4.5c4 0 5 5.5 8.5 5.5H18M4 15.5c4 0 5-5.5 8.5-5.5"
        fill="none"
        stroke="var(--accent)"
        strokeWidth="2"
        strokeLinecap="round"
      />
      <circle cx="3.5" cy="4.5" r="2.25" fill="var(--accent)" />
      <circle cx="3.5" cy="15.5" r="2.25" fill="var(--accent)" />
    </svg>
  );
}
