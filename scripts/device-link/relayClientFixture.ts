import WebSocket from "ws";
import {
  DeviceLinkClient,
  type DeviceLinkClientOptions,
  type DeviceLinkFrameAuth,
  type DeviceLinkTiming,
  type DeviceLinkTransferCodec,
} from "../../packages/device-link/src/index";

export function createClient(
  url: string,
  id: string,
  host = false,
  options: {
    token?: string;
    authorizationScheme?: "Bearer" | "CindyRelay";
    timing?: Partial<DeviceLinkTiming>;
    desktop?: boolean;
    platform?: string;
    frameAuth?: () => DeviceLinkFrameAuth | null;
    transferCodec?: DeviceLinkTransferCodec;
  } = {},
  buildClient = (config: DeviceLinkClientOptions) => new DeviceLinkClient(config),
) {
  const sockets: WebSocket[] = [];
  const socketCreatedAt: number[] = [];
  const statuses: string[] = [];
  const client = buildClient({
    getWsUrl: () => url,
    getToken: async () => options.token ?? `fixture-${id}`,
    authorizationScheme: options.authorizationScheme,
    frameAuth: options.frameAuth,
    transferCodec: options.transferCodec,
    getHello: () => ({
      deviceName: `Integration ${id}`,
      platform: options.platform ?? (host || options.desktop ? "darwin" : "ios"),
      appVersion: "0.0.0-test",
      remoteControlEnabled: host,
      busy: false,
    }),
    createWebSocket: (address, headers) => {
      const ws = new WebSocket(address, { headers });
      sockets.push(ws);
      socketCreatedAt.push(performance.now());
      return ws;
    },
    peerFailurePolicy: host || options.desktop ? "legacy" : "isolate-peer",
    timing: {
      reconnectBaseMs: 30,
      reconnectMaxMs: 100,
      requestTimeoutMs: 2_000,
      pingIntervalMs: 1_000,
      pongMissLimit: 3,
      transportRetryIntervalMs: 100,
      transportMaxRetryAttempts: 5,
      congestionBackoffBaseMs: 300,
      congestionBackoffMaxMs: 600,
      ...options.timing,
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  });
  client.onStatusChange((status) => statuses.push(status));
  return {
    client,
    sockets,
    socketCreatedAt,
    statuses,
    close() {
      client.stop();
      for (const ws of sockets) ws.terminate();
    },
  };
}
