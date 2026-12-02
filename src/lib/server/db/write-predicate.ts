/** An internal, parameterized predicate evaluated inside a D1 write. */
export interface SqlWritePredicate {
  sql: string;
  bindings: readonly unknown[];
}
