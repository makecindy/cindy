import { ingestMedia } from './ingest.js';
import { captureMediaRefCompensationScope, withMediaRefCompensation } from './refCompensationJournal.desktop.js';
import { createTaskImageDelivery } from './taskImageDeliveryCore.js';

export { TASK_IMAGE_MAX_BYTES, claudeScratchpadTempBase, claudeScratchpadPath, taskImageRoots, readTaskImage } from './taskImageDeliveryCore.js';
export const { materializeTaskImageText, materializeTaskImageTextResult, restoreTaskImageRows } = createTaskImageDelivery({
  ingestMedia: (...args) => ingestMedia(...args),
  captureMediaRefCompensationScope: () => captureMediaRefCompensationScope(),
  withMediaRefCompensation: input => withMediaRefCompensation(input),
});
