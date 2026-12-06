# 用量统计（token-meter）

Claude Code 自带的 `/usage` 只告诉你「这个会话一共用了多少」。这个插件把它拆开来看：
**一条消息一行**，让你看清到底是哪条消息把用量吃掉的、为什么。

说人话，它主要回答三个问题：

- **这条消息花了多少？** 把「输入」（你发的话，外加读取整段对话）和「输出」（Claude 的回答、思考、工具调用、子代理）分开算，折成 **API 等价人民币**。
- **回来接着聊为什么会突然变贵？** 提示缓存过期后，第一条消息可能比一小时前贵 **20～80 倍**。插件会标出来，还会提前告诉你下一条大概要花多少。
- **我只想看某一天、某个时段？** 点月历上的某一天，或框一段日期，再挑当天哪几个小时，金额和 token 数会跟着变；下面的消息列表也能按同一天筛。

> 这些人民币是「按 API 标价折算的等价费用」，只是用来比较消息的尺子，**订阅不会真的扣这笔钱**。

---

## 先看一眼长什么样

面板在聊天旁边打开，上下两屏。上半屏选模型、看合计、按时间筛选、看缓存：

<p align="center"><img src="docs/images/pane-overview.png" width="420" alt="面板上半屏：供应商与模型、本对话合计与输入/输出拆分条、按时间筛选的月历与当天时段、缓存倒计时、每条消息费用图"></p>
<p align="center"><sub>上半屏：模型切换 · 本对话合计 · 按时间筛选 · 缓存状态</sub></p>

下半屏是每条消息的费用图和消息列表，可以按时间筛、展开详情、看完整一点的原文：

<p align="center"><img src="docs/images/pane-messages.png" width="420" alt="面板下半屏：每条消息的费用柱状图（输入/输出/缓存过期图例）、消息列表与时间筛选、每条消息显示模型和金额、详情与显示更多消息按钮"></p>
<p align="center"><sub>下半屏：费用图 · 消息列表（可按天筛）· 每条消息用的模型</sub></p>

命令行还能生成一份 HTML 报告，把某个会话的所有消息列成表：

<p align="center"><img src="docs/images/cli-report.png" width="640" alt="命令行 HTML 报告：顶部五张合计卡片、每条消息的费用柱状图、逐条消息明细表、底部如何解读"></p>
<p align="center"><sub>命令行报告：<code>npm run report -- --html report.html</code>（图为本机真实会话）</sub></p>

---

## 装好只要半分钟

在 Claude Code 终端会话里输入：

```
/plugin install token-meter --marketplace Msxiaoxu/claude-token-meter
```

添加市场时回答 `y`，范围选 **user**（这样本机每个会话都会加载）。当前会话立刻生效。

也可以在 shell 里：

```bash
claude plugin install token-meter --marketplace Msxiaoxu/claude-token-meter
```

**桌面应用**里 `/plugin` 跑不了：点输入框旁的 **+** → **Plugins** → 用 `Msxiaoxu/claude-token-meter` **Add marketplace**，再 **Add plugin**。已经打开的聊天执行 `/reload-plugins`，新聊天会自动加载。

装过旧版？`claude plugin update token-meter@claude-token-meter`，再在每个打开的聊天里 `/reload-plugins`。老用户请先卸掉更早的 `usage-meter@claude-token-usage` 和旧市场。

之后 `/token-meter` 打开面板；想先看全貌，`/token-meter demo` 填示例数据，再输一次返回。

> 构建与测试基于 Claude Code 2.1.325。单行安装需要 2.1.275+；命令行报告需要 Node 22.18+。
>
> **为什么市场名和插件名不一样？** Anthropic 把 `claude-` 前缀留给自家插件，第三方插件的**名字**不能以它开头（`claude plugin validate` 会直接拒绝），市场名不受限制。所以安装写 `token-meter@claude-token-meter`，命令是 `/token-meter`。

---

## 面板上都有什么

从上往下，对照上面的截图：

### 供应商 / 模型（最上面两行）

先选 **DeepSeek** 还是 **Claude**，再选这一家的档位。DeepSeek 有 `Flash`（V4.1）和 `Pro`（V4），默认 Flash；Claude 只有一档「原价」，跟着对话实际跑的模型走。

右边的小字是当前的**忙闲时**和切换倒计时。DeepSeek 忙时单价翻倍，周末和法定节假日全天闲时。切换模型会立刻弹提示「正在重新计算价格…」，然后重算整段历史，不只是新消息。

### 本对话

一个大大的合计，下面一根蓝橙双色条：**蓝 = 输入**，**橙 = 输出**，两行相加就是合计。再下一行 ▲ 标出「缓存过期多花的钱」（已经包含在上面两行里）。右上角是消息条数和总 tokens。

**这里的合计、消息条数、总 tokens 都是本会话的全部**，不随下面的日期 / 时段筛选变化；筛选只影响「按时间筛选」里那行读数。想看全量，看这里就行。

