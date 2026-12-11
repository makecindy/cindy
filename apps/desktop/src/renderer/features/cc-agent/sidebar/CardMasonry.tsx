import { useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { SortableList } from '@/components/sidebar/SortableList';
import { DraggableCardColumns } from './DraggableCardColumns';

const TWO_COL_MIN_WIDTH = 246;
const THREE_COL_MIN_WIDTH = 390;

export interface CardMasonryProps<T> {
  items: T[];
  getId: (item: T) => string;
  renderItem: (item: T, index: number) => ReactNode;
  onReorder: (newOrderIds: string[]) => void;
  reducedMotion: boolean;
  disabled?: boolean;
  groupId?: string;
  forceFallback?: boolean;
}

export function CardMasonry<T>({
  items,
  getId,
  renderItem,
  onReorder,
  reducedMotion,
  disabled = false,
  groupId,
  forceFallback = true,
}: CardMasonryProps<T>) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [columns, setColumns] = useState(1);

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const update = () => {
      const width = el.clientWidth;
      setColumns(width >= THREE_COL_MIN_WIDTH ? 3 : width >= TWO_COL_MIN_WIDTH ? 2 : 1);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  return (
    <div ref={containerRef} className="w-full">
      <div key={columns} className={reducedMotion ? undefined : 'card-col-fade'}>
        {columns === 1 ? (
          <SortableList
            items={items}
            disabled={disabled}
            getId={getId}
            onReorder={onReorder}
            reducedMotion={reducedMotion}
            forceFallback={forceFallback}
            className="flex flex-col gap-1.5"
            renderItem={renderItem}
          />
        ) : (
          <DraggableCardColumns
            items={items}
            disabled={disabled}
            columns={columns}
            getId={getId}
            renderItem={renderItem}
            onReorder={onReorder}
            reducedMotion={reducedMotion}
            groupId={groupId}
            forceFallback={forceFallback}
          />
        )}
      </div>
    </div>
  );
}
