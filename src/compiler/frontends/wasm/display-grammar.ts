const atom = /[A-Za-z0-9.,=+*/()-]|\\(?:sin|cos|tan|log|ln|exp|pi|alpha|beta|gamma|delta|theta|lambda|mu|sigma|omega|cdot|times|pm|le|ge)(?![a-zA-Z])/y;
const argument = /\\(frac|sqrt|mathrm|mathbf|mathit)(?=\{)/y;
const script = /[a-zA-Z0-9]/y;

function neutralEquation(text: string): boolean {
  if (text.length > 68 || !text.endsWith('}')) return false;
  const sides = text.slice(4, -1).split(' -> ');
  if (sides.length > 2) return false;
  let count = 0;
  for (const side of sides) {
    for (const term of side.split(' + ')) {
      if (++count > 6 || !/^(?:[1-9]\d? )?(?:[A-Z][a-z]?(?:[1-9]\d?)?){1,6}$/.test(term)) return false;
    }
  }
  return true;
}

function expression(text: string): boolean {
  let at = 0;
  const consume = (token: RegExp) => { token.lastIndex = at; if (!token.test(text)) return false; at = token.lastIndex; return true; };
  const group = (depth: number): boolean => text[at++] === '{' && depth < 8 && sequence(depth + 1) && text[at++] === '}';
  const readScript = (depth: number) => consume(script) || group(depth);
  function sequence(depth: number): boolean {
    let any = false;
    while (at < text.length) {
      if (text[at] === ' ') { at++; continue; }
      if (text[at] === '}') break;
      if (!consume(atom)) {
        argument.lastIndex = at;
        const match = argument.exec(text);
        if (!match) return false;
        at = argument.lastIndex;
        if (!group(depth) || (match[1] === 'frac' && !group(depth))) return false;
      }
      const first = text[at];
      if (first === '^' || first === '_') {
        at++;
        if (!readScript(depth)) return false;
        if (text[at] === (first === '^' ? '_' : '^')) { at++; if (!readScript(depth)) return false; }
      }
      any = true;
    }
    return any;
  }
  return sequence(0) && at === text.length;
}

export function certifiedDisplay(source: string): boolean {
  if (source.length > 256 || /[^ -~]/.test(source)) return false;
  if (/^[ a-zA-Z0-9.,=+*/()-]+$/.test(source)) return true;
  const text = source.trim();
  if (text.startsWith('\\ce{')) return neutralEquation(text);
  if (!text.startsWith('\\begin{')) return expression(text);
  const match = /^\\begin\{(aligned|cases)\}(.+)\\end\{\1\}$/.exec(text);
  const rows = match?.[2].split('\\\\');
  return !!rows && rows.length <= 8 && rows.every(r => { const cells = r.split('&'); return cells.length <= 2 && cells.every(expression); });
}
