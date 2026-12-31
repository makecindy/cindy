import { expect, it } from 'vitest';
import { executionCapabilities } from '../executionTarget.js';

it('accepts only supported flags explicitly advertised by the shared device', () => {
  expect(executionCapabilities(undefined)).toEqual({});
  expect(executionCapabilities(Object.create({ projectContext: true }))).toEqual({});
  expect(executionCapabilities({ projectContext: 'true', shellTimeout: 1 })).toEqual({});
  expect(executionCapabilities({ shellTimeout: true, projectContext: true, hostToolsOnly: true, backgroundJobs: true }))
    .toEqual({ projectContext: true });
});
