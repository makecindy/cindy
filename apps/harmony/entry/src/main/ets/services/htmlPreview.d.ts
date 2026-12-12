import { Workspace } from './workspace';
export class HtmlPreview {
  constructor(workspace: Workspace, path: string, entry: string, visible: () => boolean);
  url: string;
  policy: string;
  permits(address: string, document: boolean): boolean;
  read(address: string, method: string): Promise<{ mime: string; data: string | ArrayBuffer }>;
  close(): void;
}
