/**
 * dsh-deepseek-usage — host half.
 *
 * 注册四个 HTTP 路由：
 *
 *   GET  /api/deepseek-usage[?lang=zh|en]   当前模型的账户（余额 / 订阅用量）
 *   GET  /api/deepseek-usage/all[?lang=...] 全部已配置/已注册提供商的余额与用量
 *   GET  /api/deepseek-usage/accounts       插件页元数据：映射目标、未识别路由、OAuth 令牌状态
 *   POST /api/deepseek-usage/token          写入或清除 OAuth 订阅令牌
 *   GET  /api/deepseek-usage/holidays       法定节假日表（浏览器侧启动拉一次）
 *
 * 插件配置（Config）只有一项 providerAliases：把第三方 provider 插件注册的路由 id
 * 映射到本插件支持的能力条目。设置页（Plugins → 本插件 bundle 的行 → 配置）读写
 * 它，也可以直接在 profile 的 cordis.patch.yml 里手写。非法项在激活时只记一条日志，
 * 不阻塞插件启动。插件页的映射编辑器消费 /accounts 的 aliasable（可作为映射目标的
 * 提供商）与 unmapped（检测到但未识别的路由）；OAuth 令牌填写区消费同一响应里的
 * oauth（检测到的提供商及令牌是否已填写）。
 *
 * 主路由返回（JSON）：
 *   {
 *     ok: true,
 *     provider: { id, displayName, kind, reason, via },   // 当前模型的 provider 及查询能力
 *     balance: { isAvailable, total, currency },     // kind=balance 时有效
 *     usage: null | { plan, windows: [{key,percent,resetsAt}] },  // kind=usage/oauth
 *     local: null | { source, unit, remaining, total, used, usedToday, used7d,
 *                     plan, account, updatedAt, windows },      // kind=local
 *     tier: { input, cacheRead, cacheWrite, output, model, known, currency, window },
 *     next: { peak, at, ms },                        // 距下次计费区间翻转（界面倒计时）
 *     peak,                                          // 当前是否处于较贵的一侧
 *     updatedAt, errors,
 *     pricing: { via, requested, provider, capability, used, known, currency, window } // 【内部诊断】
 *   }
 *
 * provider.via 说明这个路由是怎么被认出来的：`exact`（能力表命中）、`alias`
 * （用户在本插件配置里添加的映射）、`none`（未识别）。识别顺序固定：精确 id 优先，
 * 命中不了才查用户映射；不按名字、不按端点猜。
 *
 * 界面只使用 provider / balance / usage / tier / next / peak / errors：插件内部的取价
 * 路径属于诊断信息，保留在响应里供排查与测试，但不出现在 UI 上。
 * errors 只放"用户能理解且需要行动"的账户类失败，不含任何上游原文——上游错误消息
 * 可能带着凭据片段（undici 会把非法的 Authorization 值写进异常消息），直接透出等于
 * 把 Key 印在侧边栏上。
 *
 * `lang` 参数（zh 前缀用中文，其余值或缺省用英文）只影响错误消息的语言；UI 其余文案由 client 端本地化。
 *
 * 账户数据源（lib/accounts.js 的能力表）：
 *   · 余额类：DeepSeek /user/balance、Moonshot /v1/users/me/balance、
 *     智谱 /api/biz/account/query-customer-account-report、OpenRouter /api/v1/key
 *     （单 Key 无限额时回落 /api/v1/credits）；
 *   · 订阅用量类：Kimi Coding /coding/v1/usages、OpenCode /zen/go/v1/usage、
 *     MiniMax /v1/token_plan/remains——订阅制没有余额接口，只有窗口百分比；
 *   · OAuth 订阅类：Claude Code /api/oauth/usage、Codex /backend-api/wham/usage，
 *     令牌由用户在插件页粘贴，经凭证服务存取（本机 .credentials.yaml），宿主之外
 *     任何位置都看不到它；
 *   · 其余 provider（云厂商 AK/SK、无可用接口的 OAuth-only）不查询，界面说明原因。
 *
 * 单价数据源：lib/pricing.js 的 PRICE_TABLES——一家提供商一份手动采集的快照，
 * DeepSeek 只是其中一条（带峰谷时段与法定节假日口径），代码不分叉。厂商调价时随
 * 插件版本更新——不联网抓取、不读写本地价格配置文件。
 * 只按 provider + 模型 id 精确查表：第三方路由上的 deepseek-* 同名模型按各自规则
 * 扣费，用官方快照算出来的数字与账单无关。表里模型带 schedule 时返回当前区间与
 * 下一次切换（tier.window / next），界面据此画指示灯与倒计时。
 *
 * 安全：所有路由只接受本机来源（见 isTrustedRequest）——与 DSH 自身的 /api 栅栏
 * 同一口径：Host 必须是回环地址或本监听器绑定的地址，跨站请求标记与异源 Origin
 * 一律拒绝。/token  additionally 要求 Content-Type 为 JSON 且 body 有界，
 * 只接受能力表白名单里的 provider，写入只经 credentials.set（见 routeToken）。
 * 另见 README 的"已知限制"：本机其它进程仍可直接访问该端口，这是本地工具的固有边界。
 */
import { credentialRef } from "@deepseek-ai/dsh-credentials";
import z from "@deepseek-ai/schemastery";
import {
  accountCapabilityOf,
  aliasableProviderIds,
  candidateRefsOf,
  canonicalProviderId,
  makeAccountReader,
  oauthProviderIds,
  oauthProviderOf,
} from "./accounts.js";
import {
  DEFAULT_MODEL,
  HOLIDAY_RANGES,
  hasHolidayCoverage,
  isDeepSeekScheduleModel,
  isPeak,
  nextChange,
  unitAt,
} from "./pricing.js";
import { createProviderResolver, normalizeAliases } from "./providers.js";
import {
  LOCAL_AGY_AUTH,
  LOCAL_AGY_UNAVAILABLE,
  LOCAL_EMPTY,
  LOCAL_MISSING,
  LOCAL_SHAPE,
  antigravityFamilyOf,
  localReaderFor,
} from "./local.js";
import {
  CLI_AUTH,
  CLI_EMPTY,
  CLI_FAILED,
  CLI_MISSING,
  CLI_SHAPE,
  readBailianTokenPlan,
} from "./bailian.js";

const name = "dsh-deepseek-usage";
const inject = ["credentials", "webServer"];

/**
 * 插件配置：把第三方插件注册的 provider 路由映射到本插件支持的提供商。
 *
 * 设置页（Plugins → 本插件 bundle → 行 → 配置）读写这一项；`volatile()` 是
 * host 的 settings.describe 收录该字段、并把表单交给浏览器侧的必要条件。
 * capability 的枚举与设置页下拉共用 aliasableProviderIds()，不另维护一份。
 * 目标可以是 OAuth 提供商（Claude Code / OpenAI Codex）：此时映射只决定账户口径，
 * 凭据引用不参与（令牌由插件页的「订阅令牌」区经 /token 写入凭据服务）。
 *
 * 老宿主的 schemastery 若没有 volatile()，退化成一个普通 schema：配置仍能被校验、
 * 仍然可以手写 YAML，只是没有设置表单——不能因为缺一个修饰符就让插件加载失败。
 */
function buildConfig(z) {
  const field = z.array(z.object({
    provider: z.string().required(),
    capability: z.union(aliasableProviderIds().map((id) => z.const(id))).required(),
    refs: z.array(z.string()).default([]),
  })).default([]);
  return z.object({
    providerAliases: typeof field.volatile === "function" ? field.volatile() : field,
  });
}

const Config = buildConfig(z);

const PUBLIC_BASE_URL = "https://api.deepseek.com";
/** 与 llm-deepseek 适配器对齐的环境变量覆盖。注意：指向第三方网关时 API Key 会发给该地址。 */
const BASE_URL_ENV = "DEEPSEEK_BASE_URL";
const API_KEY_REF = credentialRef("DEEPSEEK_API_KEY");
const BALANCE_PATH = "/user/balance";
const ROUTE_PATH = "/api/deepseek-usage";
const ALL_PATH = "/api/deepseek-usage/all";
const ACCOUNTS_PATH = "/api/deepseek-usage/accounts";
const TOKEN_PATH = "/api/deepseek-usage/token";
/** 放假日期路由（浏览器侧启动拉一次，保证两边同一份日期表）。 */
const HOLIDAYS_PATH = "/api/deepseek-usage/holidays";
const TIMEOUT_MS = 15000;
/**
 * 账户快照缓存时长（毫秒）。客户端每 30s 心跳一次，多个标签页/多次点击会重复打
 * 上游接口；缓存把这段时间内的重复请求合并成一次。
 */
