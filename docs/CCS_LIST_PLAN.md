# `ccs list` 优化方案

## 范围

- 为非交互 `ccs list` 增加带表头的对齐表格。
- 默认显示紧凑 URL 主机名，使用 `--full` 显示完整 URL。
- 时间列统一为简短相对时间，增加添加、使用、切换时间。
- 记录并展示每个配置是否曾经成功调用 alpha search。
- 保持交互式 profile 浏览器的选择行为，复用现有表格和使用记录能力。

## 实现步骤

1. 扩展 profile 使用记录事件，保存 `added_at` 和 `search_succeeded_at`。
2. 在 `ccs add` 新建 profile 后记录添加时间，在代理成功返回 alpha search 后记录搜索成功时间。
3. 将 `ccs list` 参数解析为 `ccs list [--full]`，默认以主机名展示 URL，`--full` 使用原始 URL。
4. 使用现有 `renderTable` 输出表头和稳定列顺序，时间单元格只保留相对时间值。
5. 更新 `docs/CCS.md`、`docs/CLI_RUNTIME_RECORDS.md` 与定向测试。

## 验收标准

- `ccs list` 输出 CODEX / CLAUDE 分组，表头、列宽和内容对齐。
- 默认 URL 为域名或主机名，`ccs list --full` 显示完整 URL。
- 表格包含 `ADD`、`USED`、`SWITCHED`、`SEARCH`，无记录显示 `-`，成功搜索显示 `yes`。
- 新建 profile 和成功 alpha search 后，对应本地记录可被下一次 `ccs list` 读取。
- 旧版 profile 使用记录仍可读取，定向测试和提交前全量测试通过。
