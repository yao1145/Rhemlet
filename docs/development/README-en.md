# Development and maintenance

**English** · [中文](README-ch.md)

These documents describe the engine internals, the compiler architecture and the measurement records behind release decisions. Usage guides are in [guides](../guides/local-guide-en.md), [reference](../reference/) and [integration](../integration/).

| Topic | Contents |
| --- | --- |
| [Engine architecture map](architecture-map-en.md) | Standard and Lite assembly, compilation, rendering, components, themes, Workers, export and size boundaries. |
| [Local module layout](local-module-layout-en.md) | Module placement under `src/local/`, shared contracts and import rules. |
| [Compiler V3: architecture, dispatch and acceptance](compiler-v3-en.md) | Backend selection, routes, the Rust/Wasm data contract, consumer paths, the 2026-12-13 acceptance record and measurements. |
| [Performance overview](performance-overview-en.md) | Uniform 2026-12-25 Rocky Linux baseline (cross-assembly cold start and LCP, real long documents V3, 10-stage full matrix, and inline Base64 image budgets/LCP) and milestone history. |
| [Cross-repository candidate checks](release-matrix-en.md) | Preparing and verifying engine, Editor and Demo candidate tarballs, and the evidence a verified run produces. |

Source maps: [src/local/README.md](../../src/local/README.md) and [src/compiler/README.md](../../src/compiler/README.md). Local development workflow and release steps are in [CONTRIBUTING.md](../../CONTRIBUTING.md).

The [performance overview](performance-overview-en.md) links the condensed summaries in `benchmarks/`. Per-sample JSON and logs stay in the local `artifacts/` directory.
