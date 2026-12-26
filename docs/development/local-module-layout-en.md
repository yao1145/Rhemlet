# Local module layout

**English** · [中文](local-module-layout-ch.md)

See the [local source map](../../src/local/README.md) and the [compiler source map](../../src/compiler/README.md) for the current directory trees.

## Choosing a location

- Put source offsets and editor tooling in `source/`. Put CommonMark and Rhemlet scanning in `parsing/`, and native HTML grammar, sanitization, and recovery in `html/`.
- Put component schema, normalization, shared rules, limits, and diagnostics in `configuration/`. Parsing, compilation, and the SDK use that component vocabulary.
- Put local compiler APIs and backend policy in `compilation/`. The shared syntax, semantics, incremental reuse and sessions live in `src/compiler/core/`. Worker messages, serialization and patches live in `src/compiler/transport/`. The Worker pool lives in `transport/`. Live state and document updates live in `runtime/`.
- Put expression parsing, inference, and built-ins in `evaluation/expression/`. LaTeX, sampling, and KaTeX display live in `evaluation/math/`. The minimal compiler uses LaTeX for formula dependency tracking. The standard assembly adds display and plot checks.
- Keep React document views, projections, and document styles in `src/react/rendering/document/`. Code, image, and table views live with their feature helpers. Diagram geometry lives in `src/components/diagram/`. Document theme resolution and CSS layer contracts live in `src/themes/`. React locale context lives in `src/react/localization.tsx`.

## Contracts and imports

Use `src/local/types.ts` for shared document, node, diagnostic, and value contracts. Keep parser state, compiler services, session statistics, and view props in the modules that own them.

Import each implementation module directly. Keep optional capabilities at the assembly or feature that uses them. The local root `index.ts` feeds the package root. Consumer entry points are declared in [package.json](../../package.json).
