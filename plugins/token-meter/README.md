# token-meter · 用量统计

Claude Code 的一个模组：**一条消息一行**，把用量拆开给你看。

- **输入**：读取整段对话 + 你的新文本。
- **输出**：Claude 的回答、思考、工具往返、子代理和顾问。
- 两者都折成 **API 等价人民币**：6 家供应商、32 个模型的价目表可一键切换（DeepSeek、ChatGPT / OpenAI、Claude、Kimi、MiniMax、智谱 GLM），默认 DeepSeek V4.1 Flash（忙时翻倍）。换价目表只改金额，**tokens 始终不变**。
- 标出**缓存过期**多花的钱，并提前告诉你下一条消息重读 / 重写对话要花多少。
- 可按**月历选某一天或一段日期**、挑当天哪几个小时来切换读数范围，金额与 tokens 跟着变；日历不自动筛列表。
- 消息列表与工作区会话列表各有自己的固定筛选栏（含「按日历」，跟随上面的日历）；默认「全部」，内容多时按 20 条一页分页，不截断固定条数。日历本身只改上方读数，不自动筛列表。消息每条显示**实际使用的模型**，可展开「详情」与「显示更多消息」。
- 面板有两个标签：**本会话**看当前对话，**工作区**把当前打开的本地文件夹及其所有子目录 / git worktree 下的对话合起来，按会话列出各自的用量；续聊 / 分支只算新增部分。这里的「工作区」是本地目录树，不是云端工作区。

面板在聊天旁打开（`/token-meter`），输入框上方有一条状态带；每条回复下方还有一行，直接给出本条消息输入 / 输出 / 合计各花了多少钱、多少 token，缓存过期多花的钱也标在这一行，细项留在面板里。`/token-meter demo` 与 `/token-meter workspace-demo` 可填入示例数据先看全貌。

命令行报告读同一套核心：`node cli/usage-report.ts --all`、`--html report.html`、`--help`。

**完整文档、截图、安装步骤与原理说明见仓库根目录的 [README](https://github.com/Msxiaoxu/claude-token-meter#readme)。**

---

本项目基于 [NessDan/claude-token-usage](https://github.com/NessDan/claude-token-usage) 修改，原作者 NessDan，MIT 许可证；完整条款见仓库根目录 [LICENSE](https://github.com/Msxiaoxu/claude-token-meter/blob/main/LICENSE)。中文界面与后续改动由 Msxiaoxu 维护。
