# CLI 交互组件统一方案

状态：实施前方案。本轮交付文档；已确认保留 CODEX / CLAUDE 左右切换标签页。

## 目标与范围

统一本项目的文本与密码输入、单选、多选、平台标签页、确认、快捷键及交互生命周期。
覆盖所有自有 CLI 的交互入口；命令参数、配置结构、写入和请求确认条件沿用各命令规则。
`ccs sync` 的字段选择与预览按[同步方案](./CCS_SYNC.md)实施，共用本方案的组件。
实时监控沿用 `src/lib/live-view.ts`，本轮统一输入占用、退出清理及已有进度反馈的接入。

## 现状与问题

| 位置 | 当前问题 |
| --- | --- |
| `src/lib/prompt.ts` | 自制按键解析与重绘；输入只能末尾追加，左右键不能编辑；默认值留在提示中，难以修改或清空；长值截断后看不到编辑位置 |
| `src/lib/confirm.ts` | 独立 readline 确认，与输入组件的 Esc、Ctrl-C、终端恢复处理不同 |
| `src/commands/cimg.ts` | 配置另有 readline 表单；有限选项需要手输，错误结束整轮；请求确认与进度各自实现 |
| `src/commands/cstt.ts`、`ctts.ts` | 配置部分使用共享组件，请求确认另用 readline；取消出口及交互记录不一致 |
| `src/bin/*` | 只有部分命令识别正常取消，其他入口可能将取消显示为错误 |

已复现：输入 `ac` 后按左键再输入 `b` 得到 `acb`；清空已有默认值后提交仍恢复旧值；窄终端看不到长输入尾部。

## 技术选择

