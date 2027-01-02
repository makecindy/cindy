import { useInsertionEffect, useState } from 'react';

type Callback<Args extends unknown[], Result> = (...args: Args) => Result;

interface CallbackBridge<Args extends unknown[], Result> {
  target: Callback<Args, Result> | null;
  invoke: Callback<Args, Result | undefined>;
}

interface ReturningCallbackBridge<Args extends unknown[], Result> {
  target: Callback<Args, Result> | null;
  fallback: () => Result;
  invoke: Callback<Args, Result>;
}

function createCallbackBridge<Args extends unknown[], Result>(): CallbackBridge<Args, Result> {
  const bridge: CallbackBridge<Args, Result> = {
    target: null,
    invoke: (...args) => bridge.target?.(...args),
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

export function useStableCallback<Args extends unknown[], Result>(callback: Callback<Args, Result>): Callback<Args, Result | undefined> {
  const [bridge] = useState(createCallbackBridge<Args, Result>);
  useInsertionEffect(() => {
    bridge.target = callback;
    return () => { bridge.target = null; };
  }, [bridge, callback]);
  return bridge.invoke;
}

export function useStableReturningCallback<Args extends unknown[], Result>(
  callback: Callback<Args, Result>,
  fallback: () => Result,
): Callback<Args, Result> {
  const [bridge] = useState(() => createReturningCallbackBridge<Args, Result>(fallback));
  useInsertionEffect(() => {
    bridge.target = callback;
    bridge.fallback = fallback;
    return () => { bridge.target = null; };
  }, [bridge, callback, fallback]);
  return bridge.invoke;
}
