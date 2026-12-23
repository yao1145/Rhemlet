import { getStandardViewConfig } from './StandardCompiledDocument';
import { StandardDocument } from './StandardDocument';
import type { LocalReactiveDocumentProps } from './LocalDocumentViewCore';

export { LocalDocumentView, textProblem } from './StandardCompiledDocument';
export type { LocalDocumentViewProps, LocalReactiveDocumentProps, LocalUrlPolicy, LocalImageResolver } from './LocalDocumentViewCore';

export function LocalReactiveDocument(props: LocalReactiveDocumentProps) {
  return <StandardDocument {...props} getBaseConfig={getStandardViewConfig} />;
}
