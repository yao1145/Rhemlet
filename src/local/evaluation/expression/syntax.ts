import type { LocalValue } from '../../types';
import type { InstalledExpressionFunction } from './extensions';
import { datasetSymbol, MACRO_SYMBOL_PATTERN } from './internal-names';
import {
  BUILTIN_SET, CONSTANTS, FORBIDDEN_NAMES, isDatasetFunction, LocalExpressionError,
  MAX_AST_DEPTH, MAX_AST_NODES, MAX_PARSE_DEPTH, MAX_STRING_LENGTH, MAX_TRANSFORM_DEPTH,
  RESERVED_NAMES, type BuiltinName, type DatasetFunctionName,
} from './values';

type TokenKind = 'number' | 'string' | 'ident' | 'punct' | 'eof';
interface Token { kind: TokenKind; value: string; start: number; number?: number }
type BinaryOperator = '+' | '-' | '*' | '/' | '%' | '==' | '!=' | '<' | '<=' | '>' | '>=' | '&&' | '||' | '??';
type TransformName = 'filter' | 'map' | 'sortBy' | 'derive' | 'summarize';

export type Ast =
  | { kind: 'literal'; value: LocalValue; start: number }
  | { kind: 'reference'; name: string; start: number }
  | { kind: 'unary'; operator: '-' | '+' | '!'; operand: Ast; start: number }
  | { kind: 'binary'; operator: BinaryOperator; left: Ast; right: Ast; start: number }
  | { kind: 'conditional'; test: Ast; consequent: Ast; alternate: Ast; start: number }
  | { kind: 'array'; elements: Ast[]; start: number }
  | { kind: 'index'; target: Ast; index: Ast; start: number }
  | { kind: 'extension'; fn: InstalledExpressionFunction; args: Ast[]; start: number }
  | { kind: 'call'; name: BuiltinName; args: Ast[]; start: number };

const NUMBER_PATTERN = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/;
const IDENT_START = /[A-Za-z_]/;
const IDENT_PART = /[A-Za-z0-9_]/;
const TWO_CHAR_OPS = new Set(['==', '!=', '<=', '>=', '&&', '||', '??']);
const STRING_ESCAPES: Record<string, string> = {
  '\\': '\\', "'": "'", '"': '"', n: '\n', t: '\t', b: '\b', f: '\f', r: '\r',
};
const BINARY_PRECEDENCE: readonly (readonly BinaryOperator[])[] = [
  ['??'], ['||'], ['&&'], ['==', '!='], ['<', '<=', '>', '>='], ['+', '-'], ['*', '/', '%'],
];
const TRANSFORM_NAMES: ReadonlySet<string> = new Set<TransformName>(['filter', 'map', 'sortBy', 'derive', 'summarize']);

/** Iteration-scope names bound by a transform's callback argument. */
export const ITERATION_NAMES: ReadonlySet<string> = new Set(['item', 'index']);

export const ARITY: Readonly<Record<BuiltinName, readonly [number, number]>> = {
  abs: [1, 1], sqrt: [1, 1], floor: [1, 1], ceil: [1, 1], round: [1, 2],
  min: [1, Number.MAX_SAFE_INTEGER], max: [1, Number.MAX_SAFE_INTEGER],
  pow: [2, 2], sin: [1, 1], cos: [1, 1], tan: [1, 1],
  asin: [1, 1], acos: [1, 1], atan: [1, 1], exp: [1, 1], log: [1, 1],
  len: [1, 1], contains: [2, 2], clamp: [3, 3], number: [1, 1], string: [1, 1],
  sum: [1, 1], average: [1, 1], minOf: [1, 1], maxOf: [1, 1],
  variance: [1, 2], stddev: [1, 2], median: [1, 1], quantile: [2, 2],
  range: [2, 3], join: [1, 2], split: [2, 2],
  formatNumber: [1, 4], formatPercent: [1, 3], formatScientific: [1, 3], formatCurrency: [1, 4],
  trim: [1, 1], lower: [1, 1], upper: [1, 1], startsWith: [2, 2],
  endsWith: [2, 2], replace: [3, 3], slice: [2, 3], ifBlank: [2, 2],
  dateCompare: [2, 2], dateDiff: [2, 3], dateAdd: [2, 3], formatDate: [1, 2],
  filter: [2, 2], map: [2, 2], sortBy: [2, 3], select: [2, Number.MAX_SAFE_INTEGER], derive: [3, 3], summarize: [3, 3], lookup: [2, 3], row: [2, 2], column: [2, 2],
};

