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

export type SchedulerRemoteOp =
  | "list"
  | "get"
  | "list-runs"
  | "create"
  | "update"
  | "pause"
  | "resume"
  | "delete"
  | "run-now"
  | "webhook-restore";

export type SchedulerRemoteResult =
  { ok: true; data: unknown } | { ok: false; code: string; message: string };

export interface SchedulerRemoteDeps {
  listDevices(): Promise<SchedulerDevice[]>;
  invoke(
    deviceId: string,
    op: SchedulerRemoteOp,
    args: unknown[],
  ): Promise<SchedulerRemoteResult>;
}

const DEVICE_ID = z.string().min(1).max(256);

const LOCAL_ONLY =
  "仅本机，当前宿主尚不支持作为发起端操作其它电脑";
const LOCAL_DEVICE_DESCRIPTION =
  "省略或传 local，只作用于本机；当前宿主尚不支持作为发起端跨电脑管理定时任务。";

export const deviceScope = (deps: Pick<SchedulerMcpDeps, "remote">, wired: string, localOnly = LOCAL_ONLY): string =>
  deps.remote ? wired : localOnly;

export const readDeviceShape = (deps: Pick<SchedulerMcpDeps, "remote">) => ({
  device: DEVICE_ID.optional().describe(
    !deps.remote ? LOCAL_DEVICE_DESCRIPTION : 'local（默认，仅本机）、all（本机 + 其它在线且已开启远程控制的电脑）或某台电脑的 deviceId（device="all" 的返回里有）。非 local 时结果按电脑分组。',
  ),
});

export const writeDeviceShape = (deps: Pick<SchedulerMcpDeps, "remote">) => ({
  device: DEVICE_ID.optional().describe(
    !deps.remote ? LOCAL_DEVICE_DESCRIPTION : "local（默认，本机）或目标定时任务所在电脑的 deviceId。schedule id 只在它所在的电脑上有效。",
  ),
});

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

export const remoteUnsupported = (): SchedulerToolResult =>
  failure(
    "REMOTE_UNSUPPORTED",
    "当前宿主尚不支持作为发起端查询或操作其它电脑上的定时任务（目标电脑在线也一样）；重连或升级目标电脑均无效。",
  );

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
  if (!deps.remote) return remoteUnsupported();
  if (device === "all") {
    return failure(
      "INVALID_PARAMS",
      "invalid device: 写操作一次只能作用于一台电脑，请传 local 或具体 deviceId",
    );
  }
  const result = await deps.remote.invoke(device!, remote.op, remote.args);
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
    paginate?: (rows: unknown[]) => { data: unknown[]; page: object };
  },
  localExtras: Record<string, unknown> = {},
): Promise<SchedulerToolResult> {
  const map = remote.map ?? ((data: unknown) => data);
  const present = (data: unknown) =>
    remote.paginate && Array.isArray(data) ? remote.paginate(data) : { data };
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
          ...present(result.data),
          scope: "local",
          ...localExtras,
        })
      : failure(result.code, result.message);
  }
  if (!deps.remote) return remoteUnsupported();

  let devices: SchedulerDevice[];
  let discoveryFailed = false;
  try {
    devices = await deps.remote.listDevices();
  } catch {
    if (device !== "all")
      return failure("DEVICE_DISCOVERY_FAILED", "无法取得电脑列表，请稍后重试");
    discoveryFailed = true;
    devices = [
      { deviceId: "local", deviceName: "Local", local: true, available: true },
    ];
  }
  const targets =
    device === "all" ? devices : devices.filter((d) => d.deviceId === device);
  if (!targets.length)
    return failure("DEVICE_NOT_FOUND", "这台电脑不在当前账号的电脑列表中");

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
            ? { ...target, ok: true, ...present(result.data) }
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
    partial: discoveryFailed || groups.some((group) => group.ok !== true),
    ...(discoveryFailed ? { discoveryError: "DEVICE_DISCOVERY_FAILED" } : {}),
  });
}
