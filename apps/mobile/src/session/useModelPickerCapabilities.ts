import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatRemoteError } from "@cindy/maker-shared/device-link-contract";
import type { AgentKind } from "@cindy/model-providers/types";
import type { MobileAgentCapabilities } from "./agentCapabilities";

export type ModelPickerCapability =
  | { status: "loading" }
  | { status: "failed" }
  | { status: "unsupported" }
  | { status: "ready"; value: MobileAgentCapabilities };

type CapabilityStates = Partial<Record<AgentKind, ModelPickerCapability>>;
const EMPTY_STATES: CapabilityStates = {};

export function useModelPickerCapabilities({
  visible, scope, agents, load, refreshAgent, refreshSignal,
}: {
  visible: boolean;
  scope: string;
  agents: readonly AgentKind[];
  load(agent: AgentKind): Promise<MobileAgentCapabilities>;
  refreshAgent: AgentKind;
  refreshSignal: MobileAgentCapabilities | null | undefined;
}) {
  const agentsKey = agents.join(",");
  const scopeKey = scope;
  const loadRef = useRef(load);
  loadRef.current = load;
  const [snapshot, setSnapshot] = useState<{ key: string; states: CapabilityStates } | null>(null);
  const retryRef = useRef<{
    key: string;
    ensure: (agents: string) => void;
    retry: () => void;
    refresh: (agent: AgentKind, stale: boolean) => void;
  } | null>(null);
  const previousSignal = useRef<{ key: string; agent: AgentKind; value: typeof refreshSignal } | null>(null);

  useEffect(() => {
    if (!visible) {
      setSnapshot(null);
      return;
    }
    let scopedAgents: readonly AgentKind[] = [];
    // Capture the loader when this opening/host is established. A retry cannot
    // accidentally address a newer host through a ref meant for the next opening.
    const loadForScope = loadRef.current;
    let active = true;
    let states: CapabilityStates = {};
    const publish = (agent: AgentKind, value: ModelPickerCapability) => {
      if (!active) return;
      states = { ...states, [agent]: value };
      setSnapshot({ key: scopeKey, states });
    };
    const request = (agent: AgentKind, refreshing = false) => {
      if (!active || !scopedAgents.includes(agent)) return;
      const status = states[agent]?.status;
      if (status && (status === "loading" || !refreshing)) return;
      publish(agent, { status: "loading" });
      void Promise.resolve().then(() => active ? loadForScope(agent) : null).then((value) => {
        // Empty or malformed replies are not positive capability evidence.
        publish(agent, value ? { status: "ready", value } : { status: "failed" });
      }, (error: unknown) => {
        const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
        const message = formatRemoteError(error).replace(/^\[IPC_ERROR\]\s*/, "");
        const unsupported = code === "UNSUPPORTED_CAPABILITY"
          || /^\[?UNSUPPORTED_CAPABILITY(?:\]|:|\s|$)/.test(message);
        publish(agent, { status: unsupported ? "unsupported" : "failed" });
      });
    };
    const retry = () => {
      for (const agent of scopedAgents) {
        if (states[agent]?.status === "failed") request(agent, true);
      }
    };
    retryRef.current = {
      key: scopeKey,
      ensure: (key) => {
        scopedAgents = key ? key.split(",") as AgentKind[] : [];
        for (const agent of scopedAgents) request(agent);
      },
      retry,
      refresh: (agent, stale) => {
        if (stale) {
          for (const candidate of scopedAgents) request(candidate, true);
        } else {
          request(agent, true);
          retry();
        }
      },
    };
    return () => {
      active = false;
      retryRef.current = null;
    };
  }, [visible, scopeKey]);

  useEffect(() => {
    if (visible && retryRef.current?.key === scopeKey) retryRef.current.ensure(agentsKey);
  }, [visible, scopeKey, agentsKey]);

  useEffect(() => {
    const previous = previousSignal.current;
    previousSignal.current = visible ? { key: scopeKey, agent: refreshAgent, value: refreshSignal } : null;
    // The generic picker prop may describe a different execution device.
    // A change only wakes the scoped reader; its value is never cached here.
    if (visible && previous?.key === scopeKey
      && (previous.value !== refreshSignal || previous.agent !== refreshAgent)
      && retryRef.current?.key === scopeKey) {
      retryRef.current.refresh(refreshAgent, !!previous.value && !refreshSignal);
    }
  }, [visible, scopeKey, refreshAgent, refreshSignal]);

  const retryFailed = useCallback(() => {
    if (visible && retryRef.current?.key === scopeKey) retryRef.current.retry();
  }, [visible, scopeKey]);

  const states = useMemo<CapabilityStates>(() => {
    if (!visible || snapshot?.key !== scopeKey) return EMPTY_STATES;
    return Object.fromEntries(Object.entries(snapshot.states).filter(([agent]) => agentsKey.split(",").includes(agent)));
  }, [agentsKey, scopeKey, snapshot, visible]);

  return { states, retryFailed };
}
