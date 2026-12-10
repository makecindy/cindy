import { useRef } from 'react';
import { Globe } from 'lucide-react';
import { ctx, mountPage, subscription } from '../../ui-page/harness';
import { SidebarTopNav } from '@/components/sidebar/SidebarTopNav';
import { GhostMainViewNavEntries } from '@/components/sidebar/GhostMainViewNavEntries';
import { DropdownMenu, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { AddTabDropdown } from '@/features/right-sidebar/AddTabDropdown';

const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><style>.mark{fill:#245766}@media(prefers-color-scheme:dark){.mark{fill:#8cdae8}}</style><path class="mark" fill-rule="evenodd" d="M12 1 23 12 12 23 1 12ZM12 7l-5 5 5 5 5-5Z"/></svg>';
const navIconDataUrl = 'data:image/svg+xml;base64,' + btoa(svg);
const ghosts = ['工作台', '素材库'].map((name, i) => ({
  manifest: { id: 'workspace' + i, name, mainView: { html: 'view.html', icon: 'globe' } },
  instanceKey: 'workspace' + i, namespace: null, enabled: true, approval: { state: 'approved' },
  defaultSidebarPlacement: i === 0 ? 'top' : undefined, navIconDataUrl,
}));

const motionSvg = (index: number) => '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><style>@keyframes spin{to{transform:rotate(360deg)}}.mark{transform-origin:12px 12px;animation:spin ' + (0.8 + index * .1) + 's linear infinite}</style><path class="mark" fill="#3b82f6" d="M12 1 23 12 12 23 1 12ZM12 7l-5 5 5 5 5-5Z" fill-rule="evenodd"/></svg>';
const motionStaticSvg = (index: number) => motionSvg(index).replace('@keyframes spin{to{transform:rotate(360deg)}}', '').replace('</svg>', '<style>*{animation:none!important;-webkit-animation:none!important}</style></svg>');
const motionGhosts = Array.from({ length: 5 }, (_, index) => ({
  ...ghosts[0], manifest: { ...ghosts[0].manifest, id: 'motion' + index, name: 'Motion ' + index },
  instanceKey: 'motion' + index,
  navIconDataUrl: 'data:image/svg+xml;base64,' + btoa(ctx.case === 'motion-static' ? motionStaticSvg(index) : motionSvg(index)),
  ...(ctx.case === 'motion-static' ? {} : { navIconStaticDataUrl: 'data:image/svg+xml;base64,' + btoa(motionStaticSvg(index)) }),
}));

function Tabs() {
  const anchor = useRef<HTMLButtonElement>(null);
  return <DropdownMenu open><DropdownMenuTrigger asChild><button ref={anchor}>＋</button></DropdownMenuTrigger>
    <AddTabDropdown open anchorRef={anchor} onClose={() => {}} menu={{ select() {}, items: [{
      kind: 'ghost:workspace0', labelKey: '', labelText: '工作台', descriptionKey: '',
      icon: Globe, navIconDataUrl, order: 0, enabled: true, disabled: false, busy: false, group: 'plugins',
    }] }} />
  </DropdownMenu>;
}

void mountPage({
  route: '/apps/workspace0',
  host: { ghosts: { listSync: () => ({ ghosts: ctx.case.startsWith('motion') ? motionGhosts : ghosts }), onChanged: subscription('ghosts.onChanged') } },
  render: ctx => <div style={ctx.case === 'custom' ? {
    '--sidebar-item-active': ctx.theme === 'dark' ? '0 0% 95%' : '0 0% 10%',
    '--chat-input-chip-bg': ctx.theme === 'dark' ? '#eee' : '#181818',
  } as React.CSSProperties : undefined} className="flex h-screen w-full gap-3 bg-sidebar p-4">
    {ctx.case.startsWith('motion') ? <div className="flex w-10 flex-col items-center"><GhostMainViewNavEntries variant="rail" /></div> : ctx.case === 'tabs' ? <Tabs /> : <>
      <div className="flex w-10 flex-col items-center"><GhostMainViewNavEntries variant="rail" /></div>
      <div className="w-64"><SidebarTopNav section="scrollable" /></div>
    </>}
  </div>,
});
