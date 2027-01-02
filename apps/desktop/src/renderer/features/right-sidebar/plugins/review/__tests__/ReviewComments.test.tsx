// @vitest-environment jsdom
import { act, fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { ReviewComments, useAddReviewComment } from '../ReviewComments';
import { sendReviewMessage, useReviewSender } from '../reviewSender';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

function Files() {
  const add = useAddReviewComment();
  return <>{['src/a.ts', 'test/b.ts'].map(path => (
    <button key={path} onClick={() => add?.(path === 'src/a.ts'
      ? { path, side: 'new', start: 2, end: 3, code: ' raw\ncode' }
      : { path, side: 'old', start: 9, end: 9, code: 'old line' })}>{path}</button>
  ))}</>;
}

function Task({ id, send }: { id: string; send: (message: string) => Promise<boolean> }) {
  useReviewSender(id, null, send);
  return <ReviewComments sessionId={id} deviceId={null}><Files /></ReviewComments>;
}

const button = (name: string | RegExp) => screen.getByRole('button', { name });
const click = (name: string | RegExp) => fireEvent.click(button(name));
const edit = (value: string) => fireEvent.change(screen.getByRole('textbox'), { target: { value } });
const toggle = () => click('chat.browserComment.count');
const submit = () => click('rightSidebar.review.sendComments');

it('collapses cross-file drafts into summaries and opens only the selected or newly added comment', () => {
  const send = vi.fn(async () => true);
  const view = render(<Task id="one" send={send} />);
  click('src/a.ts');
  edit('first\nsecond line');
  click('test/b.ts');
  expect(screen.getByRole('textbox')).toBe(document.activeElement);
  expect(screen.getByRole('textbox')).toHaveProperty('value', '');
  expect(screen.getByText('old line')).toBeTruthy();
  edit('second');
  toggle();
  expect(button('chat.browserComment.count').textContent).toContain('2');
  expect(button('chat.browserComment.count').getAttribute('aria-expanded')).toBe('false');
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.queryByText('old line')).toBeNull();
  expect(screen.queryByText('second')).toBeNull();
  view.rerender(<Task id="two" send={send} />);
  expect(screen.queryByText('second')).toBeNull();
  click('src/a.ts');
  edit('other task');
  view.rerender(<Task id="one" send={send} />);
  expect(screen.queryByRole('textbox')).toBeNull();
  toggle();
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.getByText('first second line')).toBeTruthy();
  expect(screen.getByText('second')).toBeTruthy();
  click(/^src\/a\.ts .*L2-3/);
  expect(screen.getByRole('textbox')).toHaveProperty('value', 'first\nsecond line');
  expect(screen.getByText('raw code')).toBeTruthy();
  edit('edited');
  click(/^src\/a\.ts .*L2-3/);
  expect(screen.getByText('edited')).toBeTruthy();
  toggle();
  click('src/a.ts');
  expect(screen.getByRole('textbox')).toHaveProperty('value', '');
  expect(button('rightSidebar.review.sendComments')).toHaveProperty('disabled', true);
  fireEvent.click(screen.getAllByRole('button', { name: /removeComment/ })[2]);
  expect(screen.getByText('edited')).toBeTruthy();
  click(/removeComment test\/b\.ts/);
  expect(button('chat.browserComment.count').textContent).toContain('1');
  click(/removeComment src\/a\.ts/);
  expect(screen.queryByRole('checkbox')).toBeNull();
  view.rerender(<Task id="two" send={send} />);
  expect(screen.getByRole('textbox')).toHaveProperty('value', 'other task');
});

it('retries complete drafts, respects clear and retains edits made while sending across tasks', async () => {
  const send = vi.fn(async (_message: string) => false);
  const view = render(<Task id="send" send={send} />);
  click('src/a.ts');
  edit('first');
  click('test/b.ts');
  edit('second');
  click(/^src\/a\.ts /);
  edit('edited\nmore');
  toggle();
  toggle();
  await act(async () => { submit(); submit(); });
  expect(send).toHaveBeenCalledTimes(1);
  const message = 'rightSidebar.review.requestChanges\n\n'
    + 'src/a.ts (rightSidebar.review.newSide) L2-3\n raw\ncode\nedited\nmore\n\n'
    + 'test/b.ts (rightSidebar.review.oldSide) L9\nold line\nsecond';
  expect(send.mock.calls[0][0]).toBe(message);
  expect(screen.getByRole('alert').textContent).toBe('rightSidebar.review.commentFailed');
  expect(screen.getByText('edited more')).toBeTruthy();
  expect(screen.getByText('second')).toBeTruthy();
  fireEvent.click(screen.getByRole('checkbox'));
  send.mockResolvedValueOnce(true);
  await act(async () => { submit(); });
  expect(send.mock.calls[1][0]).toBe(message);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByText('edited more')).toBeTruthy();
  expect(screen.getByText('second')).toBeTruthy();
  fireEvent.click(screen.getByRole('checkbox'));
  let accept!: (accepted: boolean) => void;
  send.mockImplementationOnce(() => new Promise(resolve => { accept = resolve; }));
  submit();
  expect(screen.getByRole('checkbox')).toHaveProperty('disabled', true);
  expect(button('rightSidebar.review.sendComments')).toHaveProperty('disabled', true);
  click(/^test\/b\.ts /);
  edit('later');
  view.rerender(<Task id="other" send={send} />);
  await act(async () => accept(true));
  expect(screen.queryByRole('textbox')).toBeNull();
  view.rerender(<Task id="send" send={send} />);
  expect(screen.getByRole('textbox')).toHaveProperty('value', 'later');
  expect(screen.queryByText('edited more')).toBeNull();
  send.mockResolvedValueOnce(true);
  await act(async () => { submit(); });
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.queryByRole('checkbox')).toBeNull();
});

it.each(['onRemoteAccepted', 'onRemoteInputRejected', 'onRemoteOptimisticFailure'] as const)(
  'waits for %s after optimistic enqueue',
  async event => {
    let finish!: () => void;
    const settled = vi.fn();
    const sent = sendReviewMessage(true, async callbacks => {
      finish = callbacks[event]!;
      return true;
    }).then(settled);
    await act(async () => {});
    expect(settled).not.toHaveBeenCalled();
    finish();
    await sent;
    expect(settled).toHaveBeenCalledWith(event === 'onRemoteAccepted');
  },
);

it('isolates comment drafts per repository within the same session', () => {
  const send = vi.fn(async () => true);
  function AddButton() {
    const add = useAddReviewComment();
    return (
      <button type="button" onClick={() => add?.({ path: 'index.ts', side: 'new', start: 1, end: 1, code: 'x' })}>
        add-comment
      </button>
    );
  }
  function Task({ repoPath }: { repoPath: string | null }) {
    useReviewSender('same-session', null, send);
    return (
      <ReviewComments sessionId="same-session" deviceId={null} repoPath={repoPath}>
        <AddButton />
      </ReviewComments>
    );
  }
  const view = render(<Task repoPath="frontend" />);
  fireEvent.click(screen.getByText('add-comment'));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'frontend note' } });
  expect(screen.getByText(/frontend\/index\.ts/)).toBeTruthy();

  view.rerender(<Task repoPath="backend" />);
  expect(screen.queryByRole('textbox')).toBeNull();

  view.rerender(<Task repoPath="frontend" />);
  expect(screen.getByRole('textbox')).toHaveProperty('value', 'frontend note');
});
