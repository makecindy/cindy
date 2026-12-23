import { z } from "zod";
import type { Scheduler } from "@cindy/maker-scheduler";

import type { SchedulerToolResult } from "../cindy_schedulerToolRegistry.js";
import type { SchedulerMcpDeps } from "../types.js";
import { buildJsonResult, withScheduler } from "./_shared.js";
import { classifySchedulerError } from "./errors.js";

export interface SchedulerDevice {
  deviceId: string;
  deviceName: string;
  local: boolean;
  available: boolean;
  unavailableReason?: string;
}

export interface SchedulerDeviceDirectorySnapshot {
  devices: SchedulerDevice[];
  partial?: boolean;
  stale?: boolean;
}

export type SchedulerRemoteReadOp = "list" | "get" | "list-runs";

export type SchedulerRemoteWriteOp =
  | "create"
  | "update"
  | "pause"
  | "resume"
  | "delete"
  | "run-now"
  | "webhook-restore";

export type SchedulerRemoteOp = SchedulerRemoteReadOp | SchedulerRemoteWriteOp;

const READ_OPS: ReadonlySet<SchedulerRemoteOp> = new Set<SchedulerRemoteReadOp>([
  "list",
  "get",
  "list-runs",
]);

export function isSchedulerRemoteReadOp(
  op: SchedulerRemoteOp,
): op is SchedulerRemoteReadOp {
  return READ_OPS.has(op);
}

export function isSchedulerRemoteOpAllowed(
  remote: Pick<SchedulerRemoteDeps, "readOnly" | "allowedWriteOps"> | undefined,
  op: SchedulerRemoteOp,
): boolean {
  if (!remote) return false;
  if (!remote.readOnly || isSchedulerRemoteReadOp(op)) return true;
  return Boolean(remote.allowedWriteOps?.includes(op));
}

export type SchedulerRemoteResult =
  { ok: true; data: unknown } | { ok: false; code: string; message: string };

export interface SchedulerRemoteDeps {
  readOnly?: boolean;
  allowedWriteOps?: readonly SchedulerRemoteWriteOp[];
  isAvailable?(): boolean;
  listDevices(): Promise<SchedulerDevice[]>;
  listDeviceDirectory?(): Promise<SchedulerDeviceDirectorySnapshot>;
  invoke(
    deviceId: string,
    op: SchedulerRemoteOp,
    args: unknown[],
  ): Promise<SchedulerRemoteResult>;
}

const DEVICE_ID = z.string().min(1).max(256);

export const readDeviceShape = {
  device: DEVICE_ID.optional().describe(
    'local（默认，仅本机）、all（本机 + 其它在线且已开启远程控制的电脑）或某台电脑的 deviceId（device="all" 的返回里有）。非 local 时结果按电脑分组。',
  ),
};

export const writeDeviceShape = {
  device: DEVICE_ID.optional().describe(
    "local（默认，本机）或目标定时任务所在电脑的 deviceId。schedule id 只在它所在的电脑上有效。",
  ),
};

const readOnlyWriteDeviceShape = {
  device: DEVICE_ID.optional().describe(
    "仅支持 local（默认，本机）。当前宿主不支持跨电脑创建、修改或控制定时任务，传其它 deviceId 会返回 REMOTE_UNSUPPORTED。",
  ),
};

const runNowOnlyWriteDeviceShape = {
  device: DEVICE_ID.optional().describe(
    'local（默认，本机）或目标定时任务所在电脑的 deviceId（仅支持指定单台已授权在线电脑，不支持 "all"）。返回的是目标电脑受理本次手动触发后的 runId，不代表最终执行结果，需用 schedule_list_runs 查看最终状态；遇 REMOTE_TIMEOUT / REMOTE_RESULT_UNKNOWN 请先查询再决定是否重试，不要自动重发。',
  ),
};

