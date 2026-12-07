import { describe, it, expect, beforeEach } from 'vitest';

import {
  saveDraft,
  getDraft,
  clearDraft,
} from '@/lib/composerDraftStore';
import type { AttachedFile } from '@/lib/fileTypes';

function makeAttachment(name: string): AttachedFile {
  return {
    id: `id-${name}`,
    name,
    path: `/tmp/${name}`,
    ext: '.png',
    size: 1234,
    category: 'image',
    mimeType: 'image/png',
    url: `xdt-image://A/${name}`,
    originalName: name,
  };
}

function simulateSessionSwitchEffect(args: {
  sessionId: string | undefined;
  prevSessionId: string | undefined;
  attachmentsRefAtSaveTime: AttachedFile[];
}): { restored: AttachedFile[] | undefined; newPrev: string | undefined } {
  const { sessionId, prevSessionId, attachmentsRefAtSaveTime } = args;

  if (prevSessionId && prevSessionId !== sessionId) {
    const existing = getDraft(prevSessionId);
    saveDraft(prevSessionId, {
      text: existing?.text ?? null,
      attachments: attachmentsRefAtSaveTime,
    });
  }

  let restored: AttachedFile[] | undefined;
  if (
    sessionId !== undefined &&
    prevSessionId !== undefined &&
    prevSessionId !== sessionId
  ) {
    const draft = getDraft(sessionId);
    restored = draft?.attachments ?? [];
  }

  return { restored, newPrev: sessionId };
}

beforeEach(() => {
  clearDraft('A');
  clearDraft('B');
});

