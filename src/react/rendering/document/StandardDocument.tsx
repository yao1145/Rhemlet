import { standardViews } from '../../../standard-views';
import { standardAssembly } from '../../../assemblies/default-options';
import { createLocalCompileSession } from '../../../local/compilation/dispatch';
import { LocalReactiveDocumentCore } from './LocalReactiveDocumentCore';

type Props = Omit<Parameters<typeof LocalReactiveDocumentCore>[0], 'assembly' | 'createSession' | 'views'>;

export function StandardDocument(props: Props) {
  return <LocalReactiveDocumentCore {...props} views={standardViews} assembly={standardAssembly} createSession={createLocalCompileSession} />;
}
