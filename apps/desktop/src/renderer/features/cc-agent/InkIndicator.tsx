import type { ReactNode } from 'react';
import { useRunningIndicatorPreference } from '@/hooks/useRunningIndicatorPreference';
import type { RunningIndicatorPhase } from './lib/runningIndicatorPhase';
import './InkIndicator.css';

type InkPhase = RunningIndicatorPhase | 'queued' | 'reconnecting';

const strokes: Record<InkPhase, ReadonlyArray<[path: string, durationMs: number]>> = {
  queued: [['M4 6Q10 5 19 6M4 12l11-.5M4 18l7-.5', 460]],
  reconnecting: [['M4 12q1-8 11-7l4 2M19 3l.5 4.5-4 .7', 460], ['M20 13q-2 8-12 6l-4-2M4 21l-.5-4.5 4-.8', 460]],
  thinking: [
    ['M5.5 5.7C9 2.7 16.8 3.2 19.3 7.4C22.5 13.2 16 16.5 9.5 15.2L5 18.8L5.8 14C2.4 12.2 2.6 8.4 5.5 5.7Z', 620],
    ['M7.7 9.8l.35-.15', 90], ['M11.55 9.25l.4-.1', 105], ['M15.25 8.8l.35-.1', 85],
  ],
  writing: [
    ['M5.6 15.4L6.9 11.3L16 2.8Q16.9 2 18 3.1L20.1 5.4Q20.8 6.2 19.7 7.2L10.4 15.8L5.4 17.5Z', 570],
    ['M14.9 4.1l4.1 4', 135], ['M6.9 11.5l3.4 3.9', 115],
    ['M3 20.2Q7.4 18.5 11 19.8T20.9 19', 310],
  ],
  searching: [['M14.1 4.6C6.5 1.8 1.5 9.7 6.2 14.4C10.3 18.6 18.2 13.7 16.1 7.6Q15.6 5.6 14.1 4.6Z', 640], ['M14.4 14.1l6.1 6', 230]],
  editing: [['M14.3 3.1L5.7 4Q4.2 4 4.4 6L5.1 20.2L17.2 19.4L17 15.6', 510], ['M11.1 14.2l1-3.6 6.6-6.4 2.7 2.6-6.8 6.5-3.5.9Z', 390]],
  tool: [['M19.8 4.5l-3.3 3.2-2.6-.7-.5-2.5 3-2.6C10.9 1.9 9 6.2 10.4 10.1L3.9 16.7C1.7 19.4 4.9 22 7 19.8L13.7 13C18.6 14.2 21.9 9.6 19.8 4.5Z', 810]],
  image: [['M3.7 5.5L19.3 4.1L20.6 18.5L4.6 19.8Z', 480], ['M5.1 16.6l4-5 3.2 2.7 3.3-4.6 4.2 5.2', 335], ['M8.2 8.9l.6-.2', 95]],
  delegating: [['M4.2 12.5l4.7-.3q2-.1 3-2.8l1.3-3q.7-1.5 3-1.6l3.1-.2', 335], ['M16.3 2.4l3.2 2.1-2.4 3', 135], ['M9.8 12.1q2.3.3 3.5 3.7t5.8 3.2', 255], ['M16.9 16.5l2.7 2.6-3.1 2', 115]],
  compacting: [['M3.2 5.9l8.2-3 9.1 2.2-8.5 3.4Z', 410], ['M4.1 11.1l8.1 2.3 7.6-3.3', 270], ['M4.7 16.2l7.8 2.5 7.1-3.2', 245]],
  background: [['M7.7 4.7l11.6-.9 1 11.2-3.5.4', 385], ['M3.6 8.9l11.8-.9 1 11.2-11.8 1Z', 410], ['M7.4 12.6l2.1 1.5-1.9 1.9', 145], ['M11.1 15.9l2-.2', 85]],
  waiting: [['M5.1 4.2l13.2-.7', 175], ['M6.7 4.5c.2 4.1 1.9 5.1 5.3 7.2-3.8 2.9-5.1 4.4-4.8 7.8', 310], ['M17 4.1c.3 3.4-1.4 5.5-4.9 7.8 3.2 2 5.2 4.4 5.3 7.2', 295], ['M5.7 20.1l13.8-.8', 190]],
  done: [['M3.8 12.4Q6.6 14.7 9.1 18C12.6 13 16 8.8 20.3 5', 550]],
};

export function InkIndicator({ phase, still }: { phase: InkPhase; still: boolean }) {
  let delay = 0;
  return (
    <svg key={phase} aria-hidden width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round" className="shrink-0">
      {strokes[phase].map(([d, duration]) => {
        const start = delay;
        delay += duration;
        return <path key={d} d={d} pathLength={1} className={still ? undefined : 'running-ink-stroke'}
          style={still ? undefined : { animationDelay: `${start}ms`, animationDuration: `${duration}ms` }} />;
      })}
    </svg>
  );
}

export function ActivityInk({ phase, still, children }: { phase: InkPhase; still: boolean; children: ReactNode }) {
  const { style } = useRunningIndicatorPreference();
  return style === 'ink' ? <InkIndicator phase={phase} still={still} /> : children;
}
