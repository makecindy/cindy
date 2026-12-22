import {
  createContext,
  useContext,
  useState,
  type ReactNode,
} from 'react';

import { cn } from '@/lib/utils';

const SlotContext = createContext<HTMLDivElement | null>(null);
const SetSlotContext = createContext<
  ((el: HTMLDivElement | null) => void) | null
>(null);

export function useTopRightChipSlot(): HTMLDivElement | null {
  return useContext(SlotContext);
}

interface TopRightChipStackProviderProps {
  children: ReactNode;
}

export function TopRightChipStackProvider({
  children,
}: TopRightChipStackProviderProps) {
  const [node, setNode] = useState<HTMLDivElement | null>(null);
  return (
    <SetSlotContext.Provider value={setNode}>
      <SlotContext.Provider value={node}>{children}</SlotContext.Provider>
    </SetSlotContext.Provider>
  );
}

interface TopRightChipStackProps {
  children?: ReactNode;
}

export function TopRightChipStack({ children }: TopRightChipStackProps) {
  const setNode = useContext(SetSlotContext);
  if (!setNode) {
    throw new Error(
      'TopRightChipStack must be rendered inside <TopRightChipStackProvider>',
    );
  }
  return (
    <div
      ref={setNode}
      className={cn(
        'pointer-events-none absolute right-3 top-3 z-page-float flex flex-col items-end gap-2',
      )}
    >
      {children}
    </div>
  );
}