function lex(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < source.length) {
    const char = source[i];
    if (/\s/.test(char)) { i += 1; continue; }

    if ((char >= '0' && char <= '9') || (char === '.' && /[0-9]/.test(source[i + 1] ?? ''))) {
      const match = NUMBER_PATTERN.exec(source.slice(i));
      if (!match) throw new LocalExpressionError('expression-syntax', 'Invalid number.', i);
      const raw = match[0];
      const value = Number(raw);
      if (!Number.isFinite(value)) throw new LocalExpressionError('expression-number', `Number must be finite: ${raw}.`, i);
      tokens.push({ kind: 'number', value: raw, start: i, number: value });
      i += raw.length;
      continue;
    }

    if (char === '"' || char === "'") {
      const start = i;
      let text = '';
      let j = i + 1;
      let closed = false;
      while (j < source.length) {
        const current = source[j];
        if (current === char) { closed = true; j += 1; break; }
        if (current === '\n' || current === '\r') {
          throw new LocalExpressionError('expression-string', 'String literals cannot span lines.', start);
        }
        if (current === '\\') {
          const next = source[j + 1];
          if (next === undefined) break;
          if (next === 'u') {
            const hex = source.slice(j + 2, j + 6);
            if (!/^[0-9a-f]{4}$/i.test(hex)) {
              throw new LocalExpressionError('expression-string', 'Use four hexadecimal digits after a Unicode escape.', j);
            }
            text += String.fromCharCode(parseInt(hex, 16));
            j += 6;
            continue;
          }
          if (!Object.hasOwn(STRING_ESCAPES, next)) {
            throw new LocalExpressionError('expression-string', `Unsupported escape \\${next}.`, j);
          }
          text += STRING_ESCAPES[next];
          j += 2;
          continue;
        }
        text += current;
        j += 1;
      }
      if (!closed) throw new LocalExpressionError('expression-string', 'Unterminated string literal.', start);
      if (text.length > MAX_STRING_LENGTH) {
        throw new LocalExpressionError('expression-budget', 'String literal exceeds the length limit.', start);
      }
      tokens.push({ kind: 'string', value: text, start });
      i = j;
      continue;
    }

    if (char === '@') {
      const identifier = MACRO_SYMBOL_PATTERN.exec(source.slice(i))?.[0];
      if (identifier) {
        tokens.push({ kind: 'ident', value: identifier, start: i });
        i += identifier.length;
        continue;
      }
    }
    if (IDENT_START.test(char)) {
      let j = i + 1;
      while (j < source.length && IDENT_PART.test(source[j])) j += 1;
      tokens.push({ kind: 'ident', value: source.slice(i, j), start: i });
      i = j;
      continue;
    }

    if (source.startsWith('!==', i) || source.startsWith('===', i)) {
      throw new LocalExpressionError('expression-syntax', `Unsupported operator ${source.slice(i, i + 3)}.`, i);
    }
    const two = source.slice(i, i + 2);
    if (TWO_CHAR_OPS.has(two)) {
      tokens.push({ kind: 'punct', value: two, start: i });
      i += 2;
      continue;
    }
    if ('+-*/%()!<>?:,[]'.includes(char)) {
      tokens.push({ kind: 'punct', value: char, start: i });
      i += 1;
      continue;
    }
    if (char === '=') throw new LocalExpressionError('expression-assignment', 'Assignments are not supported.', i);
    if (char === '.') throw new LocalExpressionError('expression-property', 'Property access is not supported.', i);
    if (char === '&' || char === '|') {
      throw new LocalExpressionError('expression-syntax', `Use ${char}${char} for logical operations.`, i);
    }
    throw new LocalExpressionError('expression-syntax', `Unrecognized character "${char}".`, i);
  }
  tokens.push({ kind: 'eof', value: '', start: source.length });
  return tokens;
}

