import { effectiveRunLocation, RUN_LOCATION_LOCAL } from '@cindy/model-providers';

export { effectiveRunLocation, RUN_LOCATION_LOCAL };

export interface RunLocationCandidate {
  deviceId: string;
  name: string;
  providerId: string;
}

export interface RunLocationProvider {
  connected?: boolean;
  suspended?: boolean;
  runLocation?: string;
}
