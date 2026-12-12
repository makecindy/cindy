import type { ComponentType } from 'react';

import { ClaudeMark } from '@/components/icons/ClaudeMark';
import { CodexMark } from '@/components/icons/CodexMark';
import { PiMark } from '@/components/icons/PiMark';
import { SELECTABLE_VENDORS, type SelectableVendor } from '@/lib/agentVendors';

export interface AgentOption {
  vendor: SelectableVendor;
  label: string;
  Mark: ComponentType<{ size?: number; className?: string }>;
}

const VENDOR_PRESENTATION: Record<SelectableVendor, Omit<AgentOption, 'vendor'>> = {
  cc: { label: 'Claude', Mark: ClaudeMark },
  codex: { label: 'Codex', Mark: CodexMark },
  pi: { label: 'Pi', Mark: PiMark },
};

export const AGENT_OPTIONS: readonly AgentOption[] = SELECTABLE_VENDORS.map((vendor) => ({
  vendor,
  ...VENDOR_PRESENTATION[vendor],
}));

export function agentOptionOf(vendor: string): AgentOption {
  return AGENT_OPTIONS.find((o) => o.vendor === vendor) ?? AGENT_OPTIONS[0];
}
