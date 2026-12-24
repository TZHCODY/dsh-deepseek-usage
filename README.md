<img src="icon.svg" alt="dsh-quota icon" width="72" align="right" />

# @tzhcody/dsh-quota

> **Based on [dougen/dsh-deepseek-usage](https://github.com/dougen/dsh-deepseek-usage).** This plugin (`@tzhcody/dsh-quota`, v`0.24.0`) is modified from upstream `@dougen/dsh-deepseek-usage` **0.23.0** (MIT license). It adds: local account readings for Doubao Dock / WorkBuddy / Antigravity (read-only parsing of their local state files, no keys needed), Qwen / Bailian Token Plan via the `bl` CLI (with `NO_UPDATE_NOTIFIER=1`), unlimited self-hosted model support (`∞`), **horizontal progress bars** instead of D-shaped gauges, per-conversation model following, a click-to-expand **All Quotas** popover, and **stale / Expired fallback** that keeps the last successful reading and retries immediately on click. Full change log: [FORK.md](FORK.md). Screenshots below use demo data.

English | [中文](README.zh.md)

A **DeepSeek Harness (DSH)** sidebar plugin that shows, right in the DSH main window, how much money or quota is left on the account behind the currently selected model, and what that model costs right now — without leaving DSH. It supports ten providers.

<img src="screenshot.png" alt="The sidebar card: balance, current unit prices and the billing-window dot" width="520" />

*Balance mode (DeepSeek, Kimi, Z.ai, OpenRouter, MiMo…): the account balance, the current model's input / cache / output unit prices, and the peak / off-peak indicator in the top-right corner.*

<img src="screenshot2.png" alt="Subscription usage: remaining quota per billing window" width="520" />

*Subscription mode (Kimi For Coding, OpenCode, MiniMax, MiMo Token Plan, Z.ai GLM Coding Plan, Claude Code / Codex…): one horizontal bar per usage window — the number at the right is the remaining quota, the grey track is what has been used, the green fill is what is left (red once 80% is used), and the badge names the window (`5H` = 5-hour, `7D` = weekly, `1M` = monthly, `MCP` = monthly MCP / tool calls).*

## What this plugin does

DSH lets you switch between many model providers, but each provider hides its account status on a different website. This plugin resolves the provider behind the model you have selected in DSH and puts a live status card for that account at the bottom of the sidebar:

- **Account reading.** Two forms, depending on what the provider offers:
  - *Balance providers* (DeepSeek, Moonshot / Kimi, Z.ai, OpenRouter, MiMo) publish the account balance, so the card shows it with its currency symbol (`¥` / `$`).
  - *Subscription providers* (Kimi For Coding, OpenCode, MiniMax, MiMo Token Plan, Z.ai GLM Coding Plan, Claude Code, OpenAI Codex) publish no balance, only usage windows. The card draws one horizontal bar per window — 5-hour, weekly, monthly, whatever the endpoint returns — and shows how much of each quota remains, turning red once 80% is used. GLM Coding Plan's monthly MCP / tool-call quota is its own window (counted in calls, not tokens).
  - The card always follows the selected model, so switching provider switches the reading; no per-provider setup beyond the credential.
- **Unit prices of the current model.** The card lists input, input-cache and output prices for the billing period in effect right now, in the provider's own currency. When a provider bills by time of day — DeepSeek's official peak / off-peak schedule (Mon–Fri 09:00–12:00 and 14:00–18:00 Beijing time is peak, evenings, weekends and holidays are off-peak) or OpenRouter's time-of-day pricing — an orange / green dot marks which window is active, and hovering it shows the time left until the next switch.
## Supported providers

The matching is by DSH provider id. An unlisted route can be mapped to one of these ids in **Settings → Account Quota**.

| Provider id | Display name | Account reading | Credential |
| --- | --- | --- | --- |
| `deepseek-official`, `deepseek` | DeepSeek | balance | `DEEPSEEK_API_KEY` |
| `deepseek-account` | DeepSeek Account | balance | DeepSeek sign-in grant |
| `moonshotai` | Moonshot | balance | `MOONSHOTAI_API_KEY` / `MOONSHOT_API_KEY` |
| `zai` | Z.ai (GLM) | balance | `ZAI_API_KEY` / `ZAI_CODING_CN_API_KEY` |
| `zai-coding-cn` | Z.ai Coding Plan (CN) | usage | `ZAI_CODING_CN_API_KEY` |
| `zai-coding` | Z.ai Coding Plan | usage | `ZAI_CODING_API_KEY` / `ZAI_API_KEY` |
| `openrouter` | OpenRouter | balance | `OPENROUTER_API_KEY` |
| `mimo` | MiMo | balance | `MIMO_API_KEY` (`sk-`) |
| `kimi-coding` | Kimi For Coding | usage | `KIMI_CODING_API_KEY` / `KIMI_API_KEY` |
| `opencode` | OpenCode | usage | `OPENCODE_API_KEY` |
| `opencode-go` | OpenCode Go | usage | `OPENCODE_GO_API_KEY` / `OPENCODE_API_KEY` |
| `minimax` | MiniMax | usage | `MINIMAX_API_KEY` |
| `minimax-cn` | MiniMax (CN) | usage | `MINIMAX_CN_API_KEY` / `MINIMAX_API_KEY` |
| `mimo-token-plan` | MiMo Token Plan | usage | `MIMO_TOKEN_PLAN_API_KEY` (`tp-`) |
| `anthropic` | Claude Code | OAuth token | `DSH_USAGE_CLAUDE_OAUTH_TOKEN` |
| `openai-codex` (`chatgpt-codex` alias) | OpenAI Codex | OAuth token | `DSH_USAGE_CODEX_OAUTH_TOKEN`, optional `DSH_USAGE_CODEX_ACCOUNT_ID` |

### Additional providers in this fork

| Provider id | Display name | Account reading | Credential |
| --- | --- | --- | --- |
| `doubao` | Doubao Work (Doubao Dock) | local balance | none — reads `dsh-doubao-dock`'s state file |
| `workbuddy`, `workbuddy-native` | WorkBuddy | local balance | none — reads the WorkBuddy bridge ledger |
| `antigravity` | Antigravity | local usage windows | none — reads `dsh-agy-link`'s account pool |
| `qwen-token-plan-individual-cn`, `qwen-token-plan-cn`, `qwen-token-plan-individual`, `qwen-token-plan` | Qwen / Bailian Token Plan | usage (CLI) | none — spawns `bl usage token-plan` (see [FORK.md](FORK.md)) |

## Installation and usage

**Step 1 — configure the provider's credential.** The plugin queries each provider with the key you already use for that provider: fill it on the **Models page in DSH**, or export it as an environment variable (`DEEPSEEK_API_KEY`, `MOONSHOTAI_API_KEY`, `ZAI_API_KEY`, `ZAI_CODING_CN_API_KEY`, `OPENROUTER_API_KEY`, `KIMI_CODING_API_KEY`, `OPENCODE_API_KEY`, `MINIMAX_API_KEY`, `MIMO_API_KEY`, `MIMO_TOKEN_PLAN_API_KEY`, …). MiMo's ordinary `sk-` key reads the pay-as-you-go balance; its `tp-` Token Plan key is separate and cannot read that balance, and the ordinary key cannot read Token Plan quota. The `deepseek-account` route is the exception: it needs no key — sign in to DeepSeek inside DSH and the card reads that account grant.

**Step 2 — install the plugin into the `web` profile:**

```sh
# this plugin (GitHub, pinned release):
dsh plugin --profile web add github:TZHCODY/dsh-deepseek-usage#v0.24.0

# or track main:
dsh plugin --profile web add github:TZHCODY/dsh-deepseek-usage

# upstream project (npm):
dsh plugin --profile web add @dougen/dsh-deepseek-usage
```

**Step 3 — restart `dsh web`** and open the URL it prints. The card sits at the bottom of the sidebar, below the Cordis panel button; click it to expand the **All Quotas** popover (move the mouse away or press `Esc` to close). If a reading temporarily fails, the card keeps the last successful quota with an **Expired** badge and retries immediately when clicked. Provider mappings and subscription tokens are configured in **Settings → Account Quota**; when the route behind the selected model is not supported, the card offers a **Set up mapping** button that opens that page directly.

<details>
<summary>Using a Claude Code / OpenAI Codex subscription (OAuth)</summary>

An API key cannot read these subscriptions — they share an OAuth token instead. When DSH detects Claude Code or OpenAI Codex (or a provider mapping targets one of them), a token field appears in **Settings → Account Quota**, under the provider mappings. Paste the token there and the sidebar card starts reporting that subscription's remaining quota:

- **Claude Code** — on a machine signed in to Claude Code, copy `claudeAiOauth.accessToken` from `~/.claude/.credentials.json` (on macOS: the `Claude Code-credentials` keychain item). A token minted by `claude setup-token` also works.
- **OpenAI Codex** — copy `tokens.access_token` from `~/.codex/auth.json` into the token field, and `tokens.account_id` into the account ID field.

Tokens are stored through DSH's credential service (`~/.dsh/.credentials.yaml`) and never leave this machine: no response, log line or page element carries one back. The **Clear** button removes them again.
</details>

<details>
<summary>Using a Z.ai GLM Coding Plan personal account (China / international)</summary>

DSH's built-in `zai-coding-cn` route *is* Zhipu BigModel's personal Coding Plan (key `ZAI_CODING_CN_API_KEY`). The plugin reads the plan's quota endpoint `GET https://open.bigmodel.cn/api/monitor/usage/quota/limit` (falling back to `bigmodel.cn`): one bar each for the 5-hour prompt pool, the weekly quota (only when the plan returns one) and the monthly MCP / tool-call quota, turning red once 80% is used. The pay-as-you-go balance endpoint cannot see these quotas, and a plan key cannot read the balance — the two are not interchangeable.

- Earlier versions needed an alias `zai-coding-cn → zai` to show anything, and that read the pay-as-you-go balance. The route is now built in; the old alias is simply ignored (no warning), so you can remove it.
- The international Z.ai personal Coding Plan has no built-in DSH route with that id: alias your custom route to `zai-coding` (key `ZAI_API_KEY`); it reads the same endpoint on `https://api.z.ai`.
- When the card says "This API key has no active Coding Plan", the key is a pay-as-you-go key or the plan is not active / has expired.
</details>

<details>
<summary>Uninstall</summary>

```sh
dsh plugin --profile web remove @tzhcody/dsh-quota
```

Then restart `dsh web`.
</details>

## Supported DSH versions

Use a plugin version that matches your DSH:

| DSH version | Plugin version to install |
| --- | --- |
| `0.3.x` (from `0.3.0-rc.1` on) | `0.23.0` or later |
| `0.2.x` (from `0.2.0-rc.1` on) | `0.11.0` or later |
| `0.1.x` (from `0.1.0-rc.6` on) | `0.10.x`, or `0.11.0` or later |

Run `dsh --version` to check your DSH version. Installing without an explicit version picks the newest compatible release automatically; if the newest release does not match your DSH, pin an exact one, e.g. `@dougen/dsh-deepseek-usage@0.10.2`.
