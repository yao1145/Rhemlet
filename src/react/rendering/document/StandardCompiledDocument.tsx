import { standardViews } from '../../../standard-views';
import { createReactHost } from '../../package';
import type { LocalReactConfig } from '../../sdk-core';
import {
  LocalDocumentViewCore,
  type LocalDocumentViewProps,
} from './LocalDocumentViewCore';

export { textProblem } from './LocalDocumentViewCore';
export type { LocalDocumentViewProps, LocalReactiveDocumentProps, LocalUrlPolicy, LocalImageResolver } from './LocalDocumentViewCore';

let baseConfig: LocalReactConfig | undefined;
export const getStandardViewConfig = () => baseConfig ??= createReactHost().reactConfig;

export function LocalDocumentView(props: LocalDocumentViewProps) {
  return <LocalDocumentViewCore {...props} views={standardViews} getBaseConfig={getStandardViewConfig} />;
}
