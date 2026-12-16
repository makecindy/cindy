import assert from 'node:assert/strict';

export default {
  name: 'zen-density', entry: './zen-density-fixture.tsx', viewport: { width: 640, height: 720 },
  real: 'answersOnlyProjection projectAnswersOnly/projectDensityStandard row filtering, theme and globals.css',
  notCovered: 'MessageStream streaming grouping, the settings panel control, host storage and remote devices',
  cases: {
    default: { about: 'Minimal: only personal messages, final answers and confirmations survive; machine letters, receipts and work rows vanish without placeholders', data: { tier: 'minimal' } },
    standard: { about: 'Standard: machine letters and receipts fold away but the collapsible work rows stay visible', data: { tier: 'standard' } },
    detailed: { about: 'Detailed: the full timeline renders every row', data: { tier: 'detailed' } },
  },
  async check(page, ui) {
    const count = (kind) => page.locator(`[data-density-row="${kind}"]`).count();
    const machineLetters = await count('machine-letter');
    const workRows = await count('work');
    const users = await count('user');
    const assistants = await count('assistant');
    if (ui.case === 'default') {
      assert.equal(machineLetters, 0, 'minimal hides machine letters entirely');
      assert.equal(workRows, 0, 'minimal hides work rows entirely');
      assert.equal(assistants, 2, 'minimal keeps the final answer and the steer answer');
      assert.equal(users, 2, 'minimal keeps the question and the human steer');
      assert.equal(await count('ask_user'), 1, 'minimal keeps pending confirmations');
    } else if (ui.case === 'standard') {
      assert.equal(machineLetters, 0, 'standard folds machine letters into work rows');
      assert.equal(workRows, 3, 'standard keeps every work row visible');
      assert.equal(assistants, 2, 'standard drops machine receipts but keeps personal answers');
    } else {
      assert.equal(machineLetters, 3, 'detailed renders all machine letters');
      assert.equal(workRows, 3, 'detailed renders all work rows');
      assert.ok(assistants >= 5, 'detailed renders every receipt');
    }
  },
};
