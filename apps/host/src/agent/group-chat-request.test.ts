import assert from 'node:assert/strict';
import test from 'node:test';
import { ChatResponseError, chatGroupFailure } from '../../../desktop/src/main/maker-ipc/chatServerErrors.js';
import { createServerApiClient } from '../../../desktop/src/main/serverApiClient.js';
import { createHostGroupChatRequest } from './group-chat-request.js';

function sendRejectedMessage(code: string, status: number) {
  const endpoint = () => 'https://chat.invalid';
  const serverApi = createServerApiClient({
    fetch: async () => Response.json({ error: { code, message: 'private server detail' } }, { status }),
    auth: { getAccessToken: () => 'fixture', refresh: async () => true, invalidateSession: async () => {} },
    locale: () => 'en',
    log: { debug() {}, warn() {}, error() {} },
  });
  const request = createHostGroupChatRequest({ endpoint, serverApi });
  return request(endpoint(), '/conversations/group/messages', new AbortController().signal, 'POST', {});
}

for (const [code, status] of [
  ['TOPIC_LOCKED', 409],
  ['TOPIC_ROOT_DELETED', 409],
  ['TOPIC_POST_FORBIDDEN', 403],
  ['QUOTE_UNAVAILABLE', 400],
  ['MENTION_UNAVAILABLE', 400],
  ['ALL_HUMANS_MENTION_FORBIDDEN', 403],
  ['ALL_BOTS_MENTION_DISABLED', 403],
] as const) {
  test(`group message rejection preserves ${code}`, async () => {
    await assert.rejects(sendRejectedMessage(code, status), error => {
      assert.ok(error instanceof ChatResponseError);
      assert.equal(error.status, status);
      assert.deepEqual(chatGroupFailure(error), { ok: false, errorCode: code, message: code });
      return true;
    });
  });
}

test('group message rejection redacts unknown server codes and details', async () => {
  await assert.rejects(sendRejectedMessage('PRIVATE_SERVER_CODE', 403), error => {
    assert.ok(error instanceof ChatResponseError);
    assert.equal(error.message, 'HTTP_403');
    assert.equal(error.details, undefined);
    assert.equal(chatGroupFailure(error).errorCode, 'PERMISSION_DENIED');
    return true;
  });
});
