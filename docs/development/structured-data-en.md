# Structured data RFC

English · [简体中文](structured-data-ch.md)

## From measurements to views

The [sample report](../../examples/local/structured-samples.reactive.md) keeps one source table. At a threshold of 20, both views show B and C and the mean is 25. At 30 only C remains and the mean is 30. Above 30 the table and chart show their empty states and the paragraph reports no valid samples. Tools can read the same result with `runtime.evaluate('kept')`.

## Semantics and compatibility

The static `types` attribute opts each dataset into structured reads. Omitting it keeps draft-4 text queries. A typed dataset also occupies a normal declaration name. Ordered column names and types participate in the computation type and incremental inference cache key. The source digest covers the type declaration. Controls, external writes, host function signatures and state files retain their scalar and flat array contracts. Macro parameters can carry read-only tables.

`LocalValue` adds `LocalTable` and `LocalRecord`. A table contains `fields` and positional `rows`. A record holds the same fields and one array of `values`. Snapshots freeze fields, rows and cell arrays. Reloading JSON validates and freezes them again. Exhaustive consumers of `LocalValueKind` must handle the `table:` and `record:` prefixes followed by the ordered fields as JSON. Equality compares schema, row order and scalar values. Empty tables keep their fields. Indexing and iteration supply all records needed by the report, so record literals can wait.

A table holds up to 1,000 rows and 20 columns. Column names have a 128 UTF-16 unit limit. The text index, including three metadata entries, headers and cells, shares the 10,000-entry and 100,000-character budgets. Table and array transforms share nesting and cumulative work limits. Unknown column errors point to the field selector. Filter missing values with `!= null` or supply a default with `??` before arithmetic, sorting or projection.

## Further use cases

Use `summarize` to compare sample batches. Combining results from several instruments raises two questions for deduplication and joins. Which reading should survive repeated sample IDs? How should a missing ID affect the joined result?
