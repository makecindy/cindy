import type { z } from 'zod';

export type AppActionRisk = 'read' | 'change' | 'confirm';

export interface AppActionDefinition<S extends z.ZodType = z.ZodType> {
  title: string;
  input: S;
  risk: AppActionRisk | ((args: z.infer<S>) => AppActionRisk);
  confirmSwitch?: string;
  timeoutMs?: number;
}

export function action<S extends z.ZodType>(
  title: string,
  risk: AppActionDefinition<S>['risk'],
  input: S,
  options: Pick<AppActionDefinition<S>, 'confirmSwitch' | 'timeoutMs'> = {},
): AppActionDefinition<S> {
  return { title, risk, input, ...options };
}

export type AppActionArgs<D> = D extends AppActionDefinition<infer S> ? z.infer<S> : never;
export type AppActionHandlers<T> = { [Id in keyof T]: (args: AppActionArgs<T[Id]>) => Promise<unknown> };

export function appActionConfirmKey(id: string, { confirmSwitch }: AppActionDefinition, args: Record<string, unknown>): string {
  return `appActions.${id}${ confirmSwitch ? args[confirmSwitch] ? '.on' : '.off' : ''}`;
}

export function appActionRisk(definition: AppActionDefinition, args: unknown): AppActionRisk {
  return typeof definition.risk === 'function' ? definition.risk(args) : definition.risk;
}
