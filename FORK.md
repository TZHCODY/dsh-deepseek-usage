# @tzhcody/dsh-quota 变更说明（基于 @dougen/dsh-deepseek-usage）

本仓库（`@tzhcody/dsh-quota`，v`0.24.0`）基于 [`@dougen/dsh-deepseek-usage`](https://github.com/dougen/dsh-deepseek-usage)
**0.23.0**（MIT 协议）修改而来，已更名为更贴合多提供商额度的包名与展示名（「账户额度 / Account Quota」）。
为兼容既有 profile 的 `providerAliases` 配置，`cordis.patch.yml` 的条目 id 仍保留 `deepseek-usage`，HTTP 路由路径仍保留 `/api/deepseek-usage*`。
它在原插件上增加了：

1. **kind = `local`** 的一类账户读数：侧边栏额度卡片跟随当前对话
   选中的模型，切到豆包 / WorkBuddy / Antigravity 的路由时，显示它们自己的余量与用量；
2. 千问 / 百炼 Token Plan 的 CLI 读数（见下）；
3. 订阅窗口从 D 形仪表盘改为**横向进度条**；
4. 卡片从「跟随全局默认模型」改为「跟随当前对话选中的模型」。

上游 0.23.0 相对 0.22.0 的改动已全部并入：四处 `ctx.webServer.register` 补
`auth: "anonymous"`（0.2.2-rc.2 起路由默认要求认证），peerDependencies 正式
纳入 `^0.3.0-rc.1`（本 fork 不再需要版本豁免）。

## 为什么要走本地文件

| 提供商 | 官方是"用 API Key 查余额"吗 | 真实数据在哪 |
| --- | --- | --- |
| 豆包驿站 `dsh-doubao-dock` | 不是。额度跟着浏览器登录会话走 | `<DOUBAO_DOCK_HOME \| ~/.config>/dsh-doubao-dock/state.json` 的 `quota[activeAccountId]` |
| WorkBuddy `workbuddy-to-dsh` | 不是。额度跟着 WorkBuddy 账号走，接口是本地桥 | `~/.workbuddy-bridge/quota-history.jsonl`（余额快照）与 `usage.jsonl`（逐次请求的积分账本） |
| Antigravity `dsh-agy-link` | 不是。官方只给配额比例，走 OAuth 会话与 `agy` CLI | `~/.dsh/agy-accounts/pool.json` 的 `accounts[].quotas.<family>`（`remainingFraction` / `weeklyFraction`） |

这几家都没有公开的余额端点，也没有可供本插件使用的 Key。它们的额度、用量已经由
各自的插件写进了本地状态文件，所以本分支做的是**只读解析**：不联网、不读凭据、
不写对方的文件、不触发对方刷新。

## 改了什么

- `lib/local.js`（新增）：解析上面两类文件，归一化成
  `{ source, unit, remaining, total, used, usedToday, used7d, plan, account, updatedAt, windows }`。
  失败只有三种分类：`localMissing`（文件还没有）、`localEmpty`（文件在但还没快照）、
  `localShape`（内容不认得）。读不到就给分类，绝不把「读不到」显示成 `0`。
- `lib/local.js` 里另有 Antigravity 读数 `readAntigravityAccount()`：把号池里的
  \*剩余比例\* 换算成 \*已用百分比\*，输出 usage 形态的 `{ plan, windows: [{key:'5h'|'7d', percent, resetsAt}] }`，
  直接复用订阅卡片的横向进度条。配额族按模型 id 判断（`claude-*` 走 anthropic，
  其余走 google）；当前族读数不完整时回落 google，不拿 0 比例冒充"用光了"。
- `lib/accounts.js`：新增 `LOCAL_PROVIDERS`（`doubao` / `workbuddy` / `workbuddy-native`
  三条余额能力 + `antigravity` 一条 `kind: 'usage', local: true` 的配额能力，均无凭据引用）。这些 id 正是各插件注册的路由 id，
  因此**不需要在设置页做映射**就能命中；映射目标里也放进了它们，方便第三方注册的
  其它豆包 / WorkBuddy 路由 id 映射过来。
- `lib/index.js`：`readAccountCached` 在凭据解析**之前**拦下 `kind === 'local'`（这些
  路由没有 Key，走凭据解析只会误报"未配置 Key"）；主路由响应新增 `local` 字段；
  补三条 `local*` 失败文案（中英）。
- `lib/client.js`：卡片新增 `local` 形态——大字是剩余积分、单位跟在数字后；右下角
  是用量摘要（WorkBuddy：`今日 X · 7 天 Y`；豆包驿站没有按天账本，退成套餐名）；
  悬浮说明给出来源、已用 / 总额、每个额度包与快照时间。折叠态用中性灰点，不冒充峰谷灯。
  设置页里本地映射行的「凭据引用」输入框换成一句说明。
- `test/local.test.mjs`（新增）：覆盖解析、缺文件 / 缺快照 / 坏 JSON、
  `-1` 不限量账号、7 天窗口边界、能力表与映射解析。
- `test/client-local.test.mjs`（新增）：用最小的 React 替身把侧边栏卡片
  渲染成元素树，断言三种 kind=local 路径（豆包 / WorkBuddy / 读不到）真的把数字放进了
  卡片，以及 Antigravity 的 5H / 7D 横条（含填充宽度）与"已用百分比 + 重置时间"说明。

## 千问 / 百炼 Token Plan（lib/bailian.js）

- Token Plan 没有「用 Key 查用量」的公开接口，读数走阿里云百炼 CLI
  `bl usage token-plan --output json`（spawn 一次，不联网、不读 DSH 凭据）。
- `lib/accounts.js` 里四条 `cli: 'bailian-token-plan'` 能力（`qwen-token-plan-individual-cn` /
  `qwen-token-plan-cn` / `qwen-token-plan-individual` / `qwen-token-plan`，个人/团队 ×
  国内/国际），`refs` 留空；`lib/index.js` 在凭据解析前按 `entry.cli`
  分派，输出与其它订阅读数同形的 `usage.windows`（key='cycle'），复用横向进度条。
- 环境覆盖：`DSH_BAILIAN_SCRIPT`（CLI 的 JS 入口，默认
  `~/.dsh/bailian/node_modules/bailian-cli/dist/bailian.mjs`，用 node 直跑入口，
  不依赖 shebang）、`DSH_NODE_BIN`、`DSH_BAILIAN_HOME`（CLI 使用的 HOME，默认
  `~/.dsh/bailian-home`，OAuth 凭据落在其 `.bailian/`）。把 bailian-cli 装在任意
  位置后，用 `DSH_BAILIAN_SCRIPT` 指向它的 `dist/bailian.mjs` 即可。
- 失败分类：cliMissing / cliAuth / cliFailed / cliShape / cliEmpty，读不到不显示成 0%。

## 订阅窗口从 D 形仪表盘改为横向进度条

- `lib/client.js` 的 `usageGrid` 不再画 SVG D 形弧：每个窗口一行
  「周期缩写标签（5H/7D/1M/OPUS/MCP/CYCLE，固定 34px）+ 横条 + 剩余百分比」。
  横条灰底 = 已用、绿/红填充 = 剩余（已用 ≥80% 变红，口径与旧仪表盘一致）；
  填充宽度 = 剩余百分比，剩余 >0 但不足 2px 时给 2px 最小宽。
  行级 title/aria 仍是 windowHint（已用百分比 + 重置时间）；右上角峰谷指示灯
  保留 16px 让位；卡片 padding 改对称 "8px 10px"，minHeight 60 不变，
  窗口多于两行时卡片自然长高。GAUGE_* 常量与弧形 SVG 已删除。
- `test/client-local.test.mjs`：antigravity 用例断言横条填充宽度
  （98.93% / 98.98%），widthsOfTree 收集器会展开函数组件。
- `test/local.test.mjs`：顺手修了一个午夜边界 bug——WorkBuddy「今日」用例的
  `now - 1h` 条目在每天 00:00–01:00 会掉进昨天导致 usedToday 断言必挂，
  现钳到本地零点之后。
- 生效方式：刷新 DSH 页面即可（只改浏览器半，宿主半未动，无需重启）。

## 卡片跟随「当前对话」的模型供应商

原逻辑读的是 `agentDefaultModel.currentSelection()`——**全局默认模型**，与当前
对话在输入框里选的模型无关；对话里切到豆包 / WorkBuddy，卡片仍显示全局默认的
DeepSeek 余额。现改为会话级跟随：

- `lib/client.js`：UsageCell 用宿主注入 `sidebar.footer.action` 槽的标准钩子
  `useSessions` 读会话列表快照，按 ui-session-status 同一口径找主视图持有的会话
  （`retainedBy.mainView > 0`），取其 `modelSelection` 投影的
  `next ?? lastUsed`（待生效选择优先，回落最近实际使用）。选择器返回原始字符串
  `provider\u0001model` 保证 Object.is 相等；选择变化立即重取（不等 30s 心跳），
  请求附 `?provider=&model=`。槽位注册处把 `props.useSessions` 透传给卡片。
- `lib/index.js`：`resolveQuery` 增解 `provider` / `model`（各 ≤200 字符）；
  用量路由两参齐全时按会话级选择查账户与单价，缺参 / 旧客户端回退
  `agentDefaultModel` 全局默认。路由仍只服务本机（isTrustedRequest 不变）。
- 没有会话被选中、或投影尚未到达时不带参数，行为与旧版一致。
- 测试：`test/host-session-selection.test.mjs`（5 条：覆盖 / 回退 / 缺参 /
  超长丢弃 / URL 解码）、`test/client-session-selection.test.mjs`（4 条：
  带参 / 切换重取 / lastUsed 回落 / 无会话不带参）。宿主测试用
  `test/fixtures/` 里两个最小替身接上 asar 内的 credentials / schemastery。
- 生效方式：宿主半需重载插件（或重启 DSH）；浏览器半刷新页面即可。

## 测试

```sh
node --test test/local.test.mjs test/client-local.test.mjs test/bailian.test.mjs \
  test/host-session-selection.test.mjs test/client-session-selection.test.mjs
```

全离线，不需要任何真实凭据或状态文件（存在真实文件时会顺带做一次只读解析冒烟）。

## 已知边界

- 卡片跟随**当前对话选中的模型供应商**；此前是全局默认模型。
  对话选 `deepseek-account` 时看到的是 DeepSeek 余额；选 `doubao` 或
  `workbuddy` 的路由就显示这两家的读数。没有打开对话时回退全局默认模型。
- 豆包驿站的额度只在它自己刷新时更新（`updatedAt` 就是那次的时间）；本插件不会替你
  去刷额度，避免在后台打豆包接口。
- WorkBuddy 的「今日 / 7 天」只统计账本里上游真的回报了 `credit` 的行；一次都没回报时
  这两个数字是 `null`（界面不显示），不是 0。
- Antigravity 只显示**配额比例**（没有"余额积分"这种数字），且取号池里**当前账号**
  （`activeAccountIds[family]`）的读数；多账号不会并排显示，切账号后最多滞后一个
  心跳（30 秒）。agy-link 自己每小时才轮询一次配额，所以读数不会比它更新。
- Antigravity 的 OAuth 失效（`authRequired`）或配额接口暂时不可用
  （`quotaUnavailable`）时，若存在上次成功读数则保留并标注「已过期」，
  否则直接显示对应说明。
- 从 npm 安装上游包（`dsh plugin update @dougen/dsh-deepseek-usage`）会用官方版本覆盖本 fork。

## 不限额度（kind = `unlimited`）

本地 / 自托管模型（llama.cpp、vLLM 等，本机 `local-qwen4`）没有账户口径，既不消耗
额度也没有可查余额。需要让侧边栏卡片显示「∞」时，在 profile 的 `cordis.patch.yml`
里把路由映射到能力 `unlimited`：

```yaml
- id: deepseek-usage
  name: "@dougen/dsh-deepseek-usage"
  config:
    providerAliases:
      - provider: local-qwen4
        capability: unlimited
```

- `lib/accounts.js`：新增 `UNLIMITED_PROVIDERS`（`unlimited`，`kind: 'unlimited'`，无凭据引用）。
- `lib/index.js`：`readAccountCached` 与主路由在凭据解析前拦下 `kind === 'unlimited'`，
  不读凭据、不联网，响应 `provider.kind = 'unlimited'`、`errors: []`。
- `lib/providers.js`：映射到 `unlimited` 的目标不派生凭据引用（同 OAuth 目标）。
- `lib/client.js`：卡片显示 `∞` 与「无限额度 / Unlimited」标签，折叠态用中性灰点；
  设置页下拉新增「无限额度 (unlimited)」，该行不显示凭据引用输入框。
- `test/unlimited.test.mjs`（新增）：能力表、映射解析、宿主路由与客户端渲染。

## 本地状态文件缓存增强（0.23.3）

- `lib/local.js` 为 `readDoubaoAccount`（`state.json`）与 `readAntigravityAccount`（`pool.json`）新增 `WHOLE_JSON_CACHE`（`readWholeJson`），并为 `JSONL_CACHE` 补全 `ctimeMs` + `ino` 键；文件未变化时心跳不再重复同步读盘与 JSON 解析。

## 点击卡片向上展开全部额度

- `lib/providers.js`：`createProviderResolver` 暴露 `aliasProviderIds`，供汇总路由收录用户映射的本地/第三方路由。
- `lib/index.js`：新增 `GET /api/deepseek-usage/all`（`auth: "anonymous"` + `isTrustedRequest`），并发汇总已注册路由、当前选中与 `providerAliases` 中的账户读数：
  - `antigravity` 拆分为 `Antigravity · Gemini` 与 `Antigravity · Claude`（若 anthropic 回落到 google 则去重不重复展示）；
  - `workbuddy` / `workbuddy-native` 共用本地账本，只保留一条（优先当前选中）；
  - 多条 DeepSeek 路由同时回落到账号 grant 时只保留一条；
  - `kind=none` 路由不列入；排序为有效读数 → `unlimited` → 错误。
- `lib/client.js`：新增 `AllQuotasPopover`（外层 `paddingBottom: 6` 无缝透明桥接区 + `position: fixed` 按卡片包围盒向上展开，避免被侧边栏裁剪；无 `getBoundingClientRect` 时回退 `position: absolute`）。点击卡片切换展开并刷新，移开鼠标或按 `Escape` 收起，错误/未配置卡片同样可点开查看其余账户。
- `test/all-usage.test.mjs`（新增）：宿主 `/all` 聚合/去重/排序/安全校验与客户端展开/收起交互测试。

## 百炼 CLI 禁用自动更新 + 过期额度保留与点击重读

- `lib/bailian.js`：
  - `spawn` 时注入 `NO_UPDATE_NOTIFIER: '1'`，避免 `bailian-cli` 在检测到新版本后每次查额度都触发 `npm install -g` 与技能同步，导致耗时飙升或超时。
  - `parseTokenPlanUsage` 改为按配对花括号提取顶层 JSON 对象，避免 stdout 出现多个 JSON 对象（如 warning）时解析成 `cliShape`。
- `lib/index.js`：
  - 缓存 / 在途去重 / `lastGood` 容器改为按 `apply()` 实例创建（`createAccountStore`）；支持 `?refresh=1` 跳过短期缓存。
  - 除未配置 / 无接口 / 非法 Key 外，读取失败且存在上次成功读数时，主路由与 `/api/deepseek-usage/all` 返回 `stale: true`、`lastUpdatedAt`、`errorCode` 并带回上次 `balance` / `usage` / `local`；Antigravity 按配额族独立存桶避免串族；`/all` 中 stale 条目保留在正常分组不沉底。
- `lib/client.js`：
  - 增加内存 + `localStorage`（`dsh-deepseek-usage:lastGood:v1`）双层兜底，宿主重启或 `fetch` 异常时也能回显上次额度。
  - 卡片与弹层在有上次读数时不再置空成纯红字，而是以略淡透明度保留原数值/进度条，并显示琥珀色「已过期 / Expired」徽章与距今时长，悬浮说明展示具体失败原因与「点击重新读取」。
  - 点击卡片（过期/报错时）、「已过期」徽章、折叠态圆点或弹层中的过期行，均携带 `refresh=1` 立即重新读取。
- `test/bailian.test.mjs`、`test/stale-cache.test.mjs`：新增多对象 stdout、`NO_UPDATE_NOTIFIER=1` 注入、宿主 stale/refresh/本地损坏/Antigravity 防串族、客户端徽章渲染与点击重读测试。

## 0.24.0：更名为 `@tzhcody/dsh-quota`

- 包名由 `@dougen/dsh-deepseek-usage` 改为 `@tzhcody/dsh-quota`（同步 `package.json`、`cordis.patch.yml` 与 `lib/client.js` 的 `__ModuleLoader__` 模块 id）。
- 展示名称由「DeepSeek 用量 / DeepSeek Usage」改为「账户额度 / Account Quota」（同步 `locale/zh.json`、`locale/en.json`、`lib/client.js` 设置项文案与 README）。
- 保留 `LICENSE` 原作者版权声明及 `package.json` 的 `forkOf` 字段，并在 README 与本文件中明确标注基于 `dougen/dsh-deepseek-usage`（MIT）修改。
- 保留 `cordis.patch.yml` 条目 id `deepseek-usage` 与 `/api/deepseek-usage*` 路由路径，避免破坏既有配置。
