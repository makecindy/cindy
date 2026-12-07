import {
  CLOUD_HOST_UPDATE_UNSUPPORTED,
  isCloudComputerUuid,
  parseCloudComputerListResponse,
  parseCloudComputerPowerRequest,
  parseCloudComputerPowerResponse,
  parseCloudComputerReconnectResponse,
  parseCloudHostUpdateRequest,
  parseCloudHostUpdateResponse,
  parseCloudHostUpdateStatusResponse,
  type CloudComputerListResult,
  type CloudComputerPowerResult,
  type CloudComputerReconnectResult,
  type CloudHostUpdateResult,
  type CloudHostUpdateStatusResult,
} from '../../shared/cloudComputer.js';
import { ServerApiError, type ApiFetchOptions } from '../serverApiClient.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export type CloudComputerFetch = <T>(path: string, options: ApiFetchOptions) => Promise<T>;

const REQUESTS_PATH = '/api/model-access/personal/cloud-computer/requests';

function mapApiError(error: unknown, fallbackMessage: string): never {
  if (error instanceof ServerApiError) {
    if (error.statusCode === 400 || error.statusCode === 422) {
      throwIpcError('INVALID_PARAMS', error.message || fallbackMessage);
    }
    if (error.statusCode === 403) {
      throwIpcError('PERMISSION_DENIED', error.message || fallbackMessage);
    }
    if (error.statusCode === 404) {
      throwIpcError('NOT_FOUND', error.message || fallbackMessage);
    }
    if (error.statusCode === 409) {
      throwIpcError('CLOUD_COMPUTER_STATE_CHANGED', error.message || fallbackMessage);
    }
  }
  throw error;
}

/** Model Access requests shared by the embedded Desktop and the local Host. */
export function createCloudComputerApi(fetchApi: CloudComputerFetch, baseUrl: () => string) {
  function entry(): Promise<unknown> {
    return fetchApi('/api/model-access/personal/cloud-computer/entry', {
      baseUrl,
      cache: 'no-store',
      timeoutMs: 5_000,
      redactErrorDetails: true,
      expectedErrors: [{ status: 403 }, { status: 404 }],
    });
  }

  async function list(): Promise<CloudComputerListResult> {
    try {
      const raw = await fetchApi<unknown>(REQUESTS_PATH, {
        baseUrl,
        cache: 'no-store',
        timeoutMs: 8_000,
        redactErrorDetails: true,
        expectedErrors: [{ status: 403 }, { status: 404 }],
      });
      return parseCloudComputerListResponse(raw);
    } catch (error) {
      if (error instanceof ServerApiError && (error.statusCode === 403 || error.statusCode === 404)) {
        return { supported: false, machines: [], maxComputers: 0 };
      }
      throw error;
    }
  }

  async function power(rawRequest: unknown): Promise<CloudComputerPowerResult> {
    const request = parseCloudComputerPowerRequest(rawRequest);
    if (!request) {
      throwIpcError('INVALID_PARAMS', 'Invalid cloud computer power request');
    }
    try {
      const raw = await fetchApi<unknown>(
        `/api/model-access/personal/cloud-computer/computers/${encodeURIComponent(request.computerId)}/power`,
        {
          method: 'POST',
          baseUrl,
          cache: 'no-store',
          timeoutMs: 10_000,
          redactErrorDetails: true,
          body: {
            action: request.action,
            operationId: request.operationId,
            revision: request.revision,
          },
          expectedErrors: [{ status: 403 }, { status: 404 }, { status: 409 }],
        },
      );
      const parsed = parseCloudComputerPowerResponse(raw);
      if (!parsed) {
        throwIpcError('INTERNAL', 'Invalid cloud computer power response');
      }
      return parsed;
    } catch (error) {
      mapApiError(error, 'Cloud computer power request failed');
    }
  }

  async function reconnect(rawComputerId: unknown): Promise<CloudComputerReconnectResult> {
    if (!isCloudComputerUuid(rawComputerId)) {
      throwIpcError('INVALID_PARAMS', 'Valid computerId UUID required');
    }
    const computerId = rawComputerId.trim();
    try {
      const raw = await fetchApi<unknown>(
        `/api/model-access/personal/cloud-computer/computers/${encodeURIComponent(computerId)}/reconnect`,
        {
          method: 'POST',
          baseUrl,
          cache: 'no-store',
          timeoutMs: 10_000,
          redactErrorDetails: true,
          body: {},
          expectedErrors: [{ status: 403 }, { status: 404 }, { status: 409 }],
        },
      );
      const parsed = parseCloudComputerReconnectResponse(raw);
      if (!parsed) {
        throwIpcError('INTERNAL', 'Invalid cloud computer reconnect response');
      }
      return parsed;
    } catch (error) {
      mapApiError(error, 'Cloud computer reconnect request failed');
    }
  }

  function hostUpdatePath(computerId: string): string {
    return `/api/model-access/personal/cloud-computer/computers/${encodeURIComponent(computerId)}/host-update`;
  }

  /**
   * A server without Host update answers 404 (and one that will not let this account manage it, 403):
   * that reads as not supported, so the dialog stays as it was, not as a failure.
   */
  async function hostUpdateStatus(rawComputerId: unknown): Promise<CloudHostUpdateStatusResult> {
    if (!isCloudComputerUuid(rawComputerId)) {
      throwIpcError('INVALID_PARAMS', 'Valid computerId UUID required');
    }
    try {
      const raw = await fetchApi<unknown>(hostUpdatePath(rawComputerId.trim()), {
        baseUrl,
        cache: 'no-store',
        timeoutMs: 8_000,
        redactErrorDetails: true,
        expectedErrors: [{ status: 403 }, { status: 404 }],
      });
      const parsed = parseCloudHostUpdateStatusResponse(raw);
      if (!parsed) {
        throwIpcError('INTERNAL', 'Invalid cloud Host update status response');
      }
      return parsed;
    } catch (error) {
      if (error instanceof ServerApiError && (error.statusCode === 403 || error.statusCode === 404)) {
        return { ...CLOUD_HOST_UPDATE_UNSUPPORTED };
      }
      mapApiError(error, 'Cloud Host update status request failed');
    }
  }

  async function requestHostUpdate(rawRequest: unknown): Promise<CloudHostUpdateResult> {
    const request = parseCloudHostUpdateRequest(rawRequest);
    if (!request) {
      throwIpcError('INVALID_PARAMS', 'Invalid cloud Host update request');
    }
    try {
      const raw = await fetchApi<unknown>(hostUpdatePath(request.computerId), {
        method: 'POST',
        baseUrl,
        cache: 'no-store',
        timeoutMs: 10_000,
        redactErrorDetails: true,
        body: { operationId: request.operationId, force: request.force },
        expectedErrors: [{ status: 403 }, { status: 404 }, { status: 409 }],
      });
      const parsed = parseCloudHostUpdateResponse(raw);
      if (!parsed) {
        throwIpcError('INTERNAL', 'Invalid cloud Host update response');
      }
      return parsed;
    } catch (error) {
      mapApiError(error, 'Cloud Host update request failed');
    }
  }

  return { entry, list, power, reconnect, hostUpdateStatus, requestHostUpdate };
}
