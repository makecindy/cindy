/**
 * Unit: production root navigation reset helper (dismissStackToRoot).
 * Rule: logout -> login must never leave [home, login] -> [home, home].
 * Minimum inputs: simulated root stack router with depth 1 vs depth > 1.
 */
import { describe, expect, it, vi } from 'vitest';
import { dismissStackToRoot } from '@/utils/navigationReset';

describe('dismissStackToRoot', () => {
  it('dismisses stacked routes before replace so logout -> login cannot create [home, home]', () => {
    const stack = ['home', 'settings'];
    const router = {
      canDismiss: vi.fn(() => stack.length > 1),
      dismissAll: vi.fn(() => { stack.splice(1); }),
      replace: vi.fn((href: string) => { stack[stack.length - 1] = href; }),
    };

    // Logout from [home, settings]
    dismissStackToRoot(router);
    router.replace('/login');
    expect(stack).toEqual(['/login']);
    expect(router.dismissAll).toHaveBeenCalledTimes(1);

    // Fresh login from ['/login'] (depth 1 -> no POP_TO_TOP warning)
    dismissStackToRoot(router);
    router.replace('/');
    expect(stack).toEqual(['/']);
    expect(router.dismissAll).toHaveBeenCalledTimes(1);
  });

  it('collapses an already-stacked login route before replacing with home', () => {
    const stack = ['home', '(auth)/login'];
    const router = {
      canDismiss: vi.fn(() => stack.length > 1),
      dismissAll: vi.fn(() => { stack.splice(1); }),
      replace: vi.fn((href: string) => { stack[stack.length - 1] = href; }),
    };

    dismissStackToRoot(router);
    router.replace('/');
    expect(stack).toEqual(['/']);
    expect(router.dismissAll).toHaveBeenCalledTimes(1);
  });

  it('is a safe no-op when router omits canDismiss or dismissAll', () => {
    expect(() => dismissStackToRoot({})).not.toThrow();
    expect(() => dismissStackToRoot({ canDismiss: () => true })).not.toThrow();
  });
});
