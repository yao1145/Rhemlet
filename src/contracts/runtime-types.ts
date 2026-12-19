/** Primitive values and source coordinates shared across compiler stages. */
export interface SourceRange { start: number; end: number }
export type LocalScalar = string | number | boolean | null;
export interface LocalField {
  readonly name: string;
  readonly type: 'string' | 'number' | 'boolean';
}
export interface LocalRecord {
  readonly kind: 'record';
  readonly fields: readonly LocalField[];
  readonly values: readonly LocalScalar[];
}
export interface LocalTable {
  readonly kind: 'table';
  readonly fields: readonly LocalField[];
  readonly rows: readonly (readonly LocalScalar[])[];
}
export type LocalValue = LocalScalar | string[] | number[] | LocalRecord | LocalTable;
/** `array` retains its existing meaning: a homogeneous string array. */
export type LocalValueKind = 'string' | 'number' | 'boolean' | 'null' | 'array' | 'number-array'
  | `table:${string}` | `record:${string}`;
export type LocalLocale = 'en' | 'zh';

/** Public host binding projection shared by SDK manifests and the compiler. */
export interface LocalHostBindingSchema {
  readonly kind: 'string' | 'number' | 'boolean';
  readonly initialRule?: 'empty' | 'false' | 'nearest-zero' | 'min' | 'first-option';
  readonly min?: number;
  readonly max?: number;
  readonly step?: number;
  readonly options?: readonly string[];
  readonly exclusive?: boolean;
}
