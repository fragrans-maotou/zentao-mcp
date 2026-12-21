import { z } from "zod";
import { asError, webGetHtml, zentaoApi, zentaoOk } from "../client.js";
import { compactExecution, compactStory, compactTask, TenantTtlCache } from "../utils.js";
import { decodeHtmlEntities, extractHtmlAttr } from "../webForm.js";
import { fetchReviewList, REVIEW_CONFIG } from "./reviewreport.js";
import { SUBTASK_TYPES, TASK_TYPES } from "./task.js";
const userCache = new TenantTtlCache();
const moduleCache = new TenantTtlCache();
function normalizeUsersPayload(raw) {
    const list = Array.isArray(raw)
        ? raw
        : raw && typeof raw === "object" && Array.isArray(raw.users)
            ? raw.users
            : [];
    const users = [];
    for (const item of list) {
        if (!item || typeof item !== "object")
            continue;
        const u = item;
        const account = String(u.account ?? "").trim();
        if (!account || account === "closed")
            continue;
        const deleted = u.deleted === true || u.deleted === "1" || u.deleted === 1;
        if (deleted)
            continue;
        users.push({
            ...(u.id !== undefined ? { id: Number(u.id) } : {}),
            account,
            realname: String(u.realname ?? account).trim(),
            ...(u.dept !== undefined && u.dept !== null && u.dept !== "" ? { dept: u.dept } : {}),
            ...(u.role ? { role: String(u.role) } : {}),
            ...(u.pinyin ? { pinyin: String(u.pinyin) } : {}),
        });
    }
    return users;
}
function parseUsersFromOptionsHtml(html) {
    const users = [];
    const seen = new Set();
    for (const m of html.matchAll(/<option\b([^>]*)>([\s\S]*?)<\/option>/gi)) {
        const attrs = m[1] ?? "";
        const account = (extractHtmlAttr(attrs, "value") ?? "").trim();
        if (!account || account === "closed" || seen.has(account))
            continue;
        seen.add(account);
        const label = decodeHtmlEntities(m[2] ?? "").replace(/<[^>]+>/g, "").trim();
        // 禅道下拉项通常为 "L:李华" 或 "李华"
        const realname = label.replace(/^[A-Za-z]:\s*/, "").trim() || account;
        const keys = extractHtmlAttr(attrs, "data-keys") ?? "";
        users.push({
            account,
            realname,
            ...(keys ? { pinyin: keys } : {}),
        });
    }
    return users;
}
async function fetchAllUsers(refresh = false) {
    if (!refresh) {
        const cached = userCache.get("all");
        if (cached)
            return cached;
    }
    // 1. 优先走 REST /api.php/v1/users
    try {
        const res = await zentaoApi("/users", { query: { page: 1, limit: 500 } });
        const users = normalizeUsersPayload(res);
        if (users.length > 0) {
            userCache.set("all", users);
            return users;
        }
    }
    catch {
        /* 部分禅道版本对非管理员限制 /users，退回 Web 接口 */
    }
    // 2. 退回 Web 接口拉取用户下拉字典
    const fallbackPaths = [
        "/user-ajaxGetContactUsers.html",
        "/index.php?m=user&f=ajaxGetContactUsers",
    ];
    for (const p of fallbackPaths) {
        try {
            const html = await webGetHtml(p);
            const users = parseUsersFromOptionsHtml(html);
            if (users.length > 0) {
                userCache.set("all", users);
                return users;
            }
        }
        catch { }
    }
    throw new Error("无法获取禅道用户列表（REST /users 与 Web 用户字典接口均不可用）");
}
function normalizeModulesFromRest(raw) {
    const out = [];
    const list = Array.isArray(raw)
        ? raw
        : raw && typeof raw === "object"
            ? (raw.modules ??
                raw.data ??
                [])
            : [];
    if (Array.isArray(list) && list.length > 0) {
        for (const item of list) {
            if (!item || typeof item !== "object")
                continue;
            const m = item;
            const id = Number(m.id ?? 0);
            if (!id)
                continue;
            const name = String(m.name ?? m.title ?? "").trim();
            const fullPath = String(m.pathName ?? m.fullName ?? name).trim();
            out.push({ id, name: name || fullPath, path: fullPath || name });
        }
        return out;
    }
    // 兼容 { "3046": "/教学管理中心/教学资源管理" } 键值字典返回
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        for (const [k, v] of Object.entries(raw)) {
            const id = Number(k);
            if (!Number.isInteger(id) || id <= 0)
                continue;
            const fullPath = String(v ?? "").trim();
            if (!fullPath)
                continue;
            const segs = fullPath.split("/").filter(Boolean);
            out.push({
                id,
                name: segs[segs.length - 1] ?? fullPath,
                path: fullPath,
            });
        }
    }
    return out;
}
function parseModulesFromHtml(html) {
    const trimmed = html.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
        try {
            const parsed = JSON.parse(trimmed);
            return normalizeModulesFromRest(parsed);
        }
        catch { }
    }
    const out = [];
    for (const m of html.matchAll(/<option\b([^>]*)>([\s\S]*?)<\/option>/gi)) {
        const id = Number((extractHtmlAttr(m[1] ?? "", "value") ?? "").trim());
        if (!Number.isInteger(id) || id <= 0)
            continue;
        const fullPath = decodeHtmlEntities(m[2] ?? "").replace(/<[^>]+>/g, "").trim();
        if (!fullPath || fullPath === "/")
            continue;
        const segs = fullPath.split("/").filter(Boolean);
        out.push({
            id,
            name: segs[segs.length - 1] ?? fullPath,
            path: fullPath,
        });
    }
    return out;
}
async function fetchProductModules(productId, type, refresh = false) {
    const cacheKey = `${productId}:${type}`;
    if (!refresh) {
        const cached = moduleCache.get(cacheKey);
        if (cached)
            return cached;
    }
    // 1. 优先尝试 REST 模块接口
    try {
        const res = await zentaoApi(`/products/${productId}/modules`, {
            query: { type },
        });
        const modules = normalizeModulesFromRest(res);
        if (modules.length > 0) {
            moduleCache.set(cacheKey, modules);
            return modules;
        }
    }
    catch {
        /* 禅道 v1 常见无此 REST 路由，直接走 Web tree 接口 */
    }
    // 2. 走禅道标准 Web 模块树菜单接口
    const webPaths = [
        `/tree-ajaxGetOptionMenu-${productId}-${type}-0-json.json`,
        `/tree-ajaxGetOptionMenu-${productId}-${type}-0-html.html`,
        `/tree-ajaxGetOptionMenu-${productId}-${type}.html`,
    ];
    for (const p of webPaths) {
        try {
            const text = await webGetHtml(p);
            const modules = parseModulesFromHtml(text);
            if (modules.length > 0) {
                moduleCache.set(cacheKey, modules);
                return modules;
            }
        }
        catch { }
    }
    return [];
}
export function registerMetaTools(server) {
    // 1. 用户字典查询（姓名 <-> 账号映射，5 分钟内存缓存）
    server.tool("list_users", "查询禅道用户列表并支持按姓名/账号/拼音模糊检索（内置 5 分钟内存缓存）。用于快速把中文姓名（如「李华」）解析成指派/评审账号（如 lihua），无需向用户反问账号。", {
        keyword: z.string().optional().describe("按姓名、账号或拼音关键词模糊筛选（如「李华」或「lihua」）"),
        limit: z.number().int().min(1).max(200).optional().default(50).describe("最多返回条数，默认 50"),
        refresh: z.boolean().optional().default(false).describe("设为 true 强制跳过缓存重新拉取"),
    }, async ({ keyword, limit = 50, refresh = false }) => {
        try {
            const all = await fetchAllUsers(refresh);
            const kw = (keyword ?? "").trim().toLowerCase();
            const filtered = kw
                ? all.filter((u) => u.account.toLowerCase().includes(kw) ||
                    u.realname.toLowerCase().includes(kw) ||
                    (u.pinyin ?? "").toLowerCase().includes(kw))
                : all;
            return zentaoOk({
                total: all.length,
                matched: filtered.length,
                users: filtered.slice(0, limit),
            });
        }
        catch (err) {
            return asError(err);
        }
    });
    // 2. 产品模块树查询（模块名 -> module_id，5 分钟内存缓存）
    server.tool("list_modules", "查询指定产品下的模块列表（内置 5 分钟内存缓存），支持按模块名/路径关键词筛选。创建或更新需求/任务时用本工具直接定位 module ID，无需盲猜。", {
        product_id: z.number().int().describe("所属产品 ID"),
        type: z
            .enum(["story", "task", "bug"])
            .optional()
            .default("story")
            .describe("模块视图类型：story（需求，默认）、task（任务）、bug（缺陷）"),
        keyword: z.string().optional().describe("按模块名称或路径模糊筛选（如「教学资源管理」）"),
        refresh: z.boolean().optional().default(false).describe("设为 true 强制跳过缓存重新拉取"),
    }, async ({ product_id, type = "story", keyword, refresh = false }) => {
        try {
            const all = await fetchProductModules(product_id, type, refresh);
            const kw = (keyword ?? "").trim().toLowerCase();
            const filtered = kw
                ? all.filter((m) => String(m.id) === kw ||
                    m.name.toLowerCase().includes(kw) ||
                    m.path.toLowerCase().includes(kw))
                : all;
            return zentaoOk({
                product_id,
                type,
                total: all.length,
                matched: filtered.length,
                modules: filtered,
            });
        }
        catch (err) {
            return asError(err);
        }
    });
    // 3. 一键迭代全景（并发聚合执行详情 + 需求精简表 + 任务统计与列表 + 5 类评审进度）
    server.tool("get_sprint_overview", "【提速神器】一次并发拉取某个执行/迭代的完整全景：执行详情 + 已关联需求精简列表 + 任务列表与状态/需求分组统计 + 5 类评审报告进度概览。用 1 次调用替代 6~10 轮零散查询。", {
        execution_id: z.number().int().describe("执行/迭代 ID（例如 1507）"),
        include_tasks: z.boolean().optional().default(true).describe("是否包含任务列表与统计，默认 true"),
        include_reviews: z.boolean().optional().default(true).describe("是否包含 5 类评审进度摘要，默认 true"),
    }, async ({ execution_id, include_tasks = true, include_reviews = true }) => {
        try {
            const reviewTypes = Object.keys(REVIEW_CONFIG);
            const [execRes, storiesRes, tasksRes, reviewsRes] = await Promise.all([
                zentaoApi(`/executions/${execution_id}`).catch((err) => ({
                    error: err instanceof Error ? err.message : String(err),
                })),
                zentaoApi(`/executions/${execution_id}/stories`, { query: { page: 1, limit: 200 } }).catch(() => null),
                include_tasks
                    ? zentaoApi(`/executions/${execution_id}/tasks`, { query: { page: 1, limit: 500 } }).catch(() => null)
                    : Promise.resolve(null),
                include_reviews
                    ? Promise.all(reviewTypes.map(async (t) => {
                        try {
                            const r = await fetchReviewList(execution_id, t);
                            return {
                                type: t,
                                type_name: r.type_name,
                                reviewed_total: r.reviewed_total,
                                final_score: r.final_score,
                                summary: r.summary,
                            };
                        }
                        catch (err) {
                            return {
                                type: t,
                                type_name: REVIEW_CONFIG[t].label,
                                error: err instanceof Error ? err.message : String(err),
                            };
                        }
                    }))
                    : Promise.resolve(null),
            ]);
            const rawStories = Array.isArray(storiesRes)
                ? storiesRes
                : (storiesRes?.stories ?? []);
            const stories = rawStories.map(compactStory);
            let taskSection;
            if (include_tasks) {
                const rawTasks = Array.isArray(tasksRes)
                    ? tasksRes
                    : (tasksRes?.tasks ?? []);
                const statusCounts = {};
                const taskCountByStory = {};
                let totalEstimate = 0;
                let totalConsumed = 0;
                let totalLeft = 0;
                for (const t of rawTasks) {
                    const st = String(t.status ?? "unknown");
                    statusCounts[st] = (statusCounts[st] ?? 0) + 1;
                    const sid = String(t.story ?? 0);
                    taskCountByStory[sid] = (taskCountByStory[sid] ?? 0) + 1;
                    if (typeof t.estimate === "number")
                        totalEstimate += t.estimate;
                    if (typeof t.consumed === "number")
                        totalConsumed += t.consumed;
                    if (typeof t.left === "number")
                        totalLeft += t.left;
                }
                taskSection = {
                    total: rawTasks.length,
                    by_status: statusCounts,
                    by_story_count: taskCountByStory,
                    hours: {
                        estimate: Number(totalEstimate.toFixed(1)),
                        consumed: Number(totalConsumed.toFixed(1)),
                        left: Number(totalLeft.toFixed(1)),
                    },
                    tasks: rawTasks.map((t) => compactTask(t, TASK_TYPES, SUBTASK_TYPES)),
                };
            }
            return zentaoOk({
                execution_id,
                execution: execRes && !("error" in execRes)
                    ? compactExecution(execRes)
                    : execRes,
                stories_total: stories.length,
                stories,
                ...(taskSection ? { tasks_summary: taskSection } : {}),
                ...(reviewsRes ? { reviews_summary: reviewsRes } : {}),
            });
        }
        catch (err) {
            return asError(err);
        }
    });
}
