import { describe, expect, it } from 'vitest';
import { windowStateElements } from '../windowStateElements.js';

const REAL_MARKDOWN = [
  '- [0] AXWindow "Cindy Computer Use Smoke" [actions=[raise]]',
  '  - [1] AXWebArea "Cindy Computer Use Smoke"',
  '    - [4] AXStaticText = "Smoke message"',
  '    - [5] AXTextArea (Smoke message) [actions=[press]]',
  '    - [6] AXButton "Increment smoke count" [actions=[press]]',
  '  - [8] AXButton [actions=[press]]',
].join('\n');

describe('windowStateElements', () => {
  it('addresses the fixture controls by <snapshot_id>:row, as the model reads them', () => {
    const elements = windowStateElements({ snapshot_id: 's00000036', tree_markdown: REAL_MARKDOWN });
    expect(elements.find((e) => e.role === 'AXTextArea' && e.label === 'Smoke message')).toEqual({
      element_token: 's00000036:5',
      role: 'AXTextArea',
      label: 'Smoke message',
    });
    expect(elements.find((e) => e.role === 'AXButton' && e.label === 'Increment smoke count')?.element_token).toBe(
      's00000036:6',
    );
    expect(elements.find((e) => e.element_token === 's00000036:8')).toMatchObject({ role: 'AXButton', label: undefined });
  });

  it('reads Windows controls under the same smoke roles', () => {
    const elements = windowStateElements({
      snapshot_id: 's00000006',
      tree_markdown: [
        '- Window "Cindy Computer Use Smoke"',
        '    - [4] Document "Cindy Computer Use Smoke" [id=RootWebArea actions=[set_value,text,scroll]]',
        '      - Text "Computer Use regression fixture"',
        '      - [6] Edit "Smoke message" [id=message actions=[set_value,text]]',
        '      - [7] Button "Increment smoke count" [id=increment actions=[invoke]]',
      ].join('\n'),
    });
    expect(elements).toEqual([
      { element_token: 's00000006:4', role: 'Document', label: 'Cindy Computer Use Smoke' },
      { element_token: 's00000006:6', role: 'AXTextArea', label: 'Smoke message' },
      { element_token: 's00000006:7', role: 'AXButton', label: 'Increment smoke count' },
    ]);
  });

  it('falls back to elements when the Markdown tree is empty or absent', () => {
    const listed = [{ element_token: 'a:1', role: 'AXButton', label: 'OK' }];
    expect(windowStateElements({ snapshot_id: 's1', tree_markdown: '', elements: listed })).toEqual(listed);
    expect(windowStateElements({ elements: listed })).toEqual(listed);
    expect(windowStateElements(undefined)).toEqual([]);
  });
});
