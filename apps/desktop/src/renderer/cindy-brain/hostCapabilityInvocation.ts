import type { GhostDirectiveSegment } from './ghostCommand';

export interface HostCapabilitySelection {
  capability: string;
  ghostId: string;
  name: string;
}

export interface HostCapabilityDirectiveDisplay extends HostCapabilitySelection {
  kind: 'host-capability';
  route: string;
  raw: string;
}


export function hostCapabilityDirectiveSegments(
  selection: HostCapabilitySelection & { route?: string },
): GhostDirectiveSegment[] {
  const route = selection.route ?? selection.capability;
  return [
    { text: '[Cindy Host 能力] 用户显式选择了「', injected: false },
    { text: selection.name, injected: true },
    { text: '」(capability: ', injected: false },
    { text: selection.capability, injected: true },
    { text: ', plugin id: ', injected: false },
    { text: selection.ghostId, injected: true },
    { text: ', route: ', injected: false },
    { text: route, injected: true },
    {
      text:
        ')。必须使用 Cindy Host 的上述 route 完成本请求；这是 Host 能力，不是普通插件命令，' +
        '不要通过 ghost_call 调用。',
      injected: false,
    },
  ];
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const P1 = '\u0001';
const P2 = '\u0002';
const P3 = '\u0003';
const P4 = '\u0004';

const HOST_CAPABILITY_DIRECTIVE_RE = new RegExp(
  `\\n\\n(${escapeRegExp(
    hostCapabilityDirectiveSegments({ capability: P1, name: P2, ghostId: P3, route: P4 })
      .map((segment) => segment.text)
      .join(''),
  )
    .replace(P1, '([^,)]+?)')
    .replace(P2, '(.+?)')
    .replace(P3, '([^,)]+?)')
    .replace(P4, '([^,)]+?)')})$`,
);

export function splitHostCapabilityDirective(
  content: string,
): { body: string; directive: HostCapabilityDirectiveDisplay } | null {
  const match = HOST_CAPABILITY_DIRECTIVE_RE.exec(content);
  if (!match) return null;
  return {
    body: content.slice(0, match.index),
    directive: {
      kind: 'host-capability',
      raw: match[1],
      name: match[2],
      capability: match[3],
      ghostId: match[4],
      route: match[5],
    },
  };
}
