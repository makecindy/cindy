import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const FAVORITE_FAST: HostIpcSchema = {
  type: 'oneOf',
  optional: true,
  variants: [
    { type: 'boolean', literal: true },
    { type: 'string', enum: ['ultrafast'] },
  ],
};

const FAVORITE_ITEM_INPUT: HostIpcSchema = {
  type: 'object',
  properties: {
    providerId: { type: 'string', nonBlank: true, maxLength: 2048 },
    modelId: { type: 'string', nonBlank: true, maxLength: 512 },
    agent: { type: 'string', enum: ['cc', 'codex', 'pi'] },
    effort: { type: 'string', maxLength: 64, optional: true },
    fast: FAVORITE_FAST,
  },
};

const REMOTE_MODEL_FAVORITE: HostIpcSchema = {
  type: 'object',
  properties: {
    uid: { type: 'string', nonBlank: true, maxLength: 512 },
    providerId: { type: 'string', nonBlank: true, maxLength: 2048 },
    modelId: { type: 'string', nonBlank: true, maxLength: 512 },
    agent: { type: 'string', enum: ['cc', 'codex', 'pi'] },
    effort: { type: 'string', maxLength: 64, optional: true },
    fast: FAVORITE_FAST,
  },
};

const REMOTE_MODEL_FAVORITE_PARAM: HostIpcSchema = {
  type: 'object',
  properties: {
    uid: { type: 'string', nonBlank: true, maxLength: 512 },
    providerId: { type: 'string', nonBlank: true, maxLength: 2048 },
    modelId: { type: 'string', nonBlank: true, maxLength: 512 },
    agent: { type: 'string', enum: ['cc', 'codex', 'pi'] },
    effort: { type: 'string', maxLength: 64, optional: true },
    fast: FAVORITE_FAST,
  },
};

const FAVORITE_MUTATION: HostIpcSchema = {
  type: 'oneOf',
  variants: [
    {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['add'] },
        item: FAVORITE_ITEM_INPUT,
      },
    },
    {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['update'] },
        expected: REMOTE_MODEL_FAVORITE_PARAM,
        item: FAVORITE_ITEM_INPUT,
      },
    },
    {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['remove'] },
        expected: REMOTE_MODEL_FAVORITE_PARAM,
      },
    },
  ],
};

const FAVORITE_IMPORT_ITEM: HostIpcSchema = {
  type: 'object',
  properties: {
    uid: { type: 'string', nonBlank: true, maxLength: 512, optional: true },
    providerId: { type: 'string', nonBlank: true, maxLength: 2048 },
    modelId: { type: 'string', nonBlank: true, maxLength: 512 },
    agent: { type: 'string', enum: ['cc', 'codex', 'pi'] },
    effort: { type: 'string', maxLength: 64, optional: true },
    fast: FAVORITE_FAST,
  },
};

export const MAKER_MODEL_FAVORITES_IPC: readonly HostIpcEntry[] = [
  {
    channel: 'maker:model-favorites:apply',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [FAVORITE_MUTATION],
    result: { type: 'array', items: REMOTE_MODEL_FAVORITE },
  },
  {
    channel: 'maker:model-favorites:get',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [],
    result: { type: 'array', items: REMOTE_MODEL_FAVORITE },
  },
  {
    channel: 'maker:model-favorites:import-window',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [{ type: 'array', items: FAVORITE_IMPORT_ITEM }],
    result: { type: 'array', items: REMOTE_MODEL_FAVORITE },
  },
];
