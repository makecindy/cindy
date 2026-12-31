import { useLayoutEffect } from 'react';

function RightSidebarAvailabilityRegistration({
  declare,
}: {
  declare: (available: boolean) => void;
}) {
  useLayoutEffect(() => {
    declare(true);
    return () => declare(false);
  }, [declare]);
  return null;
}

function RightSidebarSessionIdRegistration({
  sessionId,
  subagentsAvailable,
  initialCollapsed,
  writeInitialCollapsedRecord = false,
  partnerScope,
  declare,
}: {
  sessionId: string;
  subagentsAvailable?: boolean;
  initialCollapsed?: boolean;
  writeInitialCollapsedRecord?: boolean;
  partnerScope?: boolean;
  declare: (
    sessionId: string | null,
    opts?: {
      initialCollapsed?: boolean;
      writeInitialCollapsedRecord?: boolean;
      subagentsAvailable?: boolean;
      partnerScope?: boolean;
    },
  ) => void;
}) {
  useLayoutEffect(() => {
    declare(sessionId, { initialCollapsed, writeInitialCollapsedRecord, subagentsAvailable, partnerScope });
  }, [sessionId, subagentsAvailable, initialCollapsed, writeInitialCollapsedRecord, partnerScope, declare]);
  useLayoutEffect(() => () => declare(null), [sessionId, declare]);
  return null;
}

function RightSidebarWorkdirRegistration({
  workdir,
  remoteHostId,
  deviceLinkDeviceId,
  declare,
}: {
  workdir: string;
  remoteHostId: string | null;
  deviceLinkDeviceId?: string | null;
  declare: (
    workdir: string,
    remoteHostId?: string | null,
    deviceLinkDeviceId?: string | null,
  ) => void;
}) {
  useLayoutEffect(() => {
    declare(workdir, remoteHostId, deviceLinkDeviceId);
    return () => declare('', null, undefined);
  }, [workdir, remoteHostId, deviceLinkDeviceId, declare]);
  return null;
}

interface Props {
  ownsRoute: boolean;
  readOnly: boolean;
  sessionId?: string;
  workdir: string;
  remoteHostId: string | null;
  deviceLinkDeviceId?: string | null;
  subagentsAvailable?: boolean;
  initialCollapsed?: boolean;
  writeInitialCollapsedRecord?: boolean;
  partnerScope?: boolean;
  setAvailable?: (available: boolean) => void;
  setSessionId?: (sessionId: string | null, opts?: { initialCollapsed?: boolean; writeInitialCollapsedRecord?: boolean; subagentsAvailable?: boolean; partnerScope?: boolean }) => void;
  setWorkdir?: (workdir: string, remoteHostId?: string | null, deviceLinkDeviceId?: string | null) => void;
}

export function SessionRightSidebarRegistration(props: Props) {
  if (!props.ownsRoute || props.readOnly) return null;
  return <>
    {props.setAvailable && <RightSidebarAvailabilityRegistration declare={props.setAvailable} />}
    {props.sessionId && props.setSessionId && <RightSidebarSessionIdRegistration
      sessionId={props.sessionId}
      subagentsAvailable={props.subagentsAvailable}
      initialCollapsed={props.initialCollapsed}
      writeInitialCollapsedRecord={props.writeInitialCollapsedRecord}
      partnerScope={props.partnerScope}
      declare={props.setSessionId}
    />}
    {props.setWorkdir && <RightSidebarWorkdirRegistration
      workdir={props.workdir}
      remoteHostId={props.remoteHostId}
      deviceLinkDeviceId={props.deviceLinkDeviceId}
      declare={props.setWorkdir}
    />}
  </>;
}