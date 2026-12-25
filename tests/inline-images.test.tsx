import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { compileLocal } from '../src/local/compilation/compiler';
import { createCompilerV2CompileSession } from '../src/compiler/frontends/javascript/compile-session';
import { LocalReactiveDocument } from '../src/react/rendering/document/LocalDocumentView';
import { MAX_INLINE_IMAGE_BYTES, MAX_LOCAL_DOCUMENT_LENGTH } from '../src/contracts/limits';
import { walkLocalNodes } from '../src/local/source/source-context';

const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
const image = '![E28336 Accepted](' + png + ')';
const large = image.replace('CYII=', 'CYII' + 'A'.repeat(1_000_000) + '=');

it('keeps actual source offsets and a compact image node across edits', () => {
  const session = createCompilerV2CompileSession();
  for (const prefix of ['', '头部\n\n']) {
    const source = prefix + large + '\n\n' + image + '\n\n# After';
    const result = session.compile(source);
    if (!result.ok) throw Error(result.diagnostics[0].message);
    expect(result.document.source === source).toBe(true);
    const nodes = [...walkLocalNodes(result.document.nodes)];
    const images = nodes.filter(node => node.type === 'image');
    expect(images).toHaveLength(2);
    expect(JSON.stringify(images).length).toBeLessThan(600);
    expect(images[0].range).toEqual({ start: prefix.length, end: prefix.length + large.length });
    expect(images[1].inlineImageRange?.start).toBe(source.lastIndexOf('data:'));
    expect(nodes.find(node => node.type === 'heading')?.range.start).toBe(source.indexOf('#'));
  }
  session.dispose();
});

it('points diagnostics after an image at the original expression', () => {
  const source = large + ' {{missingValue}}';
  const result = compileLocal(source);
  const start = source.indexOf('missingValue');
  expect(result.diagnostics[0]).toMatchObject({
    code: 'local.binding.unknown', line: 1, column: start + 1, range: { start },
  });
});

it('renders a raster, respects host denial and preserves literal Markdown', () => {
  const render = (source: string, deny = false) => renderToStaticMarkup(createElement(LocalReactiveDocument,
    { source, urlPolicy: deny ? () => false : undefined }));
  expect(render(image)).toContain('src="' + png + '"');
  expect(render(image, true)).not.toContain('<img');
  const literal = compileLocal('~~~\n' + image + '\n~~~\n\n' + image);
  expect(literal.ok && literal.document.nodes[0].value).toBe(image);
  expect(compileLocal('~~~\n' + large + '\n~~~').ok).toBe(false);
  expect(compileLocal(large.slice(1)).ok).toBe(false);
  expect(compileLocal('x'.repeat(MAX_LOCAL_DOCUMENT_LENGTH + 1)).ok).toBe(false);
});

it('uses decoded size and accepts exactly 16 MiB', () => {
  const payload = 'A'.repeat(Math.ceil(MAX_INLINE_IMAGE_BYTES / 3) * 4 - 2);
  const build = (end: string) => compileLocal('![x](data:image/png;base64,' + payload + end + ')');
  expect(build('==').ok).toBe(true);
  expect(build('A=').diagnostics[0]?.message).toContain('16 MiB');
});
