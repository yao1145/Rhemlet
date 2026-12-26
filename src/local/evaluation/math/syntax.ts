import type { Ast, CallName, CaseBranch, Relation, When } from './latex';

type TokenKind = 'number' | 'letter' | 'command' | 'punct' | 'eof';
interface Token { kind: TokenKind; value: string; offset: number }

export const MAX_SOURCE = 50_000;
const MAX_TOKENS = 20_000;
const MAX_NODES = 5_000;
const MAX_DEPTH = 120;
export const MAX_EVAL_STEPS = 20_000;
export const MAX_EVAL_DEPTH = 1_000;

const SKIPPED_COMMANDS = new Set([
  'quad', 'qquad', 'enspace', 'thinspace', 'medspace', 'thickspace', 'negthinspace',
  'displaystyle', 'textstyle', 'scriptstyle', 'scriptscriptstyle', 'limits', 'nolimits',
]);
const SKIPPED_SPACES = new Set([' ', ',', ';', ':', '!']);
const GREEK: Record<string, string> = {
  alpha: 'alpha', beta: 'beta', gamma: 'gamma', theta: 'theta',
  omega: 'omega', lambda: 'lambda', mu: 'mu', sigma: 'sigma',
};
const FUNCTION_COMMANDS = new Set([
  'sin', 'cos', 'tan', 'arcsin', 'arccos', 'arctan', 'exp', 'ln', 'log', 'min', 'max',
]);
const FACTOR_COMMANDS = new Set(['frac', 'dfrac', 'tfrac', 'sqrt', 'left', 'pi', 'mathrm', 'begin', 'lvert', 'vert', 'lbrace']);
const COMMAND_ALIASES: Record<string, string> = {
  '{': 'lbrace', '}': 'rbrace', '|': 'vert', '%': 'percent',
  '&': 'amp', '#': 'hash', '_': 'underscore', '$': 'dollar',
};
const PUNCT_RELATIONS: Record<string, Relation> = { '=': 'eq', '<': 'lt', '>': 'gt' };
const CMD_RELATIONS: Record<string, Relation> = { ne: 'ne', neq: 'ne', le: 'le', leq: 'le', ge: 'ge', geq: 'ge' };
const DELIMITER_COMMANDS: Record<string, string> = {
  lbrace: '{', rbrace: '{', lvert: '|', rvert: '|', vert: '|', Vert: 'Vert',
};

export class LatexError extends Error {
  constructor(readonly code: string, message: string, readonly offset = 0) {
    super(message);
    this.name = 'LatexError';
  }
}

