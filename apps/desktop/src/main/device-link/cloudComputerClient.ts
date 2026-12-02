/**
 * Main-process client for Cloud Computer (云主机) management endpoints on Model Access.
 *
 * Uses existing `serverApiFetch` bearer auth with zero new server routes:
 *  - GET  /api/model-access/personal/cloud-computer/requests
 *  - POST /api/model-access/personal/cloud-computer/computers/:computerId/power
 *  - POST /api/model-access/personal/cloud-computer/computers/:computerId/reconnect
 */

import {
  isCloudComputerUuid,
  parseCloudComputerListResponse,
  parseCloudComputerPowerRequest,
  parseCloudComputerPowerResponse,
  parseCloudComputerReconnectResponse,
  type CloudComputerListResult,
  type CloudComputerPowerResult,
  type CloudComputerReconnectResult,
} from '../../shared/cloudComputer.js';
import { getClientEndpoint } from '../clientEndpointsService.js';
import { ServerApiError, serverApiFetch, type ApiFetchOptions } from '../serverApiClient.desktop.js';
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
      throwIpcError('PRECONDITION_FAILED', error.message || fallbackMessage);
    }
  }
  throw error;
}

export function createCloudComputerClient(deps: {
  fetchApi?: CloudComputerFetch;
  baseUrl?: () => string;
} = {}) {
  const fetchApi = deps.fetchApi ?? serverApiFetch;
  const baseUrl = deps.baseUrl ?? (() => getClientEndpoint('modelAccessApiBaseUrl'));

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

  return {
    list,
    power,
    reconnect,
  };
}

export const desktopCloudComputerClient = createCloudComputerClient();
