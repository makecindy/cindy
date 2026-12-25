import { useInsertionEffect, useState } from 'react';

type Callback<Args extends unknown[]> = (...args: Args) => void;

interface CallbackBridge<Args extends unknown[]> {
  target: Callback<Args> | null;
  invoke: Callback<Args>;
}

interface ReturningCallbackBridge<Args extends unknown[], Result> {
  target: ((...args: Args) => Result) | null;
  fallback: () => Result;
  invoke: (...args: Args) => Result;
}

function createCallbackBridge<Args extends unknown[]>(): CallbackBridge<Args> {
  const bridge: CallbackBridge<Args> = {
    target: null,
    invoke: (...args) => { bridge.target?.(...args); },
  };
  return bridge;
}

function createReturningCallbackBridge<Args extends unknown[], Result>(
  fallback: () => Result,
): ReturningCallbackBridge<Args, Result> {
  const bridge: ReturningCallbackBridge<Args, Result> = {
    target: null,
    fallback,
    invoke: (...args) => (bridge.target ? bridge.target(...args) : bridge.fallback()),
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

export function useStableReturningCallback<Args extends unknown[], Result>(
  callback: (...args: Args) => Result,
  fallback: () => Result,
): (...args: Args) => Result {
  const [bridge] = useState(() => createReturningCallbackBridge<Args, Result>(fallback));
  useInsertionEffect(() => {
    bridge.target = callback;
    bridge.fallback = fallback;
    return () => { bridge.target = null; };
  }, [bridge, callback, fallback]);
  return bridge.invoke;
}