export function rewriteExpressionReferences(
  source: string,
  reference: (name: string, start: number) => string,
): string {
  let result = '';
  let start = 0;
  new Parser(source, (name, offset) => {
    result += source.slice(start, offset) + reference(name, offset);
    start = offset + name.length;
  }).parse();
  return result + source.slice(start);
}

function astDepth(ast: Ast): number {
  let maximum = 0;
  const stack: { node: Ast; depth: number }[] = [{ node: ast, depth: 1 }];
  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    if (depth > maximum) maximum = depth;
    const next = depth + 1;
    if (node.kind === 'unary') stack.push({ node: node.operand, depth: next });
    else if (node.kind === 'binary') stack.push({ node: node.left, depth: next }, { node: node.right, depth: next });
    else if (node.kind === 'conditional') {
      stack.push({ node: node.test, depth: next }, { node: node.consequent, depth: next }, { node: node.alternate, depth: next });
    } else if (node.kind === 'index') stack.push({ node: node.target, depth: next }, { node: node.index, depth: next });
    else if (node.kind === 'array') for (const el of node.elements) stack.push({ node: el, depth: next });
    else if (node.kind === 'extension' || node.kind === 'call') for (const arg of node.args) stack.push({ node: arg, depth: next });
  }
  return maximum;
}

export class Parser {
  private readonly tokens: Token[];
  private position = 0;
  private nodeCount = 0;
  private transformNesting = 0;
  private transformScopeDepth = 0;
  private readonly dependencyNames: string[] = [];
  private readonly dependencySet = new Set<string>();
  private readonly dependencyStarts = new Map<string, number>();

  constructor(
    source: string,
    private readonly onFreeReference?: (name: string, offset: number, inIterationScope: boolean) => void,
    private readonly functions?: ReadonlyMap<string, InstalledExpressionFunction>,
  ) {
    this.tokens = lex(source);
  }

  get dependencies(): string[] { return this.dependencyNames; }
  get dependencyOffsets(): ReadonlyMap<string, number> { return this.dependencyStarts; }

  parse(): Ast {
    if (this.peek().kind === 'eof') throw new LocalExpressionError('expression-empty', 'Expression is empty.', 0);
    const ast = this.parseConditional(0);
    const token = this.peek();
    if (token.kind !== 'eof') {
      throw new LocalExpressionError('expression-syntax', `Unexpected content "${token.value}".`, token.start);
    }
    if (astDepth(ast) > MAX_AST_DEPTH) {
      throw new LocalExpressionError('expression-budget', 'Expression is nested too deeply.', ast.start);
    }
    return ast;
  }

  private peek(): Token { return this.tokens[this.position]; }
  private next(): Token { return this.tokens[this.position++]; }
  private isPunct(value: string): boolean {
    const token = this.peek();
    return token.kind === 'punct' && token.value === value;
  }
  private expect(value: string): Token {
    const token = this.peek();
    if (token.kind !== 'punct' || token.value !== value) {
      throw new LocalExpressionError('expression-syntax', `Missing "${value}".`, token.start);
    }
    return this.next();
  }
  private node(ast: Ast, depth: number, start: number): Ast {
    if ((this.nodeCount += 1) > MAX_AST_NODES) {
      throw new LocalExpressionError('expression-budget', 'Expression is too complex.', start);
    }
    if (depth > MAX_PARSE_DEPTH) {
      throw new LocalExpressionError('expression-budget', 'Expression is nested too deeply.', start);
    }
    return ast;
  }

  private parseConditional(depth: number): Ast {
    const test = this.parseBinary(0, depth);
    if (!this.isPunct('?')) return test;
    this.next();
    const consequent = this.parseConditional(depth + 1);
    this.expect(':');
    const alternate = this.parseConditional(depth + 1);
    return this.node({ kind: 'conditional', test, consequent, alternate, start: test.start }, depth, test.start);
  }

