import { describe, expect, it } from 'vitest';
import { COMPUTER_TOOLS } from '@cindy/mcps/computer';
import driver085 from './fixtures/cua-driver-0.85.0.json';
import driver086 from './fixtures/cua-driver-0.86.0.json';
import { adaptComputerDriverArgs, type ComputerDriverToolSchema } from '../computer-contract.js';
import {
  buildDesktopOverview,
  isVerifiedComputerDriverVersion,
  resolveComputerDriverRequest,
} from '../computer-driver-compat.js';

const schemasOf = (fixture: { tools: Array<{ name: string; inputSchema: unknown }> }) => new Map(
  fixture.tools.map((tool) => [tool.name, tool.inputSchema as ComputerDriverToolSchema]),
);
const previous = schemasOf(driver085);
const current = schemasOf(driver086);
const window = { pid: 42, window_id: 7 };
const session = 'driver-session';
const HOST_ONLY = ['status', 'check_permissions', 'run_steps', 'replay_trajectory', 'get_accessibility_tree', 'zoom'];

describe('Computer Use driver compatibility', () => {
  it.each([['0.85.0', previous], ['0.86.0', current]] as const)('reaches an advertised %s tool for every Cindy tool', (_version, schemas) => {
    const args: Record<string, Record<string, unknown>> = { hotkey: { ...window, keys: ['cmd', 'c'] } };
    const missing = COMPUTER_TOOLS.map((tool) => tool.name)
      .filter((name) => !HOST_ONLY.includes(name))
      .filter((name) => !schemas.has(resolveComputerDriverRequest(name, args[name] ?? {}, schemas).name));
    expect(missing).toEqual([]);
  });

  it.each([
    ['double_click', { ...window, element_token: 's1:3', session }, 'click', { ...window, element_token: 's1:3', session, count: 2 }],
    ['right_click', { ...window, x: 4, y: 5, modifier: ['shift'], session }, 'click', { ...window, x: 4, y: 5, modifier: ['shift'], session, button: 'right' }],
    ['hotkey', { ...window, keys: ['Cmd', 'shift', 'c'], delivery_mode: 'background', session }, 'press_key', { ...window, key: 'c', modifiers: ['cmd', 'shift'], delivery_mode: 'background', session }],
    ['hotkey', { ...window, keys: ['cmd+shift', '4'] }, 'press_key', { ...window, key: '4', modifiers: ['cmd', 'shift'] }],
    ['move_cursor', { x: 10, y: 20, cursor_id: session, session }, 'click', { x: 10, y: 20, session, button: 'none' }],
    ['get_screen_size', {}, 'get_desktop_state', { metadata_only: 'display' }],
    ['get_cursor_position', {}, 'get_desktop_state', { metadata_only: 'pointer' }],
  ])('sends %s through its 0.86 replacement', (name, input, tool, expected) => {
    const request = resolveComputerDriverRequest(name, input, current);
    expect(request.name).toBe(tool);
    expect(adaptComputerDriverArgs(request.name, request.args, current)).toEqual(expected);
    expect(resolveComputerDriverRequest(name, input, previous)).toEqual({ name, args: input });
  });

  it.each([[['cmd', 'shift']], [['cmd', 'a', 'b']], [[]]])('refuses the shortcut %j instead of guessing its key', (keys) => {
    expect(() => resolveComputerDriverRequest('hotkey', { ...window, keys }, current))
      .toThrow(expect.objectContaining({ code: 'INVALID_ARGS', outcomeUnknown: false }));
  });

  it('never turns a cursor move into a press on a driver without a hover button', () => {
    const schemas = new Map([['click', { properties: { button: { enum: ['left', 'right', 'middle'] }, x: {}, y: {} } }]]);
    const request = resolveComputerDriverRequest('move_cursor', { x: 1, y: 2 }, schemas);
    expect(request.name).toBe('move_cursor');
    expect(() => adaptComputerDriverArgs(request.name, request.args, schemas)).toThrow('does not advertise move_cursor');
  });

  it('holds background updates at the last verified driver series', () => {
    expect(['0.7.0', '0.85.0', '0.86.0', '0.86.9'].every(isVerifiedComputerDriverVersion)).toBe(true);
    expect(['0.87.0', '1.0.0'].some(isVerifiedComputerDriverVersion)).toBe(false);
  });

  it('builds the desktop overview from running apps and on-screen windows', () => {
    const frame = { bounds: {}, z_index: 1 };
    expect(buildDesktopOverview(
      { apps: [
        { pid: 9, name: 'Notes', bundle_id: 'com.apple.Notes', running: true, active: false },
        { pid: 0, name: 'Chess', bundle_id: 'com.apple.Chess', running: false, active: false },
      ] },
      { windows: [
        { ...frame, window_id: 3, pid: 9, app_name: 'Notes', title: 'Ideas', is_on_screen: true },
        { ...frame, window_id: 4, pid: 9, app_name: 'Notes', title: 'Hidden', is_on_screen: false },
      ] },
    )).toEqual({
      apps: [{ pid: 9, name: 'Notes', bundle_id: 'com.apple.Notes' }],
      windows: [{ window_id: 3, pid: 9, app_name: 'Notes', title: 'Ideas' }],
    });
    expect(buildDesktopOverview({ code: 'refused' }, { windows: [] })).toBeUndefined();
  });
});
