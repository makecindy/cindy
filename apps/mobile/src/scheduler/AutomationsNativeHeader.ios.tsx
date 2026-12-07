import { useEffect, useMemo, useRef } from 'react';
import { Stack } from 'expo-router';
import type { SearchBarCommands } from 'react-native-screens';
import { SimpleStackHeader } from '@/platform/chrome/SimpleStackHeader';
import { resolveIosSearchBarPlacement } from '@/platform/chrome/nativeSearchBarOptions';
import { useTheme } from '@/theme';
import type { AutomationsNativeHeaderProps } from './AutomationsNativeHeader';

export type { AutomationsNativeHeaderProps } from './AutomationsNativeHeader';

/** iOS owns search in the native UINavigationBar via `headerSearchBarOptions`. */
export const usesNativeAutomationsSearchBar = true;

export function AutomationsNativeHeader({
  title,
  createLabel,
  searchPlaceholder,
  query,
  searchResetToken,
  canCreate,
  syncing,
  showSearch,
  onBack,
  onCreate,
  onQueryChange,
}: AutomationsNativeHeaderProps) {
  const { colors } = useTheme();
  const latestQuery = useRef(query);
  latestQuery.current = query;
  const onQueryChangeRef = useRef(onQueryChange);
  onQueryChangeRef.current = onQueryChange;

  const searchBar = useMemo(() => {
    let current: SearchBarCommands | null = null;
    return {
      get current() {
        return current;
      },
      set current(bar: SearchBarCommands | null) {
        current = bar;
        // Stack options attach UISearchBar after initial effect; seed once without clobbering typing.
        if (latestQuery.current) bar?.setText(latestQuery.current);
      },
    };
  }, []);

  // Explicitly clear native UISearchBar when "Clear Filters" resets search state from JS.
  useEffect(() => {
    if (searchResetToken === 0) return;
    searchBar.current?.clearText();
    searchBar.current?.blur();
  }, [searchBar, searchResetToken]);

  const searchOptions = useMemo(
    () => ({
      headerSearchBarOptions: showSearch
        ? {
            ref: searchBar,
            placeholder: searchPlaceholder,
            ...resolveIosSearchBarPlacement(),
            hideWhenScrolling: false,
            hideNavigationBar: false,
            obscureBackground: false,
            autoCapitalize: 'none' as const,
            tintColor: colors.inputCaret,
            textColor: colors.textPrimary,
            onChangeText: (event: { nativeEvent: { text: string } }) =>
              onQueryChangeRef.current(event.nativeEvent.text),
            onCancelButtonPress: () => onQueryChangeRef.current(''),
            onSearchButtonPress: () => searchBar.current?.blur(),
          }
        : undefined,
    }),
    [colors.inputCaret, colors.textPrimary, searchBar, searchPlaceholder, showSearch],
  );

  return (
    <>
      <SimpleStackHeader
        title={title}
        titleTestID="automations.title"
        backTestID="automations.back"
        syncing={syncing}
        onBack={onBack}
        rightToolbar={
          canCreate ? (
            <Stack.Toolbar placement="right">
              <Stack.Toolbar.Button
                icon="plus"
                accessibilityLabel={createLabel}
                onPress={onCreate}
              />
            </Stack.Toolbar>
          ) : undefined
        }
      />
      <Stack.Screen options={searchOptions} />
    </>
  );
}
