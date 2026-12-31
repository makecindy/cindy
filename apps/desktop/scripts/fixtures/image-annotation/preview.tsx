import { useEffect, useState } from 'react';
import type { AnnotationMark } from '@cindy/maker-shared/image-annotation-marks';
import { mountPage } from '../../ui-page/harness';
import { ConfirmDialogProvider } from '../../../src/renderer/components/ui/confirm-dialog-provider';
import { ToastContainer } from '../../../src/renderer/components/ui/toast/ToastContainer';
import { ThumbnailStrip } from '../../../src/renderer/components/new-chat/ComposerAttachments';
import { ImageLightbox } from '../../../src/renderer/components/chat/ImageLightbox';
import { burnInAnnotations } from '../../../src/renderer/lib/annotationBurnIn';
import type { AttachedFile } from '../../../src/renderer/lib/fileTypes';

const FONT = '"Microsoft YaHei UI", system-ui, sans-serif';

function settingsScreenshot(dark: boolean): string {
  const canvas = document.createElement('canvas');
  canvas.width = 1920;
  canvas.height = 1200;
  const c = canvas.getContext('2d')!;
  const palette = dark
    ? {
        page: '#16181c',
        side: '#1d2025',
        card: '#23272e',
        line: '#343a44',
        text: '#eceef2',
        muted: '#9aa3b2',
      }
    : {
        page: '#f5f6f8',
        side: '#ffffff',
        card: '#ffffff',
        line: '#e2e5ea',
        text: '#1f2329',
        muted: '#7a828e',
      };
  const text = (value: string, x: number, y: number, size: number, color = palette.text) => {
    c.fillStyle = color;
    c.font = `${size}px ${FONT}`;
    c.fillText(value, x, y);
  };
  const box = (
    x: number,
    y: number,
    w: number,
    h: number,
    r: number,
    fill: string,
    stroke?: string,
  ) => {
    c.beginPath();
    c.roundRect(x, y, w, h, r);
    c.fillStyle = fill;
    c.fill();
    if (stroke) {
      c.strokeStyle = stroke;
      c.lineWidth = 2;
      c.stroke();
    }
  };
  c.fillStyle = palette.page;
  c.fillRect(0, 0, 1920, 1200);
  box(0, 0, 360, 1200, 0, palette.side, palette.line);
  text('账单中心', 48, 88, 34);
  ['概览', '发票', '付款方式', '用量明细', '团队成员'].forEach((label, i) => {
    if (i === 1) box(28, 138 + i * 72, 304, 56, 12, palette.page);
    text(label, 60, 176 + i * 72, 24, i === 1 ? palette.text : palette.muted);
  });
  text('发票', 432, 104, 44);
  text('最近 12 个月的发票与付款状态', 432, 148, 22, palette.muted);
  box(1560, 64, 288, 64, 14, '#2f6fed');
  text('导出全部', 1656, 105, 24, '#ffffff');
  [
    ['待付款', '¥ 12,480.00'],
    ['本月已付', '¥ 36,902.50'],
    ['逾期', '2 张'],
  ].forEach(([label, value], i) => {
    const x = 432 + i * 480;
    box(x, 196, 456, 168, 18, palette.card, palette.line);
    text(label!, x + 32, 252, 22, palette.muted);
    text(value!, x + 32, 320, 44, i === 2 ? '#d64545' : palette.text);
  });
  box(432, 404, 1416, 720, 18, palette.card, palette.line);
  ['编号', '开票日期', '金额', '状态'].forEach((label, i) =>
    text(label, 472 + i * 350, 460, 22, palette.muted),
  );
  for (let row = 0; row < 7; row++) {
    const y = 520 + row * 84;
    c.fillStyle = palette.line;
    c.fillRect(432, y - 32, 1416, 2);
    text(`INV-2026-0${row + 12}`, 472, y + 16, 24);
    text(`2026-1${row % 3}-0${row + 1}`, 822, y + 16, 24, palette.muted);
    text(`¥ ${(1280 + row * 733).toLocaleString('en-US')}.00`, 1172, y + 16, 24);
    const late = row === 2 || row === 5;
    box(1522, y - 14, 120, 44, 22, late ? '#fbe3e3' : '#e2f3e8');
    text(late ? '已逾期' : '已付款', 1546, y + 16, 22, late ? '#b32d2d' : '#1f7a43');
  }
  return canvas.toDataURL('image/png');
}

