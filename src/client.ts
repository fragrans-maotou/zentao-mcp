import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { AsyncLocalStorage } from "node:async_hooks";

if (typeof net.setDefaultAutoSelectFamily === "function") {
  net.setDefaultAutoSelectFamily(false);
}

/* ==========================================================================
 * 多租户 / 多会话上下文隔离 (支持中心服务器 HTTP/SSE 与本地 Stdio 双模式)
 * ========================================================================== */

export type ZentaoSessionContext = {
  /** MCP 会话 ID（HTTP / SSE 模式下每个客户端连接独立） */
  sessionId?: string;
  /** 可选覆盖的禅道地址（支持通过 HTTP Header X-Zentao-Base 动态指定） */
  base?: string;
  /** 可选覆盖的禅道账号（支持通过 HTTP Header X-Zentao-Account 或 login 工具动态指定） */
  account?: string;
  /** 可选覆盖的禅道密码（支持通过 HTTP Header X-Zentao-Password 或 login 工具动态指定） */
  password?: string;
  /** 是否为远程中心服务器模式（远程模式下禁用宿主机 ~/.zentao_token 文件共享，防串号） */
  isRemote?: boolean;
};

const sessionStorage = new AsyncLocalStorage<ZentaoSessionContext>();

/** 默认进程级上下文（供本地 stdio 模式在调用 login 切换账号时记住当前账号密码） */
const defaultProcessContext: ZentaoSessionContext = {};

export function runWithSessionContext<T>(
  ctx: ZentaoSessionContext,
  fn: () => T
): T {
  return sessionStorage.run(ctx, fn);
}

export function getSessionContext(): ZentaoSessionContext {
  return sessionStorage.getStore() ?? defaultProcessContext;
}

export type ZentaoRequest = {
  method?: string;
  query?: Record<string, unknown>;
  body?: unknown;
  headers?: Record<string, string>;
};

export function getEnvCredentials() {
  const ctx = getSessionContext();
  return {
    account: (ctx.account ?? process.env.ZENTAO_ACCOUNT ?? "").trim(),
    password: (ctx.password ?? process.env.ZENTAO_PASSWORD ?? "").trim(),
  };
}

export function getBaseUrl(): string {
  const ctx = getSessionContext();
  const base = (ctx.base ?? process.env.ZENTAO_BASE ?? "").trim();
  if (!base) {
    throw new Error(
      "缺少禅道地址，请设置环境变量 ZENTAO_BASE，例如 http://your-zentao-host/zentao"
    );
  }
  return base.replace(/\/+$/, "");
}

function normalizePath(pInput: string): string {
  const p = pInput.startsWith("/") ? pInput : `/${pInput}`;
  if (p.startsWith("/api.php/v1/") || p === "/api.php/v1") {
    return p;
  }
  if (p.startsWith("/api.php/")) {
    return p;
  }
  return `/api.php/v1${p}`;
}

function toQuery(query?: Record<string, unknown>): string {
  if (!query) return "";
  const entries = Object.entries(query)
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => [k, String(v)] as [string, string]);
  return entries.length ? `?${new URLSearchParams(entries)}` : "";
}

/* ==========================================================================
 * 按 (base + account / sessionId) 隔离的会话 Token 管理
 * ========================================================================== */

const TOKEN_FILE = path.join(os.homedir(), ".zentao_token");
const tokenStore = new Map<string, string>();

const isTest = () => Boolean(process.env.NODE_TEST_CONTEXT || process.env.NODE_ENV === "test");
const isRemoteMode = () =>
  Boolean(
    getSessionContext().isRemote ||
      process.env.MCP_TRANSPORT === "http" ||
      process.env.ZENTAO_DISABLE_TOKEN_FILE === "true"
  );

function getTokenCacheKey(): string {
  const ctx = getSessionContext();
  const base = (ctx.base ?? process.env.ZENTAO_BASE ?? "default").trim().replace(/\/+$/, "");
  const account = (ctx.account ?? process.env.ZENTAO_ACCOUNT ?? "").trim();
  const sid = ctx.sessionId ?? "stdio";
  return `${base}::${account || sid}`;
}

export function setSessionToken(token: string) {
  const value = token.trim().replace(/^(Token|Bearer)\s+/i, "");
  const key = getTokenCacheKey();
  if (value) {
    tokenStore.set(key, value);
  } else {
    tokenStore.delete(key);
  }

  if (!isTest() && !isRemoteMode()) {
    try {
      if (value) {
        fs.writeFileSync(TOKEN_FILE, JSON.stringify({ key, token: value }), "utf-8");
      } else if (fs.existsSync(TOKEN_FILE)) {
        fs.unlinkSync(TOKEN_FILE);
      }
    } catch {}
  }
}

