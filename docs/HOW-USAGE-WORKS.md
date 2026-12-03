# Claude Code 的用量如何运作（以及为何会飙升）

以下内容于 2026 年 11 月对照 Anthropic 自己的文档核实，针对 Claude Code 2.1.321。链接指向每条说法的出处。Anthropic 没有说明的地方，本文如实说明，而不是猜测。

## 1. 每条消息都会重发整个对话

模型在请求之间没有记忆。Claude Code 发出的每个请求都携带：

- 系统提示和工具定义；
- 到目前为止的整个对话；
- 新的部分。

你的一条消息通常触发许多请求。Claude 阅读、调用工具、读取结果（又一个请求），如此直到回答。子代理、工作流代理和顾问也各自发出请求。

API 为每个请求报告四个 token 计数：

| 计数 | 含义 |
| --- | --- |
| `input_tokens` | 既未从缓存读取、也未写入缓存的部分 |
| `cache_read_input_tokens` | 提示缓存提供的部分 |
| `cache_creation_input_tokens` | 写入缓存的部分（分为 5 分钟和 1 小时寿命） |
| `output_tokens` | Claude 写出的内容，含思考 |

（[提示缓存](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)）

## 2. 提示缓存，以及它为何如此重要

各费率，相对于模型的正常输入价（[定价](https://platform.claude.com/docs/en/about-claude/pricing)）：

| | 费率 |
| --- | --- |
| 从缓存读取 | 多数模型 0.1×。Opus 5.5 和 Sonnet 5.5 为 0.05×，Fable/Mythos 5.1 和 5.2 为 0.025×。 |
| 写入缓存，5 分钟寿命 | 1.25× |
| 写入缓存，1 小时寿命 | 2× |

所以同一段对话：

- 在多数模型上，重写比读取贵 **20 倍**；
- Opus 5.5 和 Sonnet 5.5 上贵 **40 倍**；
- Fable 5.1 和 5.2 上贵 **80 倍**。

以上都按 1 小时费率。300,000 token 的对话在 Opus 5.5 上，从缓存读取约 $0.06，写回缓存约 $2.40（API 美元）。

**缓存能保持多久**（[每个请求拿到哪种 TTL](https://code.claude.com/docs/en/prompt-caching#which-ttl-each-request-gets)）：

- **在订阅上、套餐包含的用量范围内，主对话获得 1 小时缓存。**
- 用 API key、云提供商，或一旦动用用量额度（overage），则是 5 分钟。
- 子代理、工作流、分支、压缩和会话标题即使订阅也是 5 分钟。
- 可以用 `promptCacheTtl`、`CLAUDE_CODE_PROMPT_CACHE_TTL`、`ENABLE_PROMPT_CACHING_1H` 和 `FORCE_PROMPT_CACHING_5M` 改变它（[自己选择 TTL](https://code.claude.com/docs/en/prompt-caching#choose-the-ttl-yourself)）。

**什么让它保持有效。** 每个读取缓存的请求都会免费重启计时器。寿命从请求的**开始**算起，所以很长的响应也会吃掉它（[提示缓存](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)）。

**回来晚了会怎样。** "休息超过缓存寿命之后的第一条消息会错过缓存，并重新处理你的整个上下文"（[费用](https://code.claude.com/docs/en/costs#why-usage-climbs-in-a-long-session)）。用量统计把它显示在为此付钱的那条消息上，输入框上方的状态带会倒计时，让你提前看到。

**其他会扔掉缓存的操作**（[使缓存失效的操作](https://code.claude.com/docs/en/prompt-caching#actions-that-invalidate-the-cache)）：

- 切换模型，包括计划模式的模型切换和自动回退；
- 调整力度，在多数模型上会（用 API key 或订阅时，Fable 5.1 及以后、Opus 5.5、Sonnet 5.5 和 Haiku 5.5 保留缓存）；
- 切换快速模式：快速和标准速度各有缓存，所以第一次打开时下一个请求会未缓存地读取整个对话，此后每次切换只读取另一种速度没有缓存的部分；
- 增删 MCP 服务器或工具，但只在工具搜索关闭或不可用时（默认 MCP 工具在工具搜索后面，它保留第一个请求的工具列表，所以这些改动保留缓存）；
- 压缩；
- 丢弃旧图片；
- Claude Code 更新后的第一个对话。

这些保留缓存：编辑文件或 CLAUDE.md、更换权限模式、调用技能、`/rewind`、以及启动子代理。

## 3. 压缩与空闲压缩

**压缩。** 当对话填满上下文窗口，Claude Code 会总结它（[压缩如何工作](https://code.claude.com/docs/en/prompt-caching#compacting-the-conversation)）。

- 总结是**一个重读对话的独立请求**。缓存热时便宜，不热时昂贵。
- 压缩之后，下一个请求把新的、短得多的上下文写入缓存。
- 总结请求不会写入会话的转录。用量统计实时记录它，并作为单独一行显示。

**空闲压缩**默认开启（`idleCompaction`；[设置](https://code.claude.com/docs/en/settings-reference#idlecompaction)）。只有以下条件全部成立时才运行：

- 对话在 **1 小时缓存**上；
- 自动压缩开启；
- 对话达到 **200,000 token**（`CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS`，最小 100,000）；
- 约一小时过去，且电脑保持唤醒。

它总结对话，好让你的下一条消息发送摘要而不是全部内容。桌面应用里的提示是 "Compacted using a summary written while you were away"（[更新日志 2.1.314](https://code.claude.com/docs/en/changelog)）。

实际意味着什么：

- 对低于阈值的对话没有帮助。
- 总结本身也要花一些用量（[后台 token 用量](https://code.claude.com/docs/en/costs#background-token-usage)）。
- 想关掉，设置 `"idleCompaction": false`。

## 4. 一个问题等了几小时

文档没有直接覆盖这种情况，但上面的规则已经决定了。如果 Claude 问你什么，或在等权限，而你在缓存过期后才回答，那么你回答之后的请求会重写对话。代价与回来发一条新消息相同，只是发生在轮内。用量统计把这些标记为"轮内等待"；轮内有其他原因的过期（模型切换，或几分钟内缓存未命中）则按该原因标注。

## 5. 你没要求的用量

这些会在你空闲时使用 token（[费用](https://code.claude.com/docs/en/costs#why-usage-climbs-in-a-long-session)）：

- 会话回顾（session recap）；
- 空闲压缩；
- 提示建议（多为缓存读取）；
- 定时任务和循环（每次都发送你的完整上下文）；
- 目标检查（goal check-ins）；
- 来自其他会话的消息；
- 后台代理和工作流。

## 6. 这与套餐限额如何对应

Anthropic **没有公布公式**说明 token 如何计入 Pro、Max 或 Ultra 限额。他们说的是：

- **限额结构。**
  - Pro 和 Max 有 5 小时会话限额和每周限额。
  - Ultra 有每周限额，已验证的 Ultra 账户没有 5 小时限额。
  - Max 和 Ultra 还有 Fable 单独的每周限额。
  - Claude 和 Claude Code 共享所有这些（[帮助中心](https://support.claude.com/en/articles/11145838-use-claude-code-with-your-pro-or-max-plan)）。
- **什么驱动用量。** "你的用量受多种因素影响，包括对话的长度和复杂度、你使用的功能、你在和哪个 Claude 模型聊天，以及你选择的力度"（[用量与长度限制](https://support.claude.com/en/articles/11647753-how-do-usage-and-length-limits-work)）。
- **订阅上的缓存。** 关于订阅上 Claude Code 缓存的文章写道："你不会直接看到这些价格，但正是同样的请求在消耗你的限额"（[claude.com](https://claude.com/resources/articles/maximizing-the-value-of-your-claude-code-sessions)）。
- **缓存的重复读取仍然计入。** 从缓存重读历史仍然消耗用量，按缓存费率（[费用](https://code.claude.com/docs/en/costs#why-usage-climbs-in-a-long-session)）。

这就是为什么用量统计显示 **token**（以 API 报告为准；转录只保留部分输出计数的请求除外，多为 Claude Code 2.1.219 至 2.1.293 的代理请求：这些按写出的文本估算，可能偏低，标记为 ≈）、按标价从这些 token 算出的 **API 等价美元**（作为共同尺度），以及 Claude Code 自己在每条消息前后实测的**套餐限额变化**。套餐限额变化永不从 token 推导。

唯一把美元变成套餐点数的数字是**估算的每周占比**（"≈0.12% 每周"），它标记为 ≈。既然没有公布的公式，它就不用公式。它测量你自己的：你的每周读数上了多少台阶，对照这期间这台电脑上的对话花了多少。这假设你的套餐按 API 价格的比例计量用量；当它看不到的东西（claude.ai、手机、另一台电脑）同时使用你的账户时，它会偏高。[README](../README.md#如何解读这些数字) 有解释。

## 7. 已经存在的东西（2026 年 11 月）

**内置：**

- `/usage`（还有 `/cost`、`/stats`）显示会话合计，并有一行 "Prompt cache (main)" 统计会话的未命中。
- 状态行给终端脚本提供缓存字段（`prompt_cache.warm`、`recache_tokens_if_cold` 等）。
- 桌面应用显示上下文和套餐圆环。
- VS Code 扩展有一个提示缓存时钟。桌面应用没有。

**插件目录里的社区模组：**

| 模组 | 显示什么 |
| --- | --- |
| [Turn Usage](https://github.com/gmorubio/claude-mods/tree/HEAD/turn-usage) | 每条回复下方的套餐百分比变化，以整点计 |
| [ccOverhead](https://github.com/shengyy/ccoverhead) | 上一轮的费用和"重写了 N token"的缓存状态 |
| [Token Weather Usage](https://github.com/augiefra/claude-mods/tree/HEAD/plugins/token-weather-usage) | 上一次提示的费用和缓存剩余时间 |
| [Usage Bars](https://github.com/pepperonas/usage-bars) | 每条回答的套餐百分比变化 |

**应用之外：** [ccusage](https://github.com/ryoppippi/ccusage)（每日和会话报告）、[claude-code-log](https://github.com/daaain/claude-code-log)（浏览器页面里的按消息 token）、以及 [cc-probeline](https://pkg.go.dev/github.com/labzink/cc-probeline)（终端里按轮计价的状态行）。

**它们都没做的：** 桌面应用里按消息的账本，把你的消息与 Claude 的回复拆开，把每条消息的美元数和每周限额占比放在同一行、并附背后的 token，还把空闲惩罚钉在为此付钱的消息上。

## 8. 省用量的习惯（来自上文文档）

- **离开长对话之前运行 `/compact`**，或让空闲压缩来做（如果对话超过 200K token）。缓存热时写的摘要很便宜。
- **新话题开新对话（`/clear`，不花钱）**，不要把长对话拖着走。
- **在一小时内回答挂着的问题和权限提示**，否则下一个请求就会重新缓存。
- **不要在对话中途切换模型或快速模式**，除非你有意：下一个请求会未缓存地重读新模型或速度没有缓存的部分（模型切换后是全部，或第一次打开快速模式时）。在其他模型和设置上，调整力度也一样，但用 API key 或订阅时，Fable 5.1 及以后、Opus 5.5（默认）、Sonnet 5.5 和 Haiku 5.5 保留缓存。
- **代理和工作流强大但昂贵。** 每个代理每一步都重发自己的上下文，而且它们的缓存只有 5 分钟。
