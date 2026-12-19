import { completeLocalSource, importLocalDataset } from '../src/authoring';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { compileLocal, createLocalCompileSession, createLocalRuntime } from '../src/local';
import { LocalDocumentView } from '../src/react/rendering/document/LocalDocumentView';

const source = readFileSync('examples/local/structured-samples.reactive.md', 'utf8');

it('imports literal CSV and JSON snapshots and completes row fields', () => {
  const imported = importLocalDataset('id,value\r\n"A,1",10\r\n"{{bad}}",20', { format: 'csv' });
  const result = compileLocal(imported);
  expect(result.diagnostics).toEqual([]);
  if (!result.ok) throw new Error('Expected valid import');
  expect(result.document.computations?.samples.value).toMatchObject({ rows: [['A,1', 10], ['{{bad}}', 20]] });
  const json = importLocalDataset('[{"id":"A","数值":null},{"数值":2,"id":"B"}]', { format: 'json' });
  expect(compileLocal(json).diagnostics).toEqual([]);
  expect(() => importLocalDataset('id,id\nA,B', { format: 'csv' })).toThrow();
  const cursor = source.indexOf("item['数值']") + "item['".length;
  expect(completeLocalSource(source, cursor)).toContainEqual(expect.objectContaining({ label: '数值', detail: 'number' }));
});

it('shares typed data across generated views, computations and a JSON round trip', () => {
  const result = compileLocal(source);
  expect(result.diagnostics).toEqual([]);
  if (!result.ok) throw new Error('Expected valid sample');
  const document = JSON.parse(JSON.stringify(result.document));
  const runtime = createLocalRuntime(document);
  try {
    const render = () => renderToStaticMarkup(<LocalDocumentView document={document} runtime={runtime} />);
    expect(runtime.evaluate("lookup(samples, 'A', '数值')")).toBe('10');
    expect(runtime.evaluate("map(sortBy(kept, item['数值'], 'desc'), item['id'])")).toEqual(['C', 'B']);
    expect(runtime.evaluate('average(values)')).toBe(25);
    expect(runtime.evaluate("summarize(kept, 'id', '数值')")).toMatchObject({ rows: [['B', 1, 20, 20], ['C', 1, 30, 30]] });
    expect(runtime.evaluate("kept[0]['id']")).toBe('B');
    expect(render()).toContain('Mean: 25');
    expect(render()).toContain('>B<');
    expect(runtime.setParameter('threshold', 30)).toEqual([]);
    expect(runtime.evaluate('values')).toEqual([30]);
    expect(render()).toContain('Mean: 30');
    expect(runtime.setParameter('threshold', 31)).toEqual([]);
    expect(runtime.evaluate('kept')).toMatchObject({ fields: [{ name: 'id' }, { name: '数值' }], rows: [] });
    expect(render()).toContain('No valid samples');
  } finally { runtime.dispose(); }
});

it('invalidates the schema and locates bad cells', () => {
  const session = createLocalCompileSession();
  try {
    for (const text of [source, source.replace('20 |','22 |'), source.replace('string,number', 'string,string')]) {
      expect(session.compile(text)).toEqual(compileLocal(text));
    }
    const bad = source.replace('20 |', 'xx |');
    const issue = compileLocal(bad).diagnostics.find(d => d.code === 'local.dataset.type')!;
    expect(bad.slice(issue.range.start, issue.range.end)).toContain('xx');
  } finally { session.dispose(); }
});
