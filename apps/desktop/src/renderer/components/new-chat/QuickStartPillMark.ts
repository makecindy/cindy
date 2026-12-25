import { Mark, mergeAttributes } from '@tiptap/core';

export const QuickStartPillMark = Mark.create({
  name: 'quickStartPill',

  inclusive: false,

  priority: 50,

  addAttributes() {
    return {};
  },

  parseHTML() {
    return [{ tag: 'span[data-quick-start-pill]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      'span',
      mergeAttributes(HTMLAttributes, {
        class: 'quick-start-pill',
        'data-quick-start-pill': '',
      }),
      0,
    ];
  },
});
