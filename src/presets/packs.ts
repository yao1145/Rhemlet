import { defineLocalPreset } from '../sdk/preset-core';
import { defineLocalComponent } from '../sdk/manifest';
import { LOCAL_PRESET_PROTOCOL } from '../sdk/version';
import { DEFAULT_COMPONENT_DEFINITIONS } from './default-components';
import { DEFAULT_PRESET_VERSION } from './identity';

/**
 * Named subsets of the default preset. Packs are ordinary presets: select one
 * or more, but never combine a pack with `defaultPreset`, because the shared
 * components would be declared twice.
 */

const CONTROL_NAMES = new Set([
  'input', 'textarea', 'number', 'slider', 'range-slider', 'coordinate',
  'toggle', 'checkbox', 'date', 'select', 'choices', 'radio-group',
  'multi-select', 'option', 'progress', 'timer', 'quiz', 'counter', 'checklist',
]);

const LAYOUT_NAMES = new Set([
  'jump', 'anchor', 'text', 'section', 'panel', 'card', 'grid',
  'tabs', 'tab', 'steps', 'step', 'accordion', 'disclosure', 'if', 'else', 'alert',
  'badge', 'tooltip', 'validation', 'gallery', 'gallery-item',
]);

const DATA_NAMES = new Set(['data-table', 'table', 'column', 'timeline']);

const VISUAL_NAMES = new Set(['chart', 'plot', 'diagram', 'node', 'edge']);

function pack(id: string, names: ReadonlySet<string>, styles: (name: string) => readonly string[], dependencies: readonly string[] = []) {
  return defineLocalPreset({
    protocol: LOCAL_PRESET_PROTOCOL,
    id,
    version: DEFAULT_PRESET_VERSION,
    components: DEFAULT_COMPONENT_DEFINITIONS.filter(component => names.has(component.name)).map(component => {
      const ids = styles(component.name);
      return ids.length ? defineLocalComponent({ ...component, styles: ids }) : component;
    }),
    ...(dependencies.length === 0
      ? {}
      : { dependencies: dependencies.map((dependency) => ({ id: dependency, version: DEFAULT_PRESET_VERSION })) }),
  });
}

export const controlsPack = pack('rhemlet/default-controls', CONTROL_NAMES, name => name === 'coordinate'
  ? ['rhemlet/controls.css', 'rhemlet/mafs-core.css', 'rhemlet/mafs.css'] : ['rhemlet/controls.css']);
export const layoutPack = pack('rhemlet/default-layout', LAYOUT_NAMES, name => name === 'gallery' || name === 'gallery-item'
  ? ['rhemlet/gallery.css'] : ['rhemlet/layout.css']);
export const dataPack = pack('rhemlet/default-data', DATA_NAMES, name => name === 'column' ? []
  : ['rhemlet/visual-base.css', 'rhemlet/data-visuals.css']);
export const visualsPack = pack('rhemlet/default-visuals', VISUAL_NAMES, name => {
  const styles = ['rhemlet/visual-base.css', 'rhemlet/graphics.css'];
  if (name === 'chart') return [...styles, 'rhemlet/chart.css'];
  if (name === 'plot') return [...styles, 'rhemlet/mafs-core.css', 'rhemlet/mafs.css'];
  return [...styles, 'rhemlet/diagram.css'];
}, [dataPack.id]);
