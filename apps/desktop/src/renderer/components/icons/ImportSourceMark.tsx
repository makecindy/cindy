import { FALLBACK_IMPORT_SOURCE_MARK, IMPORT_SOURCE_MARKS, IMPORT_SOURCE_NAMES } from '@cindy/maker-shared/import-source-marks';
import { PROVIDER_LOGO_PATHS } from '@cindy/model-providers/branding';

import type { ImportSourceId } from '../../../shared/sessionImport';
import { ClaudeMark } from './ClaudeMark';
import { CodexMark } from './CodexMark';
import { PiMark } from './PiMark';

export { IMPORT_SOURCE_NAMES };

export function importSourceDisplayName(source: string): string {
  return Object.prototype.hasOwnProperty.call(IMPORT_SOURCE_NAMES, source)
    ? IMPORT_SOURCE_NAMES[source as ImportSourceId]
    : source;
}

interface Props {
  source: ImportSourceId | (string & {});
  size?: number;
  className?: string;
}

export function ImportSourceMark({ source, size = 16, className }: Props) {
  if (source === 'claude') return <ClaudeMark size={size} className={className} />;
  if (source === 'codex') return <CodexMark size={size} className={className} />;
  if (source === 'pi') return <PiMark size={size} className={className} />;
  const mark = source === 'opencode'
    ? { viewBox: '0 0 24 24', paths: [PROVIDER_LOGO_PATHS.opencode] }
    : source === 'deepseek'
      ? { viewBox: '0 0 24 24', paths: [PROVIDER_LOGO_PATHS.deepseek] }
      : (Object.prototype.hasOwnProperty.call(IMPORT_SOURCE_MARKS, source)
          ? IMPORT_SOURCE_MARKS[source as keyof typeof IMPORT_SOURCE_MARKS]
          : FALLBACK_IMPORT_SOURCE_MARK);
  return (
    <svg
      width={size}
      height={size}
      viewBox={mark.viewBox}
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden
    >
      <g fill="currentColor" fillRule="evenodd" clipRule="evenodd">
        {mark.paths.map((d, i) => <path key={i} d={d} />)}
      </g>
    </svg>
  );
}
