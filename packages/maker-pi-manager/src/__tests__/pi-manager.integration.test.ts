import { execFileSync } from "node:child_process";
import * as net from "node:net";
import * as path from "node:path";
import * as os from "node:os";
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ManagerServer } from "../server.js";
import { PiSessionRegistry } from "../session-registry.js";
import {
  PI_MANAGER_BUNDLE_VERSION,
  PROTOCOL_VERSION,
  METHODS,
  NOTIFICATIONS,
  type PiEnsureParams,
  type PiKillParams,
} from "../protocol.js";
import { encodeMessage } from "../codec.js";

function readNextFrame(
  socket: net.Socket,
  timeoutMs = 5000,
  expectId?: number,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let buf = "";
    let timer: NodeJS.Timeout | null = null;
    let cleaned = false;
    const cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
      if (timer) clearTimeout(timer);
      socket.off("data", onData);
      socket.off("close", onClose);
      socket.off("error", onError);
    };

    function onData(chunk: Buffer): void {
      buf += chunk.toString("utf8");
      let nl = buf.indexOf("\n");
      while (nl >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, "");
        buf = buf.slice(nl + 1);
        let frame: Record<string, unknown>;
        try {
          frame = JSON.parse(line) as Record<string, unknown>;
        } catch (err) {
          cleanup();
          reject(err);
          return;
        }
        if (expectId !== undefined) {
          if (frame.type !== "response" || frame.id !== expectId) {
            nl = buf.indexOf("\n");
            continue;
          }
        }
        cleanup();
        resolve(frame);
        return;
      }
    }

    function onClose(): void {
      cleanup();
      reject(new Error("readNextFrame: socket closed before frame"));
    }

    function onError(err: Error): void {
      cleanup();
      reject(err);
    }

    timer = setTimeout(() => {
      cleanup();
      reject(new Error(`readNextFrame timeout after ${timeoutMs}ms`));
    }, timeoutMs);
    socket.on("data", onData);
    socket.on("close", onClose);
    socket.on("error", onError);
  });
}

function writeRequest(
  socket: net.Socket,
  id: number,
  method: string,
  params: unknown = {},
): void {
  socket.write(encodeMessage({ type: "request", id, method, params }));
}

async function connectSocket(socketPath: string): Promise<net.Socket> {
  const sock = net.connect(socketPath);
  await new Promise<void>((resolve, reject) => {
    sock.once("connect", () => resolve());
    sock.once("error", reject);
  });
  return sock;
}

async function doHello(
  socket: net.Socket,
  clientId?: string,
): Promise<Record<string, unknown>> {
  const params: Record<string, unknown> = { protocolVersion: PROTOCOL_VERSION };
  if (clientId) params.clientId = clientId;
  writeRequest(socket, 1, METHODS.PROTOCOL_HELLO, params);
  const resp = await readNextFrame(socket);
  if (resp.error) {
    const err = resp.error as Record<string, unknown>;
    throw new Error(`hello failed: ${err.code}: ${err.message}`);
  }
  return resp.result as Record<string, unknown>;
}

function readUntil(
  socket: net.Socket,
  delimiter: string,
  timeoutMs = 5000,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => {
      cleanup();
      reject(
        new Error(
          `readUntil timeout after ${timeoutMs}ms (got "${buf.slice(0, 100)}")`,
        ),
      );
    }, timeoutMs);

    function onData(chunk: Buffer): void {
      buf += chunk.toString("utf8");
      const idx = buf.indexOf(delimiter);
      if (idx >= 0) {
        cleanup();
        resolve(buf.slice(0, idx + delimiter.length));
      }
    }

    function onClose(): void {
      cleanup();
      reject(new Error("socket closed before delimiter received"));
    }
    function onError(err: Error): void {
      cleanup();
      reject(err);
    }
    function cleanup(): void {
      clearTimeout(timer);
      socket.removeListener("data", onData);
      socket.removeListener("close", onClose);
      socket.removeListener("error", onError);
    }

    socket.on("data", onData);
    socket.once("close", onClose);
    socket.once("error", onError);
  });
}

