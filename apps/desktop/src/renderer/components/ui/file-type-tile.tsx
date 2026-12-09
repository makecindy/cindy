import {
  FILE_VISUAL_LABELS,
  getFileVisualKind,
  type FileVisualInput,
  type FileVisualKind,
} from '@cindy/maker-shared';

const KIND_ACCENT: Record<FileVisualKind, string | null> = {
  pdf: 'var(--file-badge-pdf)',
  document: 'var(--file-badge-doc)',
  sheet: 'var(--file-badge-sheet)',
  slide: 'var(--file-badge-slide)',
  code: 'var(--file-badge-code)',
  text: null,
  image: null,
  audio: null,
  video: null,
  archive: null,
  database: null,
  file: null,
};

export function FileTypeTile({ name, mimeType }: FileVisualInput) {
  const kind = getFileVisualKind({ name, mimeType });
  const accent = KIND_ACCENT[kind];
  const label = FILE_VISUAL_LABELS[kind];
  return (
    <svg width="32" height="32" viewBox="0 0 32 32" fill="none" aria-hidden focusable="false">
      <path
        d="M6.5 2.5h11.2L25.5 10.3V27a1.5 1.5 0 0 1-1.5 1.5H6.5A1.5 1.5 0 0 1 5 27V4a1.5 1.5 0 0 1 1.5-1.5Z"
        fill="var(--surface-elevated)"
        stroke="var(--text-placeholder)"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
      <path
        d="M17.5 2.6V9a1.5 1.5 0 0 0 1.5 1.5h6.2"
        stroke="var(--text-placeholder)"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
      <path
        d="M9 14h13M9 17.5h13M9 21h7.5"
        stroke="var(--text-placeholder)"
        strokeWidth="1.4"
        strokeLinecap="round"
        opacity={accent ? 0.35 : 0.9}
      />
      {label ? (
        <>
          <rect
            x="3"
            y="18.5"
            width="26"
            height="13.5"
            rx="3"
            fill={accent ?? 'var(--surface-chip)'}
          />
          <text
            x="16"
            y="28.6"
            textAnchor="middle"
            fontSize="10"
            fontWeight="500"
            letterSpacing="0.3"
            fill={accent ? 'var(--file-badge-fg)' : 'var(--text-primary)'}
          >
            {label}
          </text>
        </>
      ) : null}
    </svg>
  );
}
