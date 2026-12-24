<img src="icon.svg" alt="dsh-quota icon" width="72" align="right" />

# @tzhcody/dsh-quota

> **基于 [dougen/dsh-deepseek-usage](https://github.com/dougen/dsh-deepseek-usage) 修改。** 本插件（`@tzhcody/dsh-quota`，版本 `0.24.0`）衍生自上游 `@dougen/dsh-deepseek-usage` **0.23.0**（MIT 协议）。主要新增：豆包驿站 / WorkBuddy / Antigravity 的本地账户读数（只读解析本地状态文件，无需 Key）、千问 / 百炼 Token Plan 的 `bl` CLI 读数（已禁用自动更新检查）、本地/自托管模型无限额度（`∞`）、订阅窗口**横向进度条**、卡片跟随当前对话模型、点击卡片向上展开**全部额度**弹层，以及读取失败时**保留上次额度并标注「已过期」、点击立即重读**。完整变更说明见 [FORK.md](FORK.md)。下方截图为演示数据。

[English](README.md) | 中文

一个 **DeepSeek Harness（DSH）** 的侧边栏插件：在 DSH 主界面就能看到**当前选中模型背后的账户还剩多少钱 / 多少额度**、**这个模型此刻什么价**。覆盖十家提供商。

<img src="screenshot.png" alt="侧边栏卡片：余额、当前单价与计费时段指示灯" width="520" />

*余额形态（DeepSeek、Kimi、Z.ai、OpenRouter、MiMo 等）：账户余额、当前模型的输入 / 输入缓存 / 输出单价，右上角是峰谷时段指示灯。*

<img src="screenshot2.png" alt="订阅用量：各计费窗口的剩余额度" width="520" />

*订阅形态（Kimi For Coding、OpenCode、MiniMax、MiMo Token Plan、Z.ai GLM Coding Plan、Claude Code / Codex 等）：每个用量窗口一条横向进度条——右侧的数是剩余额度，灰色底是已用量，绿色填充是剩余量（已用达到 80% 时转红），左侧徽章标出窗口（`5H` = 5 小时、`7D` = 周、`1M` = 月、`MCP` = MCP / 工具月额度）。*

## 这个插件是干嘛的

DSH 可以切换很多家模型提供商，但每家的账户状况藏在不同的网站后台。这个插件会解析你在 DSH 里当前选中的模型属于哪家提供商，把那个账户的实时状态卡片放进 DSH 主界面侧边栏底部：

- **账户读数**，按提供商公开的内容分两种形态：
  - *余额类*（DeepSeek、Moonshot / Kimi、智谱 Z.ai、OpenRouter、MiMo）公开账户余额，卡片直接显示带币种符号（`¥` / `$`）的余额。
  - *订阅类*（Kimi For Coding、OpenCode、MiniMax、MiMo Token Plan、Z.ai GLM Coding Plan、Claude Code、OpenAI Codex）没有余额可查，只公开用量窗口。卡片按接口返回的窗口各画一条横向进度条——5 小时、周、月，返回几个画几个——显示每份额度还剩多少，已用达到 80% 时填充变红。GLM Coding Plan 的 MCP / 工具月额度单独成档（按调用次数计，不是 token）。
  - 卡片始终跟随当前选中的模型，切换提供商即切换读数；除凭据外不需要针对某家提供商再做任何配置。
- **当前模型的单价**。卡片列出输入 / 输入缓存 / 输出的单价，按此刻生效的计费时段取值，币种跟该提供商保持一致。有的提供商按时段计价——DeepSeek 官方峰谷（北京时间周一至周五 09:00–12:00、14:00–18:00 为高峰，夜间、周末、节假日为空闲）或 OpenRouter 的分时定价——卡片会用一枚橙 / 绿指示灯标出当前时段，悬浮可见距下次切换还剩多久。
## 支持的提供商

匹配按 DSH 的 provider id 进行。未列出的路由可以在**设置 → 账户额度**里映射到下表中的某个 id。

| Provider id | 显示名称 | 账户读数 | 凭据 |
| --- | --- | --- | --- |
| `deepseek-official`、`deepseek` | DeepSeek | 余额 | `DEEPSEEK_API_KEY` |
| `deepseek-account` | DeepSeek Account | 余额 | DeepSeek 账号登录授权 |
| `moonshotai` | Moonshot | 余额 | `MOONSHOTAI_API_KEY` / `MOONSHOT_API_KEY` |
| `zai` | Z.ai (GLM) | 余额 | `ZAI_API_KEY` / `ZAI_CODING_CN_API_KEY` |
| `zai-coding-cn` | Z.ai Coding Plan (CN) | 用量 | `ZAI_CODING_CN_API_KEY` |
| `zai-coding` | Z.ai Coding Plan | 用量 | `ZAI_CODING_API_KEY` / `ZAI_API_KEY` |
| `openrouter` | OpenRouter | 余额 | `OPENROUTER_API_KEY` |
| `mimo` | MiMo | 余额 | `MIMO_API_KEY`（`sk-`） |
| `kimi-coding` | Kimi For Coding | 用量 | `KIMI_CODING_API_KEY` / `KIMI_API_KEY` |
| `opencode` | OpenCode | 用量 | `OPENCODE_API_KEY` |
| `opencode-go` | OpenCode Go | 用量 | `OPENCODE_GO_API_KEY` / `OPENCODE_API_KEY` |
| `minimax` | MiniMax | 用量 | `MINIMAX_API_KEY` |
| `minimax-cn` | MiniMax (CN) | 用量 | `MINIMAX_CN_API_KEY` / `MINIMAX_API_KEY` |
| `mimo-token-plan` | MiMo Token Plan | 用量 | `MIMO_TOKEN_PLAN_API_KEY`（`tp-`） |
| `anthropic` | Claude Code | OAuth 令牌 | `DSH_USAGE_CLAUDE_OAUTH_TOKEN` |
| `openai-codex`（别名 `chatgpt-codex`） | OpenAI Codex | OAuth 令牌 | `DSH_USAGE_CODEX_OAUTH_TOKEN`，可选 `DSH_USAGE_CODEX_ACCOUNT_ID` |

### 本 fork 新增的提供商

| Provider id | 显示名称 | 账户读数 | 凭据 |
| --- | --- | --- | --- |
| `doubao` | 豆包工作（豆包驿站） | 本地余额 | 无需——只读 `dsh-doubao-dock` 的状态文件 |
| `workbuddy`、`workbuddy-native` | WorkBuddy | 本地余额 | 无需——只读 WorkBuddy 桥的账本 |
| `antigravity` | Antigravity | 本地用量窗口 | 无需——只读 `dsh-agy-link` 的号池 |
| `qwen-token-plan-individual-cn`、`qwen-token-plan-cn`、`qwen-token-plan-individual`、`qwen-token-plan` | 千问 / 百炼 Token Plan | 用量（CLI） | 无需——spawn `bl usage token-plan`（见 [FORK.md](FORK.md)） |

## 如何安装和使用

**第 1 步——配置提供商的凭据。** 插件用你给该提供商配的那把 Key 查询：在 DSH 设置的**模型页**填好，或导出为环境变量（`DEEPSEEK_API_KEY`、`MOONSHOTAI_API_KEY`、`ZAI_API_KEY`、`ZAI_CODING_CN_API_KEY`、`OPENROUTER_API_KEY`、`KIMI_CODING_API_KEY`、`OPENCODE_API_KEY`、`MINIMAX_API_KEY`、`MIMO_API_KEY`、`MIMO_TOKEN_PLAN_API_KEY` 等）。MiMo 的普通 `sk-` Key 只读按量余额；Token Plan 专属 `tp-` Key 与它不互通，普通 Key 也读不到套餐额度。`deepseek-account` 是例外：它不需要密钥——在 DSH 里登录 DeepSeek 账号即可，卡片读的是登录留下的授权。

**第 2 步——把插件装进 `web` profile：**

```sh
# 本插件（GitHub，固定 Release 版本）：
dsh plugin --profile web add github:TZHCODY/dsh-deepseek-usage#v0.24.0

# 或跟随 main 分支：
dsh plugin --profile web add github:TZHCODY/dsh-deepseek-usage

# 上游原项目（npm）：
dsh plugin --profile web add @dougen/dsh-deepseek-usage
```

**第 3 步——重启 `dsh web`**，打开它打印的地址。卡片位于侧边栏底部、Cordis 面板按钮下方；点击卡片向上展开**全部额度**弹层（移开鼠标或按 `Esc` 收起）。当某家额度临时读取失败时，卡片会保留上次读取到的额度并显示**「已过期」**徽章，点击即可立即跳过缓存重新读取。提供商映射与订阅令牌在**设置 → 账户额度**里配置；当前模型背后的路由不被支持时，卡片上会给出「去映射」按钮，点击直接打开这一页。

<details>
<summary>使用 Claude Code / OpenAI Codex 订阅（OAuth）</summary>

API Key 读不到这两种订阅——它们走 OAuth 令牌。当 DSH 检测到 Claude Code 或 OpenAI Codex（或有映射目标指向其中之一），**设置 → 账户额度** 的提供商映射下方会出现令牌填写框。把令牌粘贴进去，侧边栏卡片即可开始显示该订阅的余量：

- **Claude Code**——在已登录 Claude Code 的机器上，从 `~/.claude/.credentials.json` 复制 `claudeAiOauth.accessToken`（macOS 在钥匙串项 `Claude Code-credentials` 里）。`claude setup-token` 产生的令牌也能用。
- **OpenAI Codex**——从 `~/.codex/auth.json` 复制 `tokens.access_token` 填进令牌框，`tokens.account_id` 填进账号 ID 框。

令牌经 DSH 的凭据服务保存在本机（`~/.dsh/.credentials.yaml`），任何响应、日志、页面元素都不会把它带出去；点**清除**按钮即可删除。
</details>

<details>
<summary>使用 Z.ai GLM Coding Plan 个人账号（国内 / 海外）</summary>

DSH 内置的 `zai-coding-cn` 路由就是智谱 BigModel 的个人 Coding Plan（Key 为 `ZAI_CODING_CN_API_KEY`）。插件读的是套餐额度接口 `GET https://open.bigmodel.cn/api/monitor/usage/quota/limit`（主域失败时回落 `bigmodel.cn`）：5 小时 Prompt 池、每周额度（套餐有时才返回）、MCP / 工具月额度各画一条横条，已用达到 80% 时变红。按量余额接口读不到这些额度，套餐 Key 也读不到按量余额——两者不通用。

- 之前的版本要把 `zai-coding-cn` 映射到 `zai` 才能出数，读到的是按量余额；现在这条路由已是内置能力，旧映射会被忽略（不报错），可以删掉。
- 海外 Z.ai 个人 Coding Plan 在 DSH 里没有同名内置路由：把自定义路由映射到 `zai-coding`（Key `ZAI_API_KEY`），读的是 `https://api.z.ai` 上的同一接口。
- 卡片提示「当前 API Key 没有有效的 Coding Plan」时，说明这把 Key 是按量 Key，或者套餐未生效 / 已到期。
</details>

<details>
<summary>卸载</summary>

```sh
dsh plugin --profile web remove @tzhcody/dsh-quota
```

然后重启 `dsh web`。
</details>

## 支持的 DSH 版本

插件版本要与 DSH 版本相配：

| DSH 版本 | 应安装的插件版本 |
| --- | --- |
| `0.3.x`（`0.3.0-rc.1` 起） | `0.23.0` 及以后 |
| `0.2.x`（`0.2.0-rc.1` 起） | `0.11.0` 及以后 |
| `0.1.x`（`0.1.0-rc.6` 起） | `0.10.x`，或 `0.11.0` 及以后 |

运行 `dsh --version` 查看你的 DSH 版本。不带版本号安装会自动取最新的兼容版本；最新版与你的 DSH 不匹配时，指定确切版本，例如 `@dougen/dsh-deepseek-usage@0.10.2`。
