import { OPENAI_MARK_PATH } from '../../../shared/brandMarkPaths';

interface OpenAIMarkProps {
  size?: number;
  className?: string;
}

export function OpenAIMark({ size = 14, className }: OpenAIMarkProps) {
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
        d={OPENAI_MARK_PATH}
        fill="currentColor"
      />
    </svg>
  );
}
