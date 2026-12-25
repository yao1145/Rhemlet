# 开发与维护

**中文** · [English](README-en.md)

这些文档说明引擎内部结构、编译器架构以及支撑发布决策的测量记录。使用指南见[入门指南](../guides/local-guide-ch.md)、[参考](../reference/)和[接入](../integration/)。

| 主题 | 内容 |
| --- | --- |
| [引擎架构图谱](architecture-map-ch.md) | Standard 与 Lite 装配、编译与渲染、组件与主题挂载、Worker、导出和体积边界。 |
| [本地模块布局](local-module-layout-ch.md) | `src/local/` 下的模块落点、共享契约与导入规则。 |
| [Compiler V3：架构、调度与验收](compiler-v3-ch.md) | 后端选择、路由、Rust/Wasm 数据契约、消费路径、2026-12-13 验收记录与测量。 |
| [性能测试总览](performance-overview-ch.md) | 2026-12-25 Rocky Linux 统一基线（跨装配冷启动与 LCP、真实超长文档 V3、10 阶段完整矩阵、内嵌 Base64 图片预算与 LCP）及演进脉络。 |
| [跨仓库候选版本校验](release-matrix-ch.md) | 引擎、Editor 与 Demo 候选包的准备、校验流程及验证产物。 |

源码地图：[src/local/README.md](../../src/local/README.md) 和 [src/compiler/README.md](../../src/compiler/README.md)。本地开发流程与发布步骤见 [CONTRIBUTING-ch.md](../../CONTRIBUTING-ch.md)。

[性能测试总览](performance-overview-ch.md)链接到 `benchmarks/` 中的浓缩摘要。逐样本 JSON 与日志保留在本地 `artifacts/` 目录。