const ACCOUNT_CACHE_MS = 10_000;
/**
 * /token 入站正文上限：令牌是单行 ASCII，8 KiB 足够。上限按实际收到的字节数判断，
 * 不只看 Content-Length——分块传输没有长度声明。
 */
const MAX_TOKEN_BODY_BYTES = 8 * 1024;


const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
};

/**
 * 错误消息字典（zh/en）。只保留"账户数据为什么拿不到"这类用户能理解、且需要行动的
 * 信息；不拼接任何上游原文或异常消息。
 *
 * `balance*` / `noKey` / `badKey` 是 DeepSeek 官方余额的专属文案，逐字保留：
 * 已有用户与回归测试都认这一套说法。其余提供商走 `account*`，其中
 * `accountNoKey` / `accountNoKeyNamed` 由调用方把引用名填进参数位。
 */
const MESSAGES = {
  zh: {
    noKey: "未配置 DEEPSEEK_API_KEY",
    badKey: "DEEPSEEK_API_KEY 含有非法字符",
    balanceHttp: (status) => `余额接口 HTTP ${status}`,
    balanceTimeout: "余额接口超时",
    balanceNetwork: "余额接口无法连接",
    balancePayload: "余额接口返回了无法解析的内容",
    balanceEmpty: "余额接口没有返回余额",
    balanceUnavailable: "账户当前不可用",
    forbidden: "仅允许本机访问",
    method: "仅支持 GET",
    internal: "插件内部错误",
    accountHttp: (status) => `账户接口 HTTP ${status}`,
    accountTimeout: "账户接口超时",
    accountNetwork: "账户接口无法连接",
    accountPayload: "账户接口返回了无法解析的内容",
    accountEmpty: "账户接口没有返回可用数值",
    accountNoPlan: "当前 API Key 没有有效的 Coding Plan",
    accountUnavailable: "账户当前不可用",
    accountNoKey: "未配置该提供商的 API Key",
    accountNoKeyNamed: (name) => `未配置 ${name}`,
    accountNoToken: "尚未填写该提供商的 OAuth 令牌",
    accountNoGrant: "DeepSeek 账号尚未登录：在设置里登录后即可显示余额",
    accountTokenExpired: "OAuth 令牌已失效，请重新填写",
    accountNoApi: (name) => `当前插件不支持 ${name}`,
    // 本地读数（豆包驿站 / WorkBuddy 桥）：文件不存在不等于出错，只是"还没数据"。
    localMissing: "还没有本地读数：先在豆包驿站 / WorkBuddy 里刷新一次余额",
    localEmpty: "本地状态里还没有余额快照",
    localShape: "本地状态文件无法解析",
    agyAuthRequired: "Antigravity 账号需要重新登录：在 /agy status 里查看并重新授权",
    agyQuotaUnavailable: "Antigravity 配额暂不可用：稍后在 /agy 里刷新额度",
    // 千问 / 百炼 Token Plan：读数来自百炼 CLI（见 lib/bailian.js），不需要 DSH 凭据。
    cliMissing: "没找到百炼 CLI：安装百炼 CLI，或用 DSH_BAILIAN_SCRIPT 指定它的入口文件",
    cliAuth: "百炼 CLI 还没登录：在终端运行 bl auth login --oauth 后刷新",
    cliFailed: "读取千问用量失败，稍后再试",
    cliShape: "百炼返回的用量格式无法识别",
    cliEmpty: "百炼还没有配额数据",
    tokenUnknownProvider: "不支持的提供商",
    tokenMethod: "仅支持 POST",
    tokenPayload: "请求内容无法解析",
    tokenWritten: "令牌已保存",
    tokenCleared: "令牌已清除",
    tokenFailed: "令牌保存失败",
  },
  en: {
    noKey: "DEEPSEEK_API_KEY is not configured",
    badKey: "DEEPSEEK_API_KEY contains invalid characters",
    balanceHttp: (status) => `Balance API HTTP ${status}`,
    balanceTimeout: "Balance API timed out",
    balanceNetwork: "Balance API is unreachable",
    balancePayload: "Balance API returned an unreadable response",
    balanceEmpty: "Balance API returned no balance",
    balanceUnavailable: "The account is currently unavailable",
    forbidden: "Local access only",
    method: "GET only",
    internal: "Internal plugin error",
    accountHttp: (status) => `Account API HTTP ${status}`,
    accountTimeout: "Account API timed out",
    accountNetwork: "Account API is unreachable",
    accountPayload: "Account API returned an unreadable response",
    accountEmpty: "Account API returned no usable value",
    accountNoPlan: "This API key has no active Coding Plan",
    accountUnavailable: "The account is currently unavailable",
    accountNoKey: "This provider has no API key configured",
    accountNoKeyNamed: (name) => `${name} is not configured`,
    accountNoToken: "This provider has no OAuth token yet",
    accountNoGrant: "Not signed in to a DeepSeek account: sign in to see the balance",
    accountTokenExpired: "The OAuth token is no longer valid; save it again",
    accountNoApi: (name) => `This plugin does not support ${name}`,
    localMissing: "No local reading yet: refresh the balance once in Doubao Dock / WorkBuddy",
    localEmpty: "The local state has no balance snapshot yet",
    localShape: "The local state file could not be parsed",
    agyAuthRequired: "This Antigravity account needs to sign in again: check /agy status",
    agyQuotaUnavailable: "Antigravity quota is unavailable right now: refresh it in /agy",
    cliMissing: "The Bailian CLI was not found: install it or point DSH_BAILIAN_SCRIPT at its entry file",
    cliAuth: "The Bailian CLI is not signed in: run bl auth login --oauth, then refresh",
    cliFailed: "Reading the Qwen usage failed; try again later",
    cliShape: "The Bailian usage response could not be understood",
    cliEmpty: "Bailian reported no quota data yet",
    tokenUnknownProvider: "Unsupported provider",
    tokenMethod: "POST only",
    tokenPayload: "The request body could not be read",
    tokenWritten: "Token saved",
    tokenCleared: "Token cleared",
    tokenFailed: "The token could not be saved",
  },
};

/**
 * 放假日期表未覆盖当前年份时告警一次（每天一次）。
 *
 * 在请求路径上检查，而不是只在启动时：进程跨年长跑时，下一年的节假日仍按工作日
 * 计价，而这正是用户真正会看到错误价格的时段——只在启动时告警覆盖不到那一刻。
 */
let lastHolidayWarningDay = "";
function warnHolidayCoverage(ctx) {
  if (hasHolidayCoverage()) return;
  const now = Date.now();
  const day = new Date(now + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
  if (day === lastHolidayWarningDay) return;
  lastHolidayWarningDay = day;
  const year = new Date(now + 8 * 60 * 60 * 1000).getUTCFullYear();
  ctx.logger.warn(
    `dsh-deepseek-usage: 内置放假日期表未覆盖 ${year} 年（仅收录到 ${HOLIDAY_RANGES.at(-1)?.[1] ?? "未知"}）`
      + `，${year} 年法定节假日白天会被当作高峰时段：请按国务院办公厅通知更新 lib/pricing.js 的 HOLIDAY_RANGES`
      + `（并同步 lib/client.js 的镜像表，并把 HOLIDAY_TABLE_THROUGH_YEAR 推到 ${year}）`,
  );
}

function sendJson(res, status, body) {
  // 已经发过响应头时再写一次会抛 ERR_HTTP_HEADERS_SENT，直接结束即可。
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, JSON_HEADERS);
  res.end(JSON.stringify(body));
}

function balanceUrl() {
  const base = process.env[BASE_URL_ENV] ?? PUBLIC_BASE_URL;
  return `${base.replace(/\/+$/, "")}${BALANCE_PATH}`;
}

/**
 * 账号路由（`deepseek-account`）的余额端点，恒为官方源。
 *
 * 宿主只肯把登录 grant 发到它配置的官方推理源（`resolveToken(url)` 校验
 * `destination.origin === inferenceOrigin`，默认 https://api.deepseek.com），
 * 所以这里不能走 `balanceUrl()`：一旦用户把 DEEPSEEK_BASE_URL 指向第三方中转，
 * 账号令牌就会被送到那个地址。自定义基址只对 api-key 路由生效。
 */
function accountBalanceUrl() {
  return `${PUBLIC_BASE_URL}${BALANCE_PATH}`;
}

/** 容忍字符串/数字，返回有限数或 NaN。 */
function toFinite(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : NaN;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isFinite(n) ? n : NaN;
  }
  return NaN;
}

