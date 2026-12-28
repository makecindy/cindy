import { useInsertionEffect, useState } from 'react';

type Callback<Args extends unknown[]> = (...args: Args) => void;

interface CallbackBridge<Args extends unknown[]> {
  target: Callback<Args> | null;
  invoke: Callback<Args>;
}

function createCallbackBridge<Args extends unknown[]>(): CallbackBridge<Args> {
  const bridge: CallbackBridge<Args> = {
    target: null,
    invoke: (...args) => { bridge.target?.(...args); },
  };
  return bridge;
}

export function useStableCallback<Args extends unknown[]>(callback: Callback<Args>): Callback<Args> {
  const [bridge] = useState(createCallbackBridge<Args>);
  useInsertionEffect(() => {
    bridge.target = callback;
    return () => { bridge.target = null; };
  }, [bridge, callback]);
  return bridge.invoke;
}
