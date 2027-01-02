// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import path from 'node:path';

import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/lib/logger', () => ({ createLogger: () => ({ warn: vi.fn() }) }));
vi.mock('../UnrenderablePlaceholder', () => ({ UnrenderablePlaceholder: () => <div>unrenderable</div> }));

import { DrawioPreview } from '../DrawioPreview';

interface DrawioWindow {
  Graph: { sanitizeLink(link: string): string | null; sanitizeHtml(html: string): string };
  GraphViewer: { createViewerForElement: (element: HTMLElement) => unknown };
}

const viewerFile = path.resolve(__dirname, '../../../../vendor/drawio/viewer-static.min.js');

afterEach(cleanup);

it('limits diagram links to web, mail and in-diagram targets', async () => {
  const drawio = window as unknown as DrawioWindow;
  const draw = vi.fn();
  const append = vi.spyOn(document.head, 'appendChild').mockImplementation((node) => {
    append.mockRestore();
    new Function(`${readFileSync(viewerFile, 'utf8')}\nObject.assign(window, { Graph, GraphViewer });`)();
    drawio.GraphViewer.createViewerForElement = draw;
    (node as HTMLScriptElement).onload?.(new Event('load'));
    return node;
  });
  render(<DrawioPreview workdir="/work" relPath="a.drawio" xmlContent="<mxfile/>" size={9} mtimeMs={1} />);
  await waitFor(() => expect(draw).toHaveBeenCalledOnce());

  for (const link of [
    'https://example.com/docs?q=1#top', 'http://example.com/', 'mailto:help@example.com',
    'data:page/id,page-2', 'data:action/json,{"actions":[]}', '#section', 'notes/readme.html',
  ]) {
    expect(drawio.Graph.sanitizeLink(link), link).toBe(link);
  }
  for (const link of [
    new URL('file:///docs/report.html').toString(), 'FILE:/docs/report.html', ' file:///docs/report.html',
    'data:text/html,hello', 'custom-app://open', 'java\nscript:void(0)', 'blob:null/1',
  ]) {
    expect(drawio.Graph.sanitizeLink(link), link).toBeNull();
  }

  const label = drawio.Graph.sanitizeHtml(
    '<a href="custom-app://open" target="_blank">Go</a><img src="data:image/png;base64,AA==" width="20"><font color="#ff0000" face="Courier New">Red</font>',
  );
  expect(label).not.toContain('custom-app');
  expect(label).toContain('src="data:image/png;base64,AA=="');
  expect(label).toContain('width="20"');
  expect(label).toContain('color="#ff0000"');
  expect(label).toContain('face="Courier New"');
});