/**
 * 请求头里的 Host 是否是"本机"。
 *
 * 接受：回环地址（127/8 任意地址、::1、localhost）、本监听器绑定的地址。
 * 与 DSH 自己的 /api 栅栏同一口径（见 app.asar 的 isTrustedApiRequest）：只认回环
 * 会让 `--host <局域网IP>` 与 `--trusted-host` 部署下插件永久 403。
 */
function isLocalHost(req, bindHost) {
  const raw = req.headers.host;
  if (typeof raw !== "string" || raw === "") return false;
  const host = hostNameOf(raw);
  if (host === null) return false;
  if (host === "localhost" || host === "::1") return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  if (host === "::ffff:127.0.0.1") return true;
  // 监听器绑定的地址（如 --host 10.0.0.7）同样是"自己"。
  if (typeof bindHost === "string" && bindHost !== "") {
    const bind = hostNameOf(bindHost);
    if (bind !== null && bind !== "" && host === bind) return true;
  }
  return false;
}

/**
 * 取 authority 里的主机名：小写、去掉端口与 IPv6 方括号。
 * IPv6 不能按冒号切（`::1` 切出空串），所以先剥方括号再处理。
 */
function hostNameOf(authority) {
  let host = authority.trim().toLowerCase();
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    if (end === -1) return null;
    host = host.slice(1, end);
    return host;
  }
  const idx = host.lastIndexOf(":");
  if (idx !== -1 && host.indexOf(":") === idx) host = host.slice(0, idx);
  return host === "" ? null : host;
}

/**
 * 请求是否可以访问本插件的路由。
 *
 * 口径与 DSH 的 /api 栅栏一致：
 *   1. Host 必须是本机（回环或监听器绑定地址）；
 *   2. 浏览器标记为跨站的请求一律拒绝；
 *   3. 带 Origin 时，Origin 必须与 Host 同一 authority。
 * 这样任意网页都无法跨站读走余额，DNS rebinding（Host 变成攻击者域名）同样被挡下。
 */
function isTrustedRequest(req, bindHost) {
  if (!isLocalHost(req, bindHost)) return false;
  if (req.headers["sec-fetch-site"] === "cross-site") return false;
  const origin = req.headers.origin;
  if (typeof origin === "string" && origin !== "") {
    let originHost;
    try {
      originHost = new URL(origin).host.toLowerCase();
    } catch {
      return false;
    }
    const host = String(req.headers.host ?? "").toLowerCase();
    if (originHost !== host) return false;
  }
  return true;
}

/**
 * 语言标签 → 文案语言：中文（zh、zh-CN、zh-Hans…）用中文，其它任何语言一律英文。
 * 与浏览器侧 lib/client.js 的 uiLang 同一规则。
 */
function uiLanguageOf(value) {
  return typeof value === "string" && value.trim().toLowerCase().startsWith("zh") ? "zh" : "en";
}

/** 解析 ?lang= 参数：zh 前缀用中文，其余值或缺省用英文。 */
function resolveQuery(req) {
  const url = req.url ?? "";
  const q = url.indexOf("?");
  const kv = q === -1 ? [] : url.slice(q + 1).split("&");
  let lang = "en";
  let provider = "";
  let model = "";
  let refresh = false;
  for (const item of kv) {
    const eq = item.indexOf("=");
    if (eq === -1) continue;
    const key = item.slice(0, eq);
    if (key !== "lang" && key !== "provider" && key !== "model" && key !== "refresh") continue;
    let raw = item.slice(eq + 1);
    try {
      raw = decodeURIComponent(raw);
    } catch { /* 非法转义就按原文判断 */ }
    if (key === "lang") {
      lang = uiLanguageOf(raw);
      continue;
    }
    if (key === "refresh") {
      const normalized = raw.trim().toLowerCase();
      refresh = normalized === "1" || normalized === "true";
      continue;
    }
    // 客户端随请求附带的会话级模型选择（modelSelection 投影的 next ?? lastUsed）。
    // 只接受短字符串：这两个值只用于能力表查表与展示，不收任意长文本。
    if (raw.length > 200) continue;
    if (key === "provider") provider = raw;
    else model = raw;
  }
  return { lang, provider, model, refresh };
}

/**
 * API Key 是否能安全地放进 Authorization 头。
 * 凭据存储允许任意文本（多行值也是合法输入），而非法字符会让 undici 把整个
 * Authorization 值写进异常消息——那道消息会一路流到卡片上。
 */
function isUsableKey(value) {
  if (typeof value !== "string") return false;
  const key = value.trim();
  if (key === "") return false;
  // HTTP 头值只允许可见 ASCII（不含空格与控制字符）。
  return /^[\x21-\x7e]+$/.test(key);
}

/** 入站正文超限：与"无法解析"分开，只有它回 413。 */
class PayloadTooLargeError extends Error {}

/**
 * 读取入站请求正文，超过上限立即失败。
 *
 * 宿主注册的 handler 收到的是 Node 的 IncomingMessage（只读流 + 普通对象 headers），
 * 不是 Fetch Response：没有 headers.get / text()，只能逐块读。上限按实际收到的字节
 * 累计，不只看 Content-Length——分块传输不带长度声明，只信头会被绕过。
 *
 * 超限后立刻拒绝、并把剩余正文排空：等到读完再回 413 会让慢速客户端一直占着请求；
 * 直接 destroy 又会让客户端拿到连接重置而不是 413。
 */
function readRequestBody(req, limit) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers?.["content-length"]);
    if (Number.isFinite(declared) && declared > limit) {
      req.resume();
      reject(new PayloadTooLargeError());
      return;
    }
    const chunks = [];
    let received = 0;
    let done = false;
    const onData = (chunk) => {
      received += chunk.length;
      if (received > limit) {
        done = true;
        chunks.length = 0;
        req.off("data", onData);
        req.resume();
        reject(new PayloadTooLargeError());
        return;
      }
      chunks.push(chunk);
    };
    req.on("data", onData);
    req.on("end", () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", (error) => {
      if (done) return;
      done = true;
      reject(error);
    });
  });
}

/**
 * 把 accounts.js 的取数结果归一成宿主侧的失败分类。
 *
 * 分类键保持 accounts.js 的原始值（empty / shape / unavailable / timeout /
 * network / unauthorized），由调用方按自己的文案表映射：DeepSeek 走
 * DEEPSEEK_CODES（既有 `balance*` 契约），其余提供商走 ACCOUNT_CODES。
 */
function normalizeAccountResult(result) {
  if (result.ok) {
    return {
      ok: true,
      balance: result.balance ?? { isAvailable: null, total: null, currency: null },
      usage: result.usage ?? null,
      code: null,
    };
  }
  return { ok: false, balance: null, usage: null, code: result.code ?? "empty" };
}

/** 通用提供商的失败分类 → MESSAGES 的 `account*` 键。 */
const ACCOUNT_CODES = {
  empty: "accountEmpty",
  shape: "accountPayload",
  // 套餐接口认得这把 Key，但它名下没有套餐（GLM Coding Plan）。
  noPlan: "accountNoPlan",
  unavailable: "accountUnavailable",
  timeout: "accountTimeout",
  network: "accountNetwork",
  unauthorized: "accountTokenExpired",
  // 来自 resolveCredential 的三个分类：没配 / 配了但形状非法。
  noKey: "accountNoKey",
  accountNoKey: "accountNoKey",
  accountNoToken: "accountNoToken",
  badKey: "accountPayload",
  // 本地读数（豆包驿站 / WorkBuddy 桥）的三类失败：文件没有 / 还没快照 / 不认得。
  [LOCAL_MISSING]: "localMissing",
  [LOCAL_EMPTY]: "localEmpty",
  [LOCAL_SHAPE]: "localShape",
  // Antigravity 的两种账号状态：需要重新登录 / 配额接口不可用。
  [LOCAL_AGY_AUTH]: "agyAuthRequired",
  [LOCAL_AGY_UNAVAILABLE]: "agyQuotaUnavailable",
  // 千问 / 百炼 Token Plan 的 CLI 取数分类：没装 / 没登录 / 执行失败 / 格式不认 / 没配额。
  [CLI_MISSING]: "cliMissing",
  [CLI_AUTH]: "cliAuth",
  [CLI_FAILED]: "cliFailed",
  [CLI_SHAPE]: "cliShape",
  [CLI_EMPTY]: "cliEmpty",
};

/** 通用提供商的失败分类 → 用户文案。 */
function accountMessage(msg, code) {
  const key = ACCOUNT_CODES[code];
  if (key === undefined) return msg.accountNetwork;
  const text = msg[key];
  return typeof text === "function" ? text() : text;
}

