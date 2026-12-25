import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadFeishuSdk } from '../sdk.js';

beforeAll(async () => {
  await loadFeishuSdk();
});

const larkMocks = vi.hoisted(() => ({
  request: vi.fn<(payload: Record<string, unknown>) => Promise<unknown>>(),
}));
const downloadMock = vi.hoisted(() => vi.fn());

vi.mock('@larksuiteoapi/node-sdk', () => ({
  Client: class {
    request = larkMocks.request;
    im = { v1: {} };
  },
  Domain: { Feishu: 'feishu-domain', Lark: 'lark-domain' },
}));

vi.mock('../moduleScope.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../moduleScope.js')>()),
  getLog: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import * as outbound from '../outbound.js';
import { FeishuIM } from '../index.js';

function read(messageId = 'om_image') {
  return FeishuIM.prototype.readHistoryImages.call(
    { downloadMessageAttachments: downloadMock } as unknown as FeishuIM,
    messageId,
    'oc_chat',
    'omt_topic',
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  outbound.unbindClient();
  outbound.bindClient({ appId: 'cli_test', appSecret: 'secret', service: 'feishu' });
  larkMocks.request.mockResolvedValue({
    code: 0,
    data: {
      items: [
        {
          message_id: 'om_image',
          chat_id: 'oc_chat',
          thread_id: 'omt_topic',
          msg_type: 'image',
          body: { content: JSON.stringify({ image_key: 'img_key' }) },
        },
      ],
    },
  });
  downloadMock.mockResolvedValue({
    attachments: [{ url: 'cindy-media://image' }],
    unsupported: [],
  });
});