export function lex(source: string): Token[] {
  const tokens: Token[] = [];
  const push = (kind: TokenKind, value: string, offset: number): void => {
    if (tokens.length >= MAX_TOKENS) throw new LatexError('latex-budget', 'Math input contains too many tokens.', offset);
    tokens.push({ kind, value, offset });
  };
  for (let i = 0; i < source.length;) {
    const ch = source[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') { i += 1; continue; }
    if (ch === '%') { while (i < source.length && source[i] !== '\n') i += 1; continue; }
    if (ch === '\\') {
      const next = source[i + 1];
      if (next === undefined) throw new LatexError('latex-syntax', 'Formula ends with a lone backslash.', i);
      if (next === '\\') { push('command', 'newline', i); i += 2; continue; }
      if (/[A-Za-z]/.test(next)) {
        let j = i + 1;
        while (j < source.length && /[A-Za-z]/.test(source[j])) j += 1;
        const name = source.slice(i + 1, j);
        if (!SKIPPED_COMMANDS.has(name)) push('command', name, i);
        i = j;
        continue;
      }
      if (!SKIPPED_SPACES.has(next)) push('command', COMMAND_ALIASES[next] ?? next, i);
      i += 2;
      continue;
    }
    if (ch === 'θ') { push('command', 'theta', i); i += 1; continue; }
    if ((ch >= '0' && ch <= '9') || (ch === '.' && source[i + 1] >= '0' && source[i + 1] <= '9')) {
      const match = /^(?:\d+(?:\.\d*)?|\.\d+)/.exec(source.slice(i))!;
      push('number', match[0], i);
      i += match[0].length;
    } else if (/[A-Za-z]/.test(ch)) {
      push('letter', ch, i);
      i += 1;
    } else {
      push('punct', ch, i);
      i += 1;
    }
  }
  push('eof', '', source.length);
  return tokens;
}

const isGreekCommand = (name: string): boolean => Object.hasOwn(GREEK, name);

function startsFactor(token: Token): boolean {
  if (token.kind === 'number' || token.kind === 'letter') return true;
  if (token.kind === 'punct') return '({[|'.includes(token.value);
  if (token.kind === 'command') {
    return FUNCTION_COMMANDS.has(token.value) || isGreekCommand(token.value) || FACTOR_COMMANDS.has(token.value);
  }
  return false;
}

const isRelationToken = (token: Token): Relation | null =>
  token.kind === 'punct' ? (PUNCT_RELATIONS[token.value] ?? null)
    : token.kind === 'command' ? (CMD_RELATIONS[token.value] ?? null) : null;

export class LatexParser {
  private pos = 0;
  private nodes = 0;
  private readonly allowY: boolean;

  constructor(private readonly source: string, private readonly tokens: Token[], options: { allowY?: boolean } = {}) {
    this.allowY = options.allowY === true;
  }

  parseDocument(): Ast {
    if (this.peek().kind === 'eof') throw new LatexError('latex-empty', 'Formula is empty.', 0);
    if (this.peek().kind === 'letter' && this.peek().value === 'y' && this.atPunct('=', 1)) this.pos += 2;
    if (this.peek().kind === 'eof') throw new LatexError('latex-empty', 'Missing expression after y.', this.peek().offset);
    const expression = this.parseAdditive(0);
    const rest = this.peek();
    if (rest.kind !== 'eof') {
      if (isRelationToken(rest)) throw new LatexError('latex-relation', 'Plots support only explicit y = f(x) equations.', rest.offset);
      throw new LatexError('latex-syntax', `Unexpected token "${this.raw(rest)}".`, rest.offset);
    }
    return expression;
  }

  parseEquation(): { left: Ast; right: Ast } {
    if (this.peek().kind === 'eof') throw new LatexError('latex-empty', 'Formula is empty.', 0);
    const left = this.parseAdditive(0);
    const relation = this.peek();
    if (relation.kind !== 'punct' || relation.value !== '=') {
      throw new LatexError('latex-relation', 'Plot formulas must be written as an equation.', relation.offset);
    }
    this.take();
    const right = this.parseAdditive(0);
    const rest = this.peek();
    if (rest.kind !== 'eof') throw new LatexError('latex-syntax', `Unexpected token "${this.raw(rest)}".`, rest.offset);
    return { left, right };
  }

  private peek(ahead = 0): Token { return this.tokens[Math.min(this.pos + ahead, this.tokens.length - 1)]; }
  private take(): Token { return this.tokens[this.pos++]; }
  private atPunct(value: string, ahead = 0): boolean {
    const token = this.peek(ahead);
    return token.kind === 'punct' && token.value === value;
  }
  private atCommand(value: string): boolean {
    const token = this.peek();
    return token.kind === 'command' && token.value === value;
  }
  private expectPunct(value: string): Token {
    const token = this.peek();
    if (token.kind !== 'punct' || token.value !== value) throw new LatexError('latex-syntax', `Missing "${value}".`, token.offset);
    return this.take();
  }
  private raw(token: Token): string {
    if (token.kind === 'eof') return 'end of input';
    if (token.kind === 'command') return `\\${token.value}`;
    return this.source.slice(token.offset, token.offset + Math.max(1, token.value.length));
  }
  private make<T extends Ast>(node: T, offset: number, depth: number): T {
    if ((this.nodes += 1) > MAX_NODES) throw new LatexError('latex-budget', 'Formula is too complex.', offset);
    if (depth > MAX_DEPTH) throw new LatexError('latex-budget', 'Formula is nested too deeply.', offset);
    return node;
  }

  private parseAdditive(depth: number): Ast {
    let left = this.parseMultiplicative(depth + 1, false);
    while (this.atPunct('+') || this.atPunct('-')) {
      const token = this.take();
      const right = this.parseMultiplicative(depth + 1, false);
      left = this.make({ kind: 'binary', op: token.value as '+' | '-', left, right, offset: token.offset }, token.offset, depth);
    }
    return left;
  }

  private parseMultiplicative(depth: number, suppressFunction: boolean): Ast {
    let left = this.parseUnary(depth + 1, suppressFunction);
    for (;;) {
      const token = this.peek();
      let op: '*' | '/' | undefined;
      if (token.kind === 'punct' && (token.value === '/' || token.value === '*')) {
        op = this.take().value as '*' | '/';
      } else if (token.kind === 'command' && (token.value === 'cdot' || token.value === 'times')) {
        this.take();
        op = '*';
      } else if (suppressFunction && token.kind === 'command' && FUNCTION_COMMANDS.has(token.value)) {
        break;
      } else if (!startsFactor(token)) {
        break;
      } else {
        op = '*';
      }
      const right = this.parseUnary(depth + 1, suppressFunction);
      left = this.make({ kind: 'binary', op, left, right, offset: token.offset }, token.offset, depth);
    }
    return left;
  }

  private parseUnary(depth: number, suppressFunction: boolean): Ast {
    const token = this.peek();
    if (token.kind === 'punct' && (token.value === '+' || token.value === '-')) {
      this.take();
      const operand = this.parseUnary(depth + 1, suppressFunction);
      return token.value === '+' ? operand : this.make({ kind: 'unary', op: '-', operand, offset: token.offset }, token.offset, depth);
    }
    return this.parsePower(depth, suppressFunction);
  }

  private parsePower(depth: number, suppressFunction: boolean): Ast {
    const base = this.parseAtom(depth + 1, suppressFunction);
    if (!this.atPunct('^')) return base;
    const token = this.take();
    const exponent = this.parseScriptArgument(depth + 1);
    return this.make({ kind: 'binary', op: '^', left: base, right: exponent, offset: token.offset }, token.offset, depth);
  }

  private parseScriptArgument(depth: number): Ast {
    if (this.atPunct('{')) return this.parseDelimited('{', '}', 'braces', depth + 1);
    return this.parseUnary(depth + 1, false);
  }

  private parseAtom(depth: number, _suppressFunction: boolean): Ast {
    const token = this.peek();
    if (token.kind === 'number') {
      this.take();
      const value = Number(token.value);
      if (!Number.isFinite(value)) throw new LatexError('latex-number', `Number "${token.value}" is not finite.`, token.offset);
      return this.make({ kind: 'number', value, offset: token.offset }, token.offset, depth);
    }
    if (token.kind === 'letter') {
      this.take();
      return this.variable(token.value, token.offset, depth);
    }
    if (token.kind === 'punct') {
      if (token.value === '(') return this.parseDelimited('(', ')', 'parentheses', depth);
      if (token.value === '{') return this.parseDelimited('{', '}', 'braces', depth);
      if (token.value === '[') return this.parseDelimited('[', ']', 'brackets', depth);
      if (token.value === '|') return this.parseAbs(depth, token.offset, false);
      throw new LatexError('latex-syntax', `Cannot start an expression with "${token.value}".`, token.offset);
    }
    if (token.kind === 'command') {
      const name = token.value;
      if (name === 'frac' || name === 'dfrac' || name === 'tfrac') {
        this.take();
        const left = this.parseArgument(depth + 1);
        const right = this.parseArgument(depth + 1);
        return this.make({ kind: 'binary', op: '/', left, right, offset: token.offset }, token.offset, depth);
      }
      if (name === 'sqrt') {
        this.take();
        let index: Ast | null = null;
        if (this.atPunct('[')) { this.take(); index = this.parseAdditive(depth + 1); this.expectPunct(']'); }
        return this.make({ kind: 'call', name: 'sqrt', args: [this.parseArgument(depth + 1)], base: index, power: null, offset: token.offset }, token.offset, depth);
      }
      if (name === 'left') return this.parseLeft(depth);
      if (FUNCTION_COMMANDS.has(name)) return this.parseFunction(name as CallName, depth);
      if (name === 'pi') { this.take(); return this.make({ kind: 'constant', value: 'pi', offset: token.offset }, token.offset, depth); }
      if (isGreekCommand(name)) { this.take(); return this.variable(GREEK[name], token.offset, depth); }
      if (name === 'mathrm') {
        this.take();
        const group = this.readRawGroup();
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(group.raw)) {
          throw new LatexError('latex-name', '\\mathrm requires a valid parameter name.', group.offset);
        }
        return this.variable(group.raw, token.offset, depth);
      }
      if (name === 'begin') return this.parseCases(depth);
      if (name === 'lvert' || name === 'vert') return this.parseAbs(depth, token.offset, true);
      if (name === 'right') throw new LatexError('latex-syntax', '\\right has no matching \\left.', token.offset);
      if (name === 'text') throw new LatexError('latex-unsupported', '\\text is only allowed as the otherwise condition of a piecewise function.', token.offset);
      throw new LatexError('latex-unsupported', `Command \\${name} is not supported for computation.`, token.offset);
    }
    throw new LatexError('latex-syntax', 'Expression is incomplete.', token.offset);
  }

  private parseArgument(depth: number): Ast {
    if (this.atPunct('{')) return this.parseDelimited('{', '}', 'braces', depth + 1);
    if (this.peek().kind === 'eof') throw new LatexError('latex-syntax', 'Command is missing an argument.', this.peek().offset);
    return this.parseUnary(depth + 1, false);
  }

  private parseDelimited(open: string, close: string, label: string, depth: number): Ast {
    const start = this.expectPunct(open);
    if (this.atPunct(close)) throw new LatexError('latex-syntax', `Missing expression inside ${label}.`, start.offset);
    const value = this.parseAdditive(depth + 1);
    this.expectPunct(close);
    return value;
  }

  private parseAbs(depth: number, offset: number, commandForm: boolean): Ast {
    this.take();
    const atClose = () => this.atPunct('|') || this.atCommand('rvert') || (commandForm && this.atCommand('vert'));
    if (atClose()) throw new LatexError('latex-syntax', 'Absolute value is missing its contents.', offset);
    const value = this.parseAdditive(depth + 1);
    if (!atClose()) throw new LatexError('latex-syntax', 'Unpaired absolute value bar.', offset);
    this.take();
    return this.make({ kind: 'abs', value, offset }, offset, depth);
  }

  private parseLeft(depth: number): Ast {
    const leftToken = this.take();
    const open = this.readDelimiter();
    const value = this.parseAdditive(depth + 1);
    if (!this.atCommand('right')) throw new LatexError('latex-syntax', '\\left has no matching \\right.', leftToken.offset);
    this.take();
    const close = this.readDelimiter();
    if (open === '|' && close !== '|') throw new LatexError('latex-syntax', 'Unpaired absolute value bar.', leftToken.offset);
    return open === '|' ? this.make({ kind: 'abs', value, offset: leftToken.offset }, leftToken.offset, depth) : value;
  }

  private readDelimiter(): string {
    const token = this.peek();
    if (token.kind === 'punct' && '()[]|.'.includes(token.value)) return this.take().value;
    if (token.kind === 'command' && Object.hasOwn(DELIMITER_COMMANDS, token.value)) {
      return DELIMITER_COMMANDS[this.take().value];
    }
    throw new LatexError('latex-syntax', 'Missing delimiter after \\left/\\right.', token.offset);
  }

  private variable(name: string, offset: number, depth: number): Ast {
    if (name === 'y' && !this.allowY) {
      throw new LatexError('latex-name', 'y is the plot output marker and cannot appear in the expression.', offset);
    }
    return name === 'e' || name === 'pi'
      ? this.make({ kind: 'constant', value: name, offset }, offset, depth)
      : this.make({ kind: 'variable', name, offset }, offset, depth);
  }

  private parseFunction(name: CallName, depth: number): Ast {
    const offset = this.take().offset;
    const base = name === 'log' && this.atPunct('_') ? (this.take(), this.parseScriptArgument(depth + 1)) : null;
    const power = this.atPunct('^') ? (this.take(), this.parseScriptArgument(depth + 1)) : null;
    const args: Ast[] = [];
    if ((name === 'min' || name === 'max') && this.atPunct('(')) {
      this.take();
      if (this.atPunct(')')) throw new LatexError('latex-syntax', `\\${name} requires at least one argument.`, offset);
      args.push(this.parseAdditive(depth + 1));
      while (this.atPunct(',')) { this.take(); args.push(this.parseAdditive(depth + 1)); }
      this.expectPunct(')');
    } else if (this.atPunct('(')) {
      this.take();
      args.push(this.parseAdditive(depth + 1));
      this.expectPunct(')');
    } else {
      args.push(this.parseMultiplicative(depth + 1, true));
    }
    return this.make({ kind: 'call', name, args, base, power, offset }, offset, depth);
  }

  private parseCases(depth: number): Ast {
    const begin = this.take();
    const environment = this.readRawGroup();
    if (environment.raw.trim() !== 'cases') {
      throw new LatexError('latex-unsupported', `Environment "${environment.raw.trim()}" is not supported.`, environment.offset);
    }
    const branches: CaseBranch[] = [];
    while (!this.atCommand('end')) {
      if (this.peek().kind === 'eof') throw new LatexError('latex-syntax', 'cases environment is missing \\end{cases}.', begin.offset);
      if (this.atCommand('newline')) { this.take(); continue; }
      const value = this.parseAdditive(depth + 1);
      if (this.atPunct(',')) this.take();
      let when: When | null = null;
      if (this.atPunct('&')) {
        this.take();
        when = this.parseCaseCondition(depth + 1);
        if (this.atPunct(',')) this.take();
      }
      branches.push({ value, when });
      if (this.atCommand('newline')) { this.take(); continue; }
      if (this.atCommand('end')) break;
      const token = this.peek();
      throw new LatexError('latex-syntax', `Unexpected "${this.raw(token)}" after a cases branch.`, token.offset);
    }
    const end = this.take();
    if (this.readRawGroup().raw.trim() !== 'cases') {
      throw new LatexError('latex-syntax', '\\begin{cases} must be closed with \\end{cases}.', end.offset);
    }
    if (!branches.length) throw new LatexError('latex-syntax', 'cases environment has no branches.', begin.offset);
    return this.make({ kind: 'cases', branches, offset: begin.offset }, begin.offset, depth);
  }

  private parseCaseCondition(depth: number): When | null {
    if (this.atCommand('text')) {
      const token = this.take();
      const text = this.readRawGroup().raw.trim();
      if (text !== 'otherwise') throw new LatexError('latex-unsupported', `Unsupported piecewise condition text "${text}".`, token.offset);
      return null;
    }
    const left = this.parseAdditive(depth + 1);
    const token = this.peek();
    const op = isRelationToken(token);
    if (!op) throw new LatexError('latex-syntax', 'Piecewise condition requires one comparison.', token.offset);
    this.take();
    return { op, left, right: this.parseAdditive(depth + 1) };
  }

  private readRawGroup(): { raw: string; offset: number } {
    const open = this.expectPunct('{');
    let nesting = 1;
    let index = this.pos;
    for (; index < this.tokens.length; index += 1) {
      const token = this.tokens[index];
      if (token.kind === 'eof') break;
      if (token.kind !== 'punct') continue;
      if (token.value === '{') nesting += 1;
      else if (token.value === '}' && (nesting -= 1) === 0) break;
    }
    if (index >= this.tokens.length || this.tokens[index].kind === 'eof') {
      throw new LatexError('latex-syntax', 'Unclosed brace.', open.offset);
    }
    const close = this.tokens[index];
    this.pos = index + 1;
    return { raw: this.source.slice(open.offset + 1, close.offset), offset: open.offset + 1 };
  }
}
