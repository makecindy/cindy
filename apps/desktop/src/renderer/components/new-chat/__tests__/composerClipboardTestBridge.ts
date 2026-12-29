import { ComposerClipboardStore, type ComposerClipboardBridge } from '../../../../shared/composerClipboard';

export interface TestComposerClipboard extends ComposerClipboardBridge {
  store: ComposerClipboardStore;
}

export function createTestComposerClipboard(from?: TestComposerClipboard): TestComposerClipboard {
  const store = new ComposerClipboardStore();
  from?.store.list().forEach((entry) => store.add(entry));
  return {
    store,
    prepare: () => {},
    register: (kind, content) => {
      const id = crypto.randomUUID().replaceAll('-', '');
      return store.add({ id, kind, content, createdAt: Date.now() }) ? id : null;
    },
    resolve: (kind, id) => store.resolve(kind, id),
  };
}

export class TestDataTransfer {
  readonly items: never[] = [];
  readonly files: never[] = [];
  effectAllowed = 'uninitialized';
  dropEffect = 'none';
  private readonly values: Map<string, string>;

  constructor(values: Record<string, string> = {}) {
    this.values = new Map(Object.entries(values));
  }

  get types(): string[] {
    return [...this.values.keys()];
  }

  getData(type: string): string {
    return this.values.get(type) ?? '';
  }

  setData(type: string, value: string): void {
    this.values.set(type, value);
  }

  clearData(): void {
    this.values.clear();
  }

  setDragImage(): void {}
}
