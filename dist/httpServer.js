import http from "node:http";
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { registerTools } from "./tools/index.js";
import { runWithSessionContext } from "./client.js";
export const ZENTAO_MCP_INSTRUCTIONS = `禅道 MCP 高效操作规范：
1. 查 ID 与上下文优先用聚合/字典工具，减少盲翻页：
   - 查人名对应账号：用 list_users(keyword="姓名")，勿向用户反问账号。
   - 查模块 ID：用 list_modules(product_id, keyword="模块名")。
   - 查迭代全貌（需求+任务+5类评审进度）：一次调 get_sprint_overview(execution_id)，替代多次串行查询。
   - 查列表（list_stories / list_execution_tasks / list_products 等）支持 keyword 筛选，默认 compact=true 精简输出；需看全文时再调 get_story / get_task。
2. 多条写操作一律用批量并发工具（省 10x~30x 轮次）：
   - 批量拆任务：batch_create_tasks（默认 auto_link_stories=true 会自动补关联需求，必填 name + estimate>0 + estStarted + deadline；前端/后端子类型 subtask_type 仅 type="devel" 有效）。
   - 批量改任务/改类型：batch_update_tasks / batch_set_task_type。
   - 批量建需求并挂迭代：batch_create_stories(product, execution_id, stories)。
3. 需求编辑规则：
   - 草稿需求改内容：用 edit_draft_story（直改不升版，自动读取真实编辑页表单防并发令牌）。
   - 激活需求改内容：用 change_story（走变更升版）；仅改属性用 update_story。
4. 评审报告 SOP：
   - 先 list_reviewable_targets → 再 get_review_context 读正文 → 再 add_reviews。
   - 严禁只写“同意/通过”；简析 ≤80 字、意见 ≤120 字、总长 ≤200 字；hld/dd/tc 评分规范 95~98 分。
5. 高危保护：delete_* 已禁用；close_* 与 unlink_story_from_execution 需先不带 confirm 预演，确认后再传 confirm=true。`;
export function createMcpServer() {
    const server = new McpServer({ name: "zentao", version: "1.0.0" }, { instructions: ZENTAO_MCP_INSTRUCTIONS });
    registerTools(server);
    return server;
}
function headerString(req, name) {
    const val = req.headers[name.toLowerCase()];
    if (typeof val === "string" && val.trim())
        return val.trim();
    if (Array.isArray(val) && val[0]?.trim())
        return val[0].trim();
    return undefined;
}
/**
 * 从 HTTP 请求头或 URL 查询参数提取每个用户自己的禅道凭证。
 * 支持三种客户端传参方式：
 * 1. Header: X-Zentao-Account, X-Zentao-Password, X-Zentao-Base
 * 2. Query:  ?account=xxx&password=yyy (或 ?zentao_account=xxx&zentao_password=yyy)
 * 3. Basic Auth: Authorization: Basic base64(account:password)
 */
