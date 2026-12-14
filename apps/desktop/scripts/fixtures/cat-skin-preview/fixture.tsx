import { mountPage } from '../../ui-page/harness';
import { WinterMascot } from '../../../src/renderer/components/xmas/WinterMascot';
import '../../../src/renderer/components/xmas/winter.css';

const skin = {
  name: '奶油三花',
  pattern: 'calico',
  fur: '#f4efe6',
  eye: '#8fae6b',
  collar: '#d8615c',
  accent: '#e39345',
  belly: '#fbf9f4',
  tag: '#e3e6ec',
};

void mountPage({
  route: '/cat-skin-preview',
  render: () => {
    localStorage.setItem('appearance.limitedAppearanceCatSkin', JSON.stringify(skin));
    return <div className="relative min-h-[520px] w-full bg-[var(--surface-base)] p-10" data-ui-page-subject>
      <div className="absolute inset-x-10 bottom-10 h-[150px] rounded-2xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-4">
        <WinterMascot busy={false} />
        <div className="mt-14 text-13 text-[var(--text-secondary)]">今天也一起写点东西吧…</div>
      </div>
    </div>;
  },
});
