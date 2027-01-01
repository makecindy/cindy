import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const layouts = process.argv.slice(2);
if (!layouts.length) throw new Error('Usage: node tools/verify-room-wallpaper.mjs <uitest-layout.json> [...]');

function* visibleRows(node) {
  if (String(node.attributes?.visible) === 'false') return;
  if (node.attributes?.id?.startsWith('room-body-')) yield node;
  for (const child of node.children ?? []) yield* visibleRows(child);
}

for (const file of layouts) {
  const rows = [...visibleRows(JSON.parse(readFileSync(file, 'utf8')))];
  assert.ok(rows.length, 'Open a conversation with visible messages before dumping the layout');
  for (const [index, row] of rows.entries()) {
    const contentId = row.attributes.id.replace('room-body-', 'room-content-');
    const content = row.children?.find(child => child.attributes.id === contentId);
    assert.ok(content, `Missing message content in row ${index + 1}`);
    for (const layer of [row, content]) {
      assert.match(layer.attributes.backgroundColor, /^#00[0-9a-f]{6}$/i, `Opaque message wrapper in row ${index + 1}`);
    }
  }
  console.log(`Verified transparent wrappers for ${rows.length} visible room messages`);
}