function extractCredentialsFromReq(req, urlObj, existing) {
    let basicAccount;
    let basicPassword;
    const authHeader = headerString(req, "authorization");
    if (authHeader && /^Basic\s+/i.test(authHeader)) {
        try {
            const decoded = Buffer.from(authHeader.replace(/^Basic\s+/i, "").trim(), "base64").toString("utf-8");
            const colonIdx = decoded.indexOf(":");
            if (colonIdx > 0) {
                basicAccount = decoded.slice(0, colonIdx).trim();
                basicPassword = decoded.slice(colonIdx + 1).trim();
            }
        }
        catch { }
    }
    const base = headerString(req, "x-zentao-base") ??
        urlObj.searchParams.get("base")?.trim() ??
        urlObj.searchParams.get("zentao_base")?.trim() ??
        existing?.base;
    const account = headerString(req, "x-zentao-account") ??
        urlObj.searchParams.get("account")?.trim() ??
        urlObj.searchParams.get("zentao_account")?.trim() ??
        basicAccount ??
        existing?.account;
    const password = headerString(req, "x-zentao-password") ??
        urlObj.searchParams.get("password")?.trim() ??
        urlObj.searchParams.get("zentao_password")?.trim() ??
        basicPassword ??
        existing?.password;
    if (existing) {
        existing.isRemote = true;
        if (base)
            existing.base = base;
        if (account)
            existing.account = account;
        if (password)
            existing.password = password;
        return existing;
    }
    return {
        isRemote: true,
        ...(base ? { base } : {}),
        ...(account ? { account } : {}),
        ...(password ? { password } : {}),
    };
}
function setCorsHeaders(res) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-MCP-Token, mcp-session-id, Last-Event-ID, X-Zentao-Base, X-Zentao-Account, X-Zentao-Password");
    res.setHeader("Access-Control-Expose-Headers", "mcp-session-id");
}
function checkAuth(req, expectedToken) {
    const token = (expectedToken ?? process.env.MCP_AUTH_TOKEN ?? "").trim();
    if (!token)
        return true;
    const authHeader = headerString(req, "authorization");
    if (authHeader) {
        const bearer = authHeader.replace(/^Bearer\s+/i, "").trim();
        if (bearer === token)
            return true;
    }
    const mcpToken = headerString(req, "x-mcp-token");
    if (mcpToken === token)
        return true;
    return false;
}
function sendJson(res, status, data) {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(data));
}
export async function startHttpServer(options = {}) {
    const port = options.port ??
        (process.env.MCP_HTTP_PORT !== undefined
            ? Number(process.env.MCP_HTTP_PORT)
            : process.env.PORT !== undefined
                ? Number(process.env.PORT)
                : 3000);
    const host = options.host ?? process.env.MCP_HTTP_HOST ?? "0.0.0.0";
    const sessionTtlMs = options.sessionTtlMs ??
        Number(process.env.MCP_SESSION_TTL_MS ?? 2 * 60 * 60 * 1000);
    const httpSessions = new Map();
    const sseSessions = new Map();
    // 定期清理长时间闲置的断开会话，防止中心服务器长期运行内存泄漏
    const cleanupTimer = setInterval(() => {
        const now = Date.now();
        for (const [sid, entry] of httpSessions.entries()) {
            if (now - entry.lastActiveAt > sessionTtlMs) {
                httpSessions.delete(sid);
                entry.transport.close().catch(() => { });
            }
        }
        for (const [sid, entry] of sseSessions.entries()) {
            if (now - entry.lastActiveAt > sessionTtlMs) {
                sseSessions.delete(sid);
                entry.transport.close().catch(() => { });
            }
        }
    }, Math.min(sessionTtlMs, 60_000));
    cleanupTimer.unref();
    const server = http.createServer(async (req, res) => {
        setCorsHeaders(res);
        if (req.method === "OPTIONS") {
            res.writeHead(204);
            res.end();
            return;
        }
        const urlObj = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
        const pathname = urlObj.pathname;
        // 1. 健康检查端点（无需鉴权，供 Docker / K8s / 负载均衡探测）
        if (req.method === "GET" && (pathname === "/health" || pathname === "/healthz")) {
            sendJson(res, 200, {
                status: "ok",
                service: "zentao-mcp",
                version: "1.0.0",
                transports: ["streamable-http", "sse"],
                endpoints: {
                    streamableHttp: "/mcp",
                    sse: "/sse",
                    messages: "/messages",
                },
                activeSessions: {
                    streamableHttp: httpSessions.size,
                    sse: sseSessions.size,
                },
            });
            return;
        }
        // 2. 鉴权校验（当配置了 MCP_AUTH_TOKEN 时强制校验）
        if (!checkAuth(req, options.authToken)) {
            sendJson(res, 401, {
                error: "Unauthorized: 缺少或无效的 MCP_AUTH_TOKEN（请通过 Authorization: Bearer <token> 或 X-MCP-Token 传入）",
            });
            return;
        }
        try {
            // 3. 标准 Streamable HTTP 端点 (/mcp)
            if (pathname === "/mcp") {
                const reqSessionId = headerString(req, "mcp-session-id");
                if (reqSessionId) {
                    const existing = httpSessions.get(reqSessionId);
                    if (!existing) {
                        sendJson(res, 404, {
                            jsonrpc: "2.0",
                            error: { code: -32001, message: `Session not found: ${reqSessionId}` },
                            id: null,
                        });
                        return;
                    }
                    existing.lastActiveAt = Date.now();
                    existing.context = extractCredentialsFromReq(req, urlObj, existing.context);
                    await runWithSessionContext(existing.context, async () => {
                        await existing.transport.handleRequest(req, res);
                    });
                    return;
                }
                // 无 mcp-session-id：创建新 Streamable HTTP 会话（通常为 initialize 请求）
                const newSessionId = randomUUID();
                const context = extractCredentialsFromReq(req, urlObj, {
                    sessionId: newSessionId,
                    isRemote: true,
                });
                const mcpServer = createMcpServer();
                const transport = new StreamableHTTPServerTransport({
                    sessionIdGenerator: () => newSessionId,
                    onsessioninitialized: (sid) => {
                        httpSessions.set(sid, {
                            server: mcpServer,
                            transport,
                            context,
                            lastActiveAt: Date.now(),
                        });
                    },
                    onsessionclosed: (sid) => {
                        httpSessions.delete(sid);
                    },
                });
                transport.onclose = () => {
                    if (transport.sessionId) {
                        httpSessions.delete(transport.sessionId);
                    }
                };
                await mcpServer.connect(transport);
                await runWithSessionContext(context, async () => {
                    await transport.handleRequest(req, res);
                });
                return;
            }
            // 4. 传统 SSE 端点：GET /sse 建立长连接
            if (req.method === "GET" && pathname === "/sse") {
                const mcpServer = createMcpServer();
                const transport = new SSEServerTransport("/messages", res);
                const sid = transport.sessionId;
                const context = extractCredentialsFromReq(req, urlObj, {
                    sessionId: sid,
                    isRemote: true,
                });
                const entry = {
                    server: mcpServer,
                    transport,
                    context,
                    lastActiveAt: Date.now(),
                };
                sseSessions.set(sid, entry);
                transport.onclose = () => {
                    sseSessions.delete(sid);
                };
                await runWithSessionContext(context, async () => {
                    await mcpServer.connect(transport);
                });
                return;
            }
            // 5. 传统 SSE 消息投递端点：POST /messages?sessionId=xxx
            if (req.method === "POST" && pathname === "/messages") {
                const sid = urlObj.searchParams.get("sessionId") ?? headerString(req, "mcp-session-id") ?? "";
                const entry = sseSessions.get(sid);
                if (!entry) {
                    sendJson(res, 404, {
                        error: `未找到对应的 SSE 会话 (sessionId=${sid})，请先连接 GET /sse`,
                    });
                    return;
                }
                entry.lastActiveAt = Date.now();
                entry.context = extractCredentialsFromReq(req, urlObj, entry.context);
                await runWithSessionContext(entry.context, async () => {
                    await entry.transport.handlePostMessage(req, res);
                });
                return;
            }
            sendJson(res, 404, {
                error: "Not Found",
                endpoints: ["/mcp", "/sse", "/messages", "/health"],
            });
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (!res.headersSent) {
                sendJson(res, 500, { error: `Internal Server Error: ${msg}` });
            }
        }
    });
    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
            server.removeListener("error", reject);
            resolve();
        });
    });
    const addr = server.address();
    const actualPort = typeof addr === "object" && addr ? addr.port : port;
    return {
        server,
        host,
        port: actualPort,
        close: async () => {
            clearInterval(cleanupTimer);
            for (const entry of httpSessions.values()) {
                await entry.transport.close().catch(() => { });
            }
            for (const entry of sseSessions.values()) {
                await entry.transport.close().catch(() => { });
            }
            httpSessions.clear();
            sseSessions.clear();
            await new Promise((resolve) => server.close(() => resolve()));
        },
    };
}