采用 [Inquirer 的独立组件](https://github.com/SBoudrias/Inquirer.js/tree/main/packages/prompts)：
`@inquirer/prompts` 提供 input、password、select、checkbox；
`@inquirer/core` 提供共用的渲染、按键和列表能力。普通组件直接使用上游实现。
平台标签页用 `createPrompt` 与 `@inquirer/core/list` 的 `useListPrompt` 组合，项目只维护标签切换与业务状态。
此选择同时覆盖 readline 文本编辑、默认值可编辑、行内校验、自定义输出流和现有标签页操作。

- `src/lib/prompt.ts` 是命令层的统一入口，负责主题、输出流、取消转换和交互记录。
- `src/lib/confirm.ts` 保留确认职责，调用共享输入；各命令传入动作文案及所需返回选项。
- 标签页放入 `src/lib/prompt-tabs.ts`；删除被替代的 `runPrompt`、`parseKeys` 和命令内 readline 表单。
- 按[上游运行要求](https://github.com/SBoudrias/Inquirer.js/tree/main/packages/prompts#installation)
  使用 prompts 9 / core 13，Node 范围为 `^22.22.2 || ^24.15.0 || >=26.0.0`。
  实施时同步 `package.json`、Node 类型依赖与 `docs/INSTALL.md`；当前开发环境 Node 24.20 满足要求。

## 组件规则与验收

| 组件 | 统一行为与验收标准 |
| --- | --- |
| 文本输入 | 已有值直接填入可编辑区，Enter 保留；左右、Home/End、Delete/Backspace、Ctrl-U 使用标准编辑行为；长值编辑位置可见；中文与粘贴 URL 正常 |
| 空值与校验 | 可选字段清空后提交得到空值；必填、格式或范围错误在原字段显示并保留输入。字段自身决定去空格规则，密钥与提示词保留原文 |
| 密码输入 | 使用 password 掩码输入，关闭显示原文快捷键；已有密钥提示“已设置，Enter 保留”；交互回显只显示已设置、保留或清空。允许清空的密钥提供显式“清空”选择 |
| 单选 | 上下移动、Enter 选择；聚焦当前值；禁用项说明原因；有限取值使用列表，例如 cimg 的 profile、ratio、size、quality |
| 多选 | 上下移动、空格勾选、`a` 全选或清空、Enter 提交；显示已选数量；长列表分页，聚焦项详情完整显示；是否允许空选由业务决定 |
| 平台标签页 | 左右切换 CODEX / CLAUDE，上下选 profile；各标签保留焦点，展示当前 profile、禁用原因；空标签仍可切换或取消 |
| 确认与返回 | 有确认要求的操作统一精确输入 `yes`，默认空输入结束；需要调整的预览提供 `b` 返回并保留编辑结果。sync 另有 `d` 返回方向，由调用方处理 |
| 快捷键 | 状态页保持高亮字母启动对应操作、其他键退出；共享提示与清理；进入输入或选择前结束快捷键监听 |
| 进度反馈 | cimg 保留已耗时、size、quality 和实际结果，使用共享生命周期管理；等待时只有一个输出组件更新终端，结束或取消先停止刷新再显示结果 |

普通文本采用 input 的 `prefill: 'editable'`，校验失败保持内容；取消处理与业务校验分开。
需要“跟随当前 profile”等含义时用具名选项；可选文本清空直接编辑，移除 `-` 清空约定。
组件提示只显示本步骤可用的键；列表标题、当前状态、校验错误和提交回显使用统一主题与间距。
长标签可缩略，但聚焦详情与写入预览展示完整路径和值；颜色之外保留状态文字。
窗口缩放时更新可见行数和换行，保持焦点、已选项及输入内容。

## 取消、输出与终端生命周期

- 表单、选择和确认统一：Esc 取消并以 `0` 退出；Ctrl-C 或输入结束以 `130` 退出。
  取消后尚未确认的文件修改、远端写入与外部请求均不执行，正常取消只显示简短结果。
- Esc 通过 readline 的 `keypress` 触发库的 `cancel()`，由共享会话管理监听与释放。
- 统一转换为 `PromptCancelledError`，在所有自有命令入口处理；原始运行错误沿用现有错误边界。
- 一次只有一个组件读取 stdin；结束时恢复 raw mode、光标、监听器及屏幕状态。
  监控的 `q`、任务取消键和 Ctrl-C 继续按各视图现有语义处理，并使用同一清理约束。
- 组件显式接收输出流；普通交互使用 stdout，`cstt -t` 的提示和确认继续使用 stderr，stdout 只含转写结果。
  交互检测依据 stdin 与所选输出流；无终端时沿用各命令的状态或预览输出，停止交互写入和付费请求。
- 通过现有 `recordUsagePrompt` 记录每步结果，覆盖请求确认；记录固定提示、取消、是否保留初值和勾选数量。
  可编辑默认值提交后与初值相同即为保留；记录中仅存结果标记。密码、路径、profile 名及输入内容均不写入交互记录。

## 迁移步骤

每步完成独立提交，更新拥有该行为的文档、测试及 `dist`；下一步开始前工作区保持干净。

| 步骤 | 实施位置与工作 | 验收标准 |
| --- | --- | --- |
| 1. 共享组件与首个流程 | `prompt.ts`、`confirm.ts`、`prompt-tabs.ts`；先迁移 `ccs add` 与 `ccs use/list/rm`；更新 `src/bin/ccs.ts` 的取消处理 | 中间编辑、清空、行内纠错、密码回显符合上表；左右标签页、当前选择及禁用状态可用；原有保存和确认条件保持 |
| 2. 配置表单 | 迁移 `ccs config`、`ccs proxy` 配置/选择/快捷键、`cimg config`、`cstt config`、`ctts config/ref` | 全部经共享组件输入；cimg 有限值可选且 size 跟随 ratio；错误可原地修改；可选字段可清空；更新对应操作指南 |
| 3. 确认与生命周期 | 移除 cimg/cstt/ctts 独立确认；统一 clvm、senv、codex-rename 确认接入及 `src/bin/*` 取消出口；整理 cimg 进度与 live-view 的输入交接 | 精确 yes 保留；取消无额外写入或请求；转写 stdout 纯净；交互记录完整；完成、取消和失败后终端可继续正常输入 |
| 4. 同步流程接入 | 按[同步方案](./CCS_SYNC.md)实现字段多选、预览与返回 | 同步复用统一组件，方向、勾选与返回状态符合已确认规则；其余同步验收由同步方案负责 |

本方案仅替换项目自有交互；包装命令启动的 Codex / Claude 客户端继续直接使用终端。
输入框的路径编辑沿用标准文本能力；选择项来源使用现有运行数据，业务配置能力按现有命令提供。

## 验证与文档收尾

- 定向验证 `test/prompt.test.js`：中间编辑、清空默认值、行内纠错、掩码不泄密、多选、左右标签页及终端恢复。
  复用 `test/helpers/terminal.js` 注入输入和输出流，按可观察结果断言。
- 各迁移命令补最小流程回归：取消无副作用、原有确认时机、cimg 联动选项、`cstt -t` 输出流及交互记录；复用现有测试。
- 临时 HOME 下手动验收长 URL、中文粘贴、窄窗口与缩放；不增加全屏输出快照或重新测试上游组件实现。
- 开发期间运行受影响的定向测试；每次代码提交前仅执行一次 `pnpm test`，随后 `git diff --check`。
  本轮仅文档，执行本地 Markdown 链接检查、`node --test test/cli-surface.test.js` 和 `git diff --check`。
- 完成后将共享规则并入 `docs/ENGINEERING_PREFERENCES.md`，更新各操作指南、`docs/TESTING_GUIDELINES.md`
  与 `docs/CLI_RUNTIME_RECORDS.md` 中受影响的约定；删除本计划，由 Git 历史保留决策过程。
