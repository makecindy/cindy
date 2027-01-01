import { describe, expect, it } from 'vitest';
import { captureRoomForeground } from '../m8RoomForeground.js';

function windows() {
  let focused = 1;
  function make(id: number, role: 'main' | 'secondary') {
    const doc = { id, revision: 1, assertCurrent() { if (doc.revision !== 1) throw Error('RETIRED'); } };
    const sender = { id, mainFrame: {}, isFocused: () => focused === id, isDestroyed: () => false };
    return { sender, document: doc, role, visible: () => true, focusGeneration: 1 };
  }
  const first = make(1, 'main'), other = make(2, 'secondary');
  const current = (id: number) => id === 1 ? first : id === 2 ? other : null;
  return { first, other, current, focus(id: number) { focused = id; first.focusGeneration++; other.focusGeneration++; } };
}

describe('room window registration', () => {
  it('requires the original visible focused window throughout an activation', () => {
    const w = windows();
    const original = captureRoomForeground(w.first.document, w.current);
    const background = captureRoomForeground(w.other.document, w.current);
    original();
    expect(background).toThrow('FOREGROUND_REQUIRED');
    w.focus(2);
    expect(original).toThrow('FOREGROUND_REQUIRED');
    expect(background).toThrow('FOREGROUND_REQUIRED');
    const active = captureRoomForeground(w.other.document, w.current);
    active();
    w.other.visible = () => false;
    expect(active).toThrow('FOREGROUND_REQUIRED');
    w.focus(1);
    expect(original).toThrow('FOREGROUND_REQUIRED');
  });

  it('rejects a copied identity, frame replacement, registration replacement and document retirement', () => {
    const w = windows();
    const { document, sender } = w.first;
    expect(() => captureRoomForeground({ ...document }, w.current)).toThrow('DOCUMENT_CHANGED');
    const active = captureRoomForeground(document, w.current);
    sender.mainFrame = {};
    expect(active).toThrow('DOCUMENT_CHANGED');
    const next = captureRoomForeground(document, w.current);
    w.first.document = { ...document };
    expect(next).toThrow('DOCUMENT_CHANGED');
    const last = captureRoomForeground(w.first.document, w.current);
    document.revision++;
    expect(last).toThrow('RETIRED');
  });
});
