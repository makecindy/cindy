import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localDbText } from '../../desktop/src/main/localDb/hostUiText.ts';
import { configureUiText } from '../../desktop/src/main/uiText.ts';
import { bindHostUiText } from './ui-text.ts';

test('the database startup failure follows the system language once the Host binds its copy', t => {
  t.after(() => configureUiText((_key, fallback) => fallback));
  assert.equal(localDbText('localDbFatal.schemaLease.title'), 'Local database is in use', 'unbound: the English fallback');
  bindHostUiText(() => ['zh-CN']);
  assert.equal(localDbText('localDbFatal.schemaLease.title'), '本地数据暂时无法打开');
});
