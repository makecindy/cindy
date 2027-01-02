import { createHashRouter, Navigate } from 'react-router-dom';

import { MainLayout } from '@/components/layout/MainLayout';
import { MainEntryRedirect } from '@/components/layout/MainEntryRedirect';
import { RouteErrorFallback } from '@/components/error/RouteErrorFallback';
import { ProtectedRoute } from '@/components/auth/ProtectedRoute';
import { GuestRoute } from '@/components/auth/GuestRoute';
import { LocalDbGate } from '@/components/auth/LocalDbGate';
import { CCAgentFeatureLayout } from '@/features/cc-agent/CCAgentFeatureLayout';
import { CCAgentIndexRedirect } from '@/features/cc-agent/CCAgentIndexRedirect';
import { SecondaryWindowBootGate } from '@/features/cc-agent/SecondaryWindowBootGate';
import { CCAgentSessionView } from '@/features/cc-agent/CCAgentSessionView';
import { NewMakerDraftRoute } from '@/features/cc-agent/NewMakerDraftRoute';
import { makeEntryNewMakerRouteState } from '@/features/cc-agent/lib/newMakerRouteState';
import { NEW_TASK_ROUTE } from '@/features/cc-agent/lib/newTaskEntry';
import { OrcaWorkflowRoute } from '@/features/cc-agent/OrcaWorkflowRoute';
import { LegacySkillDetailRedirect } from '@/features/skillhub/LegacySkillDetailRedirect';
import { loadPluginPage } from '@/features/plugin/GhostPluginRoute';
import {
  loadBotGroupChatView,
  loadBotsFeatureLayout,
  loadBotsHomeView,
  loadBotSessionView,
  loadRemoteBotSessionView,
} from '@/features/bots/botRoutePreload';

function EmptyRouteFallback() {
  return null;
}

function LegacyNewTaskRedirect() {
  return <Navigate to={NEW_TASK_ROUTE} state={makeEntryNewMakerRouteState()} replace />;
}