function phoneScreenshot(): string {
  const canvas = document.createElement('canvas');
  canvas.width = 1080;
  canvas.height = 2340;
  const c = canvas.getContext('2d')!;
  c.fillStyle = '#f3f1ec';
  c.fillRect(0, 0, 1080, 2340);
  c.fillStyle = '#22211f';
  c.font = `64px ${FONT}`;
  c.fillText('今天的待办', 72, 260);
  for (let i = 0; i < 9; i++) {
    c.beginPath();
    c.roundRect(56, 340 + i * 206, 968, 174, 36);
    c.fillStyle = '#ffffff';
    c.fill();
    c.fillStyle = '#22211f';
    c.font = `44px ${FONT}`;
    c.fillText(`第 ${i + 1} 项：核对报销单据`, 176, 446 + i * 206);
    c.beginPath();
    c.arc(118, 428 + i * 206, 26, 0, Math.PI * 2);
    c.strokeStyle = '#c9c4b8';
    c.lineWidth = 5;
    c.stroke();
  }
  return canvas.toDataURL('image/png');
}

const base64Of = (url: string) => url.slice(url.indexOf(',') + 1);

const HISTORY_MARKS: AnnotationMark[] = [
  {
    kind: 'rect',
    points: [
      { x: 0.72, y: 0.155 },
      { x: 0.968, y: 0.31 },
    ],
  },
  { kind: 'step', step: 1, points: [{ x: 0.72, y: 0.155 }] },
  { kind: 'text', text: '这里的数字不对', ink: 'blue', points: [{ x: 0.74, y: 0.33 }] },
];

function SentImage({ source, marks }: { source: string; marks: readonly AnnotationMark[] }) {
  const [sent, setSent] = useState<{ url: string; note: string } | null>(null);
  useEffect(() => {
    void burnInAnnotations({ base64: base64Of(source), mimeType: 'image/png' }, marks, undefined, {
      applyCrop: true,
    }).then((burned) => {
      setSent({
        url: URL.createObjectURL(burned.blob),
        note: JSON.stringify({ regions: burned.regions, crop: burned.crop ?? null }),
      });
    });
  }, [source, marks]);
  return sent ? (
    <img
      data-sent-image=""
      data-sent-note={sent.note}
      src={sent.url}
      alt=""
      className="block h-auto w-auto max-w-full"
    />
  ) : null;
}

function Fixture({ kind }: { kind: string }) {
  const [source] = useState(() =>
    kind === 'phone' ? phoneScreenshot() : settingsScreenshot(kind === 'dark-image'),
  );
  const [file, setFile] = useState<AttachedFile>(() => ({
    id: 'fixture-image',
    name: '账单页面.png',
    path: 'clipboard://fixture-image',
    ext: '.png',
    size: 482_133,
    category: 'image',
    mimeType: 'image/png',
    base64: base64Of(source),
  }));
  const [historyOpen, setHistoryOpen] = useState(kind === 'history');
  return (
    <ConfirmDialogProvider>
      <ToastContainer />
      <main className="flex min-h-screen flex-col items-center gap-6 bg-[var(--surface)] p-8 text-[var(--text-primary)]">
        {file.annotationStrokes ? (
          <SentImage source={source} marks={file.annotationStrokes} />
        ) : null}
        <div
          data-composer=""
          className="mt-auto w-full max-w-[720px] rounded-2xl border border-[var(--border-default)] p-4"
        >
          <ThumbnailStrip
            attachments={[file]}
            onRemove={() => {}}
            onUpdate={(_, patch) => setFile((current) => ({ ...current, ...patch }))}
          />
          <p className="mt-3 text-14 text-[var(--text-secondary)]">这一页有两处要改</p>
        </div>
        <output data-marks="" className="hidden">
          {JSON.stringify(file.annotationStrokes ?? null)}
        </output>
      </main>
      {historyOpen ? (
        <ImageLightbox
          src={source}
          filename="账单页面.png"
          initialStrokes={HISTORY_MARKS}
          onClose={() => setHistoryOpen(false)}
        />
      ) : null}
    </ConfirmDialogProvider>
  );
}

mountPage({
  route: '/',
  host: () => ({
    platform: 'win32',
    copyPngToClipboard: async ({ png }: { png: ArrayBuffer }) => {
      document.body.dataset.copiedBytes = String(png.byteLength);
      return { success: true };
    },
  }),
  render: (ctx) => <Fixture kind={ctx.case} />,
});
