// @vitest-environment jsdom
import { act, fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { ReviewComments, useAddReviewComment } from '../ReviewComments';
import { sendReviewMessage, useReviewSender } from '../reviewSender';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

it('isolates drafts and clears only accepted, unchanged comments on request', async () => {
  const send = vi.fn(async (_message: string) => false);
  function Files() {
    const add = useAddReviewComment();
    return <>{['a', 'b'].map(path => <button key={path} onClick={() => add?.({
      path, side: 'new', start: 2, end: 3, code: ' raw\ncode',
    })}>{path}</button>)}</>;
  }
  function Task({ id }: { id: string }) {
    useReviewSender(id, null, send);
    return <ReviewComments sessionId={id} deviceId={null}><Files /></ReviewComments>;
  }
  const view = render(<Task id="one" />);
  const click = (name: string) => fireEvent.click(screen.getByText(name));
  const edit = (index: number, value: string) =>
    fireEvent.change(screen.getAllByRole('textbox')[index], { target: { value } });
  click('a');
  edit(0, 'first');
  click('b');
  edit(1, 'second');
  click('a');
  fireEvent.click(screen.getAllByRole('button', { name: /removeComment/ })[2]);
  view.rerender(<Task id="two" />);
  expect(screen.queryByRole('textbox')).toBeNull();
  view.rerender(<Task id="one" />);
  edit(0, 'edited');
  const submit = () => click('rightSidebar.review.sendComments');
  await act(async () => { submit(); submit(); });
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][0]).toMatch(/a.*2-3\n raw\ncode\nedited[\s\S]*b.*2-3\n raw\ncode\nsecond/);
  expect(screen.getAllByRole('textbox')).toHaveLength(2);
  fireEvent.click(screen.getByRole('checkbox'));
  send.mockResolvedValueOnce(true);
  await act(async () => { submit(); });
  expect(screen.getAllByRole('textbox')).toHaveLength(2);
  fireEvent.click(screen.getByRole('checkbox'));
  let accept!: (accepted: boolean) => void;
  send.mockImplementationOnce(() => new Promise(resolve => { accept = resolve; }));
  submit();
  edit(1, 'later');
  view.rerender(<Task id="two" />);
  await act(async () => accept(true));
  expect(screen.queryByRole('textbox')).toBeNull();
  view.rerender(<Task id="one" />);
  expect(screen.getByRole('textbox')).toHaveProperty('value', 'later');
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