export const router = createHashRouter([
  {
    path: '/login',
    element: <GuestRoute />,
    errorElement: <RouteErrorFallback />,
    children: [
      {
        index: true,
        lazy: () => import('@/components/login/LoginPage').then(({ LoginPage }) => ({ Component: LoginPage })),
        HydrateFallback: EmptyRouteFallback,
      },
    ],
  },
  {
    path: '/',
    element: <ProtectedRoute />,
    errorElement: <RouteErrorFallback />,
    children: [
      {
        path: 'add-account',
        lazy: () => import('@/components/login/AddAccountLoginPage').then(({ AddAccountLoginPage }) => ({ Component: AddAccountLoginPage })),
        HydrateFallback: EmptyRouteFallback,
      },
      {
        element: <LocalDbGate />,
        children: [
          {
            path: 'sidebar-window',
            lazy: () => import('@/components/layout/SidebarWindowLayout').then(({ SidebarWindowLayout }) => ({ Component: SidebarWindowLayout })),
            HydrateFallback: EmptyRouteFallback,
            errorElement: <RouteErrorFallback variant="section" />,
          },
          {
            element: <MainLayout />,
            children: [
              {
                errorElement: <RouteErrorFallback variant="section" />,
                children: [
                  { index: true, element: <MainEntryRedirect /> },
                  {
                    element: <CCAgentFeatureLayout />,
                    children: [
                      {
                        path: 'cc-agent',
                        children: [
                          { index: true, element: <CCAgentIndexRedirect /> },
                          { path: 'boot', element: <SecondaryWindowBootGate /> },
                          { path: 'new', element: <NewMakerDraftRoute /> },
                          { path: 'new-dialogue', element: <LegacyNewTaskRedirect /> },
                          {
                            path: 'scheduled',
                            lazy: () => import('@/features/scheduler').then(({ SchedulerPage }) => ({ Component: SchedulerPage })),
                            HydrateFallback: EmptyRouteFallback,
                          },
                          {
                            path: 'files/:sessionId',
                            lazy: () =>
                              import('@/features/cc-agent/workdir-browse/WorkdirBrowseRoute').then(({ WorkdirBrowseRoute }) => ({
                                Component: WorkdirBrowseRoute,
                              })),
                            HydrateFallback: EmptyRouteFallback,
                          },
                          { path: 'orca/new', element: <LegacyNewTaskRedirect /> },
                          { path: 'orca/:sessionId', element: <OrcaWorkflowRoute /> },
                          { path: ':sessionId', element: <CCAgentSessionView /> },
                        ],
                      },
                      {
                        path: 'outputs',
                        lazy: () => import('@/features/recent-outputs').then(({ RecentOutputsPage }) => ({ Component: RecentOutputsPage })),
                        HydrateFallback: EmptyRouteFallback,
                      },
                      {
                        path: 'bots',
                        lazy: () => loadBotsFeatureLayout().then(({ BotsFeatureLayout }) => ({ Component: BotsFeatureLayout })),
                        HydrateFallback: EmptyRouteFallback,
                        children: [
                          {
                            index: true,
                            lazy: () => loadBotsHomeView().then(({ BotsHomeView }) => ({ Component: BotsHomeView })),
                          },
                          {
                            path: 'list',
                            lazy: () => import('@/features/bots/BotsListView').then(({ BotsListView }) => ({ Component: BotsListView })),
                          },
                          {
                            path: 'roster',
                            lazy: () => import('@/features/bots/BotRosterView').then(({ BotRosterView }) => ({ Component: BotRosterView })),
                          },
                          {
                            path: 'market/:packageId?',
                            lazy: () => import('@/features/bots/BotMarketDialog').then(({ BotMarketRoute }) => ({ Component: BotMarketRoute })),
                          },
                          {
                            path: 'groups/:groupId',
                            lazy: () => loadBotGroupChatView().then(({ BotGroupChatView }) => ({ Component: BotGroupChatView })),
                          },
                          {
                            path: 'remote/:deviceId/:botId',
                            lazy: () =>
                              loadRemoteBotSessionView().then(({ RemoteBotSessionView }) => ({
                                Component: RemoteBotSessionView,
                              })),
                          },
                          {
                            path: 'remote/:deviceId/:botId/session/:sessionId',
                            lazy: () =>
                              loadRemoteBotSessionView().then(({ RemoteBotSessionView }) => ({
                                Component: RemoteBotSessionView,
                              })),
                          },
                          {
                            path: 'remote/:deviceId/:botId/history/:sessionId',
                            lazy: () =>
                              import('@/features/bots/BotHistorySessionView').then(({ BotHistorySessionView }) => ({
                                Component: BotHistorySessionView,
                              })),
                          },
                          {
                            path: ':botId/direct/:threadId',
                            lazy: () =>
                              import('@/features/bots/BotDirectMessageView').then(({ BotDirectMessageView }) => ({
                                Component: BotDirectMessageView,
                              })),
                          },
                          {
                            path: ':botId',
                            lazy: () => loadBotsHomeView().then(({ BotsHomeView }) => ({ Component: BotsHomeView })),
                          },
                          {
                            path: ':botId/session/:sessionId',
                            lazy: () => loadBotSessionView().then(({ BotSessionView }) => ({ Component: BotSessionView })),
                          },
                          {
                            path: ':botId/history/:sessionId',
                            lazy: () =>
                              import('@/features/bots/BotHistorySessionView').then(({ BotHistorySessionView }) => ({
                                Component: BotHistorySessionView,
                              })),
                          },
                        ],
                      },
                    ],
                  },
                  {
                    path: 'messages',
                    lazy: () =>
                      import('@/features/peer-inbox/PeerInboxFeatureLayout').then(({ PeerInboxFeatureLayout }) => ({
                        Component: PeerInboxFeatureLayout,
                      })),
                    HydrateFallback: EmptyRouteFallback,
                  },
                  {
                    path: 'issues',
                    lazy: () =>
                      import('@/features/issue-tracker/IssueTrackerFeatureLayout').then(({ IssueTrackerFeatureLayout }) => ({
                        Component: IssueTrackerFeatureLayout,
                      })),
                    HydrateFallback: EmptyRouteFallback,
                  },
                  {
                    path: 'skillhub',
                    lazy: () =>
                      import('@/features/skillhub/SkillhubFeatureLayout').then(({ SkillhubFeatureLayout }) => ({
                        Component: SkillhubFeatureLayout,
                      })),
                    HydrateFallback: EmptyRouteFallback,
                    children: [
                      { index: true, element: <Navigate to="/skillhub/local" replace /> },
                      {
                        lazy: () =>
                          import('@/features/skillhub/SkillhubLocalLayout').then(({ SkillhubLocalLayout }) => ({
                            Component: SkillhubLocalLayout,
                          })),
                        children: [
                          {
                            path: 'detail',
                            lazy: () =>
                              import('@/features/skillhub/SkillhubDetailRoute').then(({ SkillhubDetailRoute }) => ({
                                Component: SkillhubDetailRoute,
                              })),
                          },
                          {
                            path: 'local',
                            children: [
                              { index: true, element: null },
                              { path: 'by-path', element: <LegacySkillDetailRedirect /> },
                              { path: ':kind/global/:name', element: <LegacySkillDetailRedirect /> },
                              { path: ':kind/project/:projectHash/:name', element: <LegacySkillDetailRedirect /> },
                            ],
                          },
                        ],
                      },
                      {
                        path: 'market',
                        children: [
                          {
                            index: true,
                            lazy: () =>
                              import('@/features/skillhub/SkillhubMarketListView').then(({ SkillhubMarketListView }) => ({
                                Component: SkillhubMarketListView,
                              })),
                          },
                          {
                            path: 'manage/:name',
                            element: <LegacySkillDetailRedirect market />,
                          },
                          { path: ':name', element: <LegacySkillDetailRedirect market /> },
                          {
                            path: ':kind/:name',
                            element: <LegacySkillDetailRedirect market />,
                          },
                        ],
                      },
                    ],
                  },
                  {
                    path: 'settings',
                    lazy: () => import('@/components/settings/SettingsView').then(({ SettingsView }) => ({ Component: SettingsView })),
                    HydrateFallback: EmptyRouteFallback,
                  },
                  {
                    path: 'cloud-settings',
                    lazy: () =>
                      import('@/features/cloud-settings/CloudSettingsRoute').then(({ CloudSettingsRoute }) => ({
                        Component: CloudSettingsRoute,
                      })),
                  },
                  {
                    path: 'device-settings',
                    lazy: () =>
                      import('@/features/cloud-settings/CloudSettingsRoute').then(({ CloudSettingsRoute }) => ({
                        Component: CloudSettingsRoute,
                      })),
                  },
                  {
                    path: 'plugins',
                    lazy: () => loadPluginPage().then(({ GhostPluginPage }) => ({
                      Component: GhostPluginPage,
                    })),
                    HydrateFallback: EmptyRouteFallback,
                  },
                  {
                    path: 'apps/:ghostId',
                    lazy: () =>
                      import('@/features/plugin/GhostMainViewFeatureLayout').then(({ GhostMainViewFeatureLayout }) => ({
                        Component: GhostMainViewFeatureLayout,
                      })),
                    HydrateFallback: EmptyRouteFallback,
                  },
                  {
                    path: 'billing',
                    element: <Navigate to="/settings?tab=billing" replace />,
                  },
                  {
                    path: 'maker-experimental',
                    lazy: () =>
                      import('@/features/maker-experimental/MakerExperimentalView').then(({ MakerExperimentalView }) => ({
                        Component: MakerExperimentalView,
                      })),
                    HydrateFallback: EmptyRouteFallback,
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  },
]);
