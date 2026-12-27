import { useInsertionEffect, useState } from 'react';

type Callback<Args extends unknown[], Result> = (...args: Args) => Result;

interface CallbackBridge<Args extends unknown[], Result> {
  target: Callback<Args, Result> | null;
  invoke: Callback<Args, Result | undefined>;
}

function createCallbackBridge<Args extends unknown[], Result>(): CallbackBridge<Args, Result> {
  const bridge: CallbackBridge<Args, Result> = {
    target: null,
    invoke: (...args) => bridge.target?.(...args),
  };
  return bridge;
}

export function useStableCallback<Args extends unknown[], Result>(callback: Callback<Args, Result>): Callback<Args, Result | undefined> {
  const [bridge] = useState(createCallbackBridge<Args, Result>);
  useInsertionEffect(() => {
    bridge.target = callback;
    return () => { bridge.target = null; };
  }, [bridge, callback]);
  return bridge.invoke;
}
