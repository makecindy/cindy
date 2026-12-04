import './fixture';
import { registerHost } from '../../ui-page/harness/host';
import { setDataOwnerGeneration } from '../../../src/renderer/contexts/dataOwnerGeneration';

setDataOwnerGeneration('fixture-owner', 1);
const receiver = window as unknown as { receiveFinalReceipt(v: unknown): Promise<void>;
  __uiPage: { ctx: { data: { recordingId: string } } } };
registerHost({
  performanceTrace: {
    replyReceiptActive: () => true,
    replyReceiptRecordingId: () => receiver.__uiPage.ctx.data.recordingId,
    replyReceipt: (value: unknown) => {
      void receiver.receiveFinalReceipt(value);
      return true;
    },
    events: () => {},
  },
});
