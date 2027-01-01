import type { ReactNode } from 'react'

/**
 * The app's own icon set, drawn on a 24px grid with square caps and mitred joins so they
 * sit with the stamp-and-die-cut look. Emoji rendered differently on every platform and
 * read as placeholders; these take the text colour and size of whatever they are in.
 */
// Thunks, not elements: Timeline's pure helpers are unit-tested by importing that module,
// and JSX evaluated at import time needs a React runtime the test runner doesn't set up.
const PATHS: Record<string, () => ReactNode> = {
  plus: () => <path d="M12 5v14M5 12h14" />,
  x: () => <path d="M6 6l12 12M18 6L6 18" />,
  back: () => <path d="M19 12H5M11 6l-6 6 6 6" />,
  check: () => <path d="M5 12.5l4.5 4.5L19 7" />,
  bolt: () => <path d="M13 2L4 14h7l-1 8 9-12h-7l1-8z" fill="currentColor" stroke="none" />,
  refresh: () => <path d="M20 11A8 8 0 0 0 5.1 8M4 4v4h4M4 13a8 8 0 0 0 14.9 3M20 20v-4h-4" />,
  download: () => <path d="M12 4v11M7 11l5 5 5-5M5 20h14" />,
  phone: () => <><rect x="7" y="2.5" width="10" height="19" rx="2" /><path d="M11 18h2" /></>,
  box: () => <path d="M3 8l9-5 9 5v8l-9 5-9-5V8zM3 8l9 5 9-5M12 13v8" />,
  copy: () => <><rect x="8" y="8" width="12" height="12" rx="1" /><path d="M4 16V5a1 1 0 0 1 1-1h11" /></>,
  scissors: () => <><circle cx="6" cy="6" r="3" /><circle cx="6" cy="18" r="3" /><path d="M8.5 8.1L20 19M8.5 15.9L20 5" /></>,
  search: () => <><circle cx="11" cy="11" r="6" /><path d="M20 20l-4.5-4.5" /></>,
  lock: () => <><rect x="5" y="11" width="14" height="10" rx="1" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></>,
  star: () => <path d="M12 3l2.7 5.8 6.3.8-4.6 4.4 1.2 6.3L12 17.3l-5.6 3 1.2-6.3L3 9.6l6.3-.8L12 3z" fill="currentColor" stroke="none" />,
  grid: () => <><rect x="3.5" y="3.5" width="7" height="7" /><rect x="13.5" y="3.5" width="7" height="7" /><rect x="3.5" y="13.5" width="7" height="7" /><rect x="13.5" y="13.5" width="7" height="7" /></>,
  play: () => <path d="M7 4l13 8-13 8V4z" fill="currentColor" stroke="none" />,
  pause: () => <path d="M6 4h4v16H6zM14 4h4v16h-4z" fill="currentColor" stroke="none" />,
  chevLeft: () => <path d="M14 6l-6 6 6 6" />,
  chevRight: () => <path d="M10 6l6 6-6 6" />,
  loop: () => <path d="M7 9a3 3 0 1 0 0 6c2 0 3.5-1.5 5-3s3-3 5-3a3 3 0 1 1 0 6c-2 0-3.5-1.5-5-3s-3-3-5-3z" />,
  grip: () => <path d="M9 5.5v.01M15 5.5v.01M9 12v.01M15 12v.01M9 18.5v.01M15 18.5v.01" strokeWidth="3.4" strokeLinecap="round" />,
  info: () => <><circle cx="12" cy="12" r="9" /><path d="M12 11v6M12 7.2v.6" /></>,
  link: () => <><path d="M10 13a5 5 0 0 0 7.07 0l2.12-2.12a5 5 0 0 0-7.07-7.07L10.5 5.43" /><path d="M14 11a5 5 0 0 0-7.07 0L4.8 13.12a5 5 0 0 0 7.07 7.07l1.62-1.62" /></>,
}

export type IconName = 'plus' | 'x' | 'back' | 'check' | 'bolt' | 'refresh' | 'download' | 'phone' | 'box'
  | 'copy' | 'scissors' | 'search' | 'lock' | 'star' | 'grid' | 'play' | 'pause' | 'chevLeft' | 'chevRight'
  | 'loop' | 'info' | 'grip' | 'link'

/** Decorative by default: the button or label next to it carries the meaning. */
export function Icon({ name, label }: { name: IconName; label?: string }) {
  return (
    <svg
      className="icon"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="square"
      strokeLinejoin="miter"
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      focusable="false"
    >
      {PATHS[name]()}
    </svg>
  )
}

/**
 * The mark: a forge-green sticker lifting off its cream backing paper. Colours are fixed
 * (it is the brand, not an icon), and index.html's favicon repeats the same three paths.
 */
export function Logo() {
  return (
    <svg className="logo" viewBox="0 0 56 56" role="img" aria-label="StickerForge">
      <path d="M14 4h28a10 10 0 0 1 10 10v20L34 52H14A10 10 0 0 1 4 42V14A10 10 0 0 1 14 4z" fill="#0f9d6b" />
      <path d="M52 34H42a8 8 0 0 0-8 8v10z" fill="#c9f0dc" />
      <path d="M27.9 10.9L14.8 28.3h10.2l-1.5 11.6 13.1-17.4H26.4l1.5-11.6z" fill="#ffffff" />
    </svg>
  )
}
