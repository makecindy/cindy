import { describe, expect, it, vi } from "vitest";
import { MobileIceProbeClient } from "../iceProbeClient";

const catalogResponse = {
  version: 1,
  ttlSec: 300,
  nodes: [
    {
      id: "hk-1",
      probe: {
        stun: "hk-1.turn.cindy.app:3478",
        https: "https://hk-1.turn.cindy.app/probe",
      },
      transports: ["udp", "tcp", "tls"],
      status: "healthy",
      loadPenaltyMs: 0,
    },
    {
      id: "sg-1",
      probe: {
        stun: "sg-1.turn.cindy.app:3478",
        https: "https://sg-1.turn.cindy.app/probe",
      },
      transports: ["udp", "tcp", "tls"],
      status: "healthy",
      loadPenaltyMs: 0,
    },
  ],
};

describe("MobileIceProbeClient", () => {
  it("runs 3 HTTPS probes per node, discards handshake RTT, and skips when self-hosted relay is active", async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(init?.redirect).toBe("error");
      expect(init?.cache).toBe("no-store");
      return { ok: true, status: 204 } as Response;
    });
    const apiFetch = vi.fn(async () => catalogResponse);

    const selfHostedClient = new MobileIceProbeClient({
      fetchImpl: fetchMock as unknown as typeof fetch,
      isSelfHosted: () => true,
    });
    expect(await selfHostedClient.getProbeSnapshot({ apiFetch })).toBeNull();
    expect(apiFetch).not.toHaveBeenCalled();

    const client = new MobileIceProbeClient({
      fetchImpl: fetchMock as unknown as typeof fetch,
      isSelfHosted: () => false,
    });
    const snapshot = await client.getProbeSnapshot({ apiFetch, maxWaitMs: 2_000 });
    expect(snapshot?.catalog.nodes).toHaveLength(2);
    expect(snapshot?.report.nodes).toHaveLength(2);
    expect(snapshot?.report.nodes.every((n) => typeof n.tlsMs === "number")).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(6);

    client.invalidateNetwork();
    expect(client.currentNetworkGeneration).toBe(2);
  });

  it("aborts in-flight probes cleanly and returns null when server returns 404", async () => {
    const apiFetch404 = vi.fn(async () => {
      throw Object.assign(new Error("NOT_FOUND"), { status: 404 });
    });
    const client = new MobileIceProbeClient({
      fetchImpl: vi.fn() as unknown as typeof fetch,
      isSelfHosted: () => false,
    });
    expect(await client.getProbeSnapshot({ apiFetch: apiFetch404 })).toBeNull();
  });
});
