import { CodeBlockCore, type CodeBlockViewProps } from './code-block-core';
import { highlightCode } from './highlight';

export type { CodeBlockViewProps };
export { MAX_HIGHLIGHT_CHARS } from './highlight';

export function CodeBlockView(props: CodeBlockViewProps) {
  return <CodeBlockCore {...props} highlighter={highlightCode} />;
}