/**
 * 从凭证服务解析第一个可用的引用值。
 *
 * @returns {{ ok: true, value, ref } | { ok: false, code: 'noKey'|'unusable' }}
 *   noKey = 一个都没配；unusable = 配了但形状不能进 HTTP 头。
 */
async function resolveCredential(ctx, refs) {
  for (const ref of refs) {
    let hit;
    try {
      hit = await ctx.credentials.resolve(credentialRef(ref));
    } catch {
      // 单个引用解析失败（服务异常）不阻断其余引用。
      continue;
    }
    if (hit === undefined) continue;
    const value = typeof hit.value === "string" ? hit.value.trim() : "";
    if (value === "") continue;
    if (!isUsableKey(value)) return { ok: false, code: "unusable" };
    return { ok: true, value, ref };
  }
  return { ok: false, code: "noKey" };
}

/**
 * DSH 账号登录留下的 grant 记录，键是 `<scope>/<id>`。
 *
 * `deepseek-account` 路由不认 DEEPSEEK_API_KEY：宿主把邮箱/设备登录换来的令牌写进
 * 这条记录，请求头是 `x-dsh-auth-token`（Bearer 会被上游 401 拒掉）。记录形状由
 * dsh-deepseek-account-platform 写入，令牌在 `payload.token`。
 *
 * 键名写字面量而不经 `credentialKey()`：记录 API 是较新的凭证服务能力，插件仍声明
 * 兼容更早的宿主（package.json 的 peerDependencies），这里的字符串与宿主写入的键
 * 逐字相同，因此不需要为它提高版本门槛，也不会在旧宿主上链接失败。
 */
const ACCOUNT_GRANT_KEY = "deepseek-account-platform/default";

/**
 * 读 DeepSeek 账号登录的 grant 令牌。
 *
 * @returns {{ ok: true, value: string } | { ok: false, code: 'noKey' | 'unusable' }}
 */
async function resolveAccountGrant(ctx) {
  const readRecord = ctx.credentials?.readRecord;
  if (typeof readRecord !== "function") return { ok: false, code: "noKey" };
  let record;
  try {
    record = await readRecord.call(ctx.credentials, ACCOUNT_GRANT_KEY);
  } catch {
    return { ok: false, code: "noKey" };
  }
  const token = typeof record?.payload?.token === "string" ? record.payload.token.trim() : "";
  if (token === "") return { ok: false, code: "noKey" };
  if (!isUsableKey(token)) return { ok: false, code: "unusable" };
  return { ok: true, value: token };
}

/**
 * 账户快照缓存与「上次成功读数」容器：按 apply() 实例隔离，避免测试之间串缓存。
 *
 *   · cache    —— 短期成功缓存（ACCOUNT_CACHE_MS），合并多标签页/心跳重复请求；
 *   · inFlight —— 在途请求去重；
 *   · lastGood —— 最近一次成功读数（不过期，最多保留 MAX_LAST_GOOD_ENTRIES 条）。
 *                 后续读取因网络/超时/CLI 失败/登录态失效等拿不到新数据时，连同
 *                 stale: true + lastUpdatedAt 一并返回，让界面保留上次额度并标注「已过期」。
 */
const MAX_LAST_GOOD_ENTRIES = 200;
const NO_STALE_CODES = new Set([
  "accountNoApi",
  "accountNoKey",
  "accountNoToken",
  "accountNoGrant",
  "badKey",
]);

function createAccountStore() {
  return {
    cache: new Map(),
    inFlight: new Map(),
    lastGood: new Map(),
  };
}

/** 读数里是否真的带有可用数值（避免把空对象写进 lastGood）。 */
function hasSnapshotValue(value) {
  if (!value || typeof value !== "object") return false;
  if (value.balance && typeof value.balance.total === "number" && Number.isFinite(value.balance.total)) return true;
  if (Array.isArray(value.usage?.windows) && value.usage.windows.some((w) => w && typeof w.percent === "number" && Number.isFinite(w.percent))) return true;
  if (value.local && typeof value.local.remaining === "number" && Number.isFinite(value.local.remaining)) return true;
  return false;
}

/** 保存成功读数，或在临时/认证类失败时回填上一次成功读数并标 stale: true。 */
function withLastGood(store, bucket, result, now) {
  if (result.ok) {
    if (hasSnapshotValue(result)) {
      if (!store.lastGood.has(bucket) && store.lastGood.size >= MAX_LAST_GOOD_ENTRIES) {
        const oldestKey = store.lastGood.keys().next().value;
        if (oldestKey !== undefined) store.lastGood.delete(oldestKey);
      }
      store.lastGood.set(bucket, {
        at: now,
        value: {
          kind: result.kind,
          balance: result.balance ?? null,
          usage: result.usage ?? null,
          local: result.local ?? null,
          viaGrant: result.viaGrant,
        },
      });
    }
    return { ...result, stale: false, lastUpdatedAt: now };
  }
  if (!NO_STALE_CODES.has(result.code)) {
    const prev = store.lastGood.get(bucket);
    if (prev !== undefined) {
      return {
        ...result,
        balance: prev.value.balance ?? result.balance ?? null,
        usage: prev.value.usage ?? result.usage ?? null,
        local: prev.value.local ?? result.local ?? null,
        viaGrant: result.viaGrant ?? prev.value.viaGrant,
        stale: true,
        lastUpdatedAt: prev.at,
      };
    }
  }
  return { ...result, stale: false, lastUpdatedAt: null };
}

/** 丢掉过期的短期缓存条目：换 Key 频繁时 Map 会一直长。 */
function evictStaleCache(store, now) {
  for (const [key, entry] of store.cache) {
    if (now - entry.at >= ACCOUNT_CACHE_MS) store.cache.delete(key);
  }
}

/** 让某个 provider 的下一次读取重新打上游，并丢掉旧令牌的 lastGood（令牌写入/清除后调用）。 */
function invalidateAccount(store, providerId) {
  const prefix = `${providerId}\u0000`;
  for (const map of [store.cache, store.inFlight, store.lastGood]) {
    for (const key of map.keys()) {
      if (key.startsWith(prefix)) map.delete(key);
    }
  }
}

/** 缓存 + 在途合并的公共路径（短期缓存只存成功结果；refresh=true 跳过短期缓存直接重读）。 */
async function cachedRead(store, bucket, run, now, refresh = false) {
  evictStaleCache(store, now);
  if (!refresh) {
    const cached = store.cache.get(bucket);
    if (cached !== undefined && now - cached.at < ACCOUNT_CACHE_MS) {
      return { ...cached.value, stale: false, lastUpdatedAt: cached.at };
    }
  }
  const pending = store.inFlight.get(bucket);
  if (pending !== undefined) return pending;
  const request = run()
    .then((value) => {
      const doneAt = Date.now();
      if (value.ok) store.cache.set(bucket, { at: doneAt, value });
      return withLastGood(store, bucket, value, doneAt);
    })
    .finally(() => {
      store.inFlight.delete(bucket);
    });
  store.inFlight.set(bucket, request);
  return request;
}

/**
 * 取一个提供商的账户读数，带缓存、在途合并与失败回落上次成功读数。
 *
 * `resolution` 是 lib/providers.js 的解析结果（可选）：精确 id 与用户映射都走
 * 同一条取数路径，`capabilityId` 决定端点与缓存桶，`entry` 决定解析函数，
 * `refs` 是候选凭据引用。
 */
