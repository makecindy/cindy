import { describe, expect, it } from 'vitest';
import { formatScheduledModelSelectionFailure } from '../scheduledModelSelection';

const prefix = 'Scheduled model selection could not be applied';

describe('scheduled model selection diagnostic', () => {
  it.each([
    ['deepseek/deepseek-v4-pro', 'custom:xai'],
    ['claude-opus-4-6', 'acp-plugin:_root__fixture:engine'],
  ])('shows the model %s and its runtime source %s', (model, source) => {
    expect(formatScheduledModelSelectionFailure(model, source, 'superseded')).toBe(
      `${prefix} (model: ${model}, source: ${source}; reason: the selection was superseded)`,
    );
  });

  it.each([
    [['', 'home', 'fixture', 'private-model'].join('/'), ['private', 'settings'].join('/')],
    [['private', 'config'].join('/'), ['C:', 'private', 'settings'].join('\\')],
    ['https://example.invalid/model?access_token=synthetic', 'custom:https://example.invalid/source'],
    ['deepseek/sk-synthetic123456', 'custom:sk-synthetic123456'],
    ['SK-synthetic123456', 'ghp_synthetic123456'],
    ['deepseek/AbOrT-preview', 'acp-plugin:_root__fixture:abort-preview'],
    ['model\nprivate', 'openai\nprivate'],
  ])('redacts unsafe model and source labels (%s, %s)', (model, source) => {
    expect(formatScheduledModelSelectionFailure(model, source, 'switch-failed')).toBe(
      `${prefix} (model: [redacted], source: [redacted]; reason: model switch failed)`,
    );
  });
});
