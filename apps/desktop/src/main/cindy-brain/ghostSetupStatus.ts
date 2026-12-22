import { createHash } from 'node:crypto';

import type {
  GhostManifest,
  GhostSetupActionKind,
  GhostSetupAssessment,
  GhostSetupAssessmentGroup,
  GhostSetupAssessmentItem,
  GhostSetupRequirement,
  GhostSetupStatus,
  GhostSetupStatusItem,
} from '../../shared/ghost.js';
import { GHOST_SECRET_VALUE_MAX_CHARS } from '../../shared/ghost.js';
import { isGhostInstanceId } from '../../shared/pluginIdentity.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export interface GhostSetupOauthProbe {
  clientConfigured: boolean;
  connected: number;
  expired: number;
}

export interface GhostSetupProbes {
  secretSaved(key: string): boolean;
  oauthStatus(key: string): GhostSetupOauthProbe;
  connectionCount(key: string): number;
  kvValue(key: string): unknown;
}

type ItemVerdict = 'satisfied' | 'missing' | 'expired';

export interface EvaluateGhostSetupOptions {
  revision: number;
  additionalGroups?: GhostSetupAssessmentGroup[];
  strict?: boolean;
}

export class GhostSetupAssessmentError extends Error {
  readonly code = 'INVALID_SETUP_REQUIREMENT';

  constructor(message: string) {
    super(message);
    this.name = 'GhostSetupAssessmentError';
  }
}

function kvValueConfigured(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  return true;
}

function deriveRequirementGroups(manifest: GhostManifest): GhostSetupRequirement[][] {
  if (manifest.setup) {
    return manifest.setup.requires.map((group) => group.anyOf);
  }
  const implicit: GhostSetupRequirement[] = [];
  for (const s of manifest.network?.secrets ?? []) {
    if (s.source === 'login-email' || s.source === 'gh-cli' || s.source === 'oidc-token') continue;
    implicit.push({ kind: 'secret', key: s.key });
  }
  for (const s of manifest.node?.secretBindings ?? []) {
    if (s.oauthSecret) continue;
    implicit.push({ kind: 'secret', key: s.key });
  }
  for (const c of manifest.network?.connections ?? []) {
    if (c.source === 'glab-cli') continue;
    implicit.push({ kind: 'connection', key: c.key });
  }
  return implicit.length > 0 ? [implicit] : [];
}

export function requirementRef(req: GhostSetupRequirement): string {
  return `${req.kind}:${req.key}`;
}

export function oauthConnectActionId(ref: string): string {
  return `oauth_connect:${ref}`;
}

export function parseOauthConnectSecretKey(actionId: string): string | null {
  const prefix = oauthConnectActionId('secret:');
  const key = actionId.startsWith(prefix) ? actionId.slice(prefix.length) : '';
  return key.length > 0 ? key : null;
}

function actionFor(
  kind: GhostSetupAssessmentItem['kind'],
  ref: string,
  options?: { oauthClientConfigured?: boolean },
): GhostSetupAssessmentItem['actions'] {
  const actionKind: Exclude<GhostSetupActionKind, 'inline_form'> =
    kind === 'oauth'
      ? options?.oauthClientConfigured
        ? 'oauth_connect'
        : 'open_plugin_settings'
      : kind === 'connection'
        ? 'manage_connection'
        : kind === 'client_config'
          ? 'open_client_settings'
          : 'open_plugin_settings';
  return [
    {
      id: actionKind === 'oauth_connect' ? oauthConnectActionId(ref) : `${actionKind}:${ref}`,
      kind: actionKind,
    },
  ];
}

function inlineSecretAction(
  manifest: GhostManifest,
  ref: string,
  label: string,
  hint?: string,
  url?: string,
): GhostSetupAssessmentItem['actions'] {
  const opaqueId = createHash('sha256')
    .update(manifest.id)
    .update('\0')
    .update(ref)
    .digest('hex')
    .slice(0, 24);
  return [
    {
      id: `inline_form:${opaqueId}`,
      kind: 'inline_form',
      form: {
        fields: [
          {
            id: 'value',
            type: 'secret',
            label,
            ...(hint ? { description: hint } : {}),
            ...(url ? { externalLink: { url } } : {}),
            required: true,
            maxLength: GHOST_SECRET_VALUE_MAX_CHARS,
          },
        ],
      },
    },
  ];
}