describe('composer draft attachments — A → B → A 往返', () => {
  it('单一 writer:父级单独负责 save/restore 时,附件能完整往返', () => {
    let parentRef: AttachedFile[] = [];
    let parentPrev: string | undefined = undefined;

    let r = simulateSessionSwitchEffect({
      sessionId: 'A',
      prevSessionId: parentPrev,
      attachmentsRefAtSaveTime: parentRef,
    });
    parentPrev = r.newPrev;
    expect(r.restored).toBeUndefined();

    const files = [makeAttachment('a1.png'), makeAttachment('a2.png')];
    parentRef = files;

    r = simulateSessionSwitchEffect({
      sessionId: 'B',
      prevSessionId: parentPrev,
      attachmentsRefAtSaveTime: parentRef,
    });
    parentPrev = r.newPrev;
    expect(r.restored).toEqual([]);
    parentRef = r.restored ?? [];

    r = simulateSessionSwitchEffect({
      sessionId: 'A',
      prevSessionId: parentPrev,
      attachmentsRefAtSaveTime: parentRef,
    });
    parentPrev = r.newPrev;
    expect(r.restored).toEqual(files);
  });

  it('双 writer (修复前):child 先写空数组、parent 后写真实数组,parent 应胜出', () => {
    const childRef: AttachedFile[] = [];
    let childPrev: string | undefined = undefined;
    let parentRef: AttachedFile[] = [];
    let parentPrev: string | undefined = undefined;

    simulateSessionSwitchEffect({
      sessionId: 'A',
      prevSessionId: childPrev,
      attachmentsRefAtSaveTime: childRef,
    });
    childPrev = 'A';
    simulateSessionSwitchEffect({
      sessionId: 'A',
      prevSessionId: parentPrev,
      attachmentsRefAtSaveTime: parentRef,
    });
    parentPrev = 'A';

    const files = [makeAttachment('x.png')];
    parentRef = files;

    simulateSessionSwitchEffect({
      sessionId: 'B',
      prevSessionId: childPrev,
      attachmentsRefAtSaveTime: childRef,
    });
    childPrev = 'B';
    const rP = simulateSessionSwitchEffect({
      sessionId: 'B',
      prevSessionId: parentPrev,
      attachmentsRefAtSaveTime: parentRef,
    });
    parentPrev = 'B';
    parentRef = rP.restored ?? [];

    simulateSessionSwitchEffect({
      sessionId: 'A',
      prevSessionId: childPrev,
      attachmentsRefAtSaveTime: childRef,
    });
    childPrev = 'A';
    const rPBack = simulateSessionSwitchEffect({
      sessionId: 'A',
      prevSessionId: parentPrev,
      attachmentsRefAtSaveTime: parentRef,
    });
    parentPrev = 'A';

    expect(rPBack.restored).toEqual(files);
  });

  it('修复后:child 用 sessionId=undefined,完全不参与 save/restore', () => {
    const childRef: AttachedFile[] = [];
    let childPrev: string | undefined = undefined;
    let parentRef: AttachedFile[] = [];
    let parentPrev: string | undefined = undefined;

    simulateSessionSwitchEffect({
      sessionId: undefined,
      prevSessionId: childPrev,
      attachmentsRefAtSaveTime: childRef,
    });
    childPrev = undefined;
    simulateSessionSwitchEffect({
      sessionId: 'A',
      prevSessionId: parentPrev,
      attachmentsRefAtSaveTime: parentRef,
    });
    parentPrev = 'A';

    const files = [makeAttachment('y.png')];
    parentRef = files;

    simulateSessionSwitchEffect({
      sessionId: undefined,
      prevSessionId: childPrev,
      attachmentsRefAtSaveTime: childRef,
    });
    expect(getDraft('A')).toBeUndefined();

    const rP = simulateSessionSwitchEffect({
      sessionId: 'B',
      prevSessionId: parentPrev,
      attachmentsRefAtSaveTime: parentRef,
    });
    parentPrev = 'B';
    parentRef = rP.restored ?? [];
    expect(getDraft('A')?.attachments).toEqual(files);

    simulateSessionSwitchEffect({
      sessionId: undefined,
      prevSessionId: childPrev,
      attachmentsRefAtSaveTime: childRef,
    });
    const rPBack = simulateSessionSwitchEffect({
      sessionId: 'A',
      prevSessionId: parentPrev,
      attachmentsRefAtSaveTime: parentRef,
    });
    expect(rPBack.restored).toEqual(files);
  });

  it('FadeSwitcher 重挂路径:旧实例 cleanup 必须把附件落盘,新实例 mount 必须能 restore', () => {
    function simulateMount(sessionId: string): { setAttachments: (a: AttachedFile[]) => void; cleanup: () => void } {
      let current: AttachedFile[] = [];
      const restored = getDraft(sessionId);
      if (restored?.attachments && restored.attachments.length > 0) {
        current = restored.attachments;
      }
      return {
        setAttachments: (a) => { current = a; },
        cleanup: () => {
          const existing = getDraft(sessionId);
          saveDraft(sessionId, {
            text: existing?.text ?? null,
            attachments: current,
          });
        },
      };
    }

    const aInst1 = simulateMount('A');
    const files = [makeAttachment('drop.png')];
    aInst1.setAttachments(files);
    aInst1.cleanup();

    const bInst = simulateMount('B');
    expect(getDraft('A')?.attachments).toEqual(files);
    bInst.cleanup();

    const aInst2 = simulateMount('A');
    const restored = getDraft('A');
    expect(restored?.attachments).toEqual(files);
    aInst2.cleanup();
  });

  it('save 时保留 existing.text 不被 attachments writer 抹掉', () => {
    saveDraft('A', { text: { type: 'doc', content: [] } as never, attachments: [] });

    const parentRef: AttachedFile[] = [makeAttachment('z.png')];
    simulateSessionSwitchEffect({
      sessionId: 'B',
      prevSessionId: 'A',
      attachmentsRefAtSaveTime: parentRef,
    });

    const after = getDraft('A');
    expect(after?.text).not.toBeNull();
    expect(after?.attachments).toEqual(parentRef);
  });
});