function silentLogger() {
  return {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
}

function forceKillPid(pid: number): void {
  if (!pid || pid <= 0) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
  }
}

function waitForPidDeath(pid: number, timeoutMs = 3000): Promise<boolean> {
  return new Promise((resolve) => {
    const start = Date.now();
    const check = (): void => {
      try {
        process.kill(pid, 0);
        if (Date.now() - start > timeoutMs) {
          resolve(false);
        } else {
          setTimeout(check, 50);
        }
      } catch {
        resolve(true);
      }
    };
    check();
  });
}

it("runs the version probe from URL-sensitive paths and symlinks but stays silent on import", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-manager-cli-"));
  try {
    const dir = path.join(root, "team #1 %20");
    const entry = path.join(dir, "pi-manager.mjs");
    await build({
      entryPoints: [fileURLToPath(new URL("../bin/pi-manager.ts", import.meta.url))],
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node20",
      outfile: entry,
    });
    const link = path.join(root, "alias");
    fs.symlinkSync(dir, link, "junction");
    const run = (file: string) => execFileSync(process.execPath, [file, "--version"], {
      encoding: "utf8", timeout: 5000,
    });
    for (const file of [entry, path.join(link, "pi-manager.mjs")]) {
      expect(JSON.parse(run(file))).toEqual({
        managerVersion: PI_MANAGER_BUNDLE_VERSION,
        protocolVersion: PROTOCOL_VERSION,
      });
    }
    const importer = path.join(dir, "importer.mjs");
    fs.writeFileSync(importer, 'import "./pi-manager.mjs";');
    expect(run(importer)).toBe("");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe.skipIf(process.platform === "win32")(
  "pi-manager integration (real sockets + real processes)",
  () => {
    let tmpDir: string;
    let server: ManagerServer;
    let registry: PiSessionRegistry;
    let serverSocketPath: string;
    let sockDir: string;
    let envDir: string;

    beforeEach(async () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-mgr-int-"));
      sockDir = path.join(tmpDir, "socks");
      envDir = path.join(tmpDir, "env");
      serverSocketPath = path.join(tmpDir, "pi-manager.sock");

      server = new ManagerServer({
        socketPath: serverSocketPath,
        managerVersion: "test-0.0.0",
        logger: silentLogger(),
      });

      registry = new PiSessionRegistry({
        sockDir,
        envDir,
        idleTimeoutMs: 0,
        onSessionClosed: (sessionId, reason, detail) => {
          server.notifyAll({
            type: "notification" as const,
            method: NOTIFICATIONS.SESSION_CLOSED,
            params: {
              sessionId,
              reason,
              ...(detail !== undefined ? { detail } : {}),
            },
          });
        },
      });

      server.setHandler(METHODS.PI_ENSURE, async (params) => {
        const p = params as PiEnsureParams;
        return registry.ensure(
          p.sessionId,
          p.cmd,
          p.env,
          p.envHash,
          p.restart,
        );
      });

      server.setHandler(METHODS.PI_KILL, async (params) => {
        const p = params as PiKillParams;
        await registry.kill(p.sessionId);
        return {};
      });

      server.setHandler(METHODS.PI_LIST, async () => {
        return { sessions: registry.list() };
      });

      server.setHandler(METHODS.PI_SHUTDOWN, async () => {
        registry.beginShutdown();
        setTimeout(() => {
          void (async () => {
            await registry.shutdownAll("killed");
            registry.close();
            await server.stop();
          })();
        }, 50);
        return {};
      });

      await server.start();
    }, 10_000);

    afterEach(async () => {
      try {
        await registry.shutdownAll("killed");
      } catch {
      }
      registry.close();
      try {
        await server.stop();
      } catch {
      }
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
      }
    }, 10_000);

    it(
      "S1: full lifecycle — hello → pi/ensure(spawn sleep) → pi/list → pi/kill",
      async () => {
        const client = await connectSocket(serverSocketPath);

        const helloResult = await doHello(client, "integration-test");
        expect(helloResult.protocolVersion).toBe(PROTOCOL_VERSION);
        expect(helloResult.managerVersion).toBe("test-0.0.0");

        writeRequest(client, 2, METHODS.PI_ENSURE, {
          sessionId: "lifecycle-test",
          cmd: "sleep 30",
          env: { FOO: "bar" },
          envHash: "hash-lifecycle",
          restart: false,
        } satisfies PiEnsureParams);
        const ensureResp = await readNextFrame(client);
        expect(ensureResp.error).toBeUndefined();
        const ensureResult = ensureResp.result as Record<string, unknown>;
        expect(ensureResult.sessionId).toBe("lifecycle-test");
        expect(ensureResult.isReattach).toBe(false);
        expect(ensureResult.sockPath).toContain(".pi.sock");

        const sockPath = ensureResult.sockPath as string;
        expect(fs.existsSync(sockPath)).toBe(true);

        writeRequest(client, 3, METHODS.PI_LIST, {});
        const listResp = await readNextFrame(client);
        expect(listResp.error).toBeUndefined();
        const listResult = listResp.result as {
          sessions: Array<Record<string, unknown>>;
        };
        expect(listResult.sessions).toHaveLength(1);
        const entry = listResult.sessions[0];
        expect(entry.sessionId).toBe("lifecycle-test");
        expect(entry.pid).toBeGreaterThan(0);
        expect(entry.sockPath).toBe(sockPath);
        expect(entry.envHash).toBe("hash-lifecycle");
        expect(entry.isAttached).toBe(false);

        writeRequest(client, 4, METHODS.PI_KILL, {
          sessionId: "lifecycle-test",
        } satisfies PiKillParams);
        const killResp = await readNextFrame(client);
        expect(killResp.error).toBeUndefined();

        await new Promise((r) => setTimeout(r, 200));

        writeRequest(client, 5, METHODS.PI_LIST, {});
        const listResp2 = await readNextFrame(client);
        const listResult2 = listResp2.result as {
          sessions: Array<Record<string, unknown>>;
        };
        expect(listResult2.sessions).toHaveLength(0);

        client.destroy();
      },
      10_000,
    );

    it(
      "S2: bridge — session socket writes echoed back via cat stdin→stdout",
      async () => {
        const client = await connectSocket(serverSocketPath);
        await doHello(client);

        writeRequest(client, 2, METHODS.PI_ENSURE, {
          sessionId: "bridge-test",
          cmd: "cat",
          env: {},
          envHash: "hash-bridge",
          restart: false,
        } satisfies PiEnsureParams);
        const ensureResp = await readNextFrame(client);
        expect(ensureResp.error).toBeUndefined();
        const sockPath = (ensureResp.result as Record<string, string>).sockPath;

        const bridgeConn = await connectSocket(sockPath);
        writeRequest(client, 3, METHODS.PI_LIST, {});
        const listResp = await readNextFrame(client);
        const entry0 = (
          listResp.result as { sessions: Array<Record<string, unknown>> }
        ).sessions[0];
        expect(entry0.isAttached).toBe(true);

        bridgeConn.write("hello from bridge\n");
        const echo1 = await readUntil(bridgeConn, "\n");
        expect(echo1).toBe("hello from bridge\n");

        bridgeConn.write("round two\n");
        const echo2 = await readUntil(bridgeConn, "\n");
        expect(echo2).toBe("round two\n");

        bridgeConn.destroy();
        await new Promise((r) => setTimeout(r, 100));

        writeRequest(client, 4, METHODS.PI_LIST, {});
        const listResp2 = await readNextFrame(client);
        const entry1 = (
          listResp2.result as { sessions: Array<Record<string, unknown>> }
        ).sessions[0];
        expect(entry1.isAttached).toBe(false);

        writeRequest(client, 5, METHODS.PI_KILL, {
          sessionId: "bridge-test",
        } satisfies PiKillParams);
        await readNextFrame(client);

        client.destroy();
      },
      10_000,
    );

    it(
      "S2b: reattaching inside a UTF-8 character keeps the original line intact",
      async () => {
        const id = "split-notify";
        await registry.ensure(id, "cat", {}, "split-notify-env", false);
        const { child, sockPath } = registry.get(id)!;
        const line = Buffer.from('{"type":"message_update","delta":"汉字"}\n');
        const cut = line.indexOf("汉") + 1;
        const prefix = Buffer.concat([Buffer.from('{"type":"agent_end"}\n'), line.subarray(0, cut)]);
        const stdout = child.stdout!;
        await new Promise<void>((resolve) => {
          let pending = prefix.length;
          const onData = (chunk: Buffer) => {
            pending -= chunk.length;
            if (pending <= 0) {
              stdout.off("data", onData);
              resolve();
            }
          };
          stdout.on("data", onData);
          child.stdin!.write(prefix);
        });
        expect(registry.get(id)?.attachedSocket).toBeNull();

        const socket = await connectSocket(sockPath);
        try {
          const received: Buffer[] = [];
          socket.write(line.subarray(cut));
          for await (const chunk of socket) {
            received.push(chunk);
            if (chunk.includes(0x0a)) break;
          }
          expect(Buffer.concat(received)).toEqual(line);
        } finally {
          socket.destroy();
        }
      },
      10_000,
    );

    it(
      "S3: shutdownAll — kills all sessions and cleans up sock/env files",
      async () => {
        const client = await connectSocket(serverSocketPath);
        await doHello(client);

        writeRequest(client, 2, METHODS.PI_ENSURE, {
          sessionId: "sd-1",
          cmd: "sleep 60",
          env: { K: "v1" },
          envHash: "h1",
          restart: false,
        } satisfies PiEnsureParams);
        const r1 = await readNextFrame(client);
        const sock1 = (r1.result as Record<string, string>).sockPath;

        writeRequest(client, 3, METHODS.PI_ENSURE, {
          sessionId: "sd-2",
          cmd: "sleep 60",
          env: { K: "v2" },
          envHash: "h2",
          restart: false,
        } satisfies PiEnsureParams);
        const r2 = await readNextFrame(client);
        const sock2 = (r2.result as Record<string, string>).sockPath;

        writeRequest(client, 4, METHODS.PI_LIST, {});
        const listResp = await readNextFrame(client);
        expect(
          (listResp.result as { sessions: unknown[] }).sessions,
        ).toHaveLength(2);

        expect(fs.existsSync(sock1)).toBe(true);
        expect(fs.existsSync(sock2)).toBe(true);

        await registry.shutdownAll("killed");

        await new Promise((r) => setTimeout(r, 500));

        expect(registry.list()).toHaveLength(0);

        expect(fs.existsSync(sock1)).toBe(false);
        expect(fs.existsSync(sock2)).toBe(false);

        const env1 = path.join(envDir, "env-sd-1");
        const env2 = path.join(envDir, "env-sd-2");
        expect(fs.existsSync(env1)).toBe(false);
        expect(fs.existsSync(env2)).toBe(false);

        client.destroy();
      },
      10_000,
    );

    it(
      "S4: env-file — KEY=value format and 0600 permissions",
      async () => {
        const client = await connectSocket(serverSocketPath);
        await doHello(client);

        writeRequest(client, 2, METHODS.PI_ENSURE, {
          sessionId: "env-test",
          cmd: "sleep 10",
          env: { FOO: "bar-value", SECRET_TOKEN: "abc123" },
          envHash: "hash-env",
          restart: false,
        } satisfies PiEnsureParams);
        const resp = await readNextFrame(client);
        expect(resp.error).toBeUndefined();

        const envFile = path.join(envDir, "env-env-test");
        const content = fs.readFileSync(envFile, "utf8");
        const lines = content.trim().split("\n");
        expect(lines).toContain("FOO=bar-value");
        expect(lines).toContain("SECRET_TOKEN=abc123");

        const stat = fs.statSync(envFile);
        const mode = stat.mode & 0o777;
        expect(mode).toBe(0o600);

        const sockDirStat = fs.statSync(sockDir);
        expect(sockDirStat.mode & 0o777).toBe(0o700);

        const envDirStat = fs.statSync(envDir);
        expect(envDirStat.mode & 0o777).toBe(0o700);

        writeRequest(client, 3, METHODS.PI_KILL, {
          sessionId: "env-test",
        } satisfies PiKillParams);
        await readNextFrame(client);

        client.destroy();
      },
      10_000,
    );

    it(
      "S5: reattach — same envHash returns isReattach=true without killing",
      async () => {
        const client = await connectSocket(serverSocketPath);
        await doHello(client);

        writeRequest(client, 2, METHODS.PI_ENSURE, {
          sessionId: "reattach-test",
          cmd: "sleep 30",
          env: { X: "1" },
          envHash: "hash-abc",
          restart: false,
        } satisfies PiEnsureParams);
        const r1 = await readNextFrame(client);
        expect(r1.error).toBeUndefined();
        const result1 = r1.result as Record<string, unknown>;
        expect(result1.isReattach).toBe(false);
        const sockPath1 = result1.sockPath as string;

        writeRequest(client, 3, METHODS.PI_ENSURE, {
          sessionId: "reattach-test",
          cmd: "sleep 30",
          env: { X: "1" },
          envHash: "hash-abc",
          restart: false,
        } satisfies PiEnsureParams);
        const r2 = await readNextFrame(client);
        expect(r2.error).toBeUndefined();
        const result2 = r2.result as Record<string, unknown>;
        expect(result2.isReattach).toBe(true);
        expect(result2.sockPath).toBe(sockPath1);

        writeRequest(client, 4, METHODS.PI_LIST, {});
        const listResp = await readNextFrame(client);
        expect(
          (listResp.result as { sessions: unknown[] }).sessions,
        ).toHaveLength(1);

        writeRequest(client, 5, METHODS.PI_KILL, {
          sessionId: "reattach-test",
        } satisfies PiKillParams);
        await readNextFrame(client);

        client.destroy();
      },
      10_000,
    );

    it(
      "S6: restart — different envHash + restart=true kills old and spawns new",
      async () => {
        const client = await connectSocket(serverSocketPath);
        await doHello(client);

        writeRequest(client, 2, METHODS.PI_ENSURE, {
          sessionId: "restart-test",
          cmd: "sleep 60",
          env: { VER: "1" },
          envHash: "hash-v1",
          restart: false,
        } satisfies PiEnsureParams);
        const r1 = await readNextFrame(client);
        const sockPath1 = (r1.result as Record<string, string>).sockPath;
        expect((r1.result as Record<string, unknown>).isReattach).toBe(false);

        writeRequest(client, 3, METHODS.PI_LIST, {});
        const list1 = await readNextFrame(client);
        const pid1 = (
          list1.result as { sessions: Array<Record<string, unknown>> }
        ).sessions[0].pid as number;

        writeRequest(client, 4, METHODS.PI_ENSURE, {
          sessionId: "restart-test",
          cmd: "sleep 60",
          env: { VER: "2" },
          envHash: "hash-v2",
          restart: true,
        } satisfies PiEnsureParams);
        const r2 = await readNextFrame(client, 5000, 4);
        expect(r2.error).toBeUndefined();
        const result2 = r2.result as Record<string, unknown>;
        expect(result2.isReattach).toBe(false);

        const sockPath2 = result2.sockPath as string;
        expect(fs.existsSync(sockPath2)).toBe(true);

        writeRequest(client, 5, METHODS.PI_LIST, {});
        const list2 = await readNextFrame(client);
        const sessions = (
          list2.result as { sessions: Array<Record<string, unknown>> }
        ).sessions;
        expect(sessions).toHaveLength(1);
        expect(sessions[0].envHash).toBe("hash-v2");
        expect(sessions[0].pid).not.toBe(pid1);

        writeRequest(client, 6, METHODS.PI_KILL, {
          sessionId: "restart-test",
        } satisfies PiKillParams);
        await readNextFrame(client);

        client.destroy();
      },
      15_000,
    );

    it(
      "S7: crash recovery — stale state cleaned on re-creation, new session works (SPOF)",
      async () => {
        const crashTmp = fs.mkdtempSync(
          path.join(os.tmpdir(), "pi-crash-"),
        );
        const crashSockDir = path.join(crashTmp, "socks");
        const crashEnvDir = path.join(crashTmp, "env");

        const registry1 = new PiSessionRegistry({
          sockDir: crashSockDir,
          envDir: crashEnvDir,
          idleTimeoutMs: 0,
        });

        const r1 = await registry1.ensure(
          "crash-s1",
          "sleep 120",
          { K: "v1" },
          "hash-crash",
          false,
        );
        expect(r1.isReattach).toBe(false);
        const sockPath1 = r1.sockPath;
        expect(fs.existsSync(sockPath1)).toBe(true);

        const envFile1 = path.join(crashEnvDir, "env-crash-s1");
        expect(fs.existsSync(envFile1)).toBe(true);

        const entry1 = registry1.get("crash-s1")!;
        const pid1 = entry1.child.pid!;
        expect(pid1).toBeGreaterThan(0);

        forceKillPid(pid1);
        const died = await waitForPidDeath(pid1, 3000);
        expect(died).toBe(true);

        registry1.close();

        const hasStaleSock = fs.existsSync(sockPath1);
        const hasStaleEnv = fs.existsSync(envFile1);

        const registry2 = new PiSessionRegistry({
          sockDir: crashSockDir,
          envDir: crashEnvDir,
          idleTimeoutMs: 0,
        });

        const r2 = await registry2.ensure(
          "crash-s2",
          "sleep 10",
          { K: "v2" },
          "hash-crash2",
          false,
        );
        expect(r2.isReattach).toBe(false);
        expect(fs.existsSync(r2.sockPath)).toBe(true);
        expect(r2.sessionId).toBe("crash-s2");

        const r3 = await registry2.ensure(
          "crash-s3",
          "cat",
          { K: "v3" },
          "hash-cat-crash",
          false,
        );
        expect(r3.isReattach).toBe(false);
        const bridgeSock = await connectSocket(r3.sockPath);
        bridgeSock.write("post-crash echo\n");
        const echoed = await readUntil(bridgeSock, "\n");
        expect(echoed).toBe("post-crash echo\n");
        bridgeSock.destroy();

        if (hasStaleSock) {
          expect(fs.existsSync(sockPath1)).toBe(false);
        }
        if (hasStaleEnv) {
          expect(fs.existsSync(envFile1)).toBe(false);
        }

        await registry2.shutdownAll("killed");
        registry2.close();
        fs.rmSync(crashTmp, { recursive: true, force: true });
      },
      15_000,
    );

    it(
      "S8: multi-session isolation — killing one session leaves others intact",
      async () => {
        const client = await connectSocket(serverSocketPath);
        await doHello(client);

        writeRequest(client, 2, METHODS.PI_ENSURE, {
          sessionId: "multi-a",
          cmd: "cat",
          env: { ID: "A" },
          envHash: "hash-multi-a",
          restart: false,
        } satisfies PiEnsureParams);
        const rA = await readNextFrame(client);
        expect(rA.error).toBeUndefined();
        const sockA = (rA.result as Record<string, string>).sockPath;

        writeRequest(client, 3, METHODS.PI_ENSURE, {
          sessionId: "multi-b",
          cmd: "cat",
          env: { ID: "B" },
          envHash: "hash-multi-b",
          restart: false,
        } satisfies PiEnsureParams);
        const rB = await readNextFrame(client);
        expect(rB.error).toBeUndefined();
        const sockB = (rB.result as Record<string, string>).sockPath;

        writeRequest(client, 4, METHODS.PI_LIST, {});
        const list1 = await readNextFrame(client);
        const sessions1 = (
          list1.result as { sessions: Array<Record<string, unknown>> }
        ).sessions;
        expect(sessions1).toHaveLength(2);

        const bridgeB = await connectSocket(sockB);
        bridgeB.write("msg-to-B\n");
        const echoB1 = await readUntil(bridgeB, "\n");
        expect(echoB1).toBe("msg-to-B\n");

        writeRequest(client, 5, METHODS.PI_KILL, {
          sessionId: "multi-a",
        } satisfies PiKillParams);
        const killResp = await readNextFrame(client);
        expect(killResp.error).toBeUndefined();

        await new Promise((r) => setTimeout(r, 200));

        writeRequest(client, 6, METHODS.PI_LIST, {});
        const list2 = await readNextFrame(client);
        const sessions2 = (
          list2.result as { sessions: Array<Record<string, unknown>> }
        ).sessions;
        expect(sessions2).toHaveLength(1);
        expect(sessions2[0].sessionId).toBe("multi-b");

        bridgeB.write("msg-to-B-after-kill\n");
        const echoB2 = await readUntil(bridgeB, "\n");
        expect(echoB2).toBe("msg-to-B-after-kill\n");

        bridgeB.destroy();
        writeRequest(client, 7, METHODS.PI_KILL, {
          sessionId: "multi-b",
        } satisfies PiKillParams);
        await readNextFrame(client);

        client.destroy();
      },
      15_000,
    );

    it(
      "S9: bridge disconnect and reconnect — session survives, reattach works",
      async () => {
        const client = await connectSocket(serverSocketPath);
        await doHello(client);

        writeRequest(client, 2, METHODS.PI_ENSURE, {
          sessionId: "reconnect-test",
          cmd: "cat",
          env: { X: "reconnect" },
          envHash: "hash-reconnect",
          restart: false,
        } satisfies PiEnsureParams);
        const ensureResp = await readNextFrame(client);
        expect(ensureResp.error).toBeUndefined();
        const sockPath = (
          ensureResp.result as Record<string, string>
        ).sockPath;

        const bridge1 = await connectSocket(sockPath);
        bridge1.write("before-disconnect\n");
        const echo1 = await readUntil(bridge1, "\n");
        expect(echo1).toBe("before-disconnect\n");

        writeRequest(client, 3, METHODS.PI_LIST, {});
        const list1 = await readNextFrame(client);
        const sessions1 = (
          list1.result as { sessions: Array<Record<string, unknown>> }
        ).sessions;
        expect(sessions1[0].isAttached).toBe(true);

        bridge1.destroy();
        await new Promise((r) => setTimeout(r, 200));

        writeRequest(client, 4, METHODS.PI_LIST, {});
        const list2 = await readNextFrame(client);
        const sessions2 = (
          list2.result as { sessions: Array<Record<string, unknown>> }
        ).sessions;
        expect(sessions2).toHaveLength(1);
        expect(sessions2[0].sessionId).toBe("reconnect-test");
        expect(sessions2[0].isAttached).toBe(false);

        const bridge2 = await connectSocket(sockPath);
        bridge2.write("after-reconnect\n");
        const echo2 = await readUntil(bridge2, "\n");
        expect(echo2).toBe("after-reconnect\n");

        writeRequest(client, 5, METHODS.PI_LIST, {});
        const list3 = await readNextFrame(client);
        const sessions3 = (
          list3.result as { sessions: Array<Record<string, unknown>> }
        ).sessions;
        expect(sessions3[0].isAttached).toBe(true);

        bridge2.destroy();
        writeRequest(client, 6, METHODS.PI_KILL, {
          sessionId: "reconnect-test",
        } satisfies PiKillParams);
        await readNextFrame(client);

        client.destroy();
      },
      15_000,
    );

    it(
      "S10: idle timeout — shortened idleTimeoutMs triggers recycle (real process)",
      async () => {
        const idleTmp = fs.mkdtempSync(
          path.join(os.tmpdir(), "pi-idle-"),
        );
        const idleSockDir = path.join(idleTmp, "socks");
        const idleEnvDir = path.join(idleTmp, "env");
        const closedSessions: string[] = [];

        const idleRegistry = new PiSessionRegistry({
          sockDir: idleSockDir,
          envDir: idleEnvDir,
          idleTimeoutMs: 500,
          onSessionClosed: (sessionId) => {
            closedSessions.push(sessionId);
          },
        });

        const r1 = await idleRegistry.ensure(
          "idle-s1",
          "sleep 0.1",
          { K: "v" },
          "hash-idle-1",
          false,
        );
        expect(r1.isReattach).toBe(false);
        expect(idleRegistry.list()).toHaveLength(1);

        const entry = idleRegistry.get("idle-s1")!;
        entry.lastActivity = 0;

        (idleRegistry as any).recycleIdle();

        await vi.waitFor(() => {
          expect(closedSessions).toContain("idle-s1");
          expect(idleRegistry.list()).toHaveLength(0);
        }, { timeout: 5_000, interval: 20 });

        idleRegistry.close();
        fs.rmSync(idleTmp, { recursive: true, force: true });
      },
      15_000,
    );

    it(
      "S11: concurrent kill + ensure — no deadlock, no double-spawn",
      async () => {
        const client = await connectSocket(serverSocketPath);
        await doHello(client);

        writeRequest(client, 2, METHODS.PI_ENSURE, {
          sessionId: "concurrent-ke",
          cmd: "sleep 60",
          env: { VER: "1" },
          envHash: "hash-v1",
          restart: false,
        } satisfies PiEnsureParams);
        const r1 = await readNextFrame(client);
        expect(r1.error).toBeUndefined();
        expect(
          (r1.result as Record<string, unknown>).isReattach,
        ).toBe(false);

        const killSocket = await connectSocket(serverSocketPath);
        await doHello(killSocket, "kill-client");

        const ensureSocket = await connectSocket(serverSocketPath);
        await doHello(ensureSocket, "ensure-client");

        writeRequest(killSocket, 1, METHODS.PI_KILL, {
          sessionId: "concurrent-ke",
        } satisfies PiKillParams);

        writeRequest(ensureSocket, 1, METHODS.PI_ENSURE, {
          sessionId: "concurrent-ke",
          cmd: "sleep 30",
          env: { VER: "2" },
          envHash: "hash-v2",
          restart: true,
        } satisfies PiEnsureParams);

        const [killResp, ensureResp] = await Promise.all([
          readNextFrame(killSocket, 5000, 1),
          readNextFrame(ensureSocket, 5000, 1),
        ]);

        if (killResp.error) {
          const err = killResp.error as Record<string, unknown>;
          expect(
            ["SESSION_NOT_FOUND", undefined].includes(err.code as string | undefined),
          ).toBe(true);
        }

        expect(ensureResp.error).toBeUndefined();
        const ensureResult = ensureResp.result as Record<string, unknown>;
        expect(ensureResult.sessionId).toBe("concurrent-ke");
        expect(typeof ensureResult.isReattach).toBe("boolean");
        expect(typeof ensureResult.sockPath).toBe("string");

        writeRequest(client, 3, METHODS.PI_LIST, {});
        const listResp = await readNextFrame(client);
        const sessions = (
          listResp.result as { sessions: Array<Record<string, unknown>> }
        ).sessions;
        expect(sessions).toHaveLength(1);
        expect(sessions[0].sessionId).toBe("concurrent-ke");

        writeRequest(client, 4, METHODS.PI_KILL, {
          sessionId: "concurrent-ke",
        } satisfies PiKillParams);
        await readNextFrame(client);

        killSocket.destroy();
        ensureSocket.destroy();
        client.destroy();
      },
      15_000,
    );
  },
);