  private parseBinary(level: number, depth: number): Ast {
    if (level >= BINARY_PRECEDENCE.length) return this.parseUnary(depth);
    const ops = BINARY_PRECEDENCE[level];
    let left = this.parseBinary(level + 1, depth);
    while (this.peek().kind === 'punct' && ops.includes(this.peek().value as BinaryOperator)) {
      const operator = this.next().value as BinaryOperator;
      const right = this.parseBinary(level + 1, depth);
      left = this.node({ kind: 'binary', operator, left, right, start: left.start }, depth, left.start);
    }
    return left;
  }

  private parseUnary(depth: number): Ast {
    const token = this.peek();
    if (token.kind === 'punct' && (token.value === '-' || token.value === '+' || token.value === '!')) {
      this.next();
      const operand = this.parseUnary(depth + 1);
      return this.node({ kind: 'unary', operator: token.value as '-' | '+' | '!', operand, start: token.start }, depth, token.start);
    }
    return this.parsePrimary(depth);
  }

  private parsePrimary(depth: number): Ast {
    let base = this.parseAtom(depth);
    while (this.isPunct('[')) {
      this.next();
      const index = this.parseConditional(depth + 1);
      this.expect(']');
      base = this.node({ kind: 'index', target: base, index, start: base.start }, depth, base.start);
    }
    return base;
  }

  private parseCommaList(depth: number, terminator: string): Ast[] {
    const items: Ast[] = [];
    if (!this.isPunct(terminator)) {
      items.push(this.parseConditional(depth + 1));
      while (this.isPunct(',')) {
        this.next();
        items.push(this.parseConditional(depth + 1));
      }
    }
    return items;
  }

  private parseDatasetArguments(call: DatasetFunctionName, depth: number): Ast[] {
    if (this.isPunct(')')) return [];
    const token = this.next();
    if (token.kind !== 'ident' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(token.value)) {
      throw new LocalExpressionError('expression-syntax', `The first argument to ${call} must be a dataset name.`, token.start);
    }
    const name = datasetSymbol(token.value);
    this.trackReference(name, token.start);
    const args = [this.node({ kind: 'reference', name, start: token.start }, depth + 1, token.start)];
    while (this.isPunct(',')) {
      this.next();
      args.push(call === 'lookup' ? this.parseLookupSelector(depth + 1) : this.parseConditional(depth + 1));
    }
    return args;
  }

  private parseLookupSelector(depth: number): Ast {
    const start = this.peek().start;
    const sign = this.isPunct('-') || this.isPunct('+') ? this.next().value : undefined;
    const token = this.next();
    if ((token.kind !== 'number' && (token.kind !== 'string' || sign !== undefined))
      || (!this.isPunct(',') && !this.isPunct(')'))) {
      throw new LocalExpressionError('expression-syntax', 'Function lookup requires a numeric or string literal selector.', start);
    }
    const value = token.kind === 'number' ? (sign === '-' ? -1 : 1) * token.number! : token.value;
    return this.node({ kind: 'literal', value, start }, depth, start);
  }

  private trackReference(name: string, start: number): void {
    this.onFreeReference?.(name, start, this.transformScopeDepth > 0);
    if (!this.dependencySet.has(name)) {
      this.dependencySet.add(name);
      this.dependencyNames.push(name);
      this.dependencyStarts.set(name, start);
    }
  }

  private parseTransformArguments(name: TransformName, start: number, depth: number): Ast[] {
    if ((this.transformNesting += 1) > MAX_TRANSFORM_DEPTH) {
      this.transformNesting -= 1;
      throw new LocalExpressionError('local.transform.depth', `Array transforms nest at most ${MAX_TRANSFORM_DEPTH} deep.`, start);
    }
    try {
      if (name === 'summarize') return this.parseCommaList(depth, ')');
      const args: Ast[] = [];
      if (this.isPunct(')')) return args;
      args.push(this.parseConditional(depth + 1));
      if (name === 'derive') {
        if (this.isPunct(',')) {
          this.next();
          args.push(this.parseConditional(depth + 1));
        }
        if (this.isPunct(',')) {
          this.next();
          this.transformScopeDepth += 1;
          try { args.push(this.parseConditional(depth + 1)); } finally { this.transformScopeDepth -= 1; }
          while (this.isPunct(',')) { this.next(); args.push(this.parseConditional(depth + 1)); }
        }
        return args;
      }
      if (this.isPunct(',')) {
        this.next();
        this.transformScopeDepth += 1;
        try { args.push(this.parseConditional(depth + 1)); } finally { this.transformScopeDepth -= 1; }
        while (this.isPunct(',')) { this.next(); args.push(this.parseConditional(depth + 1)); }
      }
      if (name === 'sortBy' && args.length > 2) {
        const order = args[2];
        if (order.kind !== 'literal' || (order.value !== 'asc' && order.value !== 'desc')) {
          throw new LocalExpressionError('local.transform.order', "Function sortBy requires the literal order 'asc' or 'desc'.", order.start);
        }
      }
      return args;
    } finally {
      this.transformNesting -= 1;
    }
  }