export function clearSessionToken() {
  const key = getTokenCacheKey();
  tokenStore.delete(key);
  if (!isTest() && !isRemoteMode()) {
    try {
      if (fs.existsSync(TOKEN_FILE)) {
        fs.unlinkSync(TOKEN_FILE);
      }
    } catch {}
  }
}

export function getSessionToken(): string {
  const key = getTokenCacheKey();
  const memToken = tokenStore.get(key);
  if (memToken) return memToken;

  if (!isTest() && !isRemoteMode()) {
    try {
      if (fs.existsSync(TOKEN_FILE)) {
        const raw = fs.readFileSync(TOKEN_FILE, "utf-8").trim();
        if (raw.startsWith("{")) {
          const parsed = JSON.parse(raw) as { key?: string; token?: string };
          if (parsed.key === key && parsed.token) {
            tokenStore.set(key, parsed.token);
            return parsed.token;
          }
        } else if (raw) {
          // 兼容旧版纯文本格式
          tokenStore.set(key, raw);
          return raw;
        }
      }
    } catch {}
  }
  return "";
}

export async function loginWithCredentials(
  accountInput?: string,
  passwordInput?: string
): Promise<string> {
  const ctx = getSessionContext();
  const envCreds = getEnvCredentials();
  const account = accountInput?.trim() || envCreds.account;
  const password = passwordInput?.trim() || envCreds.password;

  if (!account || !password) {
    if (isRemoteMode()) {
      throw new Error(
        "缺少您的个人禅道账号或密码：请在客户端 MCP 配置中传入您自己的账号密码（Headers: X-Zentao-Account / X-Zentao-Password，或 URL 参数 ?account=账号&password=密码），或在对话中调用 login 工具登录"
      );
    }
    throw new Error(
      "缺少登录账号或密码，请在配置中设置 ZENTAO_ACCOUNT 和 ZENTAO_PASSWORD 环境变量，或在 login 工具中传入账号密码"
    );
  }

  // 若显式传入了新账号密码，记录到当前会话上下文中，确保该会话后续重登与缓存键一致
  if (accountInput?.trim()) ctx.account = accountInput.trim();
  if (passwordInput?.trim()) ctx.password = passwordInput.trim();

  const res = await zentaoApi<{ token?: string }>("/tokens", {
    method: "POST",
    body: { account, password },
  });

  const token = res?.token;
  if (!token) {
    throw new Error(`登录未返回有效 Token：${JSON.stringify(res)}`);
  }

  setSessionToken(token);
  return token;
}

export async function ensureSessionToken(): Promise<string> {
  const token = getSessionToken();
  if (token) {
    return token;
  }

  const envCreds = getEnvCredentials();
  if (envCreds.account && envCreds.password) {
    return await loginWithCredentials(envCreds.account, envCreds.password);
  }

  if (isRemoteMode()) {
    throw new Error(
      "未登录或缺少您的个人禅道凭证：请在客户端 MCP 配置中传入您自己的禅道账号密码（Headers: X-Zentao-Account / X-Zentao-Password，或 URL 参数 ?account=账号&password=密码），或先调用 login 工具登录"
    );
  }

  throw new Error(
    "未登录或缺少 Token，请在配置中设置 ZENTAO_ACCOUNT 和 ZENTAO_PASSWORD 环境变量，或先调用 login 工具登录"
  );
}

/**
 * 当 Token 失效时，清除旧 Token 并尝试用当前上下文凭证重新登录。
 * 若成功拿到新 Token 且与刚失效的旧 Token 不同，返回新 Token 以供透明重试。
 */
async function tryRefreshSessionToken(expiredToken: string): Promise<string | null> {
  clearSessionToken();
  const creds = getEnvCredentials();
  if (!creds.account || !creds.password) {
    return null;
  }
  try {
    const newToken = await loginWithCredentials(creds.account, creds.password);
    return newToken && newToken !== expiredToken ? newToken : null;
  } catch {
    return null;
  }
}

/** 禅道偶发挂起（hldaddmuti 等批量页尤其明显），统一加超时避免整次调用被拖死 */
const DEFAULT_WEB_TIMEOUT_MS = 60_000;

