import { CLAUDE_CODE_MARK_PATH } from '../../../shared/brandMarkPaths';

interface ClaudeMarkProps {
  size?: number;
  className?: string;
  variant?: 'mono' | 'brand';
}

export function ClaudeMark({ size = 14, className, variant = 'mono' }: ClaudeMarkProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden
    >
      <path
        fill={variant === 'brand' ? '#d97757' : 'currentColor'}
        fillRule="evenodd"
        clipRule="evenodd"
        d={CLAUDE_CODE_MARK_PATH}
      />
    </svg>
  );
}
