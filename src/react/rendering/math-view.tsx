import { math } from '../../plugins/math';
import { LatexViewCore, type LatexViewProps } from './math-view-core';

export type { LatexViewProps };

export function LatexView(props: LatexViewProps) {
  return <LatexViewCore {...props} math={math} />;
}