function toStatusItem(manifest: GhostManifest, req: GhostSetupRequirement): GhostSetupStatusItem {
  if (req.kind === 'kv') {
    return { ref: `kv:${req.key}`, label: req.label, kind: 'kv' };
  }
  if (req.kind === 'connection') {
    const decl = manifest.network?.connections?.find((c) => c.key === req.key);
    return { ref: `connection:${req.key}`, label: decl?.label ?? req.key, kind: 'connection' };
  }
  const decl = manifest.network?.secrets?.find((s) => s.key === req.key);
  const nodeDecl = manifest.node?.secretBindings?.find((s) => s.key === req.key);
  return {
    ref: `secret:${req.key}`,
    label: decl?.label ?? nodeDecl?.label ?? req.key,
    kind: decl?.source === 'oauth' ? 'oauth' : 'key',
  };
}

function verdictOf(
  manifest: GhostManifest,
  req: GhostSetupRequirement,
  probes: GhostSetupProbes,
  strict: boolean,
): ItemVerdict {
  if (req.kind === 'kv') {
    if (strict && !manifest.settingsHtml) {
      throw new GhostSetupAssessmentError(
        `setup requirement ${requirementRef(req)} has no settingsHtml`,
      );
    }
    return kvValueConfigured(probes.kvValue(req.key)) ? 'satisfied' : 'missing';
  }
  if (req.kind === 'connection') {
    const connDecl = manifest.network?.connections?.find(
      (connection) => connection.key === req.key,
    );
    if (strict && !connDecl) {
      throw new GhostSetupAssessmentError(
        `setup requirement ${requirementRef(req)} is not declared`,
      );
    }
    if (connDecl?.source === 'glab-cli') {
      if (strict) {
        throw new GhostSetupAssessmentError(
          `setup requirement ${requirementRef(req)} cannot use a glab-cli connection`,
        );
      }
      return 'satisfied';
    }
    return probes.connectionCount(req.key) > 0 ? 'satisfied' : 'missing';
  }
  const decl = manifest.network?.secrets?.find((s) => s.key === req.key);
  const nodeDecl = manifest.node?.secretBindings?.find((s) => s.key === req.key);
  if (!decl && !nodeDecl) {
    if (strict) {
      throw new GhostSetupAssessmentError(
        `setup requirement ${requirementRef(req)} is not declared`,
      );
    }
    return 'satisfied';
  }
  if (nodeDecl) return probes.secretSaved(req.key) ? 'satisfied' : 'missing';
  if (!decl) return 'satisfied';
  if (decl.source === 'login-email' || decl.source === 'gh-cli' || decl.source === 'oidc-token') {
    if (strict) {
      throw new GhostSetupAssessmentError(
        `setup requirement ${requirementRef(req)} cannot use a Host-derived secret`,
      );
    }
    return 'satisfied';
  }
  if (decl.source === 'oauth') {
    const st = probes.oauthStatus(req.key);
    if (st.clientConfigured && st.connected > 0) return 'satisfied';
    if (st.clientConfigured && st.expired > 0) return 'expired';
    return 'missing';
  }
  return probes.secretSaved(req.key) ? 'satisfied' : 'missing';
}

