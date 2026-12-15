# Token Meter — Claude Code usage, one line per message

[简体中文](README.md) | English

Claude Code's built-in `/usage` only tells you the session total. This plugin breaks it down **one line per message**, so you can see exactly which message ate the usage, and why.

---

## 1. What it does

- **How much did this message cost?** Splits **input** (your text plus re-reading the whole conversation) from **output** (Claude's reply, thinking, tool calls, subagents), and converts both into an **API-equivalent cost in CNY (¥)**.
- **Why did coming back to the chat suddenly get expensive?** After the prompt cache expires, the first message can cost 20–80× more than an hour earlier; the plugin flags it and predicts what the next message will cost.
- **What if I used a different model?** Switch vendor and model across **DeepSeek, ChatGPT, Claude, Kimi, MiniMax, and GLM** — the money is recalculated instantly. **Token counts never change**; tokens are what this plugin actually measures.
- **Only care about one day or a few hours?** Pick a day on the calendar, or drag a date range, then select hours within that day; cost and token readouts follow.
- **How much has this folder used in total?** Switch to **Workspace** to aggregate every conversation under the current folder, all its subdirectories, and git worktrees, listed per session with tokens and cost.

> These CNY figures are "what the same tokens would cost at API list prices" — a ruler for comparing messages. **Your subscription is not actually charged this amount.**

---

## 2. What it looks like

The pane opens beside the chat, with **This session / Workspace** tabs at the top.

**This session**: top half for vendor & model, totals, the readout time range, and cache status; bottom half for the per-message cost chart and message list.

<p align="center"><img src="docs/images/pane-overview.png" width="420" alt="Pane, top half: vendor and model picker, session total with input/output split bar, readout time range calendar and hour picker, cache countdown, per-message cost chart"></p>
<p align="center"><sub>Top half: model switching · session total · readout time range · cache status</sub></p>

<p align="center"><img src="docs/images/pane-messages.png" width="420" alt="Pane, bottom half: per-message cost bars, message list with its own time bar, and the model used by each message"></p>
<p align="center"><sub>Bottom half: cost chart · message list · model behind each message</sub></p>

**Workspace**: the scope becomes the current local directory tree; the top shows full totals plus the readout time range, and below, each session lists its total tokens, cost, and message count.

<p align="center"><img src="docs/images/pane-workspace-overview.png" width="420" alt="Workspace, top half: This session / Workspace tabs, session and message counts and total tokens for the whole directory tree, readout time range calendar and hour picker"></p>
<p align="center"><sub>Workspace top: whole-tree totals · readout time range</sub></p>

<p align="center"><img src="docs/images/pane-workspace-sessions.png" width="420" alt="Workspace, bottom half: per-session totals for tokens, cost, message count, and last activity"></p>
<p align="center"><sub>Workspace bottom: tokens per session · cost · calendar-range usage</sub></p>

The CLI can also generate an HTML report listing every message of a session:

<p align="center"><img src="docs/images/cli-report.png" width="640" alt="CLI HTML report: summary cards, a per-message cost bar chart, and a per-message detail table"></p>
<p align="center"><sub>CLI report: <code>npm run report -- --html report.html</code></sub></p>

> Screenshots come from an earlier pane build: the vendor / model row has since grown to **6 vendors and 32 models** (GLM added), the calendar section is now labelled 读数时间范围 ("readout time range"), and both lists are paged with a 按日历 ("by calendar") button. Trust the pane you actually load.

> The pane itself is in Chinese. Button labels in section 4 are kept as shown, with a translation in parentheses.

---

## 3. Installation

In a **Claude Code terminal session** (answer `y` when adding the marketplace, choose scope **user**; it takes effect in the current session immediately):

```
/plugin install token-meter --marketplace Msxiaoxu/claude-token-meter
```

Or from a shell:

```bash
claude plugin install token-meter --marketplace Msxiaoxu/claude-token-meter
```

**In the desktop app** `/plugin` is not available: click **+** next to the input → **Plugins** → **Add marketplace** with `Msxiaoxu/claude-token-meter`, then **Add plugin**. Run `/reload-plugins` in chats already open; new chats load it automatically.

Upgrading from an older version: `claude plugin update token-meter@claude-token-meter`, then `/reload-plugins` in every open chat. Long-time users should first remove the earlier `usage-meter@claude-token-usage` and its old marketplace.

> Requirements: the one-line install needs Claude Code 2.1.275+; the CLI report needs Node 22.18+.
>
> **Why do the marketplace and plugin names differ?** Third-party plugin **names** cannot start with `claude-` (`claude plugin validate` rejects them); marketplace names can. So you install `token-meter@claude-token-meter` and the command is `/token-meter`.

---

## 4. How to use

After installing, run `/token-meter` to open the pane. For a first look at the full picture, `/token-meter demo` fills it with sample data; run it again to return.

**First, pick the scope** — the two tabs switch what gets counted:

- **This session**: the current conversation only, listed message by message.
- **Workspace**: merges every conversation under **the currently open local folder and all its subdirectories / git worktrees**, listed per session. "Workspace" here means a local directory tree, not a cloud workspace.

**Three things you'll do most often**:

1. **Pick vendor → pick model.** 6 vendors, 32 models (DeepSeek, ChatGPT, Claude, Kimi, MiniMax, GLM); run `npm run report -- --plan-list` for all ids. Switching changes only the ruler used to turn tokens into money — token, message, and session counts never change — and recomputes the entire history, not just new messages.
2. **Pick a readout time range.** Click a day on the calendar, or switch to **range** to bracket a date span (crossing months is fine), then pick hours within the day; the cost and token readouts above follow. **The calendar only changes the readouts, never the lists.** Each list has its own fixed filter bar (`今天 / 昨天 / 近 7 天 / 全部 / 按日历` — today / yesterday / last 7 days / all / by calendar), both defaulting to **all**; `按日历` ("by calendar") is the one mode that makes a list follow the calendar.
3. **Drill into details.** Both lists **show everything by default** and page through it 20 rows at a time — no fixed cut-off. In the message list, `详情` ("details") expands the per-request token breakdown behind a message, and `显示更多消息` ("show more messages") reveals longer text; in Workspace each row is a session, and `重新统计` ("rescan") refreshes it.

**Commands**

| Command | What it does |
| --- | --- |
| `/token-meter` | Open the pane; re-show the status bar if it was hidden |
| `/token-meter hide` / `show` | Hide / show the status bar above the input |
| `/token-meter notes-off` / `notes-on` | Turn off / on the usage line under each reply |
| `/token-meter demo` | Fill the pane with sample data; run again to return |
| `/token-meter workspace-demo` | Preview Workspace with sample data; run again to close |

---

## 5. Features

- **Per-message usage**: input / output split, cache-expiry loss, next-message cost prediction.
- **Multi-vendor price tables**: 6 vendors / 32 models, one click; only the money changes, never the tokens.
- **Readout time range & list filters**: single day on the calendar, date range (cross-month), hours within a day, "this month" shortcut; each list has its own independent time bar.
- **Workspace totals**: local directory tree (subdirectories and git worktrees) aggregated per session, with resumed / forked sessions deduplicated.
- **Weekly limit**: this week's usage, reset time, split by conversation.
- **Status bar & toasts**: the cache countdown and next-message prediction above the input; a line under each reply that reports this message's input / output / total in both money and tokens, plus what lapsed caches cost (the fine print stays in the pane); a cache-expiry toast.
- **CLI report**: terminal table and HTML page; reads local transcripts only.

---

## More

**Where the numbers come from**: input is the conversation re-read plus your new text; output is everything Claude does to answer (thinking, writing, tool round-trips, subagents and advisors). Cost is converted with the selected price table — DeepSeek / Kimi / MiniMax / GLM use their official CNY list prices as-is, OpenAI / Claude USD prices are converted at a fixed rate; figures marked ≈ include estimated output. Prices are public list prices as of 2026-12-09, see [lib/pricing.ts](plugins/token-meter/lib/pricing.ts); peak / off-peak holidays come from [holiday-cn](https://github.com/NateScarlet/holiday-cn) (MIT). For the full mechanics see [docs/HOW-USAGE-WORKS.md](docs/HOW-USAGE-WORKS.md) and [docs/DESIGN.md](docs/DESIGN.md) (both in Chinese).

**CLI report** (after cloning, from the repo root):

```bash
npm run report                                  # most recent session, terminal table
npm run report -- --all                         # all sessions
npm run report -- --html report.html            # HTML page with charts
npm run stats                                   # summary of all history
```

`--plan <id>` switches the price table (default `deepseek-flash`), `--plan-list` lists all 32, `--json` emits structured data, `--help` shows every option. The report **only reads** `~/.claude/projects` and never modifies it.

**Limitations**: compaction summary requests are not written to transcripts; older agent transcripts recorded only partial output, which is estimated from text and marked ≈ (biased low); the weekly share is an estimate; Workspace merges the local directory tree only — no cloud data and no in-flight requests not yet written to a transcript.

**Development**: `npm test` (core pure functions) · `claude plugin test plugins/token-meter` (module) · `claude plugin validate .` (manifest and hooks). Design notes: [docs/DESIGN.md](docs/DESIGN.md); time-filter mockups: [docs/design/calendar-filter-models.html](docs/design/calendar-filter-models.html).

**License & credits**: This project is **a fork of [NessDan/claude-token-usage](https://github.com/NessDan/claude-token-usage)** by **NessDan**, originally released under the MIT License. As required by MIT, the original copyright and permission notices are preserved in full in [LICENSE](LICENSE) (`Copyright (c) 2026 NessDan`); this project is also released under **MIT**. The Chinese UI, CNY pricing, readout time range, per-message model display, multi-vendor price tables, Workspace totals, holiday data source, and subsequent maintenance are by **Msxiaoxu** — see [Msxiaoxu/claude-token-meter](https://github.com/Msxiaoxu/claude-token-meter). Holiday data comes from [NateScarlet/holiday-cn](https://github.com/NateScarlet/holiday-cn) (MIT), transcribed from State Council General Office announcements.
