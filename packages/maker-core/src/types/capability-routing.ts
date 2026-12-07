export type CapabilityInvocationPolicy = 'auto' | 'explicit-only' | 'disabled';

export type CapabilitySourceKind =
  | 'cindy-host'
  | 'cindy-plugin'
  | 'user-skill'
  | 'project-skill'
  | 'harness-builtin'
  | 'harness-plugin'
  | 'user-mcp';

export type CapabilitySurface = 'skill' | 'plugin' | 'mcp' | 'app' | 'tool';

interface CapabilitySourceSelectorBase {
  surface: CapabilitySurface;
  id: string;
  artifactId?: string;
  containerId?: string;
}

interface HarnessOwnedCapabilitySourceSelector
  extends CapabilitySourceSelectorBase {
  kind: Extract<
    CapabilitySourceKind,
    'harness-builtin' | 'harness-plugin' | 'user-mcp'
  >;
  harness: string;
}

interface NonHarnessCapabilitySourceSelector
  extends CapabilitySourceSelectorBase {
  kind: Exclude<
    CapabilitySourceKind,
    HarnessOwnedCapabilitySourceSelector['kind']
  >;
  harness?: never;
}

export type CapabilitySourceSelector =
  | HarnessOwnedCapabilitySourceSelector
  | NonHarnessCapabilitySourceSelector;

export interface CapabilityReplacement {
  kind: 'cindy-host' | 'cindy-plugin';
  id: string;
}

export interface CapabilityRouteOverride {
  capabilityId: string;
  source: CapabilitySourceSelector;
  invocation: CapabilityInvocationPolicy;
  explicitSelectors?: readonly string[];
  replacement?: CapabilityReplacement;
  reason?: string;
}

export interface CapabilityRoutingPolicy {
  overrides: readonly CapabilityRouteOverride[];
}

export interface CapabilityRouteTarget {
  harness: string;
  surface: CapabilitySurface;
  id: string;
}

export function isHarnessOwnedCapabilitySource(
  source: CapabilitySourceSelector,
): source is HarnessOwnedCapabilitySourceSelector {
  return (
    source.kind === 'harness-builtin' ||
    source.kind === 'harness-plugin' ||
    source.kind === 'user-mcp'
  );
}

export function withoutUserMcpRoutes(
  policy: CapabilityRoutingPolicy | undefined,
): CapabilityRoutingPolicy | undefined {
  if (!policy) return policy;
  const overrides = policy.overrides.filter((route) => route.source.kind !== 'user-mcp');
  return overrides.length === policy.overrides.length ? policy : { overrides };
}

export function findCapabilityRouteOverride(
  policy: CapabilityRoutingPolicy | undefined,
  target: CapabilityRouteTarget,
): CapabilityRouteOverride | undefined {
  return policy?.overrides.find(
    (directive) =>
      isHarnessOwnedCapabilitySource(directive.source) &&
      directive.source.harness === target.harness &&
      directive.source.surface === target.surface &&
      directive.source.id === target.id,
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchesExplicitSelector(text: string, selector: string): boolean {
  const normalizedSelector = selector.trim();
  if (!normalizedSelector) return false;
  if (normalizedSelector.startsWith('$')) {
    return new RegExp(
      `(^|[^A-Za-z0-9_:-])${escapeRegExp(normalizedSelector)}(?![A-Za-z0-9_:-])`,
      'iu',
    ).test(text);
  }
  if (normalizedSelector.startsWith('/')) {
    return new RegExp(
      `(^|\\s)${escapeRegExp(normalizedSelector)}(?=$|\\s|[.,!?;:，。！？；：])`,
      'iu',
    ).test(text);
  }
  return false;
}

export function isCapabilitySourceExplicitlySelected(
  directive: CapabilityRouteOverride,
  userText: string,
): boolean {
  return (
    directive.explicitSelectors?.some((selector) =>
      matchesExplicitSelector(userText, selector),
    ) ?? false
  );
}

export function isCapabilityRouteInvocationAllowed(
  directive: CapabilityRouteOverride,
  userText: string,
): boolean {
  switch (directive.invocation) {
    case 'auto':
      return true;
    case 'disabled':
      return false;
    case 'explicit-only':
      return isCapabilitySourceExplicitlySelected(directive, userText);
  }
}

export function capabilitySelectionAddedByPlanEdit(
  policy: CapabilityRoutingPolicy | undefined,
  harness: string,
  originalPlan: string,
  editedPlan: string | undefined,
): string {
  if (editedPlan === undefined || editedPlan === originalPlan) return '';
  const added = new Set<string>();
  for (const directive of policy?.overrides ?? []) {
    if (
      directive.invocation !== 'explicit-only' ||
      directive.source.harness !== harness
    ) {
      continue;
    }
    for (const selector of directive.explicitSelectors ?? []) {
      if (
        !matchesExplicitSelector(originalPlan, selector) &&
        matchesExplicitSelector(editedPlan, selector)
      ) {
        added.add(selector.trim());
      }
    }
  }
  return [...added].filter(Boolean).join('\n');
}

export function findClaudeMcpCapabilityRoute(
  policy: CapabilityRoutingPolicy | undefined,
  toolName: string,
  nonHarnessServerIds: ReadonlySet<string> = new Set(),
): CapabilityRouteOverride | undefined {
  return policy?.overrides.find(
    (directive) =>
      isHarnessOwnedCapabilitySource(directive.source) &&
      directive.source.harness === 'claude-code' &&
      directive.source.surface === 'mcp' &&
      (directive.source.kind === 'user-mcp' ||
        !hasClaudeMcpPrefixCollision(
          directive.source.id,
          nonHarnessServerIds,
        )) &&
      toolName.startsWith(claudeMcpToolPrefix(directive.source.id)),
  );
}

export function claudeMcpToolPrefix(serverId: string): string {
  return `mcp__${serverId.replace(/[^a-zA-Z0-9_-]/g, '_')}__`;
}

export function hasClaudeMcpPrefixCollision(
  harnessServerId: string,
  nonHarnessServerIds: ReadonlySet<string>,
): boolean {
  const harnessPrefix = claudeMcpToolPrefix(harnessServerId);
  for (const serverId of nonHarnessServerIds) {
    if (claudeMcpToolPrefix(serverId) === harnessPrefix) return true;
  }
  return false;
}