function toAssessmentItem(
  manifest: GhostManifest,
  req: GhostSetupRequirement,
  probes: GhostSetupProbes,
  strict: boolean,
): GhostSetupAssessmentItem {
  const ref = requirementRef(req);
  const legacy = toStatusItem(manifest, req);
  const kind: GhostSetupAssessmentItem['kind'] =
    legacy.kind === 'key' ? 'secret' : legacy.kind === 'kv' ? 'plugin_config' : legacy.kind;
  const oauthClientConfigured =
    kind === 'oauth' ? probes.oauthStatus(req.key).clientConfigured : undefined;
  const secretDecl =
    req.kind === 'secret'
      ? manifest.network?.secrets?.find((secret) => secret.key === req.key)
      : undefined;
  const nodeSecretDecl =
    req.kind === 'secret'
      ? manifest.node?.secretBindings?.find((secret) => secret.key === req.key)
      : undefined;
  const userSecretDecl = secretDecl ?? nodeSecretDecl;
  return {
    ref,
    kind,
    label: legacy.label,
    ...(userSecretDecl?.hint ? { description: userSecretDecl.hint } : {}),
    state: verdictOf(manifest, req, probes, strict),
    actions:
      kind === 'secret' && userSecretDecl
        ? inlineSecretAction(manifest, ref, legacy.label, userSecretDecl.hint, userSecretDecl.url)
        : actionFor(kind, ref, { oauthClientConfigured }),
  };
}

export function evaluateGhostSetupAssessment(
  manifest: GhostManifest,
  probes: GhostSetupProbes,
  options: EvaluateGhostSetupOptions,
): GhostSetupAssessment {
  if (!Number.isInteger(options.revision) || options.revision < 0) {
    throw new GhostSetupAssessmentError('setup assessment revision must be a non-negative integer');
  }
  const strict = options.strict ?? true;
  const manifestGroups = deriveRequirementGroups(manifest).map((group, index) => ({
    id: `manifest:${index + 1}`,
    mode: 'any_of' as const,
    items: group.map((req) => toAssessmentItem(manifest, req, probes, strict)),
  }));
  const groups = [...manifestGroups, ...(options.additionalGroups ?? [])];
  const ready = groups.every((group) => group.items.some((item) => item.state === 'satisfied'));
  return {
    state: ready ? 'ready' : 'required',
    revision: options.revision,
    groups,
  };
}

export function evaluateGhostSetup(
  manifest: GhostManifest,
  probes: GhostSetupProbes,
): GhostSetupStatus {
  const assessment = evaluateGhostSetupAssessment(manifest, probes, {
    revision: 0,
    strict: false,
  });
  const missingGroups: GhostSetupStatusItem[][] = [];
  const reauth: GhostSetupStatusItem[] = [];
  const seenReauthRefs = new Set<string>();

  for (const group of assessment.groups) {
    if (group.items.some((item) => item.state === 'satisfied')) continue;
    const missingItems: GhostSetupStatusItem[] = [];
    group.items.forEach((item) => {
      const legacyItem: GhostSetupStatusItem = {
        ref: item.ref,
        label: item.label,
        kind:
          item.kind === 'oauth'
            ? 'oauth'
            : item.kind === 'connection'
              ? 'connection'
              : item.kind === 'plugin_config'
                ? 'kv'
                : 'key',
      };
      if (item.state === 'expired') {
        if (!seenReauthRefs.has(legacyItem.ref)) {
          seenReauthRefs.add(legacyItem.ref);
          reauth.push(legacyItem);
        }
      } else {
        missingItems.push(legacyItem);
      }
    });
    if (missingItems.length > 0) missingGroups.push(missingItems);
  }

  const ready = missingGroups.length === 0 && reauth.length === 0;
  return { ready, missingGroups: ready ? [] : missingGroups, reauth: ready ? [] : reauth };
}

export function handleGhostSetupStatusRequest(args: {
  id: unknown;
  getRuntimeManifest: (id: string) => GhostManifest | null;
  probesFor: (manifest: GhostManifest) => GhostSetupProbes;
}): GhostSetupStatus {
  const { id } = args;
  if (typeof id !== 'string' || !isGhostInstanceId(id)) {
    throwIpcError('INVALID_PARAMS', 'id must be a valid Ghost id');
  }
  const manifest = args.getRuntimeManifest(id);
  if (!manifest) throwIpcError('NOT_FOUND', `意识 ${id} 未安装`);
  return evaluateGhostSetup(manifest, args.probesFor(manifest));
}
