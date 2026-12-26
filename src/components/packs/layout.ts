import { layoutPack } from '../../presets/packs';
import { layoutViews } from './layout-views';
import { mountOfficialPreset } from '../mount-preset';
import galleryCss from '../gallery/gallery.css?inline';
import layoutCss from './layout.css?inline';

export const layoutReactPack = mountOfficialPreset(layoutPack, layoutViews, [
  { id: 'rhemlet/gallery.css', css: galleryCss },
  { id: 'rhemlet/layout.css', css: layoutCss },
]);
export default layoutReactPack;