### 按时间筛选

想看哪段，就点哪段：

- **月历**：点某一天看当天；「单日 / 区间」切换，区间模式下点开始日再点结束日。暖色底是今天，深色底是选中的。日历头行还有 `本月`（一键选中本月 1 号到月末）和 `今天`（回到今天）。
- **跨月也能选**：`‹ ›` 翻月不会清掉已经点的第一个日期，所以可以先点 11 月 25 日、翻到 12 月再点 12 月 5 日，框出跨月的一段；读数会按日期先后写明这段跨度。
- **当天时段**：`连续` 是点开始小时再点结束小时（再点一次就重新开始、清掉旧选择）；`挑小时` 是一个个单独点。快捷项有 `全天 / 上午 / 下午 / 夜间 / 09-17`，`起± / 止±` 可以微调边界。`本月` 只改日期范围，不动你已经挑好的时段。
- 下面的读数会跟着变：金额、tokens、以及所选的具体日期与时段；比例条显示输入/输出各占多少。

日历里的「今天」和「选中」只靠底色区分，日期下面不再重复显示金额——读数已经在这儿了。

### 缓存

告诉你对话还能缓存多久（截图里是 5 分钟有效期），以及**下一条消息重读缓存**要花多少。缓存过期后改成显示「重写整段对话」要花多少。倒计时从你上次请求发出时算起，Claude 回答花的时间也算在内。

### 每条消息的费用

最近若干条消息，一根柱子一条消息：蓝色是输入、橙色是输出，柱子顶上带 ▲ 表示这条遇上了缓存过期。桌面应用里悬停能看编号和金额，点 ↓ 会滚到那条消息并高亮几秒。

### 消息列表

最新的在最上面。每条显示：你发的原文（长文本用「显示更多消息」展开）、编号与时间、**它实际用的模型**、tokens 和金额，以及「详情」。

列表上方可以按时间筛：`今天 / 昨天 / 近 7 天 / 全部`，还有 **`指定日`**——直接跟上面日历选中的那天（区间模式就按整段）。另外两个开关：`含后台通知`（显示系统条目）和 `显示全部消息`（默认只看最近的）。

「详情」展开这条消息背后每一次请求的 token 明细；「显示更多消息」把原文的更多内容展开（转录里最多存 200 字，所以不叫「完整」）。

### 其他几处

- **每周限额**：本周用了多少、什么时候重置，并按对话拆成「本对话 / 其他对话 / 未知」几块。
- **输入框上方的状态带**：Claude 正在干活时显示本条已用多少；缓存有效时显示还剩多久；过期后显示下一条要花多少。可以用 `/token-meter hide` / `show` 隐藏或找回。
- **每条回复下方的一行**：这一轮结束时的用量（只有你能看见），`/token-meter notes-off` 可关。
- **弹出提示（toast）**：某一轮因为缓存过期重写了整段对话、且代价超过 ¥1.7 时出现。
- **关于这些数字**：面板底部展开，解释每一项数字怎么来的。

| 命令 | 作用 |
| --- | --- |
| `/token-meter` | 打开面板；状态带被隐藏时重新显示 |
| `/token-meter hide` / `show` | 隐藏 / 显示状态带 |
| `/token-meter notes-off` / `notes-on` | 关闭 / 开启回复下方的用量行 |
| `/token-meter demo` | 用示例数据填满面板，再输一次返回 |

---

## 为什么回来接着聊会贵这么多

每条消息都要把**整段对话**重新发给 Claude。

Claude 会把最近用过的对话存在**提示缓存**里，重读很便宜（Opus 5.5 上大约是正常输入价的 5%）。但一段时间没有请求，缓存就过期了：订阅包内主对话通常是 **1 小时**，子代理和工作流是 **5 分钟**，动用额外用量时也是 5 分钟。

过期后的第一条消息必须把整段对话**重新写进缓存**，按输入价的 2 倍计费。所以同一条消息可能比一小时前贵 20～80 倍。轮内也一样：缓存过期后回答一个问题、或后台任务唤醒 Claude，那一次请求都要付这笔钱。

**空闲压缩**对长对话有帮助：对话达到 20 万 token、你离开约一小时，Claude Code 会在缓存还有效时先做总结（设置项 `idleCompaction`，默认开启，电脑需保持唤醒）。离开前手动 `/compact` 效果一样；缓存过期后再 `/compact` 就省得有限了。

更详细的原理和来源见 [docs/HOW-USAGE-WORKS.md](docs/HOW-USAGE-WORKS.md)。

---

## 这些数字怎么来的

