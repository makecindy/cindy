import { mimeForExt } from './blobStore.desktop.js';
import { ingestMedia } from './ingest.js';
import { publishImageWith } from './publishImageCore.js';
import { captureMediaRefCompensationScope } from './refCompensationJournal.desktop.js';

type PublishImageArguments = Parameters<typeof publishImageWith> extends [unknown, ...infer Rest] ? Rest : never;

export const publishImage = (...args: PublishImageArguments) =>
  publishImageWith({ mimeForExt, ingestMedia, captureMediaRefCompensationScope }, ...args);
