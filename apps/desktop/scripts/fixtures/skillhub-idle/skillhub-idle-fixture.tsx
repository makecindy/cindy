import { AppFrame, forbid, mountPage, subscription } from '../../ui-page/harness';
import { ToastContainer } from '../../../src/renderer/components/ui/toast/ToastContainer';
import { setDataOwnerGeneration } from '../../../src/renderer/contexts/dataOwnerGeneration';
import { LocalSkillhubStoreSync } from '../../../src/renderer/features/skillhub/SkillhubFeatureLayout';
import { SkillhubHomeContent } from '../../../src/renderer/features/skillhub/SkillhubHomeView';

interface SampleSkill { name: string; description: string; lastUsedAt?: number | null }

setDataOwnerGeneration('fixture', 1);
const off = new Set<string>();
const calls: unknown[] = [];
(window as unknown as { __idleCalls: unknown[] }).__idleCalls = calls;
const pathOf = (name: string) => `/home/sample/.agents/skills/${name}`;

void mountPage({
  route: '/skillhub/local?tab=local',
  host: ({ data }: { data: { skills: SampleSkill[] } }) => ({
    onAuthStateChange: subscription('authState'),
    skillhub: {
      onLocalStateChanged: subscription('skills'),
      onUsageAnalyticsRefreshed: subscription('usage'),
      registry: { getByName: async () => ({ success: true, manifest: null }) },
      scan: async () => ({
        success: true, sources: [], learnSkillEnabled: true,
        skills: data.skills.map(({ name, description }) => ({
          id: `claude-code:skill:global:${name}`, urlKey: `skill:global:${name}`,
          engine: 'claude-code', linkedEngines: [{ engine: 'claude-code', label: 'Claude' }],
          kind: 'skill', scope: 'global', name, description,
          absolutePath: pathOf(name), discoveredPath: pathOf(name), mdPath: `${pathOf(name)}/SKILL.md`,
          files: [], registryEntry: null, cindyEnabled: !off.has(name), canUninstall: true,
        })),
      }),
      getIdleSkills: async () => ({
        status: 'ready', windowDays: 30,
        skills: data.skills.filter(({ name, lastUsedAt }) => lastUsedAt !== undefined && !off.has(name))
          .map(({ name, lastUsedAt }) => ({ id: `claude-code:skill:global:${name}`, absolutePath: pathOf(name), lastUsedAt })),
      }),
      setEnabled: async (input: { absolutePath: string; enabled: boolean }) => {
        calls.push(input);
        const name = input.absolutePath.split('/').at(-1)!;
        if (input.enabled) off.delete(name);
        else off.add(name);
        return { cindyEnabled: input.enabled };
      },
      uninstall: forbid('skillhub.uninstall'),
      install: forbid('skillhub.install'),
    },
  }),
  render: () => <AppFrame header={false}><LocalSkillhubStoreSync /><SkillhubHomeContent embedded /><ToastContainer /></AppFrame>,
});
