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
  declare,
}: {
  sessionId: string;
  subagentsAvailable?: boolean;
  initialCollapsed?: boolean;
  writeInitialCollapsedRecord?: boolean;
  declare: (
    sessionId: string | null,
    opts?: {
      initialCollapsed?: boolean;
      writeInitialCollapsedRecord?: boolean;
      subagentsAvailable?: boolean;
    },
  ) => void;
}) {
  useLayoutEffect(() => {
    declare(sessionId, { initialCollapsed, writeInitialCollapsedRecord, subagentsAvailable });
    return () => declare(null);
  }, [sessionId, subagentsAvailable, initialCollapsed, writeInitialCollapsedRecord, declare]);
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
  setAvailable?: (available: boolean) => void;
  setSessionId?: (sessionId: string | null, opts?: { initialCollapsed?: boolean; writeInitialCollapsedRecord?: boolean; subagentsAvailable?: boolean }) => void;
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