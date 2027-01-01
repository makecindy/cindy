import { useCallback, useLayoutEffect, useRef } from 'react';
import {
  modelSelectionCapabilityReader,
  type ModelSelectionCapabilities,
  type ReadModelCapabilities,
} from './modelSelectionCapabilities';

export function useModelPickerCapabilities(
  visible: boolean,
  hostDeviceId: string,
  read: ReadModelCapabilities,
): ModelSelectionCapabilities {
  const opening = useRef<AbortSignal | null>(null);
  useLayoutEffect(() => {
    if (!visible) return;
    const controller = new AbortController();
    opening.current = controller.signal;
    return () => {
      opening.current = null;
      controller.abort();
    };
  }, [visible, hostDeviceId, read]);

  return useCallback<ModelSelectionCapabilities>(async (agent, catalogDeviceId) => {
    const signal = opening.current;
    return signal ? modelSelectionCapabilityReader(hostDeviceId, read, signal)(agent, catalogDeviceId) : null;
  }, [hostDeviceId, read]);
}
