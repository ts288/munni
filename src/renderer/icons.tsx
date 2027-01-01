import type { ButtonHTMLAttributes } from 'react'

const paths = {
  focus: 'M12 1v4m0 14v4M1 12h4m14 0h4M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M14 12a2 2 0 1 1-4 0 2 2 0 1 1 4 0',
  send: 'M12 20V4m-7 7 7-7 7 7',
  compose: 'M12 5H6a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-6M16 5l3 3m-9 6 1-4 7-7a2.1 2.1 0 0 1 3 3l-7 7z',
  quick: 'M13.5 2 4 14h7l-.5 8L20 10h-7z',
  appearance: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18m0 0v18m3-16v14m3-12v10',
  bell: 'M18 9a6 6 0 1 0-12 0c0 5-2 6-2 8h16c0-2-2-3-2-8M10 20a2.5 2.5 0 0 0 4 0',
  code: 'm7 7-5 5 5 5m10-10 5 5-5 5m-3-13-4 16',
  server: 'M5 4h14a2 2 0 0 1 2 2v4H3V6a2 2 0 0 1 2-2Zm-2 10h18v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2ZM7 7h1m-1 10h1',
  expand: 'M14 4h6v6m0-6-9 9m-1-8H5v14h14v-5',
  play: 'M6 4l13 8-13 8z',
  folder: 'M3 6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  refresh: 'M20 4v6h-6M4 20v-6h6M4 10a8 8 0 0 1 15-2l1 2M20 14a8 8 0 0 1-15 2l-1-2',
  tree: 'M9 3h6v5H9zM12 8v4H5v4m7-4h7v4M2 16h6v5H2zM16 16h6v5h-6z',
  detail: 'M3 4h18v16H3zM12 4v16m3-11h3m-3 4h3',
  terminal: 'M4 6l5 5-5 5m7 1h8',
  add: 'M12 5v14M5 12h14',
  minus: 'M5 12h14',
  fit: 'M4 9V4h5m6 0h5v5m0 6v5h-5M9 20H4v-5M9 9h6v6H9z',
  close: 'm6 6 12 12M18 6 6 18',
  left: 'M4 5h16v14H4zM9 5v14',
  right: 'M4 5h16v14H4zM15 5v14',
  list: 'M8 6h12M8 12h12M8 18h12M4 6h.1M4 12h.1M4 18h.1',
  group: 'M3 4h18v5H3zM6 9v10h4m-4-5h4m4 0h7m-7 5h7',
  trash: 'M5 7h14M10 4h4m-7 3 1 13h8l1-13m-7 3v6m4-6v6',
  branch: 'M6 3v15m0-7h6a5 5 0 0 0 5-5M6 21a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM17 6a2 2 0 1 0 0-4 2 2 0 0 0 0 4z',
  check: 'm5 12 4 4 10-9',
  context: 'M4 5h16v11H9l-5 4zM8 9h8m-8 3h5',
}

type IconName = keyof typeof paths

export function Icon({ name, size = 15 }: { name: IconName; size?: number }) {
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none"
    stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round">
    <path d={paths[name]} />
  </svg>
}

export function IconButton({
  icon, label, className = '', ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { icon: IconName; label: string }) {
  return <button type="button" className={`icon-button ${className}`} title={label} aria-label={label} {...props}>
    <Icon name={icon} />
  </button>
}
