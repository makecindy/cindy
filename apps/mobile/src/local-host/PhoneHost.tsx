import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { createInbox } from './inbox';
import { createHistoryDiskIO } from '@/session/historyDiskStoreExpo';
import { randomUUID } from 'expo-crypto';
import { fetch as expoFetch } from 'expo/fetch';
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { useAuth } from '@/auth/AuthContext';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { getActiveMobileSessionRealm } from '@/config/env';
import { loadConfig, phoneKey, resolveModel, saveConfig } from './config';
import { type PhoneModel, runPhoneTurn } from './runtime';
import { recoverTasks, retainedTasks, transcript, updateTurn, type PhoneTask, type PhoneTurnRecord } from './tasks';
import { Platform } from 'react-native';
import { control } from './control';

let disk: ReturnType<typeof createHistoryDiskIO> | undefined;
const history = () => disk ??= createHistoryDiskIO('history-views-v1/phone', { storage: 'document' });

async function persist(key: string, tasks: PhoneTask[]) {
  const retained = retainedTasks(tasks);
  await history().write(key, JSON.stringify(retained));
  return retained;
}

function useHost(scope: string) {
  const auth = useAuth();
  const link = useDeviceLinkActions();
  const owner = useRef(getMobileAuthOwner()).current;
  const [tasks, setTasks] = useState<PhoneTask[]>([]);
  const [config, setConfig] = useState<PhoneModel | null>(null);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState(false);
  const [sendingReceipt, setSendingReceipt] = useState(false);
  const [running, setRunning] = useState('');
  const [key, setKey] = useState('');
  const active = useRef<AbortController | null>(null);
  const mounted = useRef(false);
  const saving = useRef(false);

  useEffect(() => {
    let current = true;
    mounted.current = true;
    const unsubscribe = subscribeMobileAuthOwner(() => {
      if (!isMobileAuthOwnerCurrent(owner)) active.current?.abort();
    });
    void phoneKey(scope).then(async storageKey => {
      const [data, saved] = await Promise.all([history().read(storageKey), loadConfig(storageKey)]);
      if (!current || !isMobileAuthOwnerCurrent(owner)) return;
      const recovered = retainedTasks(recoverTasks(data));
      if (data && JSON.stringify(recovered) !== data) await persist(storageKey, recovered);
      if (!current || !isMobileAuthOwnerCurrent(owner)) return;
      setTasks(recovered);
      setConfig(saved);
      setKey(storageKey);
      setReady(true);
    }).catch(() => { if (current) setError(true); });
    return () => {
      mounted.current = current = false;
      unsubscribe();
      active.current?.abort();
    };
  }, [owner, scope]);

  function current() {
    return mounted.current && ready && isMobileAuthOwnerCurrent(owner);
  }

  async function save(next: PhoneModel | null) {
    if (!current() || saving.current || active.current) return false;
    saving.current = true;
    try {
      await saveConfig(key, next);
      if (!current()) return false;
      setConfig(next);
      setError(false);
      return true;
    } catch {
      setError(true);
      return false;
    } finally {
      saving.current = false;
    }
  }

  async function remove(id: string) {
    if (!current() || active.current || saving.current) return;
    saving.current = true;
    try {
      const next = tasks.filter(task => task.id !== id);
      await persist(key, next);
      if (current()) setTasks(next);
    } catch {
      setError(true);
    } finally {
      saving.current = false;
    }
  }

  async function returnResult(task: PhoneTask, record: PhoneTurnRecord) {
    const source = task.source;
    if (!source || !current() || source.acknowledged) return task;
    const inbox = createInbox(link, source.deviceId);
    await inbox.report(source.jobId, record.state === 'done' ? record.answer : null);
    return { ...task, source: { ...source, acknowledged: true } };
  }

  async function retryReceipt(task: PhoneTask) {
    if (!current() || active.current || saving.current || !task.source) return;
    saving.current = true;
    setSendingReceipt(true);
    try {
      const updated = await returnResult(task, task.turns[0]);
      if (!current()) return;
      const next = tasks.map(item => item.id === task.id ? updated : item);
      await persist(key, next);
      if (current()) { setTasks(next); setError(false); }
      return true;
    } catch {
      return false;
    } finally {
      saving.current = false;
      if (current()) setSendingReceipt(false);
    }
  }

  async function send(task: PhoneTask, question: string) {
    if (!current() || !config || !question.trim() || active.current || saving.current) return;
    const inbound = task.source && !task.turns.length ? task.source : undefined;
    if (inbound && tasks.some(item => item.source?.deviceId === inbound.deviceId && item.source.jobId === inbound.jobId)) return;
    if (inbound) task = { id: task.id, turns: [] };
    const controller = new AbortController();
    const { signal } = controller;
    const runId = randomUUID();
    active.current = controller;
    setRunning(task.id);
    setError(false);
    const turn: PhoneTurnRecord = { question, answer: '', state: 'running', time: Date.now(), tools: [] };
    const display = () => {
      if (current() && active.current === controller) setTasks(updateTurn(tasks, task, turn));
    };
    async function write() {
      if (!current()) return;
      const next = await persist(key, updateTurn(tasks, task, turn));
      if (current()) setTasks(next);
    }
    function check() {
      if (!current() || active.current !== controller || signal.aborted) throw new Error('CANCELLED');
    }
    const cancel = () => control?.cancel(runId);
    signal.addEventListener('abort', cancel, { once: true });
    display();
    try {
      check();
      if (inbound) {
        await createInbox(link, inbound.deviceId).accept(inbound.jobId);
        task = { ...task, source: inbound };
        check();
      }
      await write();
      check();
      const [model, { phoneTools }] = await Promise.all([
        resolveModel(auth, config, check, signal), import('./tools'),
      ]);
      check();
      turn.answer = await runPhoneTurn({
        model, signal, text: question, history: transcript(task), tools: phoneTools(runId, signal, check),
        fetch: (url, init) => {
          check();
          return expoFetch(url, { ...init, redirect: 'error' });
        },
        onText: text => { turn.answer = text; display(); },
        onTool: name => { turn.tools.push(name); display(); },
      });
      check();
      turn.state = 'done';
    } catch {
      turn.state = signal.aborted ? 'stopped' : 'failed';
    } finally {
      signal.removeEventListener('abort', cancel);
      cancel();
      display();
      try {
        await write();
        if (inbound && task.source && current()) {
          const reported = await returnResult(task, turn).catch(() => null);
          if (reported) {
            task = reported;
            await write();
          }
        }
      } catch {
        if (current()) setError(true);
      }
      active.current = null;
      if (current()) setRunning('');
    }
    return turn;
  }

  return { tasks, config, save, remove, send, retryReceipt, ready, running, sendingReceipt, error, stop: () => active.current?.abort() };
}

const Host = createContext<ReturnType<typeof useHost> | null>(null);

export function PhoneHostProvider({ children }: { children: ReactNode }) {
  const { user, accountGeneration } = useAuth();
  const scope = JSON.stringify([getActiveMobileSessionRealm(), user?.id]);
  if (!user?.id || Platform.OS === 'web') return children;
  return <AccountHost key={scope + accountGeneration} scope={scope}>{children}</AccountHost>;
}

function AccountHost({ scope, children }: { scope: string; children: ReactNode }) {
  const host = useHost(scope);
  return <Host.Provider value={host}>{children}</Host.Provider>;
}

export const usePhoneHost = () => useContext(Host);