function webTimeoutMs(): number {
  const raw = Number(process.env.ZENTAO_WEB_TIMEOUT_MS ?? DEFAULT_WEB_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_WEB_TIMEOUT_MS;
}

function webSignal(): AbortSignal | undefined {
  return typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(webTimeoutMs()) : undefined;
}

/** 判断禅道 Web 响应是否因会话过期被重定向到了登录页 */
export function isLoginRedirectHtml(body: string): boolean {
  const closed = /closeModal|window\.close\s*\(/i.test(body);
  if (closed) return false;
  return /user-login/i.test(body);
}

export async function zentaoApi<T>(
  reqPath: string,
  req: ZentaoRequest = {},
  _retried = false
): Promise<T> {
  const normalizedPath = normalizePath(reqPath);
  const method = (req.method ?? (req.body !== undefined ? "POST" : "GET")).toUpperCase();
  const headers: Record<string, string> = { ...req.headers };
  const skipAuth = normalizedPath.endsWith("/tokens");

  let usedToken = "";
  if (!skipAuth) {
    usedToken = await ensureSessionToken();
    if (usedToken) {
      headers["Token"] = usedToken;
    }
  }

  const init: RequestInit = { method, headers, signal: webSignal() };

  if (req.body !== undefined) {
    if (!headers["Content-Type"]) {
      headers["Content-Type"] = "application/json";
    }
    init.body = typeof req.body === "string" ? req.body : JSON.stringify(req.body);
  }

  const fullUrl = `${getBaseUrl()}${normalizedPath}${toQuery(req.query)}`;
  const res = await fetch(fullUrl, init);

  if (res.status === 401 || res.status === 403) {
    if (!skipAuth) {
      if (!_retried) {
        const refreshed = await tryRefreshSessionToken(usedToken);
        if (refreshed) {
          return zentaoApi<T>(reqPath, req, true);
        }
      } else {
        clearSessionToken();
      }
    }
    throw new Error("Token 无效或已过期，请检查 ZENTAO_ACCOUNT、ZENTAO_PASSWORD 或调用 login 重新登录");
  }

  const rawText = await res.text();
  const cleanText = rawText.replace(/^\uFEFF/, "").trim();

  if (!res.ok) {
    let errDetail = cleanText;
    try {
      const parsed = JSON.parse(cleanText);
      if (typeof parsed?.error === "string") {
        errDetail = parsed.error;
      } else if (parsed?.error) {
        errDetail = JSON.stringify(parsed.error);
      } else if (parsed?.message) {
        errDetail = parsed.message;
      }
    } catch {}
    throw new Error(`请求失败 (${res.status})：${errDetail}`);
  }

  if (!cleanText) {
    return undefined as T;
  }

  try {
    const data = JSON.parse(cleanText) as T;
    return data;
  } catch {
    throw new Error(`服务器响应格式错误（非 JSON）：${cleanText.slice(0, 300)}`);
  }
}

export function buildPhpFormData(data: Record<string, unknown>): URLSearchParams {
  const params = new URLSearchParams();

  function appendValue(prefix: string, value: unknown) {
    if (value === undefined || value === null) return;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === "object" && item !== null) {
          appendValue(`${prefix}[]`, item);
        } else {
          params.append(`${prefix}[]`, String(item));
        }
      }
    } else if (typeof value === "object") {
      for (const [subKey, subVal] of Object.entries(value)) {
        appendValue(`${prefix}[${subKey}]`, subVal);
      }
    } else {
      params.append(prefix, String(value));
    }
  }

  for (const [k, v] of Object.entries(data)) {
    appendValue(k, v);
  }
  return params;
}

/** 禅道 Web 页面（非 REST）请求头：必须带 XHR 头，否则会被重定向到 SPA 框架页 */
async function webHeaders(extra?: Record<string, string>) {
  const token = await ensureSessionToken();
  return {
    token,
    headers: {
      Cookie: `zentaosid=${token};`,
      Token: token,
      "X-Requested-With": "XMLHttpRequest",
      "User-Agent": "Mozilla/5.0 (zentao-mcp)",
      ...extra,
    } as Record<string, string>,
  };
}

/**
 * 确认页给出的地址经常已经带安装前缀（`/zentao/story-delete-…`）。
 * `webGetHtml` 还会再拼一次 `ZENTAO_BASE`，不先剥掉前缀就会请求到 `/zentao/zentao/…`。
 */
