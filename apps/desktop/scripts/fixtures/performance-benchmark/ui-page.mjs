import inherited from '../companion-message-actions/ui-page.mjs';
export default {
  name: 'performance-benchmark', entry: './fixture.tsx',
  viewport: { width: 1000, height: 700 },
  real: 'AssistantMessage and its production Markdown renderer, themes and fonts',
  notCovered: 'Full companion page, virtualized message list, agent/store/IPC/network, actual display FPS, Electron processes; component fixture only',
  stubs: inherited.stubs,
  cases: { default: { about: 'Empty performance fixture before synthetic actions' }, 'component-mount': { about: 'Mount actual companion message component' }, 'long-scroll': { about: 'Scroll fixed real message components' }, 'stream-deltas': { about: 'Fixed synthetic text increments through real message component' }, 'mount-cycles': { about: 'Unmount and remount real message components' } },
};
