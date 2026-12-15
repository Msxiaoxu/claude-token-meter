# 用量统计（token-meter）

[简体中文](README.md) | [English](README.en.md)

Claude Code 自带的 `/usage` 只告诉你「这个会话一共用了多少」。这个插件把它拆开来看：**一条消息一行**，让你看清到底是哪条消息把用量吃掉的、为什么。

---

## 1. 这个应用能做什么

- **这条消息花了多少？** 把「输入」（你发的话，外加读取整段对话）和「输出」（Claude 的回答、思考、工具调用、子代理）分开算，折成 **API 等价人民币**。
- **回来接着聊为什么会突然变贵？** 提示缓存过期后，第一条消息可能比一小时前贵 20～80 倍；插件会标出来，还会提前告诉你下一条大概要花多少。
- **换成别家模型要花多少？** 供应商和模型可以在 **DeepSeek、ChatGPT、Claude、Kimi、MiniMax、GLM** 之间随时切换，金额立刻按新价目表重算；**token 数不受影响**——它才是这个插件真正统计的东西。
- **只想看某一天、某个时段？** 点月历上的某一天，或框一段日期，再挑当天哪几个小时，金额和 token 数会跟着变。
- **这个目录一共用了多少？** 切到「工作区」，把当前文件夹及其所有子目录 / git worktree 下的会话合起来统计，按每个会话列出各自的 tokens 与费用。

> 这些人民币是「按 API 标价折算的等价费用」，只是用来比较消息的尺子，**订阅不会真的扣这笔钱**。

---

## 2. 界面长什么样子

面板在聊天旁边打开，顶部有 **本会话 / 工作区** 两个标签。

**本会话**：上半屏选供应商和模型、看合计、选读数时间范围、看缓存；下半屏是每条消息的费用图和消息列表。

<p align="center"><img src="docs/images/pane-overview.png" width="420" alt="面板上半屏：供应商与模型、本对话合计与输入/输出拆分条、读数时间范围的月历与当天时段、缓存倒计时、每条消息费用图"></p>
<p align="center"><sub>上半屏：模型切换 · 本对话合计 · 读数时间范围 · 缓存状态</sub></p>

<p align="center"><img src="docs/images/pane-messages.png" width="420" alt="面板下半屏：每条消息的费用柱状图、带独立时间栏的消息列表、每条消息显示模型和金额"></p>
<p align="center"><sub>下半屏：费用图 · 消息列表 · 每条消息用的模型</sub></p>

**工作区**：统计范围变成当前本地目录树，顶部是全量合计与读数时间范围，下面按会话列出总 tokens、费用和消息数。

<p align="center"><img src="docs/images/pane-workspace-overview.png" width="420" alt="工作区上半屏：本会话 / 工作区两个标签、整个目录树的会话数消息数总 tokens、读数时间范围的月历和当天时段"></p>
<p align="center"><sub>工作区上半屏：整个目录树合计 · 读数时间范围</sub></p>

<p align="center"><img src="docs/images/pane-workspace-sessions.png" width="420" alt="工作区下半屏：按会话列出每个会话的总 tokens、总费用、消息数、最近活跃时间"></p>
<p align="center"><sub>工作区下半屏：每个会话用了多少 tokens · 费用 · 日历时段用量</sub></p>

命令行还能生成一份 HTML 报告，把某个会话的所有消息列成表：

<p align="center"><img src="docs/images/cli-report.png" width="640" alt="命令行 HTML 报告：顶部合计卡片、每条消息的费用柱状图、逐条消息明细表"></p>
<p align="center"><sub>命令行报告：<code>npm run report -- --html report.html</code></sub></p>

> 截图取自较早的面板版本：供应商 / 模型按钮后来扩到 **6 家 32 个模型**（新增 GLM），日历区标题改为「读数时间范围」、两个列表改为分页且按钮改成「按日历」。以你实际加载的面板为准。

---

## 3. 怎么安装

**Claude Code 终端会话**里输入（添加市场时回答 `y`，范围选 **user**，当前会话立刻生效）：

```
/plugin install token-meter --marketplace Msxiaoxu/claude-token-meter
```

也可以在 shell 里：

```bash
claude plugin install token-meter --marketplace Msxiaoxu/claude-token-meter
```

**桌面应用**里 `/plugin` 跑不了：点输入框旁的 **+** → **Plugins** → 用 `Msxiaoxu/claude-token-meter` **Add marketplace**，再 **Add plugin**；已经打开的聊天执行 `/reload-plugins`，新聊天会自动加载。

装过旧版？`claude plugin update token-meter@claude-token-meter`，再在每个打开的聊天里 `/reload-plugins`。老用户请先卸掉更早的 `usage-meter@claude-token-usage` 和旧市场。

> 前提：单行安装需要 Claude Code 2.1.275+；命令行报告需要 Node 22.18+。
>
> **为什么市场名和插件名不一样？** 第三方插件的**名字**不能以 `claude-` 开头（`claude plugin validate` 会拒绝），市场名不受限制。所以安装写 `token-meter@claude-token-meter`，命令是 `/token-meter`。

---

## 4. 怎么使用

装好后输入 `/token-meter` 打开面板。第一次想先看全貌，用 `/token-meter demo` 填示例数据，再输一次返回。

**先选范围**：顶部两个标签切换的是统计范围——