export function toWebPath(location: string, base = getBaseUrl()): string {
  const raw = location.trim();
  let pathAndQuery: string;
  if (/^https?:\/\//i.test(raw)) {
    const abs = new URL(raw);
    pathAndQuery = `${abs.pathname}${abs.search}`;
  } else {
    pathAndQuery = raw.startsWith("/") ? raw : `/${raw}`;
  }

  let basePath = "";
  try {
    basePath = new URL(base).pathname.replace(/\/+$/, "");
  } catch {
    basePath = "";
  }
  if (
    basePath &&
    (pathAndQuery === basePath ||
      pathAndQuery.startsWith(`${basePath}/`) ||
      pathAndQuery.startsWith(`${basePath}?`))
  ) {
    pathAndQuery = pathAndQuery.slice(basePath.length) || "/";
    if (!pathAndQuery.startsWith("/")) pathAndQuery = `/${pathAndQuery}`;
  }
  return pathAndQuery || "/";
}

/** 以 Web 会话 GET 一个禅道页面，返回 HTML 原文（支持会话过期自动重登重试） */
export async function webGetHtml(reqPath: string, _retried = false): Promise<string> {
  const { token, headers } = await webHeaders();
  const base = getBaseUrl();
  const fullPath = toWebPath(reqPath, base);
  const sep = fullPath.includes("?") ? "&" : "?";
  const url = `${base}${fullPath}${sep}zentaosid=${token}`;

  const res = await fetch(url, { headers, signal: webSignal() });
  const text = (await res.text()).replace(/^\uFEFF/, "");

  if (res.status === 401 || res.status === 403 || isLoginRedirectHtml(text)) {
    if (!_retried) {
      const refreshed = await tryRefreshSessionToken(token);
      if (refreshed) {
        return webGetHtml(reqPath, true);
      }
    } else {
      clearSessionToken();
    }
    throw new Error("Token 无效或已过期，请检查 ZENTAO_ACCOUNT、ZENTAO_PASSWORD 或调用 login 重新登录");
  }
  if (!res.ok) {
    throw new Error(`请求失败 (${res.status})：${text.slice(0, 300)}`);
  }
  const denied = text.match(/user-deny-[a-z-]+/i);
  if (denied) {
    throw new Error(`禅道拒绝了该操作（${denied[0]}）：当前账号没有对应权限`);
  }
  return text;
}

export type WebFormOutcome = {
  ok: boolean;
  /** 服务端给出的提示文案（成功或失败） */
  message: string;
  /** 原始响应体，便于上层做进一步解析 */
  body: string;
};

