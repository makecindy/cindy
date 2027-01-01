import { matchesHostIpcOwnerStamp, type HostIpcSchema } from '@cindy/maker-shared/host-ipc-registry';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import {
  DEVICE_TRAFFIC_CHANNELS,
  type DeviceTrafficChannel,
  type DeviceTrafficCore,
} from '../agent/wave4/deviceTrafficCore.js';
import type { Wave4Scope } from '../agent/wave4/runtimeOwners.js';
import type { HostIpcBinding, HostIpcHandlerContext } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';
import type { SharedWiringServices } from './wiring/services.js';

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly captureDeviceTraffic?: SharedWiringServices['captureWave4'];
  }
}

const positiveInt: HostIpcSchema = { type: 'number', integer: true };
const nonBlankString: HostIpcSchema = { type: 'string', nonBlank: true, maxLength: 1024 };

export const DEVICE_TRAFFIC_SAMPLE_SCHEMA: HostIpcSchema = {
  type: 'object',
  properties: {
    source: nonBlankString,
    time: { ...positiveInt, optional: true },
    sequence: { ...positiveInt, optional: true },
    sent: { ...positiveInt, optional: true },
    received: { ...positiveInt, optional: true },
    final: { type: 'boolean', optional: true },
  },
};

export const WAVE4_DEVICE_TRAFFIC_SCHEMAS = {
  channels: DEVICE_TRAFFIC_CHANNELS,
  params: [DEVICE_TRAFFIC_SAMPLE_SCHEMA] as const satisfies readonly HostIpcSchema[],
  result: { type: 'void' } as const satisfies HostIpcSchema,
};

export function bindDeviceTrafficIpc(
  core: Pick<DeviceTrafficCore, 'report'>,
  captureGrant: (request: HostIpcHandlerContext) => Wave4Scope | null,
): Record<DeviceTrafficChannel, HostIpcBinding> {
  const bindings = {} as Record<DeviceTrafficChannel, HostIpcBinding>;
  for (const channel of DEVICE_TRAFFIC_CHANNELS) {
    bindings[channel] = (args, request) => {
      const grant = captureGrant(request);
      if (!grant) throwIpcError('PRECONDITION_FAILED', 'Capture traffic operation unavailable');
      return core.report(request, grant, channel, args[0]);
    };
  }
  return bindings;
}

export const wave4DeviceTrafficFamily = {
  family: 'wave4-device-traffic',
  ports: { captureDeviceTraffic: 'lazy' },
  bind(ctx) {
    const bindings: Record<string, HostIpcBinding> = {};
    for (const channel of DEVICE_TRAFFIC_CHANNELS) {
      bindings[channel] = (args, request) => {
        const operation = ctx.captureDeviceTraffic?.(request)?.operation('deviceOps', channel);
        if (!operation) throwIpcError('PRECONDITION_FAILED', 'Capture traffic operation unavailable');
        return operation(args);
      };
    }
    return bindings;
  },
  replyChannels: DEVICE_TRAFFIC_CHANNELS,
  replyScope(ctx) {
    const owner = ctx.localDbAdmission.readOwnerStamp();
    return () => !ctx.localDbAdmission.isOwnerBoundaryPending()
      && matchesHostIpcOwnerStamp(owner, ctx.localDbAdmission.readOwnerStamp());
  },
  resultFields: {},
} satisfies HostFamilyAssembly;