export function writeDeviceShapeFor(
  deps: Pick<SchedulerMcpDeps, "remote">,
  op?: SchedulerRemoteWriteOp,
) {
  if (!deps.remote?.readOnly) return writeDeviceShape;
  if (op === "run-now" && isSchedulerRemoteOpAllowed(deps.remote, "run-now")) {
    return runNowOnlyWriteDeviceShape;
  }
  return readOnlyWriteDeviceShape;
}

export function qualifyRemoteSessionIds(
  data: unknown,
  deviceId: string,
): unknown {
  const qualifyRow = (row: unknown): unknown => {
    if (!row || typeof row !== "object" || Array.isArray(row)) return row;
    const record = { ...(row as Record<string, unknown>) };
    for (const key of ["targetSessionId", "sessionId"] as const) {
      const value = record[key];
      if (typeof value === "string" && value && !value.includes("::")) {
        record[key] = `${deviceId}::${value}`;
      }
    }
    return record;
  };
  return Array.isArray(data) ? data.map(qualifyRow) : qualifyRow(data);
}

export const isLocalDevice = (device: string | undefined): boolean =>
  !device || device === "local";

function failure(code: string, message: string): SchedulerToolResult {
  return buildJsonResult({ ok: false, code, message }, true);
}

export async function runOnDevice(
  deps: SchedulerMcpDeps,
  device: string | undefined,
  local: (scheduler: Scheduler) => Promise<unknown>,
  remote: {
    op: SchedulerRemoteOp;
    args: unknown[];
    map?: (data: unknown) => unknown | Promise<unknown>;
  },
): Promise<SchedulerToolResult> {
  if (isLocalDevice(device)) return withScheduler(deps, local);
  if (device === "all") {
    return failure(
      "INVALID_PARAMS",
      "invalid device: 写操作一次只能作用于一台电脑，请传 local 或具体 deviceId",
    );
  }
  if (!isSchedulerRemoteOpAllowed(deps.remote, remote.op))
    return failure(
      "REMOTE_UNSUPPORTED",
      "当前宿主不支持操作其它电脑上的定时任务",
    );
  const localDeviceId = deps.getLocalDeviceId?.();
  if (localDeviceId && device === localDeviceId) {
    return withScheduler(deps, local);
  }
  if (deps.remote!.readOnly && deps.remote!.listDeviceDirectory) {
    let directory: SchedulerDeviceDirectorySnapshot;
    try {
      directory = await deps.remote!.listDeviceDirectory();
    } catch {
      return failure("DEVICE_DISCOVERY_FAILED", "无法取得电脑列表，请稍后重试");
    }
    const target = directory.devices.find((d) => d.deviceId === device);
    if (!target) {
      return directory.partial
        ? failure(
            "DEVICE_DISCOVERY_FAILED",
            "电脑列表不完整，无法确认目标电脑是否在当前账号下，请稍后重试",
          )
        : failure("DEVICE_NOT_FOUND", "这台电脑不在当前账号的电脑列表中");
    }
    if (!target.available) {
      const code = target.unavailableReason ?? "REMOTE_UNAVAILABLE";
      const message =
        code === "REMOTE_DEVICE_OFFLINE"
          ? "目标电脑不在线"
          : code === "REMOTE_DISABLED"
            ? "目标电脑未开启远程控制"
            : "目标电脑当前不可用";
      return failure(code, message);
    }
  }
  const result = await deps.remote!.invoke(device!, remote.op, remote.args);
  if (!result.ok) return failure(result.code, result.message);
  const qualified = qualifyRemoteSessionIds(result.data, device!);
  return buildJsonResult({
    ok: true,
    deviceId: device,
    data: remote.map ? await remote.map(qualified) : qualified,
  });
}

