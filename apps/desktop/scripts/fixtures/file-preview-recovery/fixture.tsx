import { mountPage, subscription } from '../../ui-page/harness';
import { FileBodyView } from '../../../src/renderer/features/cc-agent/workdir-browse/FileBodyView';
import { useFileContent } from '../../../src/renderer/features/cc-agent/workdir-browse/hooks/useFileContent';

const workdir = '/fixture';
const relPath = 'gallery/sunrise.png';
let reads = 0;

function Preview() {
  const { content } = useFileContent(workdir, relPath);
  return <FileBodyView workdir={workdir} relPath={relPath} content={content} />;
}

mountPage({
  route: '/',
  host: {
    fileBrowser: {
      onEvent: subscription('file-tree'),
      readFile: async () => ++reads === 1
        ? { ok: false, code: 'READ_FAILED', message: '图片暂时不可读' }
        : { ok: false, code: 'BINARY_FILE' },
      stat: async () => ({ relPath, type: 'file', size: 24576, mtimeMs: 1767225600000 }),
    },
  },
  render: () => <Preview />,
});
