import { createContext, createElement, useContext, type ReactElement } from 'react';
import type { RhemletViewServices } from '../../engine-plugins';

export interface LatexViewProps {
  source: string;
  display?: boolean;
}

/** Component packs inherit the enclosing document's optional typesetter. */
export const MathDisplayContext = createContext<RhemletViewServices['math']>(undefined);

export function DocumentMath(props: LatexViewProps) {
  return <LatexViewCore {...props} math={useContext(MathDisplayContext)} />;
}

/** Safe KaTeX rendering with literal fallback when typesetting is unavailable or fails. */
export function LatexViewCore({ source, display = false, math }: LatexViewProps & Pick<RhemletViewServices, 'math'>): ReactElement {
  const result = math?.render(source, display);
  const className = display ? 'local-math local-math-block' : 'local-math';
  if (result && result.html !== null) {
    return createElement('span', { className, 'data-local-math': 'katex', dangerouslySetInnerHTML: { __html: result.html } });
  }
  const literal = math ? math.literal(source) : source;
  return createElement('span', { className: `${className} local-math-fallback`, 'data-local-math': 'fallback', role: 'math', 'aria-label': literal }, literal);
}