async function readAccountCached(ctx, providerId, resolution = null, options = {}, store = createAccountStore()) {
  const entry = resolution?.entry ?? accountCapabilityOf(providerId);
  const capabilityId = resolution?.capabilityId ?? entry?.id ?? providerId;
  const now = Date.now();
  const refresh = options?.refresh === true;
  if (entry === null || entry === undefined || entry.kind === "none") {
    return { kind: "none", reason: entry?.reason ?? "unsupported", ok: false, code: "accountNoApi", stale: false, lastUpdatedAt: null };
  }

  // 不限额度类（本地 / 自托管模型）：不读凭据、不联网，没有可收集的数字——
  // 卡片上的 ∞ 由客户端按 kind=unlimited 直接画出来。
  if (entry.kind === "unlimited") {
    return { kind: "unlimited", ok: true, balance: null, usage: null, local: null, code: null, stale: false, lastUpdatedAt: now };
  }

  // 本地读数类（豆包驿站 / WorkBuddy 桥 / Antigravity）：不联网、不读凭据，直接解析
  // 对方插件落盘的状态文件（见 lib/local.js）。放在凭据解析之前：这些路由本来就没有
  // API Key 可配，走到 resolveCredential 只会报"未配置 Key"，把文件缺失的真正原因盖掉。
  //
  // `entry.local === true` 覆盖"读数形态不是余额卡片"的本地能力：Antigravity 官方只给
  // 配额比例，用的是 usage 形态（横向进度条），走同一条本地取数路径。
  if (entry.kind === "local" || entry.local === true) {
    const reqFamily = capabilityId === "antigravity" ? antigravityFamilyOf(options.model) : null;
    const localBucketFor = (family) => (capabilityId === "antigravity"
      ? `${capabilityId}\u0000local\u0000${family}`
      : `${capabilityId}\u0000local`);
    const reader = localReaderFor(capabilityId);
    if (reader === null) {
      return withLastGood(store, localBucketFor(reqFamily), { kind: entry.kind, ok: false, code: LOCAL_EMPTY, local: null, usage: null }, now);
    }
    const snapshot = reader(process.env, options);
    if (!snapshot.ok) {
      return withLastGood(store, localBucketFor(reqFamily), { kind: entry.kind, ok: false, code: snapshot.code, local: null, usage: null }, now);
    }
    // Antigravity 的 anthropic 族回落到 google 时，写进 google 桶而不是 anthropic 桶，避免串族。
    const saveFamily = capabilityId === "antigravity" ? (snapshot.usage?.family ?? reqFamily) : null;
    return withLastGood(
      store,
      localBucketFor(saveFamily),
      {
        kind: entry.kind,
        ok: true,
        balance: null,
        // 余额形态的本地读数（豆包 / WorkBuddy）没有 usage；Antigravity 只有 usage。
        usage: snapshot.usage ?? null,
        local: snapshot.local ?? null,
        code: null,
      },
      now,
    );
  }

  // CLI 读数类（千问 / 百炼 Token Plan）：没有能用模型 Key 查额度的 HTTP 接口，
  // 官方只给 `bl usage token-plan --output json`。放在凭据解析之前——这些路由
  // 本来就没有可用的 API Key，走到 resolveCredential 只会误报"未配置 Key"。
  // CLI 本身可能需要几秒，所以照旧走 cachedRead：多标签页 / 心跳共用一次结果；
  // 失败时由 withLastGood 保留上次成功读数并标记 stale: true。
  if (entry.cli === "bailian-token-plan") {
    const bucket = `${capabilityId}\u0000bailian-token-plan`;
    return cachedRead(
      store,
      bucket,
      async () => {
        const result = await readBailianTokenPlan(process.env);
        if (!result.ok) {
          return { kind: "usage", ok: false, code: result.code, balance: null, usage: null };
        }
        return { kind: "usage", ok: true, code: null, balance: null, usage: result.usage };
      },
      now,
      refresh,
    );
  }

  // DeepSeek 的端点由 DEEPSEEK_BASE_URL 决定，桶 Key 必须带上它，否则改了覆盖
  // 之后还会命中旧地址的缓存。
  const endpointKey = entry.kind === "balance" && capabilityId.startsWith("deepseek") ? balanceUrl() : "";

  if (entry.kind === "oauth") {
    const spec = oauthProviderOf(capabilityId);
    const resolved = await resolveCredential(ctx, [spec.tokenRef]);
    if (!resolved.ok) {
      return { kind: "oauth", ok: false, code: resolved.code === "noKey" ? "accountNoToken" : "badKey", stale: false, lastUpdatedAt: null };
    }
    // Codex 的账号标识是可选请求头：配了就带上，没配也照常查。
    let accountId = "";
    if (spec.accountRef !== undefined) {
      const account = await resolveCredential(ctx, [spec.accountRef]);
      if (account.ok) accountId = account.value;
    }
    const bucket = `${capabilityId}\u0000${resolved.ref}\u0000${resolved.value}\u0000${accountId}`;
    const reader = makeAccountReader({ deepseekUrl: balanceUrl() });
    return cachedRead(store, bucket, async () => normalizeAccountResult(await reader.read(entry, resolved.value, { accountId })), now, refresh);
  }

  // DeepSeek 的账号路由走宿主登录的 grant，不读环境变量里的 API key。
  if (capabilityId === "deepseek-account") {
    const grant = await resolveAccountGrant(ctx);
    if (!grant.ok) {
      return {
        kind: entry.kind,
        ok: false,
        code: grant.code === "unusable" ? "badKey" : "accountNoGrant",
        // 没登录不是"配错了 Key"，ref 留空，文案由 accountNoGrant 给。
        ref: null,
        viaGrant: true,
        stale: false,
        lastUpdatedAt: null,
      };
    }
    const url = accountBalanceUrl();
    const bucket = `${capabilityId}\u0000${url}\u0000${grant.value}`;
    const reader = makeAccountReader({ deepseekUrl: url });
    const result = await cachedRead(store, bucket, async () => normalizeAccountResult(await reader.read(entry, grant.value)), now, refresh);
    return { ...result, viaGrant: true };
  }

  const refs = resolution?.refs ?? candidateRefsOf(capabilityId);
  const resolved = await resolveCredential(ctx, refs);
  if (!resolved.ok) {
    // DeepSeek 官方 api-key 路由在只登录了账号、没有 API Key 的 profile 里会永久
    // 停在这个分支（默认模型指向 deepseek-official，但宿主只有账号 grant）。
    // 回退用账号 grant 读同一笔余额：端点恒为官方源、认证头是 x-dsh-auth-token，
    // 与 deepseek-account 路由完全相同。用户配了 Key 但形状非法（unusable）时不
    // 回退——那是要修 Key 的错误，不该被账号余额掩盖。
    if (resolved.code === "noKey" && (capabilityId === "deepseek" || capabilityId === "deepseek-official")) {
      const grant = await resolveAccountGrant(ctx);
      if (grant.ok) {
        const url = accountBalanceUrl();
        const bucket = `deepseek-account\u0000${url}\u0000${grant.value}`;
        const accountEntry = accountCapabilityOf("deepseek-account");
        const reader = makeAccountReader({ deepseekUrl: url });
        const result = await cachedRead(store, bucket, async () => normalizeAccountResult(await reader.read(accountEntry, grant.value)), now, refresh);
        return { ...result, viaGrant: true };
      }
    }
    return {
      kind: entry.kind,
      ok: false,
      code: resolved.code === "noKey" ? "accountNoKey" : "badKey",
      ref: resolved.code === "noKey" ? refs[0] : null,
      stale: false,
      lastUpdatedAt: null,
    };
  }
  const bucket = `${capabilityId}\u0000${endpointKey}\u0000${resolved.ref}\u0000${resolved.value}`;
  const reader = makeAccountReader({ deepseekUrl: balanceUrl() });
  return cachedRead(store, bucket, async () => normalizeAccountResult(await reader.read(entry, resolved.value)), now, refresh);
}

/**
 * DeepSeek 官方余额的失败分类映射。
 *
 * accounts.js 的解析器返回 `empty`/`shape`/`unavailable`，而 DeepSeek 的用户可见
 * 文案（`balanceEmpty`/`balancePayload`/`balanceUnavailable`）是既有契约，逐字保留；
 * 其余分类（timeout / network）与通用文案一致。
 */
const DEEPSEEK_CODES = {
  empty: "balanceEmpty",
  shape: "balancePayload",
  unavailable: "balanceUnavailable",
  timeout: "balanceTimeout",
  network: "balanceNetwork",
  unauthorized: "accountTokenExpired",
};

/**
 * DeepSeek 失败分类 → 用户文案。
 *
 * `noKey` / `accountNoKey` / `badKey` 映射回 DeepSeek 专属说法（指出
 * DEEPSEEK_API_KEY 本身）：它们来自 resolveCredential 的通用分类，
 * 而 DeepSeek 的用户可见文案是既有契约，逐字保留。
 */
function deepSeekMessage(msg, snapshot) {
  if (snapshot.code === "noKey" || snapshot.code === "accountNoKey") return msg.noKey;
  if (snapshot.code === "accountNoGrant") return msg.accountNoGrant;
  if (snapshot.code === "badKey") return msg.badKey;
  const key = DEEPSEEK_CODES[snapshot.code];
  if (key === undefined) return msg.balanceNetwork;
  const text = msg[key];
  return typeof text === "function" ? text() : text;
}

