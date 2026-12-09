interface RosterReceiptMember {
  workerId: string;
  label: string | null;
  role: string;
}

export interface OrcaRosterReceipt {
  captureRosterReceipt?(leadSessionId: string): Promise<{
    confirmRoster(members: readonly RosterReceiptMember[], teamId?: string): void;
    confirmMembers(members: readonly RosterReceiptMember[]): void;
    confirmRemoval(workerId: string): void;
  } | null>;
}
