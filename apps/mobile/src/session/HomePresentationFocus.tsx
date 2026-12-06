import { NavigationActionContext } from '@/utils/NavigationActionContext';
import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import * as ReactNavigation from 'expo-router/react-navigation';
import type { NavigationContext as NavigationContextType, NavigationProvider as NavigationProviderType, NavigationRouteContext as NavigationRouteContextType } from 'expo-router/react-navigation';

// Sentinel routes for React Navigation's public NavigationProvider so retained
// subtrees hosted above <Stack> can control IsFocusedContext without touching
// internal expo-router exports: undefined inherits parent focus (true at root),
// while an unmatched key forces useIsRouteFocused() / useIsFocused() to false.
const FOCUSED_SENTINEL_ROUTE = { key: undefined, name: '' } as never;
const UNFOCUSED_SENTINEL_ROUTE = { key: '__cindy_presentation_unfocused__', name: '' } as never;
const FALLBACK_ROUTE_CONTEXT = createContext<React.ContextType<typeof NavigationRouteContextType>>(undefined);

function readNavigationExport<T>(name: string): T | undefined {
  return name in ReactNavigation
    ? (ReactNavigation as Record<string, unknown>)[name] as T
    : undefined;
}

function readNavigationFocused(navigation: React.ContextType<typeof NavigationContextType>): boolean {
  return typeof navigation?.isFocused === 'function' ? navigation.isFocused() : true;
}

/** A retained floating Home or root-hosted surface has its own visibility within
 * the focused route. Reuse existing useIsFocused / useFocusEffect gates for
 * roster, sync, subscriptions and looping animations by scoping both
 * NavigationContext and IsFocusedContext (via NavigationProvider), while
 * preserving the real route object and NavigationActionContext. */
export function HomePresentationFocus({ active, children }: { active: boolean; children: ReactNode }) {
  const { NavigationContext } = ReactNavigation;
  const NavigationRouteContext = readNavigationExport<typeof NavigationRouteContextType>('NavigationRouteContext');
  const NavigationProvider = readNavigationExport<typeof NavigationProviderType>('NavigationProvider');
  const navigation = useContext(NavigationContext);
  const route = useContext(NavigationRouteContext ?? FALLBACK_ROUTE_CONTEXT);
  const inheritedActionNavigation = useContext(NavigationActionContext);
  const activeRef = useRef(active);
  const [navFocus, setNavFocus] = useState(() => ({
    navigation,
    focused: readNavigationFocused(navigation),
  }));
  const routeFocused = navFocus.navigation === navigation
    ? navFocus.focused
    : readNavigationFocused(navigation);
  useEffect(() => {
    const currentFocused = readNavigationFocused(navigation);
    setNavFocus(prev => (
      prev.navigation === navigation && prev.focused === currentFocused
        ? prev
        : { navigation, focused: currentFocused }
    ));
    if (typeof navigation?.addListener !== 'function') return;
    const unsubFocus = navigation.addListener('focus', () => {
      setNavFocus(prev => (
        prev.navigation === navigation && prev.focused ? prev : { navigation, focused: true }
      ));
    });
    const unsubBlur = navigation.addListener('blur', () => {
      setNavFocus(prev => (
        prev.navigation === navigation && !prev.focused ? prev : { navigation, focused: false }
      ));
    });
    return () => {
      unsubFocus();
      unsubBlur();
    };
  }, [navigation]);
  const listeners = useMemo(() => ({
    focus: new Set<(event: { type: 'focus' | 'blur' }) => void>(),
    blur: new Set<(event: { type: 'focus' | 'blur' }) => void>(),
  }), []);
  const scopedNavigation = useMemo(() => {
    if (!navigation) return navigation;
    const scoped: typeof navigation = {
      ...navigation,
      isFocused: () => activeRef.current && readNavigationFocused(navigation),
      ...(typeof navigation.addListener === 'function'
        ? {
            addListener: (event, listener) => {
              if (event !== 'focus' && event !== 'blur') return navigation.addListener(event, listener);
              const type = event === 'focus' ? 'focus' : 'blur';
              const callback = listener as (event: { type: 'focus' | 'blur' }) => void;
              listeners[type].add(callback);
              const unsubscribe = navigation.addListener(type, value => {
                if (activeRef.current) callback(value);
              });
              return () => { listeners[type].delete(callback); unsubscribe(); };
            },
          }
        : {}),
    };
    return scoped;
  }, [listeners, navigation]);
  useLayoutEffect(() => {
    if (activeRef.current === active) return;
    activeRef.current = active;
    const type = active && readNavigationFocused(navigation) ? 'focus' : 'blur';
    for (const listener of [...listeners[type]]) listener({ type });
  }, [active, listeners, navigation]);
  const effectiveFocused = active && routeFocused;
  const focusedTree = typeof NavigationProvider === 'function'
    ? <NavigationProvider
        route={effectiveFocused ? FOCUSED_SENTINEL_ROUTE : UNFOCUSED_SENTINEL_ROUTE}
        navigation={scopedNavigation as never}
      >
        {NavigationRouteContext
          ? <NavigationRouteContext.Provider value={route}>{children}</NavigationRouteContext.Provider>
          : children}
      </NavigationProvider>
    : <NavigationContext.Provider value={scopedNavigation}>{children}</NavigationContext.Provider>;
  return <NavigationActionContext.Provider value={inheritedActionNavigation ?? navigation}>
    {focusedTree}
  </NavigationActionContext.Provider>;
}