function apply(ctx, config = {}) {
  const bindHost = typeof ctx.webServer?.host === "string" ? ctx.webServer.host : "";
  const accountStore = createAccountStore();

  // 用户映射：把第三方插件注册的 provider id 翻译成受支持提供商的账户口径。
  //
  // 必须在**每次请求**时读取，不能在 apply 时拍快照：`providerAliases` 是
  // volatile 字段，Loader 对「只有 volatile 值变化」的配置更新不会重跑 apply，
  // 而是把新值就地写进这里捕获的引用（cordis-plugin-loader 的 _commitVolatile）。
  // 拍快照会让设置页保存后仍按旧映射查询，直到重启宿主。
  const warned = new Set();
  function providersNow() {
    const { aliases, warnings } = normalizeAliases(config?.providerAliases);
    for (const warning of warnings) {
      if (warned.has(warning)) continue;
      warned.add(warning);
      ctx.logger.warn(`dsh-deepseek-usage: ${warning}`);
    }
    return createProviderResolver(aliases);
  }

  ctx.effect(
    () => ctx.webServer.register({
      kind: "exact",
      path: HOLIDAYS_PATH,
      // DSH 0.2.2-rc.2 起 WebServer 路由默认要求认证（未写 auth 即 required），
      // 更早版本没有这个选项。这些路由本来就只服务本机页面，跨站与非本机请求
      // 由 handler 里的 isTrustedRequest 拦下，所以显式声明 anonymous：否则在
      // 没有认证提供者的组合里会直接 503，本机脚本也会从可读变成 401。
      auth: "anonymous",
      handler: async (req, res) => {
        const { lang } = resolveQuery(req);
        const msg = MESSAGES[lang];
        if (req.method !== "GET" && req.method !== "HEAD") {
          return sendJson(res, 405, { ok: false, error: "method", message: msg.method });
        }
        if (!isTrustedRequest(req, bindHost)) {
          return sendJson(res, 403, { ok: false, error: "forbidden", message: msg.forbidden });
        }
        sendJson(res, 200, { ok: true, ranges: HOLIDAY_RANGES });
      },
    }),
    "dsh-deepseek-usage: holidays route",
  );

  ctx.effect(
    () => ctx.webServer.register({
      kind: "exact",
      path: ALL_PATH,
      auth: "anonymous",
      handler: async (req, res) => {
        const { lang, provider: qProvider, model: qModel, refresh } = resolveQuery(req);
        const msg = MESSAGES[lang];
        try {
          if (req.method !== "GET" && req.method !== "HEAD") {
            return sendJson(res, 405, { ok: false, error: "method", message: msg.method });
          }
          if (!isTrustedRequest(req, bindHost)) {
            return sendJson(res, 403, { ok: false, error: "forbidden", message: msg.forbidden });
          }

          let defaultProvider = "";
          let defaultModel = DEFAULT_MODEL;
          try {
            const adm = ctx.get("agentDefaultModel");
            const selection = adm && typeof adm.currentSelection === "function" ? adm.currentSelection() : void 0;
            if (selection && typeof selection.provider === "string") defaultProvider = selection.provider;
            if (selection && typeof selection.model === "string") defaultModel = selection.model;
          } catch {}
          const activeProvider = qProvider !== "" && qModel !== "" ? qProvider : defaultProvider;
          const activeModel = qProvider !== "" && qModel !== "" ? qModel : defaultModel;
          const activeProviderLower = activeProvider.toLowerCase();
          const activeFamily = activeProviderLower === "antigravity" ? antigravityFamilyOf(activeModel) : "";

          const providers = providersNow();
          const rawIds = [];
          const seenIds = new Set();
          const pushCandidate = (id) => {
            const raw = typeof id === "string" ? id.trim() : "";
            if (raw === "") return;
            const key = raw.toLowerCase();
            if (seenIds.has(key)) return;
            seenIds.add(key);
            rawIds.push(raw);
          };

          try {
            const llm = ctx.get("llm");
            if (llm && typeof llm.listProviders === "function") {
              for (const item of llm.listProviders()) pushCandidate(item?.id);
            }
          } catch {}
          pushCandidate(defaultProvider);
          pushCandidate(activeProvider);
          for (const aliasId of providers.aliasProviderIds) pushCandidate(aliasId);

          // 同一份本地文件的别名（workbuddy / workbuddy-native）只查一次，优先保留当前选中的 id。
          const orderedIds = [...rawIds].sort((a, b) => {
            const aActive = a.toLowerCase() === activeProviderLower ? 0 : 1;
            const bActive = b.toLowerCase() === activeProviderLower ? 0 : 1;
            return aActive - bActive;
          });
          const seenWorkbuddy = new Set();
          const probes = [];
          for (const id of orderedIds) {
            const resolution = providers.resolve(id);
            const entry = resolution?.entry ?? null;
            if (entry === null || entry.kind === "none") continue;
            if (entry.id === "workbuddy" || entry.id === "workbuddy-native") {
              if (seenWorkbuddy.has("workbuddy")) continue;
              seenWorkbuddy.add("workbuddy");
            }
            if (entry.id === "antigravity") {
              probes.push({
                key: `${id}:google`,
                id,
                resolution,
                entry,
                model: "gemini",
                family: "google",
                displayName: "Antigravity · Gemini",
                order: rawIds.indexOf(id),
              });
              probes.push({
                key: `${id}:anthropic`,
                id,
                resolution,
                entry,
                model: "claude",
                family: "anthropic",
                displayName: "Antigravity · Claude",
                order: rawIds.indexOf(id) + 0.1,
              });
              continue;
            }
            probes.push({
              key: id,
              id,
              resolution,
              entry,
              model: id.toLowerCase() === activeProviderLower ? activeModel : "",
              family: null,
              displayName: entry.kind === "unlimited" ? id : entry.displayName,
              order: rawIds.indexOf(id),
            });
          }

          const settled = await Promise.all(probes.map(async (probe) => {
            const snapshot = await readAccountCached(ctx, probe.id, probe.resolution, { model: probe.model, refresh }, accountStore);
            return { probe, snapshot };
          }));

          // Antigravity 的 anthropic 族若回落到了 google，避免把 Gemini 的数字展示两遍。
          const filtered = settled.filter(({ probe, snapshot }) => {
            if (probe.entry.id === "antigravity" && probe.family === "anthropic" && (snapshot.ok || snapshot.stale)) {
              return snapshot.usage?.family === "anthropic";
            }
            return true;
          });

          // 多条 DeepSeek 路由同时回落到同一份账号 grant 时只保留一条（优先当前选中 → deepseek-account → 首个）。
          const grantRows = filtered.filter(({ probe, snapshot }) =>
            snapshot.viaGrant === true
            && (probe.entry.id === "deepseek-account" || probe.entry.id === "deepseek-official" || probe.entry.id === "deepseek"));
          let keepGrantKey = null;
          if (grantRows.length > 1) {
            const pick = grantRows.find(({ probe }) => probe.id.toLowerCase() === activeProviderLower)
              ?? grantRows.find(({ probe }) => probe.entry.id === "deepseek-account")
              ?? grantRows[0];
            keepGrantKey = pick.probe.key;
          }

          const items = [];
          for (const { probe, snapshot } of filtered) {
            if (keepGrantKey !== null && grantRows.some((g) => g.probe.key === probe.key) && probe.key !== keepGrantKey) {
              continue;
            }
            const isDeepSeek = probe.entry.id === "deepseek-official"
              || probe.entry.id === "deepseek-account"
              || probe.entry.id === "deepseek";
            let error = null;
            let errorCode = null;
            if (!snapshot.ok) {
              errorCode = snapshot.code ?? null;
              if (isDeepSeek) {
                error = deepSeekMessage(msg, snapshot);
              } else {
                error = snapshot.code === "accountNoKey" && snapshot.ref
                  ? msg.accountNoKeyNamed(snapshot.ref)
                  : accountMessage(msg, snapshot.code);
              }
            }
            const active = probe.entry.id === "antigravity"
              ? activeProviderLower === "antigravity" && probe.family === activeFamily
              : activeProviderLower !== "" && probe.id.toLowerCase() === activeProviderLower;
            const hasValues = snapshot.ok || snapshot.stale === true;
            const stale = snapshot.stale === true;
            const group = error !== null ? (stale ? 0 : 2) : (probe.entry.kind === "unlimited" ? 1 : 0);
            items.push({
              id: probe.id,
              key: probe.key,
              displayName: probe.displayName,
              kind: probe.entry.kind,
              capabilityId: probe.entry.id,
              family: probe.family,
              balance: hasValues && probe.entry.kind === "balance" ? (snapshot.balance ?? null) : null,
              usage: hasValues ? (snapshot.usage ?? null) : null,
              local: hasValues ? (snapshot.local ?? null) : null,
              active,
              error,
              errorCode,
              stale,
              lastUpdatedAt: typeof snapshot.lastUpdatedAt === "number" ? snapshot.lastUpdatedAt : null,
              _group: group,
              _order: probe.order,
            });
          }

          items.sort((a, b) => (a._group - b._group) || (a._order - b._order));
          const cleaned = items.map(({ _group, _order, ...rest }) => rest);
          sendJson(res, 200, { ok: true, items: cleaned, updatedAt: Date.now() });
        } catch (error) {
          ctx.logger.warn("dsh-deepseek-usage: all-usage request failed");
          ctx.logger.warn(error);
          sendJson(res, 502, { ok: false, error: "internal", message: msg.internal });
        }
      },
    }),
    "dsh-deepseek-usage: all route",
  );

  ctx.effect(
    () => ctx.webServer.register({
      kind: "exact",
      path: ROUTE_PATH,
      auth: "anonymous",
      handler: async (req, res) => {
        const { lang, provider: qProvider, model: qModel, refresh } = resolveQuery(req);
        const msg = MESSAGES[lang];
        try {
          if (req.method !== "GET" && req.method !== "HEAD") {
            return sendJson(res, 405, { ok: false, error: "method", message: msg.method });
          }
          // ---- 仅本机访问：拦截 DNS rebinding、跨站读取与局域网直连 ----
          if (!isTrustedRequest(req, bindHost)) {
            return sendJson(res, 403, { ok: false, error: "forbidden", message: msg.forbidden });
          }

          // 放假日期表过期时告警（每天一次）。放在请求路径上，跨年长跑也能覆盖到。
          try {
            warnHolidayCoverage(ctx);
          } catch { /* 告警失败不影响卡片 */ }

          // ---- 当前模型当前档单价（展示用）----
          let model = DEFAULT_MODEL;
          let provider = "";
          // 会话级选择优先：客户端把当前对话的 modelSelection 投影随请求传来，
          // 额度卡片跟随「这个对话选了什么」，而不是全局默认模型。
          // 没有会话被选中（或旧客户端不带参数）时回退全局默认。
          if (qProvider !== "" && qModel !== "") {
            provider = qProvider;
            model = qModel;
          } else {
            try {
              const adm = ctx.get("agentDefaultModel");
              const selection = adm && typeof adm.currentSelection === "function" ? adm.currentSelection() : void 0;
              if (selection && typeof selection.model === "string") model = selection.model;
              if (selection && typeof selection.provider === "string") provider = selection.provider;
            } catch {}
          }
          // 时刻在账户请求之后再取：请求耗时会跨过峰谷边界，先取会让 peak / 单价 /
          // 倒计时三者互相矛盾（显示橙色高峰灯却给着空闲价）。
          const now = Date.now();
          // provider 解析：精确 id 优先，其次用户映射；未识别时按「不支持」处理。
          // 解析器按请求现建，读取的是 volatile 配置的最新值（见 providersNow）。
          const resolution = providersNow().resolve(provider);
          const entry = resolution?.entry ?? null;
          // 计价按解析后的能力 id 查表：映射到厂商账户的路由复用该厂商的价格快照。
          const unit = unitAt(model, now, entry?.id ?? provider);

          const errors = [];
          const kind = entry?.kind ?? "none";
          const providerInfo = {
            id: provider,
            displayName: entry?.displayName ?? provider,
            kind,
            reason: kind === "none" ? (entry?.reason ?? "unsupported") : null,
            // 这个 provider 是怎么被认出来的：exact（能力表）/ alias（用户映射）/ none。
            via: resolution?.via ?? "none",
          };

          // ---- 当前 provider 的账户数据（余额 / 订阅用量）----
          let balance = { isAvailable: null, total: null, currency: null };
          let usage = null;
          // 本地读数（豆包驿站 / WorkBuddy 桥）：余额类字段之外的一组数字，
          // 由 lib/local.js 解析对方插件落盘的状态文件得到；其它 provider 恒为 null。
          let local = null;
          let stale = false;
          let lastUpdatedAt = null;
          let errorCode = null;

          if (kind === "none") {
            // 这个 provider 没有可查的接口：卡片置空并说明原因，不显示任何数字。
            errorCode = "accountNoApi";
            errors.push(msg.accountNoApi(providerInfo.displayName));
          } else if (kind === "unlimited") {
            // 不限额度（本地模型）：不读凭据、不联网，卡片本身画 ∞。
            lastUpdatedAt = now;
          } else if (kind === "oauth") {
            const snapshot = await readAccountCached(ctx, provider, resolution, { refresh }, accountStore);
            if (snapshot.ok || snapshot.stale === true) {
              balance = snapshot.balance ?? balance;
              usage = snapshot.usage ?? null;
              lastUpdatedAt = typeof snapshot.lastUpdatedAt === "number" ? snapshot.lastUpdatedAt : null;
            }
            if (!snapshot.ok) {
              stale = snapshot.stale === true;
              errorCode = snapshot.code ?? null;
              errors.push(accountMessage(msg, snapshot.code));
            }
          } else if (kind === "local" || entry?.local === true) {
            // 不联网、不读凭据：读数来自同进程里另一个插件写的本地文件。
            // `model` 一起传下去——Antigravity 按模型判断走哪个配额族（Gemini / Claude）。
            const snapshot = await readAccountCached(ctx, provider, resolution, { model, refresh }, accountStore);
            if (snapshot.ok || snapshot.stale === true) {
              if (snapshot.local) local = snapshot.local;
              if (snapshot.usage) usage = snapshot.usage;
              lastUpdatedAt = typeof snapshot.lastUpdatedAt === "number" ? snapshot.lastUpdatedAt : null;
            }
            if (!snapshot.ok) {
              stale = snapshot.stale === true;
              errorCode = snapshot.code ?? null;
              errors.push(accountMessage(msg, snapshot.code));
            }
          } else if (entry.id === "deepseek-official" || entry.id === "deepseek-account" || entry.id === "deepseek") {
            // DeepSeek 官方路由：与其他提供商同一条取数路径，但失败文案沿用
            // 既有的 `balance*`（用户可见契约，逐字保留）。
            const snapshot = await readAccountCached(ctx, provider, resolution, { refresh }, accountStore);
            balance = snapshot.balance ?? balance;
            usage = snapshot.usage ?? null;
            lastUpdatedAt = typeof snapshot.lastUpdatedAt === "number" ? snapshot.lastUpdatedAt : null;
            if (!snapshot.ok) {
              stale = snapshot.stale === true;
              errorCode = snapshot.code ?? null;
              errors.push(deepSeekMessage(msg, snapshot));
            }
          } else {
            const snapshot = await readAccountCached(ctx, provider, resolution, { refresh }, accountStore);
            if (snapshot.ok || snapshot.stale === true) {
              balance = snapshot.balance ?? balance;
              usage = snapshot.usage ?? null;
              lastUpdatedAt = typeof snapshot.lastUpdatedAt === "number" ? snapshot.lastUpdatedAt : null;
            }
            if (!snapshot.ok) {
              stale = snapshot.stale === true;
              errorCode = snapshot.code ?? null;
              errors.push(
                snapshot.code === "accountNoKey" && snapshot.ref
                  ? msg.accountNoKeyNamed(snapshot.ref)
                  : accountMessage(msg, snapshot.code),
              );
            }
          }

          // ---- 距下一次计费区间翻转（界面用它在指示灯旁显示倒计时）----
          // DeepSeek 官方模型走峰谷表；其它 provider 有分时段计费时由各自的表给出；
          // 不分时段的（window 为 null）不发送倒计时。
          //
          // 订阅制路由没有价格快照，但当前模型如果是 DeepSeek 的峰谷型号，仍然把
          // 时段信息发出去——卡片照旧显示峰谷灯与倒计时（不显示单价）。
          let displayWindow = unit.window;
          if (
            displayWindow === null &&
            (kind === "usage" || kind === "oauth") &&
            isDeepSeekScheduleModel(model)
          ) {
            displayWindow = isPeak(now) ? "peak" : "idle";
          }
          const next = displayWindow === null
            ? { peak: false, at: null, ms: 0 }
            : unit.next ?? nextChange(now);

          sendJson(res, 200, {
            ok: true,
            provider: providerInfo,
            balance,
            usage,
            // 本地读数（豆包驿站 / WorkBuddy 桥）：kind=local 时有效，
            // `{ source, unit, remaining, total, used, usedToday, used7d, plan, account, updatedAt, windows }`。
            local,
            // peak = 当前是否处于较贵的一侧（DeepSeek 的峰谷、其它 provider 的高峰
            // 时段或优惠时段之外都是这个含义）；不分时段时为 false。
            peak: displayWindow === "peak",
            //   peak = 切换后所处的时段，at = 切换时刻，ms = 剩余毫秒
            next,
            tier: {
              input: unit.input,
              cacheRead: unit.cacheRead,
              cacheWrite: unit.cacheWrite,
              output: unit.output,
              model: unit.model,
              known: unit.known,
              // 计费币种：DeepSeek 为 CNY，其它 provider 见各自价格表。
              currency: unit.currency,
              // null = 这个模型全天同一价（不画指示灯与倒计时）；订阅制路由上的
              // DeepSeek 模型会给出峰谷时段，但仍然 known=false（不显示单价）。
              window: displayWindow,
            },
            // 【内部诊断】取价路径：界面不再展示（卡片去技术化），保留字段
            // 供排查问题与回归测试使用。
            pricing: {
              via: unit.via,                        // exact | alias | fallback
              requested: unit.requested,            // 当前启用的模型 id
              provider: provider,                   // 当前路由的原始 provider id
              capability: entry?.id ?? provider,    // 解析后用于查价的能力表 id
              used: unit.model,                     // 实际取价使用的模型 id
              known: unit.known,                    // false = 不计价，界面隐藏单价
              currency: unit.currency,
              window: unit.window,
            },
            updatedAt: now,
            stale,
            lastUpdatedAt,
            errorCode,
            errors,
          });
        } catch (error) {
          ctx.logger.warn("dsh-deepseek-usage: request failed");
          ctx.logger.warn(error);
          sendJson(res, 502, {
            ok: false,
            error: "internal",
            message: msg.internal,
          });
        }
      },
    }),
    "dsh-deepseek-usage: route",
  );

  ctx.effect(
    () => ctx.webServer.register({
      kind: "exact",
      path: ACCOUNTS_PATH,
      auth: "anonymous",
      handler: async (req, res) => {
        const { lang } = resolveQuery(req);
        const msg = MESSAGES[lang];
        try {
          if (req.method !== "GET" && req.method !== "HEAD") {
            return sendJson(res, 405, { ok: false, error: "method", message: msg.method });
          }
          if (!isTrustedRequest(req, bindHost)) {
            return sendJson(res, 403, { ok: false, error: "forbidden", message: msg.forbidden });
          }

          // 当前 provider 也是"已检测到"的一条：用户可能只在 agentDefaultModel 里
          // 指向了它，而目录还没列出。
          let currentProvider = "";
          try {
            const adm = ctx.get("agentDefaultModel");
            const selection = adm && typeof adm.currentSelection === "function" ? adm.currentSelection() : void 0;
            if (selection && typeof selection.provider === "string") currentProvider = selection.provider;
          } catch {}

          // 设置页的下拉选项：schema 允许映射到的提供商集合。与 Config 的枚举同源，
          // 目录读不到时也要给出来，否则设置页没法添加映射。`kind` 让设置页知道
          // OAuth 目标（Claude Code / Codex）的凭据是订阅令牌，不填凭据引用。
          const aliasable = aliasableProviderIds().map((id) => {
            const entry = accountCapabilityOf(id);
            return { id, displayName: entry.displayName, kind: entry.kind };
          });

          // 已注册的 provider 路由（directory 可能包含未注册的，只取注册过的）。
          const registered = new Map();
          try {
            const llm = ctx.get("llm");
            if (llm && typeof llm.listProviders === "function") {
              for (const item of llm.listProviders()) registered.set(item.id, item.name ?? item.id);
            }
          } catch {
            // 目录读不到时映射选项照常给，未识别候选与令牌区留空。
            sendJson(res, 200, { ok: true, aliasable, unmapped: [], oauth: [] });
            return;
          }

          // 本次请求的映射解析器：volatile 配置可能在两次请求之间被设置页改写。
          const providers = providersNow();

          // 检测到、但既不在能力表里、也没有用户映射的路由：设置页用它给出"添加映射"
          // 的候选。只取已注册与当前 provider，目录里那几十条无关路由不进列表。
          const detected = new Set([...registered.keys(), ...(currentProvider ? [currentProvider] : [])]);
          const unmapped = [...detected]
            .filter((id) => providers.resolve(id) === null)
            .map((id) => ({ id, displayName: registered.get(id) ?? id }));

          // OAuth 令牌状态：列出「DSH 里检测到」或「被映射目标引用」的 Claude Code /
          // Codex——后者让只装了第三方 Codex/Claude 插件的环境也能先填令牌。令牌值
          // 永不回传；`configured` 只看本地凭据，不查上游。
          //
          // 检测到的路由可能用别名 id 注册（如第三方 Codex 插件的 `chatgpt-codex`），
          // 按规范 id 归一后再判断，令牌框才会出现。
          const detectedCanonical = new Set([...detected].map((id) => canonicalProviderId(id)));
          const mappedOauth = new Set(providers.capabilityIds.filter((id) => oauthProviderOf(id) !== null));
          const oauth = [];
          for (const id of oauthProviderIds()) {
            if (!detectedCanonical.has(id) && !mappedOauth.has(id)) continue;
            const spec = oauthProviderOf(id);
            const resolved = await resolveCredential(ctx, [spec.tokenRef]);
            oauth.push({
              id,
              displayName: accountCapabilityOf(id).displayName,
              configured: resolved.ok,
            });
          }

          sendJson(res, 200, { ok: true, aliasable, unmapped, oauth });
        } catch (error) {
          ctx.logger.warn("dsh-deepseek-usage: plugin page request failed");
          ctx.logger.warn(error);
          sendJson(res, 502, { ok: false, error: "internal", message: msg.internal });
        }
      },
    }),
    "dsh-deepseek-usage: plugin page route",
  );

  ctx.effect(
    () => ctx.webServer.register({
      kind: "exact",
      path: TOKEN_PATH,
      auth: "anonymous",
      handler: async (req, res) => {
        const { lang } = resolveQuery(req);
        const msg = MESSAGES[lang];
        try {
          if (req.method !== "POST") {
            return sendJson(res, 405, { ok: false, error: "method", message: msg.tokenMethod });
          }
          if (!isTrustedRequest(req, bindHost)) {
            return sendJson(res, 403, { ok: false, error: "forbidden", message: msg.forbidden });
          }

          // 读有界 body：本机提交也不该无限读。
          let raw;
          try {
            raw = await readRequestBody(req, MAX_TOKEN_BODY_BYTES);
          } catch (error) {
            if (error instanceof PayloadTooLargeError) {
              return sendJson(res, 413, { ok: false, error: "payload", message: msg.tokenPayload });
            }
            // 客户端中途断开、连接被重置等：请求本身没法读完，不是超限。
            ctx.logger.warn("dsh-deepseek-usage: token request body read failed");
            return sendJson(res, 400, { ok: false, error: "payload", message: msg.tokenPayload });
          }
          let body;
          try {
            body = JSON.parse(raw);
          } catch {
            return sendJson(res, 400, { ok: false, error: "payload", message: msg.tokenPayload });
          }

          const provider = typeof body?.provider === "string" ? body.provider.trim().toLowerCase() : "";
          const spec = oauthProviderOf(provider);
          if (spec === null) {
            return sendJson(res, 400, { ok: false, error: "provider", message: msg.tokenUnknownProvider });
          }
          const token = typeof body?.token === "string" ? body.token.trim() : "";
          if (token !== "" && !isUsableKey(token)) {
            return sendJson(res, 400, { ok: false, error: "key", message: msg.badKey });
          }

          const ref = credentialRef(spec.tokenRef);
          try {
            if (token === "") {
              await ctx.credentials.unset(ref);
              if (spec.accountRef !== undefined) await ctx.credentials.unset(credentialRef(spec.accountRef));
              invalidateAccount(accountStore, provider);
              return sendJson(res, 200, { ok: true, provider, configured: false, message: msg.tokenCleared });
            }
            await ctx.credentials.set(ref, token);
            // Codex 的账号标识与令牌一并保存（缺了它上游可能拒绝请求）。
            if (spec.accountRef !== undefined) {
              const accountId = typeof body?.accountId === "string" ? body.accountId.trim() : "";
              if (accountId !== "") await ctx.credentials.set(credentialRef(spec.accountRef), accountId);
            }
            invalidateAccount(accountStore, provider);
            return sendJson(res, 200, { ok: true, provider, configured: true, message: msg.tokenWritten });
          } catch (error) {
            ctx.logger.warn("dsh-deepseek-usage: token write failed");
            ctx.logger.warn(error);
            return sendJson(res, 502, { ok: false, error: "internal", message: msg.tokenFailed });
          }
        } catch (error) {
          ctx.logger.warn("dsh-deepseek-usage: token request failed");
          ctx.logger.warn(error);
          sendJson(res, 502, { ok: false, error: "internal", message: msg.internal });
        }
      },
    }),
    "dsh-deepseek-usage: token route",
  );
}

export { name, inject, apply, Config };
