import { parseFragment } from 'parse5';

/** Decode HTML character references without activating markup. */
export function decodeLocalHtmlEntities(value: string, replaceNul = false): string {
  const clean = (text: string): string => (replaceNul ? text.replace(/\u0000/g, '\uFFFD') : text);
  if (!value.includes('&')) return clean(value);
  try {
    const fragment = parseFragment(clean(value).replace(/</g, '&lt;'), { scriptingEnabled: false });
    let text = '';
    const walk = (node: any): void => {
      if (node.nodeName === '#text') { text += node.value; return; }
      for (const child of node.childNodes ?? []) walk(child);
      for (const child of node.content?.childNodes ?? []) walk(child);
    };
    for (const child of fragment.childNodes) walk(child);
    return clean(text);
  } catch {
    return clean(value);
  }
}

/** Decode an attribute value using the HTML attribute-value grammar. */
export function decodeLocalHtmlAttribute(raw: string): string {
  const value = raw.replace(/\u0000/g, '\uFFFD');
  if (!value.includes('&')) return value;
  try {
    const fragment = parseFragment(`<x a="${value.replace(/"/g, '&quot;')}">`, { scriptingEnabled: false });
    const element = fragment.childNodes[0] as { attrs?: { name: string; value: string }[] } | undefined;
    return element?.attrs?.find((attr) => attr.name === 'a')?.value ?? value;
  } catch {
    return value;
  }
}
