import type { HostFamilySources } from '../family-ports.js';

export type EngineMcpAuthServices = Pick<HostFamilySources, 'engineMcpAuth'>;

export function wireEngineMcpAuth(ports: EngineMcpAuthServices) {
  return { engineMcpAuth: ports.engineMcpAuth };
}