- **输入 / 输出**：输入是 Claude 动手之前，读取对话加上你的新文本；输出是 Claude 为回答所做的一切——思考、写作、每一次工具往返、子代理和顾问。
- **人民币**：把 API 报告的 token 数按所选价目表算出来的等价费用。DeepSeek 用官方人民币报价，原样录入、不经汇率；忙时翻倍。选 Claude 时用 Anthropic 官方美元标价，按 `lib/money.ts` 里的汇率一次折成人民币（默认 1 美元 = 6.71 元）。带 ≈ 的数字含估算的输出。
- **tokens**：以百万（M）为单位，`1.92M` 就是 192 万 tokens。
- **每周占比**：早期显示 Claude Code 自己的每周限额读数变化（账户级、比较粗）；攒够校准点后变成估算（≈），用你自己的每周读数算出「1% 限额 ≈ 多少人民币」。多个对话同时运行会合并计算，不会算歪；浏览器 claude.ai、手机、另一台电脑上的使用看不到，会让估算偏高。这些共享数据只留在本机插件存储里，不离开这台电脑。
- **缓存状态**：`热` = 从缓存读取；`▲ 冷` = 缓存没提供（闲置太久、换模型、对话前部有改动）；`部分` = 只重写了一部分；`重置` = 压缩或回退后有意识重建；`首条` = 会话第一条。

价格表是 **2026 年 12 月**的标价（[lib/pricing.ts](plugins/token-meter/lib/pricing.ts)），DeepSeek 部分取自[官方价格页](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)。忙闲时的法定节假日来自 [holiday-cn](https://github.com/NateScarlet/holiday-cn)（MIT、免密钥、按国务院公告转录），已收录 2024–2027；新年度公布后运行 `node plugins/token-meter/scripts/fetch-holidays.mjs` 即可刷新。价格表里没有的模型按 Opus 5.5 计价并显示注明。

---

## 命令行报告

克隆仓库后，在仓库目录里：

```bash
npm run report                                  # 最近一个会话，输出终端表格
npm run report -- --all                         # 全部会话，缓存损失最多的在前
npm run report -- <会话 id> --html report.html  # 生成带图表的 HTML 页面
npm run stats                                   # 汇总全部历史
```

`--plan deepseek-pro`（或 `claude`、`deepseek-flash`）换价目表，默认 DeepSeek Flash；`--json` 输出结构化数据；`--help` 列出全部选项。`npm run stats` 会告诉你过期缓存一共损失了多少、分布在哪，恢复和分支的会话只算一次。报告**只读** `~/.claude/projects` 里的转录，不做任何修改。

上面第三张图就是 `npm run report -- --html` 的真实输出。

---

## 局限

- **压缩的总结请求不写进转录文件**：面板能实时看到，命令行报告看不到。
- **较早的代理转录**（Claude Code 2.1.219～2.1.293）只记了部分输出，按写出的文本估算并标 ≈，偏低。
- **按模型的每周限额**（比如 Fable 单独的桶）Claude Code 2.1.325 不会传给插件，这里只显示整体每周窗口。
- **每周占比是估算**，依赖「套餐按 API 价格比例计量」这个未公开的假设。
- **很大的会话需要 Node**：超过 4 MB 的转录由模组通过 Node 读取。

---

## 开发

- [plugins/token-meter/](plugins/token-meter/) 是插件本体：`hooks/register.tsx`（面板与状态带）、`lib/`（共享核心）、`cli/`（报告）、`scripts/`（大转录摘要器、节假日刷新）、`tests/`。
- 单元测试：`npm test`（核心纯函数）。模组测试：`claude plugin test plugins/token-meter`。清单与 hooks 校验：`claude plugin validate .`。
- 想直接从克隆运行：把它加成市场再安装，Claude Code 会直接读目录里的文件，`/reload-plugins` 拾取修改。

  ```bash
  claude plugin marketplace add <你的克隆路径>
  claude plugin install token-meter@claude-token-meter
  ```

- [docs/DESIGN.md](docs/DESIGN.md) 记录了构建时的决定；[docs/design/calendar-filter-models.html](docs/design/calendar-filter-models.html) 是时间筛选的设计稿。
- [scripts/history-stats.ts](scripts/history-stats.ts) 即 `npm run stats`；[scripts/sync-dev-mod.mjs](scripts/sync-dev-mod.mjs) 开发时把插件复制到某个会话的 mods 目录。

---

## 许可证与致谢

本项目**基于 [NessDan/claude-token-usage](https://github.com/NessDan/claude-token-usage) 修改**，原作者 **NessDan**，原项目以 MIT 许可证发布。

按 MIT 的要求，原始版权声明与许可声明完整保留在 [LICENSE](LICENSE) 中（`Copyright (c) 2026 NessDan`），本项目同样以 **MIT** 许可证发布。中文界面、人民币计价、按时间筛选、消息模型显示、节假日数据源等改动与后续维护由 **Msxiaoxu** 完成，仓库见 [Msxiaoxu/claude-token-meter](https://github.com/Msxiaoxu/claude-token-meter)。

节假日数据来自 [NateScarlet/holiday-cn](https://github.com/NateScarlet/holiday-cn)（MIT），依据国务院办公厅公告转录。
