import { describe, expect, it } from 'vitest';
import { videoSettlementTask } from '../gatewayVideoSettlementObservation.js';

const input = {
  owner: 'owner-a', baseUrl: 'https://gateway.example/v1', path: '/v1/videos/{taskId}',
  method: 'GET' as const, taskId: 'task-1', model: 'vendor/video',
};

describe('video settlement task identity', () => {
  it('binds a task id in the path or in one exact query parameter', () => {
    expect(videoSettlementTask(input)).toEqual({
      owner: 'owner-a', taskId: 'task-1', gatewayOrigin: 'https://gateway.example', pollPath: '/v1/videos/task-1',
    });
    expect(videoSettlementTask({ ...input, path: '/tasks?task_ids={taskId}' })).toEqual({
      owner: 'owner-a', taskId: 'task-1', gatewayOrigin: 'https://gateway.example', pollPath: '/tasks?task_ids=task-1',
    });
    expect(videoSettlementTask({ ...input, path: '/models/{model}/tasks?task.id={taskId}' })?.pollPath)
      .toBe('/models/vendor%2Fvideo/tasks?task.id=task-1');
  });

  it('keeps different tasks on one query route distinct and encodes reserved characters', () => {
    const paths = ['task-1', 'task-2', 'a&b=c#d?e/f'].map(taskId =>
      videoSettlementTask({ ...input, path: '/tasks?task_ids={taskId}', taskId })?.pollPath);
    expect(paths).toEqual(['/tasks?task_ids=task-1', '/tasks?task_ids=task-2', '/tasks?task_ids=a%26b%3Dc%23d%3Fe%2Ff']);
  });

  it.each([
    '/tasks?task_ids={taskId}&limit=1',
    '/tasks?limit=1&task_ids={taskId}',
    '/tasks?task_ids=prefix-{taskId}',
    '/tasks?task_ids={taskId},{taskId}',
    '/tasks?task_ids={taskId}#part',
    '/tasks?{taskId}',
    '/tasks?={taskId}',
    '/tasks?task ids={taskId}',
    `/tasks?${'a'.repeat(65)}={taskId}`,
    '/tasks?task_ids={taskId}?x=1',
    '/tasks/{taskId}?task_ids={taskId}',
    '/tasks/{taskId}?expand=1',
    '/a/../tasks?task_ids={taskId}',
    '/a\\tasks?task_ids={taskId}',
    '/tasks#x?task_ids={taskId}',
    '//outside.example/tasks?task_ids={taskId}',
    '/tasks/{taskId}#part',
  ])('refuses to register the ambiguous route %s', path => {
    expect(videoSettlementTask({ ...input, path })).toBeNull();
  });

  it('requires an owner, a task id and a GET lookup for query routes too', () => {
    const query = { ...input, path: '/tasks?task_ids={taskId}' };
    expect(videoSettlementTask({ ...query, owner: null })).toBeNull();
    expect(videoSettlementTask({ ...query, taskId: '' })).toBeNull();
    expect(videoSettlementTask({ ...query, method: 'POST' })).toBeNull();
  });
});