describe('native message image lookup', () => {
  it('passes the exact resource owner to the existing downloader', async () => {
    expect(await read()).toEqual([{ url: 'cindy-media://image' }]);
    expect(downloadMock).toHaveBeenCalledWith('om_image', [
      { kind: 'image', imageKey: 'img_key', messageId: 'om_image' },
    ]);
  });

  it('expands cross-chat and nested merge_forward messages and downloads via outer messageId', async () => {
    larkMocks.request.mockResolvedValueOnce({
      code: 0,
      data: {
        items: [
          {
            message_id: 'om_bundle',
            chat_id: 'oc_chat',
            thread_id: 'omt_topic',
            msg_type: 'merge_forward',
            body: { content: 'Merged and Forwarded Message' },
          },
          {
            message_id: 'om_child_img',
            upper_message_id: 'om_bundle',
            chat_id: 'oc_other',
            msg_type: 'image',
            body: { content: JSON.stringify({ image_key: 'img_direct' }) },
          },
          {
            message_id: 'om_child_post',
            upper_message_id: 'om_bundle',
            chat_id: 'oc_other',
            msg_type: 'post',
            body: { content: JSON.stringify({ title: '报告', content: [[{ tag: 'img', image_key: 'img_post' }]] }) },
          },
          {
            message_id: 'om_nested',
            upper_message_id: 'om_bundle',
            chat_id: 'oc_other',
            msg_type: 'merge_forward',
            body: { content: 'Merged and Forwarded Message' },
          },
          {
            message_id: 'om_deep_img',
            upper_message_id: 'om_nested',
            chat_id: 'oc_third',
            msg_type: 'image',
            body: { content: JSON.stringify({ image_key: 'img_deep' }) },
          },
          {
            message_id: 'om_child_png_file',
            upper_message_id: 'om_bundle',
            chat_id: 'oc_other',
            msg_type: 'file',
            body: { content: JSON.stringify({ file_key: 'file_png', file_name: 'shot.png' }) },
          },
          {
            message_id: 'om_child_pdf_file',
            upper_message_id: 'om_bundle',
            chat_id: 'oc_other',
            msg_type: 'file',
            body: { content: JSON.stringify({ file_key: 'file_pdf', file_name: 'doc.pdf' }) },
          },
          {
            message_id: 'om_extra_img',
            upper_message_id: 'om_bundle',
            chat_id: 'oc_other',
            msg_type: 'image',
            body: { content: JSON.stringify({ image_key: 'img_5th_capped' }) },
          },
        ],
      },
    });

    expect(await read('om_bundle')).toEqual([{ url: 'cindy-media://image' }]);
    expect(larkMocks.request).toHaveBeenCalledTimes(1);
    expect(downloadMock).toHaveBeenCalledWith('om_bundle', [
      { kind: 'image', imageKey: 'img_direct', messageId: 'om_bundle' },
      { kind: 'image', imageKey: 'img_post', messageId: 'om_bundle' },
      { kind: 'image', imageKey: 'img_deep', messageId: 'om_bundle' },
      { kind: 'file', fileKey: 'file_png', fileName: 'shot.png', messageId: 'om_bundle' },
    ]);
  });

  it('fetches deeper nested merge_forward children when omitted and binds images to outer messageId', async () => {
    larkMocks.request
      .mockResolvedValueOnce({
        code: 0,
        data: {
          items: [
            {
              message_id: 'om_bundle',
              chat_id: 'oc_chat',
              thread_id: 'omt_topic',
              msg_type: 'merge_forward',
              body: { content: 'Merged and Forwarded Message' },
            },
            {
              message_id: 'om_nested',
              upper_message_id: 'om_bundle',
              chat_id: 'oc_other',
              msg_type: 'merge_forward',
              body: { content: 'Merged and Forwarded Message' },
            },
          ],
        },
      })
      .mockResolvedValueOnce({
        code: 0,
        data: {
          items: [
            { message_id: 'om_nested', chat_id: 'oc_other', msg_type: 'merge_forward' },
            {
              message_id: 'om_deep_img',
              upper_message_id: 'om_nested',
              chat_id: 'oc_other',
              msg_type: 'image',
              body: { content: JSON.stringify({ image_key: 'img_from_nested_fetch' }) },
            },
          ],
        },
      });

    expect(await read('om_bundle')).toEqual([{ url: 'cindy-media://image' }]);
    expect(downloadMock).toHaveBeenCalledWith('om_bundle', [
      { kind: 'image', imageKey: 'img_from_nested_fetch', messageId: 'om_bundle' },
    ]);
  });

  it('stops expanding un-inlined nested merge_forward envelopes once 4 matching images are collected', async () => {
    larkMocks.request.mockResolvedValueOnce({
      code: 0,
      data: {
        items: [
          {
            message_id: 'om_bundle',
            chat_id: 'oc_chat',
            thread_id: 'omt_topic',
            msg_type: 'merge_forward',
            body: { content: 'Merged and Forwarded Message' },
          },
          {
            message_id: 'om_pdf',
            upper_message_id: 'om_bundle',
            chat_id: 'oc_other',
            msg_type: 'file',
            body: { content: JSON.stringify({ file_key: 'file_pdf', file_name: 'doc.pdf' }) },
          },
          ...Array.from({ length: 4 }, (_, i) => ({
            message_id: `om_img_${i + 1}`,
            upper_message_id: 'om_bundle',
            chat_id: 'oc_other',
            msg_type: 'image',
            body: { content: JSON.stringify({ image_key: `img_${i + 1}` }) },
          })),
          {
            message_id: 'om_trailing_nested',
            upper_message_id: 'om_bundle',
            chat_id: 'oc_other',
            msg_type: 'merge_forward',
            body: { content: 'Merged and Forwarded Message' },
          },
        ],
      },
    });

    expect(await read('om_bundle')).toEqual([{ url: 'cindy-media://image' }]);
    expect(larkMocks.request).toHaveBeenCalledTimes(1);
    expect(downloadMock).toHaveBeenCalledWith(
      'om_bundle',
      Array.from({ length: 4 }, (_, i) => ({
        kind: 'image',
        imageKey: `img_${i + 1}`,
        messageId: 'om_bundle',
      })),
    );
  });

  it('stops both nested and outer reads when a fetched post fills the image limit', async () => {
    const imageKeys = ['img_1', 'img_2', 'img_3', 'img_4', 'img_extra'];
    const nested = (message_id: string, upper_message_id: string) => ({
      message_id, upper_message_id, msg_type: 'merge_forward', chat_id: 'oc_other',
    });
    larkMocks.request
      .mockResolvedValueOnce({ code: 0, data: { items: [
        { message_id: 'om_bundle', chat_id: 'oc_chat', thread_id: 'omt_topic', msg_type: 'merge_forward' },
        nested('om_first', 'om_bundle'),
        nested('om_outer_tail', 'om_bundle'),
      ] } })
      .mockResolvedValueOnce({ code: 0, data: { items: [
        {
          message_id: 'om_post', upper_message_id: 'om_first', msg_type: 'post',
          body: { content: JSON.stringify({ content: [imageKeys.map(image_key => ({ tag: 'img', image_key }))] }) },
        },
        nested('om_inner_tail', 'om_first'),
      ] } });

    await read('om_bundle');
    expect(larkMocks.request.mock.calls.map(([request]) => request.url)).toEqual([
      'open-apis/im/v1/messages/om_bundle',
      'open-apis/im/v1/messages/om_first',
    ]);
    expect(downloadMock).toHaveBeenCalledWith(
      'om_bundle',
      imageKeys.slice(0, 4).map(imageKey => ({ kind: 'image', imageKey, messageId: 'om_bundle' })),
    );
  });

  it.each([
    { chat_id: 'other', thread_id: 'omt_topic' },
    { chat_id: 'oc_chat', thread_id: '' },
    { chat_id: 'oc_chat', thread_id: 'omt_topic', deleted: true },
  ])('rejects inaccessible source %j before downloading', async (source) => {
    larkMocks.request.mockResolvedValueOnce({
      code: 0,
      data: {
        items: [
          {
            message_id: 'om_image',
            ...source,
            msg_type: 'image',
            body: { content: '{"image_key":"img"}' },
          },
        ],
      },
    });
    expect(await read()).toEqual([]);
    expect(downloadMock).not.toHaveBeenCalled();
  });

  it('rejects inaccessible merge_forward envelope outside the requested chat/topic', async () => {
    larkMocks.request.mockResolvedValueOnce({
      code: 0,
      data: {
        items: [
          {
            message_id: 'om_bundle',
            chat_id: 'oc_chat',
            thread_id: '',
            msg_type: 'merge_forward',
            body: { content: 'Merged and Forwarded Message' },
          },
          {
            message_id: 'om_child',
            upper_message_id: 'om_bundle',
            msg_type: 'image',
            body: { content: '{"image_key":"img_child"}' },
          },
        ],
      },
    });
    expect(await read('om_bundle')).toEqual([]);
    expect(downloadMock).not.toHaveBeenCalled();
  });

  it.each(['metadata', 'download'])('rejects connection replacement during %s', async (phase) => {
    if (phase === 'metadata') {
      larkMocks.request.mockImplementationOnce(async () => {
        outbound.forgetBoundAccount();
        return { code: 0, data: { items: [] } };
      });
    } else {
      downloadMock.mockImplementationOnce(async () => {
        outbound.forgetBoundAccount();
        return { attachments: [], unsupported: [] };
      });
    }
    await expect(read()).rejects.toThrow('HISTORY_CONNECTION_CHANGED');
  });
});

