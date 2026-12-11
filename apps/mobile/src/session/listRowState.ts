import { createContext, useContext, useState, type Dispatch, type SetStateAction } from 'react';
import { useRecyclingState } from '@legendapp/list/react-native';

export type RowStateHook = <T>(initial: T | (() => T)) => readonly [T, Dispatch<SetStateAction<T>>];

export const LegendListRowContext = createContext(false);

export function useRowStateHook(): RowStateHook {
  return useContext(LegendListRowContext) ? useRecyclingState : useState;
}
