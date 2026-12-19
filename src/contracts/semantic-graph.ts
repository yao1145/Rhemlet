/** Minimal incremental semantic dependency tracker contract used by local evaluation. */
export interface SemanticGraphPort<TReport extends (...args: never[]) => void = (...args: never[]) => void> {
  sync(scope: string, values: ReadonlyMap<string, unknown>): void;
  write(scope: string, name: string, value: unknown): void;
  removeOutputs(scope: string, current: ReadonlySet<string>): void;
  read(scope: string, name: string): void;
  run<T>(
    key: string,
    inputs: readonly unknown[],
    report: TReport,
    evaluate: (report: TReport) => T,
    canReuse?: (cached: T) => boolean,
  ): T;
}
