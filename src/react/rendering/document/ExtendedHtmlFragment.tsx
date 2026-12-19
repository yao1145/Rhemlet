import { html } from '../../../plugins/html';
import { ExtendedHtmlFragmentCore, type ExtendedHtmlFragmentProps } from './ExtendedHtmlFragmentCore';

export type { ExtendedHtmlFragmentProps };

export function ExtendedHtmlFragment(props: ExtendedHtmlFragmentProps) {
  return <ExtendedHtmlFragmentCore {...props} html={html} />;
}
