import { afterEach, describe, expect, it } from 'vitest';
import {
  clearDesktopAgentNetMediaRoutes,
  desktopAgentNetMediaRoute,
  resetDesktopAgentNetMediaRoutes,
} from '../agentNetMediaRouteStore.js';

afterEach(() => {
  clearDesktopAgentNetMediaRoutes();
});

describe('desktopAgentNetMediaRoute', () => {
  it('shares route state per owner and normalized relay base across client instances and resets in place', () => {
    const first = desktopAgentNetMediaRoute('https://agent-net.example.test/', 'owner-a');
    const second = desktopAgentNetMediaRoute('https://agent-net.example.test', 'owner-a');
    const otherRelay = desktopAgentNetMediaRoute('https://other.example.test', 'owner-a');

    expect(second).toBe(first);
    expect(otherRelay).not.toBe(first);

    first.preferAccelerate();
    expect(second.prefersAccelerate()).toBe(true);
    expect(otherRelay.prefersAccelerate()).toBe(false);

    const beforeGeneration = first.generation;
    resetDesktopAgentNetMediaRoutes();
    expect(first.prefersAccelerate()).toBe(false);
    expect(second.prefersAccelerate()).toBe(false);
    expect(first.generation).toBe(beforeGeneration + 1);
  });

  it('resets and isolates route state when the active owner scope changes', () => {
    const ownerARoute = desktopAgentNetMediaRoute('https://agent-net.example.test', 'owner-a');
    ownerARoute.preferAccelerate();
    expect(ownerARoute.prefersAccelerate()).toBe(true);

    const ownerBRoute = desktopAgentNetMediaRoute('https://agent-net.example.test', 'owner-b');
    expect(ownerBRoute).not.toBe(ownerARoute);
    expect(ownerARoute.prefersAccelerate()).toBe(false);
    expect(ownerBRoute.prefersAccelerate()).toBe(false);
  });
});
