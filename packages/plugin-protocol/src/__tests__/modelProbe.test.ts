import { describe, expect, it } from 'vitest';
import {
  GHOST_MODEL_PROBE_SERVER,
  GHOST_MODEL_PROBE_TOOL,
  hostUiApprovalSubjects,
  isHostUiPosition,
  parseGhostHostUi,
  parseGhostModelProbeRequest,
  parseStoredGhostHostUi,
} from '../index.js';

describe('modelProbe protocol', () => {
  it('parses valid model probe requests', () => {
    expect(GHOST_MODEL_PROBE_SERVER).toBe('model-probe');
    expect(GHOST_MODEL_PROBE_TOOL).toBe('probe');
    expect(
      parseGhostModelProbeRequest({
        providerId: 'api-tokenrhythm',
        modelId: 'minimax-m2.7',
        agent: 'pi',
      }),
    ).toEqual({
      providerId: 'api-tokenrhythm',
      modelId: 'minimax-m2.7',
      agent: 'pi',
    });
  });

  it('rejects malformed or unexpected probe request fields', () => {
    expect(parseGhostModelProbeRequest(null)).toBeNull();
    expect(parseGhostModelProbeRequest([])).toBeNull();
    expect(
      parseGhostModelProbeRequest({
        providerId: 'api-tokenrhythm',
        modelId: 'minimax-m2.7',
        agent: 'acp',
      }),
    ).toBeNull();
    expect(
      parseGhostModelProbeRequest({
        providerId: 'api-tokenrhythm',
        modelId: 'bad model with space',
        agent: 'pi',
      }),
    ).toBeNull();
    expect(
      parseGhostModelProbeRequest({
        providerId: 'api-tokenrhythm',
        modelId: 'minimax-m2.7',
        agent: 'pi',
        extra: true,
      }),
    ).toBeNull();
  });
});

describe('model-picker.row-action host UI position', () => {
  const resources = new Set(['ui://panel']);
  const tools = new Set(['test_model_connection']);

  it('accepts tool-backed button contributions and records approval subjects', () => {
    expect(isHostUiPosition('model-picker.row-action')).toBe(true);
    const parsed = parseGhostHostUi(
      {
        contributions: [
          {
            id: 'test-model',
            title: 'Test connection',
            position: 'model-picker.row-action',
            icon: 'plug',
            tool: 'test_model_connection',
          },
        ],
      },
      resources,
      tools,
    );
    expect(parsed).not.toBeNull();
    expect(hostUiApprovalSubjects(parsed!)).toEqual([
      {
        key: 'contribution:test-model',
        detail: JSON.stringify({
          position: 'model-picker.row-action',
          kind: 'button',
          tool: 'test_model_connection',
        }),
      },
    ]);
  });

  it('rejects view, presentation, or non-button kinds for model-picker.row-action', () => {
    expect(
      parseGhostHostUi(
        {
          views: [{ id: 'v', title: 'V', resourceUri: 'ui://panel' }],
          contributions: [
            {
              id: 'bad-view',
              title: 'Bad',
              position: 'model-picker.row-action',
              view: 'v',
            },
          ],
        },
        resources,
        tools,
      ),
    ).toBeNull();
    expect(
      parseGhostHostUi(
        {
          contributions: [
            {
              id: 'bad-kind',
              title: 'Bad',
              position: 'model-picker.row-action',
              kind: 'select',
              tool: 'test_model_connection',
              options: [{ label: 'A', value: 'a' }],
            },
          ],
        },
        resources,
        tools,
      ),
    ).toBeNull();
    expect(
      parseStoredGhostHostUi(
        {
          contributions: [
            {
              id: 'kept',
              title: 'Test',
              position: 'model-picker.row-action',
              tool: 'test_model_connection',
            },
            {
              id: 'dropped',
              title: 'Broken',
              position: 'model-picker.row-action',
              kind: 'status',
            },
          ],
        },
        resources,
        tools,
      )?.contributions?.map((item) => item.id),
    ).toEqual(['kept']);
  });
});