- **本会话**：只看当前对话，下面按消息逐条列。
- **工作区**：把**当前打开的本地文件夹及其所有子目录 / git worktree** 里的对话合在一起，下面按会话列。这里的「工作区」是本地目录树，不是云端工作区。

**常用三步**：

1. **选供应商 → 选模型**。一共 6 家 32 个模型（DeepSeek、ChatGPT、Claude、Kimi、MiniMax、GLM），完整 id 用 `npm run report -- --plan-list` 查。换的是换算钱用的尺子，token 数、消息数、会话数永远不变；切换后会重算整段历史，不只是新消息。
2. **选读数时间范围**。月历点某一天、或切「区间」框一段日期（可跨月），再挑当天哪几个小时；上方的金额和 tokens 读数会跟着变。**日历只改读数，不会自动筛列表**——两个列表各有自己的固定筛选栏（`今天 / 昨天 / 近 7 天 / 全部 / 按日历`），默认都是「全部」，点 `按日历` 才让列表跟日历走。
3. **看明细**。两个列表都**默认列出全部内容**，内容多时按 20 条一页翻页，不截断固定条数。消息列表里点 `详情` 展开这条消息背后每一次请求的 token 明细，点 `显示更多消息` 看更长的原文；工作区页每行是一个会话，点 `重新统计` 可刷新。

**命令一览**

| 命令 | 作用 |
| --- | --- |
| `/token-meter` | 打开面板；状态带被隐藏时重新显示 |
| `/token-meter hide` / `show` | 隐藏 / 显示输入框上方的状态带 |
| `/token-meter notes-off` / `notes-on` | 关闭 / 开启每条回复下方的用量行 |
| `/token-meter demo` | 用示例数据填满面板，再输一次返回 |
| `/token-meter workspace-demo` | 用示例数据预览工作区，再输一次关闭 |

---

## 5. 功能有哪些

- **逐条消息用量**：输入 / 输出拆分、缓存过期损失、下一条消息的花费预测。
- **多供应商价目表**：6 家 32 个模型一键切换，只改金额不改 token 数。
- **读数时间范围与列表筛选**：月历单日 / 区间（支持跨月）、当天时段、本月快捷；两个列表另有独立时间栏。
- **工作区统计**：本地目录树（含子目录与 git worktree）按会话汇总，续聊 / 分支去重。
- **每周限额**：本周用量、重置时间、按对话拆分。
- **状态带与提示**：输入框上方的缓存倒计时与下一条预测；每条回复下方一行，直接报本条消息输入 / 输出 / 合计各花了多少钱、多少 token，缓存过期多花的钱也标在这一行（细项留在面板里）；缓存过期 toast。
- **命令行报告**：终端表格与 HTML 页面，只读本机转录。

---

## 其他

**数字怎么来的**：输入是读取对话加上你的新文本，输出是 Claude 为回答所做的一切（思考、写作、工具往返、子代理和顾问）。金额按所选价目表折算，DeepSeek / Kimi / MiniMax / GLM 用官方人民币报价原样录入，OpenAI / Claude 的美元标价按固定汇率折成人民币；带 ≈ 的数字含估算的输出。价格表是 2026-12-09 各家公开标价，见 [lib/pricing.ts](plugins/token-meter/lib/pricing.ts)；忙闲时节假日来自 [holiday-cn](https://github.com/NateScarlet/holiday-cn)（MIT）。更详细的原理见 [docs/HOW-USAGE-WORKS.md](docs/HOW-USAGE-WORKS.md) 与 [docs/DESIGN.md](docs/DESIGN.md)。

**命令行报告**（克隆仓库后，在仓库目录里）：

```bash
npm run report                                  # 最近一个会话，输出终端表格
npm run report -- --all                         # 全部会话
npm run report -- --html report.html            # 生成带图表的 HTML 页面
npm run stats                                   # 汇总全部历史
```

`--plan <id>` 换价目表（默认 `deepseek-flash`）、`--plan-list` 列出全部 32 个、`--json` 输出结构化数据、`--help` 看全部选项。报告**只读** `~/.claude/projects`，不做任何修改。

**局限**：压缩的总结请求不写进转录；较旧的代理转录只记了部分输出，按文本估算并标 ≈（偏低）；每周占比是估算；工作区只合并本地目录树，不含云端，也不含还没写进转录的实时请求。

**开发**：`npm test`（核心纯函数）· `claude plugin test plugins/token-meter`（模组）· `claude plugin validate .`（清单与 hooks 校验）。设计笔记见 [docs/DESIGN.md](docs/DESIGN.md)，时间筛选设计稿见 [docs/design/calendar-filter-models.html](docs/design/calendar-filter-models.html)。

**许可证与致谢**：本项目**基于 [NessDan/claude-token-usage](https://github.com/NessDan/claude-token-usage) 修改**，原作者 **NessDan**，原项目以 MIT 许可证发布。按 MIT 的要求，原始版权声明与许可声明完整保留在 [LICENSE](LICENSE) 中（`Copyright (c) 2026 NessDan`），本项目同样以 **MIT** 许可证发布。中文界面、人民币计价、读数时间范围、消息模型显示、多供应商价目表、工作区统计、节假日数据源等改动与后续维护由 **Msxiaoxu** 完成，仓库见 [Msxiaoxu/claude-token-meter](https://github.com/Msxiaoxu/claude-token-meter)。节假日数据来自 [NateScarlet/holiday-cn](https://github.com/NateScarlet/holiday-cn)（MIT），依据国务院办公厅公告转录。
