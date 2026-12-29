import type { CustomMcpInitializeIssue } from '../../shared/customMcp.js';
import { appServerRevision } from './host.js';
import { appServerRegistration, getMcpAppsHost, readAppServer } from './runtime.js';
import { createAppServerProxyFactory } from './serverProxy.js';

const issues = new WeakMap<object, { owner: object; revision: string; issue: CustomMcpInitializeIssue }>();
let notify: (() => void) | undefined;

export function setInitializeIssueListener(listener: () => void) {
  notify = listener;
}

export function readInitializeIssue(owner: object | null, id: string) {
  const registration = appServerRegistration(id);
  const entry = registration && issues.get(registration);
  if (!entry || entry.owner !== owner) return;
  const config = readAppServer(id);
  if (config && appServerRevision(config) === entry.revision) return entry.issue;
  issues.delete(registration);
}

export const createAppServerProxy = createAppServerProxyFactory({
  getMcpAppsHost, readAppServer, appServerRegistration,
  reportInitialize(owner, registration, id, revision, issue) {
    if (!registration || appServerRegistration(id) !== registration) return;
    const previous = issues.get(registration);
    if (issue) {
      if (previous?.owner === owner && previous.revision === revision &&
          previous.issue.category === issue.category && previous.issue.httpStatus === issue.httpStatus) return;
      issues.set(registration, { owner, revision, issue });
    } else if (!issues.delete(registration)) return;
    notify?.();
  },
});
