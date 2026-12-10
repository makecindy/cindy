import type {
  CapabilityRouteOverride,
  CapabilityRoutingPolicy,
} from '../types/capability-routing.js';
import { isClaudeCapabilityRouteEnforced } from './claude-code/capability-routing.js';
import { isCodexCapabilityRouteEnforced } from './codex/capability-routing.js';

const CAPABILITY_ROUTE_ENFORCERS: Readonly<
  Record<string, (directive: CapabilityRouteOverride) => boolean>
> = {
  'claude-code': isClaudeCapabilityRouteEnforced,
  codex: isCodexCapabilityRouteEnforced,
  pi: () => false,
};

export function findUnenforcedCapabilityRoutes(
  policy: CapabilityRoutingPolicy | undefined,
): CapabilityRouteOverride[] {
  return (policy?.overrides ?? []).filter((directive) => {
    const enforce = directive.source.harness
      ? CAPABILITY_ROUTE_ENFORCERS[directive.source.harness]
      : undefined;
    return !enforce?.(directive);
  });
}
