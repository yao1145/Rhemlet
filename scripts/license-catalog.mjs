/** Preserve all content except BOM/line endings and outer blank lines. */
export const normalizedLicense = text => text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').replace(/^\n+|\n+$/g, '');

/** Only factor a self-contained MIT grant + warranty. Unrecognized text stays whole. */
function splitMit(text) {
  const at = text.indexOf('\nPermission is hereby granted,');
  if (at === -1) return;
  const prefix = text.slice(0, at + 1), terms = text.slice(at + 1);
  const labels = prefix.trim().split('\n').map(l => l.trim()).filter(Boolean);
  if (!labels.some(l => /^copyright\b/i.test(l)) || !labels.every(l =>
    /^(?:(?:the )?MIT licen[sc]e(?: \(MIT\))?\.?|MIT|Copyright\b.*|SPDX-License-Identifier: MIT)$/i.test(l))) return;
  const check = terms.replace(/\s+/g, ' ');
  if (!check.includes('Permission is hereby granted, free of charge, to any person obtaining a copy')
    || !check.includes('all copies or substantial portions of the Software.')
    || !check.includes('THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND')
    || !check.includes('IN NO EVENT SHALL') || !check.endsWith('SOFTWARE.')) return;
  return { prefix, terms };
}

/** Package labels and attribution prefixes stay local; only identical complete term strings can share a block. */
export function createLicenseCatalog(entries) {
  const groups = new Map(), ids = new Map(), bodies = new Map(), originals = new Map();
  for (const { license, text } of entries) {
    if (license !== 'MIT') continue;
    const original = normalizedLicense(text), parts = splitMit(original);
    if (!parts) continue;
    let prefixes = groups.get(parts.terms);
    if (!prefixes) groups.set(parts.terms, prefixes = new Set());
    prefixes.add(parts.prefix);
  }
  for (const [terms, prefixes] of groups) if (prefixes.size > 1) {
    const id = 'MIT-' + (ids.size + 1); ids.set(terms,id); bodies.set(id,terms);
  }
  const split = (text, license) => {
    const original = normalizedLicense(text), parts = license === 'MIT' && splitMit(original);
    const ref = parts && ids.get(parts.terms);
    const record = ref ? { prefix: parts.prefix, ref } : { whole: original };
    // This invariant ties every installed notice to its original complete contents.
    if (('whole' in record ? record.whole : record.prefix + bodies.get(record.ref)) !== original) {
      throw new Error('License body reference does not reproduce the installed text.');
    }
    return record;
  };
  for (const { license, text } of entries) split(text, license);
  return {
    split, bodies,
    lines(text, owner, license) {
      const original = normalizedLicense(text), first = originals.get(original);
      if (first) return [`Complete identical license text: ${first.id} (${first.owner} above).`, ''];
      const id = 'L' + (originals.size + 1);
      originals.set(original, { id, owner });
      const rec = split(original, license);
      if ('whole' in rec) return [`Notice ${id}:`, '```text', rec.whole, '```', ''];
      return [`Notice ${id}:`, '```text', rec.prefix.slice(0, -1), '```', `Shared complete MIT grant and warranty: ${rec.ref} (below).`, ''];
    },
    sharedLines() {
      return [...bodies].flatMap(([id, terms]) => ['## Shared MIT terms: ' + id, '', '```text', terms, '```', '']);
    },
  };
}


/** Independently decode the emitted Markdown, not the in-memory grouping, and
 * compare every package notice to the exact installed text (normalized newlines). */
export function verifyRenderedLicenseCatalog(markdown, entries) {
  const text = markdown.replace(/\r\n?/g,'\n'), bodies = new Map(), ids = new Map(), found = new Map();
  for (const m of text.matchAll(/^## Shared MIT terms: (MIT-\d+)\n\n```text\n([\s\S]*?)\n```$/gm)) bodies.set(m[1],m[2]);
  let owner = '';
  const expected = new Map(entries.map(p => [p.owner, p.texts.map(normalizedLicense)]));
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const name = /^## (\S+)(?: \(.*\))?$/.exec(lines[i]);
    if (lines[i].startsWith('## ')) owner = name && expected.has(name[1]) ? name[1] : '';
    if (!owner) continue;
    const notice = /^Notice (L\d+):$/.exec(lines[i]), alias = /^Complete identical license text: (L\d+) \(.+ above\)\.$/.exec(lines[i]);
    if (!notice && !alias) continue;
    let original;
    if (alias) {
      if (!ids.has(alias[1])) throw new Error('Missing license alias '+alias[1]+' for '+owner);
      original = ids.get(alias[1]);
    } else {
      const end = lines.indexOf('```', i + 2);
      if (lines[i+1] !== '```text' || end < 0) throw new Error('Malformed license fence for '+owner);
      original = lines.slice(i+2,end).join('\n'); i = end;
      const ref = /^Shared complete MIT grant and warranty: (MIT-\d+) \(below\)\.$/.exec(lines[i+1]);
      if (ref) {
        if (!bodies.has(ref[1])) throw new Error('Missing MIT terms for '+owner);
        original += '\n' + bodies.get(ref[1]); i++;
      }
      if (ids.has(notice[1])) throw new Error('Duplicate notice id '+notice[1]);
      ids.set(notice[1], original);
    }
    const list = found.get(owner) ?? [];
    list.push(original); found.set(owner,list);
  }
  for (const [id, originals] of expected) {
    const actual = found.get(id) ?? [];
    if (actual.length !== originals.length || actual.some((item, i) => item !== originals[i])) {
      throw new Error('Printed third-party notices do not reproduce the originals for '+id);
    }
  }
  return { packages: expected.size, originals: [...expected.values()].reduce((n, xs) => n + xs.length, 0), sharedBodies:bodies.size };
}