  private parseAtom(depth: number): Ast {
    const token = this.peek();
    if (token.kind === 'number') {
      this.next();
      return this.node({ kind: 'literal', value: token.number as number, start: token.start }, depth, token.start);
    }
    if (token.kind === 'string') {
      this.next();
      return this.node({ kind: 'literal', value: token.value, start: token.start }, depth, token.start);
    }
    if (token.kind === 'ident') {
      this.next();
      const name = token.value;
      if (this.isPunct('(')) {
        if (!BUILTIN_SET.has(name)) {
          const fn = this.functions?.get(name);
          if (!fn) throw new LocalExpressionError('expression-unknown-function', `Unknown function "${name}".`, token.start);
          this.next();
          const args = this.parseCommaList(depth, ')');
          this.expect(')');
          const count = fn.signature.parameters.length;
          if (args.length !== count) {
            throw new LocalExpressionError('expression-arity', `Function ${name} expects ${count} arguments.`, token.start);
          }
          for (const dependency of fn.signature.dependencies) this.trackReference(dependency.name, token.start);
          return this.node({ kind: 'extension', fn, args, start: token.start }, depth, token.start);
        }
        this.next();
        const args = isDatasetFunction(name) ? this.parseDatasetArguments(name, depth)
          : TRANSFORM_NAMES.has(name) ? this.parseTransformArguments(name as TransformName, token.start, depth)
            : this.parseCommaList(depth, ')');
        this.expect(')');
        const [min, max] = ARITY[name as BuiltinName];
        if (args.length < min || args.length > max) {
          const expected = min === max ? `${min} ${min === 1 ? 'argument' : 'arguments'}`
            : min === 1 ? 'at least one argument' : `${min}–${max} arguments`;
          throw new LocalExpressionError('expression-arity', `Function ${name} expects ${expected}.`, token.start);
        }
        return this.node({ kind: 'call', name: name as BuiltinName, args, start: token.start }, depth, token.start);
      }
      if (name === 'true' || name === 'false') {
        return this.node({ kind: 'literal', value: name === 'true', start: token.start }, depth, token.start);
      }
      if (name === 'null') return this.node({ kind: 'literal', value: null, start: token.start }, depth, token.start);
      const constant = CONSTANTS.get(name);
      if (constant !== undefined) return this.node({ kind: 'literal', value: constant, start: token.start }, depth, token.start);
      if (FORBIDDEN_NAMES.has(name)) {
        throw new LocalExpressionError('expression-forbidden-name', `Name "${name}" is not allowed.`, token.start);
      }
      if (BUILTIN_SET.has(name) && RESERVED_NAMES.has(name)) {
        throw new LocalExpressionError('expression-syntax', `Function ${name} must be called with parentheses.`, token.start);
      }
      if (!(this.transformScopeDepth > 0 && ITERATION_NAMES.has(name))) this.trackReference(name, token.start);
      return this.node({ kind: 'reference', name, start: token.start }, depth, token.start);
    }
    if (token.kind === 'punct' && token.value === '(') {
      this.next();
      const inner = this.parseConditional(depth + 1);
      this.expect(')');
      return inner;
    }
    if (token.kind === 'punct' && token.value === '[') {
      this.next();
      const elements = this.parseCommaList(depth, ']');
      this.expect(']');
      return this.node({ kind: 'array', elements, start: token.start }, depth, token.start);
    }
    throw new LocalExpressionError('expression-syntax', 'Expected an expression.', token.start);
  }
}
