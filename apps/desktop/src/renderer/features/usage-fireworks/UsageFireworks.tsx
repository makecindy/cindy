import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { ConfettiBurst } from '@/components/ui/ConfettiBurst';
import { useUsageFireworks } from './UsageFireworksProvider';
import type { TokenMilestone } from './usageFireworkMilestones';
import './usageFireworks.css';

const SINGLE_BURST = [[0.5, 0.42]] as const;
const DOUBLE_BURST = [[0.31, 0.4], [0.71, 0.48]] as const;
const TRIPLE_BURST = [[0.22, 0.49], [0.5, 0.32], [0.78, 0.46]] as const;
const FIVE_BILLION_BURSTS = [[0.19, 0.56], [0.48, 0.43], [0.77, 0.29]] as const;

function Fireworks({ milestone, onDone }: {
  milestone: TokenMilestone;
  onDone: (milestone: TokenMilestone) => void;
}) {
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const finished = useRef(new Set<number>());
  const bursts = milestone === 5_000_000_000 ? FIVE_BILLION_BURSTS
    : milestone === 10_000_000_000 ? TRIPLE_BURST
    : milestone === 100_000_000 || milestone === 1_000_000_000 ? DOUBLE_BURST
    : SINGLE_BURST;
  const attach = useCallback((node: HTMLDivElement | null) => {
    setContainer(node);
    if (node && (!node.clientWidth || !node.clientHeight)) onDone(milestone);
  }, [milestone, onDone]);

  return (
    <div ref={attach} aria-hidden="true" className="usage-fireworks pointer-events-none absolute inset-0 z-below overflow-hidden">
      {container && bursts.map(([x, y], index) => (
        <ConfettiBurst
          key={index}
          container={container}
          origin={{ x: x * container.clientWidth, y: y * container.clientHeight }}
          preset="firework"
          onDone={() => {
            finished.current.add(index);
            if (finished.current.size === bursts.length) onDone(milestone);
          }}
        />
      ))}
    </div>
  );
}

export function UsageFireworks() {
  const fireworks = useUsageFireworks();
  const surfaceId = useId();
  const registerSurface = fireworks?.registerSurface;
  useEffect(() => registerSurface?.(surfaceId), [registerSurface, surfaceId]);

  if (!fireworks?.celebration || fireworks.celebrationSurface !== surfaceId) return null;
  return (
    <Fireworks key={fireworks.celebration} milestone={fireworks.celebration} onDone={fireworks.finishCelebration} />
  );
}
