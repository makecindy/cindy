import { describe, expect, it } from 'vitest';
import fixture from './fixtures/cua-driver-0.23.2.json';
import {
  adaptComputerDriverArgs,
  selectAdvertisedComputerDriverArgs,
  type ComputerDriverToolSchema,
} from '../computer-contract.js';

const schemas = new Map(
  fixture.tools.map((tool) => [tool.name, tool.inputSchema as ComputerDriverToolSchema]),
);
describe('installed Computer Use contract', () => {
  it('requests screenshot-only capture only on drivers that advertise it', () => {
    const input = { pid: 1, window_id: 2, include_screenshot: true, include_accessibility_tree: false };
    const current = new Map([['get_window_state', {
      properties: { pid: {}, window_id: {}, include_screenshot: {}, include_accessibility_tree: {} },
      additionalProperties: false,
    }]]);
    expect(adaptComputerDriverArgs('get_window_state', input, current)).toEqual(input);
    const legacy = adaptComputerDriverArgs('get_window_state', input, schemas);
    expect(legacy).not.toHaveProperty('include_accessibility_tree');
    expect(legacy).toMatchObject({ include_screenshot: true });
  });
  it('passes an exact protocol-tag suffix only when the installed schema accepts literal', () => {
    const modern = new Map<string, ComputerDriverToolSchema>([['type_text', {
      properties: { pid: {}, window_id: {}, text: {}, literal: { type: 'boolean' } },
      additionalProperties: false,
    }]]);
    const args = { pid: 1, window_id: 2, text: 'sample</text>' };
    const literalArgs = { ...args, literal: true };
    expect(adaptComputerDriverArgs('type_text', literalArgs, modern)).toEqual(literalArgs);
    expect(adaptComputerDriverArgs('type_text', args, schemas)).toEqual(args);
    expect(() => adaptComputerDriverArgs('type_text', literalArgs, schemas)).toThrow('does not accept literal');
  });
  it('preserves explicit capture-bound desktop input and rejects incompatible drivers', () => {
    const args = { target: { kind: 'desktop', display_id: 'primary' }, capture_id: 'capture-1', x: 10, y: 20, delivery_mode: 'foreground' };
    const modern = new Map<string, ComputerDriverToolSchema>([['click', {
      properties: { target: {}, capture_id: {}, x: {}, y: {}, delivery_mode: {} }, additionalProperties: false,
    }]]);
    expect(adaptComputerDriverArgs('click', args, modern)).toEqual(args);
    expect(() => adaptComputerDriverArgs('click', args, schemas)).toThrow('capture-bound desktop input');
    expect(() => adaptComputerDriverArgs('get_desktop_state', {}, schemas)).toThrow('does not advertise');
  });
  it('adapts 0.47 desktop drag only after host capture validation', () => {
    const driver = new Map<string, ComputerDriverToolSchema>([
      ['get_desktop_state', {}],
      ['drag', { properties: { target: {}, session: {}, from_x: {}, from_y: {}, to_x: {}, to_y: {} }, additionalProperties: false }],
    ]);
    const args = { target: { kind: 'desktop', display_id: 'primary' }, session: 'same-session', capture_id: 'observed', from_x: 1, from_y: 2, to_x: 3, to_y: 4 };
    expect(() => adaptComputerDriverArgs('drag', args, driver)).toThrow('capture-bound');
    const { capture_id: _captureId, ...expected } = args;
    expect(adaptComputerDriverArgs('drag', args, driver, { desktopCaptureValidated: true })).toEqual(expected);
  });
  it('preserves Markdown evidence diffs only for drivers advertising since', () => {
    const input = { pid: 1, window_id: 2, include_screenshot: false, tree_format: 'markdown', since: 'latest' };
    const modern = new Map<string, ComputerDriverToolSchema>([['get_window_state', {
      properties: { pid: {}, window_id: {}, include_screenshot: {}, tree_format: {}, since: {} },
      additionalProperties: false,
    }]]);
    expect(adaptComputerDriverArgs('get_window_state', input, modern)).toEqual(input);
    expect(adaptComputerDriverArgs('get_window_state', input, schemas)).not.toHaveProperty('since');
  });
  it('preserves driver credentials and rejects missing observation provenance', () => {
    const args = {
      pid: 1,
      window_id: 2,
      element_index: 3,
      snapshot_id: 's01234567',
      element_token: 'opaque:untouched',
      delivery_mode: 'background',
    };
    expect(adaptComputerDriverArgs('click', args, schemas)).toEqual(args);
    expect(() => adaptComputerDriverArgs('click', { pid: 1, element_index: 3 }, schemas)).toThrow(
      'fresh driver snapshot_id',
    );
  });
  it('uses the real screenshot switch and bounded traversal without mutating caller input', () => {
    const args = { pid: 1, window_id: 2, capture_mode: 'ax' };
    expect(adaptComputerDriverArgs('get_window_state', args, schemas)).toEqual({
      pid: 1,
      window_id: 2,
      include_screenshot: false,
      max_elements: 200,
      max_depth: 15,
    });
    expect(args.capture_mode).toBe('ax');
    expect(
      adaptComputerDriverArgs(
        'get_window_state',
        { ...args, include_screenshot: true, max_elements: 500 },
        schemas,
      ),
    ).toMatchObject({ include_screenshot: true, max_elements: 500 });
  });
  it('preserves legacy SOM and maps an explicit new screenshot flag for old drivers', () => {
    const legacy = new Map([['get_window_state', { properties: { capture_mode: {} } }]]);
    expect(adaptComputerDriverArgs('get_window_state', { capture_mode: 'som' }, legacy)).toEqual({
      capture_mode: 'som',
    });
    expect(
      adaptComputerDriverArgs('get_window_state', { include_screenshot: false }, legacy),
    ).toEqual({ capture_mode: 'ax' });
  });
  it('addresses token-only drivers with the observed row and asks for structured elements', () => {
    const tokenOnly = new Map<string, ComputerDriverToolSchema>([
      ['click', { properties: { pid: {}, window_id: {}, element_token: {} }, additionalProperties: false }],
      ['get_window_state', {
        properties: { pid: {}, window_id: {}, include_screenshot: {}, max_elements: {}, max_depth: {}, tree_format: {} },
        required: ['pid', 'window_id'],
        additionalProperties: false,
      }],
    ]);
    expect(adaptComputerDriverArgs('click', {
      pid: 1, window_id: 2, element_index: 5, snapshot_id: 's0000002d',
    }, tokenOnly)).toEqual({ pid: 1, window_id: 2, element_token: 's0000002d:5' });
    expect(adaptComputerDriverArgs('click', {
      pid: 1, window_id: 2, element_index: 5, element_token: 's0000002d:5', snapshot_id: 's0000002d',
    }, tokenOnly)).toEqual({ pid: 1, window_id: 2, element_token: 's0000002d:5' });
    expect(() => adaptComputerDriverArgs('click', { pid: 1, window_id: 2, element_index: 5 }, tokenOnly))
      .toThrow(expect.objectContaining({
        code: 'STALE_SNAPSHOT',
        message: expect.stringContaining('fresh snapshot_id or element_token'),
      }));
    const snapshotScoped = new Map<string, ComputerDriverToolSchema>([
      ['click', { properties: { pid: {}, window_id: {}, element_index: {}, snapshot_id: {} }, additionalProperties: false }],
    ]);
    expect(() => adaptComputerDriverArgs('click', { pid: 1, window_id: 2, element_index: 5 }, snapshotScoped))
      .toThrow(expect.objectContaining({
        code: 'STALE_SNAPSHOT',
        message: expect.stringContaining('fresh driver snapshot_id or element_token'),
      }));
    expect(adaptComputerDriverArgs('get_window_state', { pid: 1, window_id: 2 }, tokenOnly))
      .toMatchObject({ tree_format: 'both' });
    expect(adaptComputerDriverArgs('get_window_state', { pid: 1, window_id: 2, tree_format: 'markdown' }, tokenOnly))
      .toMatchObject({ tree_format: 'markdown' });
    expect(adaptComputerDriverArgs('get_window_state', { pid: 1, window_id: 2, tree_format: 'markdown' }, schemas))
      .not.toHaveProperty('tree_format');
  });
  it('preserves scroll coordinates or rejects an older driver without them', () => {
    const point = { pid: 1, window_id: 2, x: 1055.5, y: 609, direction: 'down', delivery_mode: 'foreground' };
    const current = new Map<string, ComputerDriverToolSchema>([['scroll', {
      properties: { pid: {}, window_id: {}, x: {}, y: {}, direction: {}, delivery_mode: {} },
      additionalProperties: false,
    }]]);
    expect(adaptComputerDriverArgs('scroll', point, current)).toEqual(point);
    const older = new Map<string, ComputerDriverToolSchema>([['scroll', {
      properties: { pid: {}, window_id: {}, direction: {}, delivery_mode: {} },
      additionalProperties: false,
    }]]);
    expect(() => adaptComputerDriverArgs('scroll', point, older)).toThrow('does not accept x');
  });

  it('forwards post_action_wait only when the driver advertises it and silently keeps the default otherwise', () => {
    const advertised = new Map([['click', {
      properties: { pid: {}, window_id: {}, element_token: {}, post_action_wait: {} },
      additionalProperties: false,
    }]]);
    expect(adaptComputerDriverArgs('click', {
      pid: 1, window_id: 2, element_token: 's01234567:0', post_action_wait: 'none',
    }, advertised)).toEqual({
      pid: 1, window_id: 2, element_token: 's01234567:0', post_action_wait: 'none',
    });
    const older = new Map([['click', {
      properties: { pid: {}, window_id: {}, element_token: {} },
      additionalProperties: false,
    }]]);
    expect(adaptComputerDriverArgs('click', {
      pid: 1, window_id: 2, element_token: 's01234567:0', post_action_wait: 'none',
    }, older)).toEqual({ pid: 1, window_id: 2, element_token: 's01234567:0' });
    const openSchema = new Map([['click', { additionalProperties: true }]]);
    expect(adaptComputerDriverArgs('click', {
      pid: 1, window_id: 2, element_token: 's01234567:0', post_action_wait: 'none',
    }, openSchema)).toEqual({ pid: 1, window_id: 2, element_token: 's01234567:0' });
  });

  it('rejects unavailable tools and incompatible arguments before dispatch', () => {
    expect(() => adaptComputerDriverArgs('missing', {}, schemas)).toThrow('does not advertise');
    expect(() => adaptComputerDriverArgs('list_windows', {}, new Map())).toThrow(expect.objectContaining({
      code: 'COMPUTER_DRIVER_INCOMPATIBLE',
      message: expect.stringMatching(/does not advertise list_windows[\s\S]*request the window list again to re-probe[\s\S]*update or reinstall a compatible driver/i),
    }));
    expect(() => adaptComputerDriverArgs('missing', {}, new Map()))
      .toThrow('Installed driver does not advertise missing. Check the driver installation/version.');
    const olderClick = new Map([['click', {
      properties: { pid: {}, window_id: {}, element_index: {}, snapshot_id: {} },
      additionalProperties: false,
    }]]);
    expect(adaptComputerDriverArgs('click', {
      pid: 1,
      window_id: 2,
      element_index: 3,
      snapshot_id: 's01234567',
      delivery_mode: 'background',
    }, olderClick)).toEqual({
      pid: 1,
      window_id: 2,
      element_index: 3,
      snapshot_id: 's01234567',
    });
    expect(() => adaptComputerDriverArgs('click', {
      pid: 1,
      window_id: 2,
      element_index: 3,
      snapshot_id: 's01234567',
      unsupported: true,
    }, olderClick)).toThrow('does not accept unsupported');
    expect(() =>
      adaptComputerDriverArgs('verify_state', { pid: 1, window_id: 2 }, schemas),
    ).toThrow('requires expect');
  });
  it('negotiates optional cursor decoration against the advertised schema', () => {
    const legacyInput = {
      cursor_id: 'session',
      cursor_icon: 'arrow',
      cursor_color: '#DF0C27',
    };
    const v038 = new Map<string, ComputerDriverToolSchema>([
      ['set_agent_cursor_motion', {
        properties: { arc_flow: {}, style: {}, timing: {} },
        additionalProperties: false,
      }],
    ]);
    expect(selectAdvertisedComputerDriverArgs('set_agent_cursor_motion', legacyInput, v038)).toBeNull();
    expect(selectAdvertisedComputerDriverArgs('set_agent_cursor_style', legacyInput, v038)).toBeNull();

    const compatible = new Map<string, ComputerDriverToolSchema>([
      ['set_agent_cursor_motion', {
        properties: { cursor_color: {} },
        additionalProperties: false,
      }],
    ]);
    expect(selectAdvertisedComputerDriverArgs('set_agent_cursor_motion', legacyInput, compatible))
      .toEqual({ cursor_color: '#DF0C27' });

    const permissive = new Map<string, ComputerDriverToolSchema>([
      ['set_agent_cursor_motion', { additionalProperties: true }],
    ]);
    expect(selectAdvertisedComputerDriverArgs('set_agent_cursor_motion', legacyInput, permissive))
      .toEqual(legacyInput);
  });
});
