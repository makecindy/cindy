/**
 * 文本／Mermaid 预览弹窗的按需加载入口。
 *
 * 两个弹窗都依赖 CodeMirror 编辑器与全部语言语法、highlight.js（生产构建约 1.7 MB），
 * 只在用户点开文件或图表放大弹窗时才用到。聊天消息、附件、工具卡片从这里引用它们，
 * 主窗口首屏及启动空闲期均不再预取这些分包（正文代码块高亮与正文 Mermaid 自动渲染
 * 走各自独立路径，不受影响）。调用方都是「打开时才挂载」，分包加载期间不渲染任何内容。
 */
import { lazy, Suspense, type ComponentProps } from 'react';
import type { TextLightbox as TextLightboxImpl } from './TextLightbox';
import type { MermaidLightbox as MermaidLightboxImpl } from './MermaidLightbox';

const loadTextLightbox = () => import('./TextLightbox');
const loadMermaidLightbox = () => import('./MermaidLightbox');

const LazyTextLightbox = lazy(() =>
  loadTextLightbox().then((module) => ({ default: module.TextLightbox })),
);
const LazyMermaidLightbox = lazy(() =>
  loadMermaidLightbox().then((module) => ({ default: module.MermaidLightbox })),
);

export function TextLightbox(props: ComponentProps<typeof TextLightboxImpl>) {
  return (
    <Suspense fallback={null}>
      <LazyTextLightbox {...props} />
    </Suspense>
  );
}

export function MermaidLightbox(props: ComponentProps<typeof MermaidLightboxImpl>) {
  return (
    <Suspense fallback={null}>
      <LazyMermaidLightbox {...props} />
    </Suspense>
  );
}