function decodeAlert(text: string): string {
  return text
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "")
    .replace(/\\'/g, "'")
    .replace(/\\"/g, '"')
    .replace(/\\t/g, " ")
    .trim();
}

/**
 * 提交禅道 iframe 表单，并判定到底有没有真的存下去。
 *
 * 关键点（踩过的坑）：
 * 1. 必须带 Referer —— 禅道会把无 Referer 的 POST 当成普通页面渲染，
 *    返回一份完整的表单 HTML（几十 KB），HTTP 200，看着像成功，实际一个字没写。
 * 2. 成功时响应里一定有 `closeModal`（关闭 iframe 弹窗）；
 *    失败时是 `alert('...')` 或把表单原样吐回来。
 */
export async function submitWebForm(
  reqPath: string,
  formData: Record<string, unknown>
): Promise<WebFormOutcome> {
  return postWebBody(reqPath, buildPhpFormData(formData).toString());
}

/**
 * 提交已经拍平的 `[name, value]` 键值对。
 *
 * 用于「读取原表单 → 改几个字段 → 原样提交回去」的场景：
 * 禅道表单里存在 `team[]`、`labels[]`、`files[]` 这类**名字本身带方括号**的字段，
 * 走 `buildPhpFormData` 的数组展开会变成 `team[][]`，字段直接丢失。
 */
export async function submitWebFormPairs(
  reqPath: string,
  pairs: Array<[string, string]>
): Promise<WebFormOutcome> {
  const body = new URLSearchParams(pairs).toString();
  return postWebBody(reqPath, body);
}

async function postWebBody(
  reqPath: string,
  payload: string,
  _retried = false
): Promise<WebFormOutcome> {
  const { token, headers } = await webHeaders({
    "Content-Type": "application/x-www-form-urlencoded",
  });
  const base = getBaseUrl();
  const fullPath = toWebPath(reqPath, base);
  const sep = fullPath.includes("?") ? "&" : "?";
  const url = `${base}${fullPath}${sep}zentaosid=${token}`;

  const res = await fetch(url, {
    method: "POST",
    headers: { ...headers, Referer: url },
    body: payload,
    signal: webSignal(),
  });

  const body = (await res.text()).replace(/^\uFEFF/, "").trim();

  if (res.status === 401 || res.status === 403) {
    if (!_retried) {
      const refreshed = await tryRefreshSessionToken(token);
      if (refreshed) {
        return postWebBody(reqPath, payload, true);
      }
    } else {
      clearSessionToken();
    }
    throw new Error("Token 无效或已过期，请检查 ZENTAO_ACCOUNT、ZENTAO_PASSWORD 或调用 login 重新登录");
  }
  if (!res.ok) {
    return { ok: false, message: `请求失败 (${res.status})：${body.slice(0, 300)}`, body };
  }

  const denied = body.match(/user-deny-[a-z-]+/i);
  if (denied) {
    return { ok: false, message: `禅道拒绝了该操作（${denied[0]}）：当前账号没有对应权限`, body };
  }

  // JSON 只看 result/status。正文里的 alert、<form、error:null 都不再参与判定，
  // 否则成功响应会被误判成失败，登录页 HTML 又会因为 HTTP 200 被当成成功。
  if (body.startsWith("{") || body.startsWith("[")) {
    try {
      const parsed = JSON.parse(body) as unknown;
      if (Array.isArray(parsed)) {
        return { ok: true, message: "提交成功", body };
      }
      if (parsed && typeof parsed === "object") {
        const record = parsed as Record<string, unknown>;
        const failed = record.result === "fail" || record.status === "fail";
        if (failed) {
          let msg = record.message ?? record.error ?? body;
          if (typeof msg === "object" && msg !== null) {
            msg = Object.entries(msg as Record<string, unknown>)
              .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(", ") : v}`)
              .join("; ");
          }
          return { ok: false, message: `禅道拒绝保存：${msg}`, body };
        }
        return { ok: true, message: "提交成功", body };
      }
    } catch {
      /* 非 JSON，继续按 HTML 判定 */
    }
  }

  const closed = /closeModal|window\.close\s*\(/i.test(body);
  if (/user-login/i.test(body) && !closed) {
    // 关键修复：Web 表单因会话过期跳回登录页时，立即清除失效 Token 并尝试换取新 Token 重试
    if (!_retried) {
      const refreshed = await tryRefreshSessionToken(token);
      if (refreshed) {
        return postWebBody(reqPath, payload, true);
      }
    } else {
      clearSessionToken();
    }
    return { ok: false, message: "会话已失效，禅道跳转到登录页，提交未生效", body };
  }

  // 成功标记只有这几类：关弹窗、关窗口、跳回业务页。
  // parent.location 到 user-login 上面已经排除。图片粘贴接口则整段返回一个 img。
  const parentLoc = body.match(/parent\.location\s*=\s*['"]([^'"]+)['"]/i);
  if (closed || (parentLoc && !/user-login/i.test(parentLoc[1]))) {
    return { ok: true, message: "提交成功", body };
  }

  const alertMatch = body.match(/alert\s*\(\s*(['"])([\s\S]*?)\1\s*\)/i);
  if (alertMatch) {
    return { ok: false, message: `禅道拒绝保存：${decodeAlert(alertMatch[2])}`, body };
  }

  if (/<form/i.test(body)) {
    return {
      ok: false,
      message: "禅道返回了表单页而非成功标记，提交未生效（通常是字段校验未通过）",
      body,
    };
  }

  const compact = body.replace(/\s+/g, " ").trim();
  if (/^<img\b[^>]*\bsrc\s*=\s*['"][^'"]+['"][^>]*>$/i.test(compact)) {
    return { ok: true, message: "提交成功", body };
  }

  return { ok: false, message: "禅道响应中没有成功标记，提交未生效", body };
}

export async function postZentaoForm<T = unknown>(
  reqPath: string,
  formData: Record<string, unknown>
): Promise<T> {
  const outcome = await submitWebForm(reqPath, formData);
  if (!outcome.ok) {
    throw new Error(outcome.message);
  }
  try {
    return JSON.parse(outcome.body) as T;
  } catch {
    return outcome.body as unknown as T;
  }
}

export const zentaoOk = (data: unknown) => ({
  content: [
    {
      type: "text" as const,
      text: data !== undefined ? JSON.stringify(data, null, 2) : JSON.stringify({ success: true }, null, 2),
    },
  ],
});

export function asError(err: unknown) {
  const text = err instanceof Error ? err.message : String(err);
  return {
    isError: true as const,
    content: [
      {
        type: "text" as const,
        text:
          text.includes("Token 无效") ||
          text.includes("未登录") ||
          text.includes("过期")
            ? "Token 无效或未登录，请检查 ZENTAO_ACCOUNT 与 ZENTAO_PASSWORD 环境变量，或调用 login 工具重新登录"
            : text,
      },
    ],
  };
}