export async function readOnDevices(
  deps: SchedulerMcpDeps,
  device: string | undefined,
  local: (scheduler: Scheduler) => Promise<unknown>,
  remote: {
    op: SchedulerRemoteOp;
    args: unknown[];
    map?: (data: unknown, deviceIds: readonly string[]) => unknown;
  },
  localExtras: Record<string, unknown> = {},
): Promise<SchedulerToolResult> {
  const map = remote.map ?? ((data: unknown) => data);
  const readLocal = async (groupId = "local"): Promise<SchedulerRemoteResult> => {
    try {
      const deviceIds = ["local", groupId];
      const localDeviceId = deps.getLocalDeviceId?.();
      if (localDeviceId) deviceIds.push(localDeviceId);
      return { ok: true, data: map(await local(deps.getScheduler()), deviceIds) };
    } catch (err) {
      return { ok: false, ...classifySchedulerError(err) };
    }
  };
  if (isLocalDevice(device)) {
    const result = await readLocal();
    return result.ok
      ? buildJsonResult({
          ok: true,
          data: result.data,
          scope: "local",
          ...localExtras,
        })
      : failure(result.code, result.message);
  }
  if (!deps.remote || (deps.remote.readOnly && !isSchedulerRemoteReadOp(remote.op)))
    return failure(
      "REMOTE_UNSUPPORTED",
      "当前宿主不支持查询其它电脑上的定时任务",
    );

  let devices: SchedulerDevice[];
  let discoveryFailed = false;
  let directoryPartial = false;
  let directoryStale = false;
  try {
    if (deps.remote.listDeviceDirectory) {
      const directory = await deps.remote.listDeviceDirectory();
      devices = directory.devices;
      directoryPartial = directory.partial === true;
      directoryStale = directory.stale === true;
    } else {
      devices = await deps.remote.listDevices();
    }
  } catch {
    if (device !== "all")
      return failure("DEVICE_DISCOVERY_FAILED", "无法取得电脑列表，请稍后重试");
    discoveryFailed = true;
    devices = [
      { deviceId: "local", deviceName: "Local", local: true, available: true },
    ];
  }
  const localDeviceId = deps.getLocalDeviceId?.();
  const targets =
    device === "all"
      ? devices
      : devices.filter(
          (d) =>
            d.deviceId === device
            || (d.local && Boolean(localDeviceId) && device === localDeviceId),
        );
  if (!targets.length) {
    return directoryPartial
      ? failure(
          "DEVICE_DISCOVERY_FAILED",
          "电脑列表不完整，无法确认目标电脑是否在当前账号下，请稍后重试",
        )
      : failure("DEVICE_NOT_FOUND", "这台电脑不在当前账号的电脑列表中");
  }

  const groups: Record<string, unknown>[] = [];
  for (let start = 0; start < targets.length; start += 3) {
    groups.push(
      ...(await Promise.all(
        targets.slice(start, start + 3).map(async (target) => {
          if (!target.available) {
            return {
              ...target,
              ok: false,
              code: target.unavailableReason ?? "REMOTE_UNAVAILABLE",
            };
          }
          const result = target.local
            ? await readLocal(target.deviceId)
            : await deps
                .remote!.invoke(target.deviceId, remote.op, remote.args)
                .then(
                  (r) =>
                    r.ok
                      ? {
                          ok: true as const,
                          data: map(
                            qualifyRemoteSessionIds(r.data, target.deviceId),
                            [target.deviceId],
                          ),
                        }
                      : r,
                  () => ({
                    ok: false as const,
                    code: "REMOTE_UNAVAILABLE",
                    message: "",
                  }),
                );
          return result.ok
            ? { ...target, ok: true, data: result.data }
            : {
                ...target,
                ok: false,
                code: result.code,
                ...(result.message ? { message: result.message } : {}),
              };
        }),
      )),
    );
  }
  return buildJsonResult({
    ok: true,
    groups,
    partial:
      discoveryFailed
      || directoryPartial
      || groups.some((group) => group.ok !== true),
    ...(discoveryFailed ? { discoveryError: "DEVICE_DISCOVERY_FAILED" } : {}),
    ...(directoryPartial ? { discoveryPartial: true } : {}),
    ...(directoryStale ? { discoveryStale: true } : {}),
  });
}
