import type { ReactNode, SVGProps } from 'react';

const RUNNING_SPARKLE_PATHS = {
  main: 'M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z',
  sparkA: 'M19.5 1.6Q20.14 3.86 22.4 4.5Q20.14 5.14 19.5 7.4Q18.86 5.14 16.6 4.5Q18.86 3.86 19.5 1.6Z',
  sparkB: 'M4.5 17.2Q5.01 18.99 6.8 19.5Q5.01 20.01 4.5 21.8Q3.99 20.01 2.2 19.5Q3.99 18.99 4.5 17.2Z',
} as const;

type SparkleSvgProps = Omit<SVGProps<SVGSVGElement>, 'width' | 'height' | 'viewBox' | 'children'> & {
  size?: number;
};

function MainPath() {
  return (
    <path
      d={RUNNING_SPARKLE_PATHS.main}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  );
}

function SparkPath({ d }: { d: string }) {
  return <path d={d} fill="currentColor" stroke="currentColor" strokeWidth={0.8} strokeLinejoin="round" />;
}

function SparkleSvg({ size = 14, children, ...rest }: SparkleSvgProps & { children: ReactNode }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} {...rest}>
      {children}
    </svg>
  );
}

export function RunningSparklePart({ part, ...rest }: SparkleSvgProps & { part: 'main' | 'sparkA' | 'sparkB' }) {
  return (
    <SparkleSvg {...rest}>
      {part === 'main' ? <MainPath /> : <SparkPath d={RUNNING_SPARKLE_PATHS[part]} />}
    </SparkleSvg>
  );
}

export function RunningSparkle(props: SparkleSvgProps) {
  return (
    <SparkleSvg {...props}>
      <MainPath />
      <SparkPath d={RUNNING_SPARKLE_PATHS.sparkA} />
      <SparkPath d={RUNNING_SPARKLE_PATHS.sparkB} />
    </SparkleSvg>
  );
}
