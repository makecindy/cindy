/**
 * Registry entries for Pi managed package channels:
 * - `maker:pi-packages:list`
 * - `maker:pi-packages:mutate`
 * Sorted by channel name.
 */

import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const PI_PACKAGE_COMPATIBILITY_ISSUE: HostIpcSchema = {
  type: 'string',
  enum: [
    'interactive-dialogs',
    'notifications',
    'status-display',
    'widgets',
    'terminal-title',
    'editor-integration',
    'tui-layout',
    'custom-ui',
    'theme-control',
    'terminal-input',
    'tui-rendering',
    'cli-flags',
    'analysis-incomplete',
  ],
};

const PI_EXTENSION_UI_API: HostIpcSchema = {
  type: 'string',
  enum: [
    'select',
    'confirm',
    'input',
    'editor',
    'notify',
    'setStatus',
    'setWidget',
    'setTitle',
    'setEditorText',
    'pasteToEditor',
    'setWorkingMessage',
    'setWorkingVisible',
    'setWorkingIndicator',
    'setHiddenThinkingLabel',
    'getEditorText',
    'getEditorComponent',
    'addAutocompleteProvider',
    'setEditorComponent',
    'setFooter',
    'setHeader',
    'setToolsExpanded',
    'getToolsExpanded',
    'custom',
    'getAllThemes',
    'getTheme',
    'setTheme',
    'theme',
    'onTerminalInput',
    'registerShortcut',
    'registerFlag',
    'registerMessageRenderer',
    'registerMarkdownTransformer',
    'registerEntryRenderer',
  ],
};

const PI_PACKAGE_RESOURCE_VIEW: HostIpcSchema = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: ['extension', 'skill', 'prompt', 'theme'] },
    name: { type: 'string' },
    compatibility: { type: 'string', enum: ['supported', 'partial', 'unsupported', 'unknown'] },
    compatibilityIssues: { type: 'array', items: PI_PACKAGE_COMPATIBILITY_ISSUE, optional: true },
    detectedApis: { type: 'array', items: PI_EXTENSION_UI_API, optional: true },
  },
};

const PI_PACKAGE_RUNTIME_REQUIREMENT: HostIpcSchema = {
  type: 'object',
  properties: {
    packageName: { type: 'string' },
    range: { type: 'string' },
    currentVersion: { type: 'string', optional: true },
    compatible: { type: 'boolean', nullable: true },
    reason: { type: 'string', enum: ['legacy-runtime-package'], optional: true },
  },
};

const PI_PACKAGE_VIEW: HostIpcSchema = {
  type: 'object',
  properties: {
    source: { type: 'string' },
    mutationTarget: { type: 'string', optional: true },
    name: { type: 'string' },
    version: { type: 'string', optional: true },
    enabled: { type: 'boolean' },
    manageable: { type: 'boolean', literal: false, optional: true },
    canToggle: { type: 'boolean', literal: false, optional: true },
    requiresExtensionApproval: { type: 'boolean', optional: true },
    resources: { type: 'array', items: PI_PACKAGE_RESOURCE_VIEW },
    runtimeRequirements: { type: 'array', items: PI_PACKAGE_RUNTIME_REQUIREMENT, optional: true },
    warning: {
      type: 'string',
      enum: [
        'no-resources',
        'inspection-failed',
        'inspection-limit',
        'unsupported-filter',
        'unsafe-source',
      ],
      optional: true,
    },
  },
};

const PI_PACKAGE_DIAGNOSTIC: HostIpcSchema = {
  type: 'object',
  properties: {
    phase: { type: 'string', enum: ['prepare', 'native-command', 'cindy-analysis'] },
    outcome: { type: 'string', enum: ['failed', 'timed-out', 'unknown'] },
    command: {
      type: 'string',
      enum: ['install', 'update', 'remove', 'list', 'version', 'dependency-install', 'build'],
      optional: true,
    },
    exitCode: { type: 'number', integer: true, optional: true, nullable: true },
    nativeCode: {
      type: 'string',
      enum: [
        'E401', 'E403', 'EACCES', 'EPERM', 'ETARGET', 'E404', 'ENOTFOUND',
        'EAI_AGAIN', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOSPC', 'ENOENT', 'ELIFECYCLE',
      ],
      optional: true,
    },
    signal: { type: 'string', enum: ['SIGTERM', 'SIGKILL', 'SIGINT', 'other'], optional: true },
    reason: {
      type: 'string',
      enum: [
        'authentication', 'permission', 'network', 'package-not-found',
        'version-not-found', 'missing-executable', 'disk-full', 'build-failed',
        'state-unavailable', 'missing-file', 'unknown',
      ],
    },
    recovery: {
      type: 'string',
      enum: [
        'check-credentials', 'check-permissions', 'check-network',
        'check-source', 'check-version', 'check-runtime', 'free-disk-space',
        'check-build-dependencies', 'refresh-package-state', 'inspect-state-before-retry',
      ],
    },
  },
};

export const MAKER_PI_PACKAGES_IPC: readonly HostIpcEntry[] = [
  {
    channel: 'maker:pi-packages:list',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    timeoutMs: 60_000,
    params: [],
    result: {
      type: 'object',
      properties: {
        available: { type: 'boolean' },
        packages: { type: 'array', items: PI_PACKAGE_VIEW },
      },
    },
  },
  {
    channel: 'maker:pi-packages:mutate',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    timeoutMs: 240_000,
    params: [
      {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['install', 'remove', 'update', 'set-enabled'] },
          source: { type: 'string', maxLength: 2048 },
          mutationTarget: { type: 'string', maxLength: 128, optional: true },
          enabled: { type: 'boolean', optional: true },
        },
      },
    ],
    result: {
      type: 'object',
      properties: {
        available: { type: 'boolean' },
        packages: { type: 'array', items: PI_PACKAGE_VIEW },
        changed: { type: 'boolean' },
        nativeCommandSucceeded: { type: 'boolean', literal: true, optional: true },
        diagnostics: { type: 'array', items: PI_PACKAGE_DIAGNOSTIC, optional: true },
        affectedPackage: { ...PI_PACKAGE_VIEW, optional: true },
        projectionUnavailable: { type: 'boolean', literal: true, optional: true },
        runtimeConvergence: { type: 'string', enum: ['partial'], optional: true },
      },
    },
  },
];
