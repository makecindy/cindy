import { forbid, mountPage } from '../../ui-page/harness';
import { PermissionPrompt } from '../../../src/renderer/components/new-chat/PermissionPrompt';

const folder = '/Users/demo/projects/site';

void mountPage({
  render: () => <div className="flex h-screen flex-col justify-end bg-content-area p-6 text-foreground">
    <PermissionPrompt
      permission={{
        requestId: 'request-scope',
        toolName: 'Write',
        input: { file_path: `${folder}/index.html`, content: '<h1>Hello</h1>' },
        suggestions: [{
          type: 'addRules',
          behavior: 'allow',
          destination: 'session',
          rules: [{ toolName: 'Edit', ruleContent: `/${folder}/**` }],
        }],
      }}
      onRespond={forbid('permission-session-scope: respond')}
    />
  </div>,
});