describe('native message file lookup', () => {
  const readFiles = (messageId: string) => FeishuIM.prototype.readHistoryFiles.call(
    { downloadMessageAttachments: downloadMock } as unknown as FeishuIM, messageId, 'oc_chat', 'omt_topic',
  );
  const item = (overrides: Record<string, unknown> = {}) => ({
    message_id: 'om_file', chat_id: 'oc_chat', thread_id: 'omt_topic', msg_type: 'file',
    body: { content: JSON.stringify({ file_key: 'file_wav', file_name: 'take.wav' }) }, ...overrides,
  });

  it('downloads a file from the exact chat and topic, and reports what could not be fetched', async () => {
    larkMocks.request.mockResolvedValueOnce({ code: 0, data: { items: [item()] } });
    const downloaded = { attachments: [], unsupported: [{ type: 'oversize', label: 'take.wav' }] };
    downloadMock.mockResolvedValueOnce(downloaded);
    expect(await readFiles('om_file')).toEqual(downloaded);
    expect(downloadMock).toHaveBeenCalledWith('om_file', [
      { kind: 'file', fileKey: 'file_wav', fileName: 'take.wav', messageId: 'om_file' },
    ]);
  });

  it.each([{ chat_id: 'other' }, { thread_id: '' }, { deleted: true }])(
    'does not download a file from an inaccessible source %j', async (source) => {
      larkMocks.request.mockResolvedValueOnce({ code: 0, data: { items: [item(source)] } });
      expect(await readFiles('om_file')).toEqual({ attachments: [], unsupported: [] });
      expect(downloadMock).not.toHaveBeenCalled();
    },
  );

  it('leaves image messages to the image reader', async () => {
    expect(await readFiles('om_image')).toEqual({ attachments: [], unsupported: [] });
    expect(downloadMock).not.toHaveBeenCalled();
  });

  it('rejects a connection replaced during the download', async () => {
    larkMocks.request.mockResolvedValueOnce({ code: 0, data: { items: [item()] } });
    downloadMock.mockImplementationOnce(async () => {
      outbound.forgetBoundAccount();
      return { attachments: [], unsupported: [] };
    });
    await expect(readFiles('om_file')).rejects.toThrow('HISTORY_CONNECTION_CHANGED');
  });
});
