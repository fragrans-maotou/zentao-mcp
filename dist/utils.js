import { getBaseUrl, getEnvCredentials } from "./client.js";
/**
 * 受控并发执行器：保持返回结果与输入数组严格同序，同时避免压垮禅道 PHP-FPM。
 */
export async function mapWithConcurrency(items, concurrency, worker) {
    if (items.length === 0)
        return [];
    const limit = Math.max(1, Math.min(concurrency, items.length));
    const results = new Array(items.length);
    let nextIndex = 0;
    async function runWorker() {
        while (true) {
            const idx = nextIndex++;
            if (idx >= items.length)
                break;
            results[idx] = await worker(items[idx], idx);
        }
    }
    await Promise.all(Array.from({ length: limit }, () => runWorker()));
    return results;
}
/**
 * 按禅道地址 + 当前账号隔离的内存 TTL 缓存（默认 5 分钟），用于用户字典、模块树等低频变化元数据。
 */
export class TenantTtlCache {
    defaultTtlMs;
    store = new Map();
    constructor(defaultTtlMs = 5 * 60 * 1000) {
        this.defaultTtlMs = defaultTtlMs;
    }
    scopeKey(subKey) {
        let base = "default";
        try {
            base = getBaseUrl();
        }
        catch { }
        const account = getEnvCredentials().account || "anon";
        return `${base}::${account}::${subKey}`;
    }
    get(subKey) {
        const key = this.scopeKey(subKey);
        const entry = this.store.get(key);
        if (!entry)
            return undefined;
        if (Date.now() > entry.expiresAt) {
            this.store.delete(key);
            return undefined;
        }
        return entry.value;
    }
    set(subKey, value, ttlMs = this.defaultTtlMs) {
        const key = this.scopeKey(subKey);
        this.store.set(key, { value, expiresAt: Date.now() + ttlMs });
    }
    clear() {
        this.store.clear();
    }
}
export function extractAccount(value) {
    if (value === undefined || value === null)
        return "";
    if (typeof value === "string")
        return value.trim();
    if (typeof value === "object") {
        const obj = value;
        if (typeof obj.account === "string" && obj.account.trim())
            return obj.account.trim();
        if (typeof obj.realname === "string" && obj.realname.trim())
            return obj.realname.trim();
    }
    return "";
}
export function matchesKeyword(item, fields, keyword) {
    const rec = item;
    const kw = (keyword ?? "").trim().toLowerCase();
    if (!kw)
        return true;
    if (rec.id !== undefined && String(rec.id) === kw)
        return true;
    for (const field of fields) {
        const val = rec[field];
        if (val === undefined || val === null)
            continue;
        if (typeof val === "object") {
            const obj = val;
            const combined = `${obj.account ?? ""} ${obj.realname ?? ""} ${obj.name ?? ""}`.toLowerCase();
            if (combined.includes(kw))
                return true;
        }
        else if (String(val).toLowerCase().includes(kw)) {
            return true;
        }
    }
    return false;
}
function omitEmpty(obj) {
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
        if (v !== undefined && v !== null && v !== "") {
            out[k] = v;
        }
    }
    return out;
}
export function compactStory(story) {
    return omitEmpty({
        id: story.id,
        title: story.title,
        status: story.status,
        stage: story.stage,
        pri: story.pri,
        category: story.category,
        product: story.product,
        module: story.module,
        plan: story.plan,
        assignedTo: extractAccount(story.assignedTo),
        estimate: story.estimate,
        version: story.version,
    });
}
export function compactTask(task, typeLabels, subtaskLabels) {
    const sub = task.ttsubtasktype ? String(task.ttsubtasktype) : undefined;
    return omitEmpty({
        id: task.id,
        name: task.name,
        type: task.type,
        type_label: typeLabels?.[task.type] ?? undefined,
        ttsubtasktype: sub,
        subtask_type_label: sub && subtaskLabels ? (subtaskLabels[sub] ?? sub) : undefined,
        status: task.status,
        pri: task.pri,
        execution: task.execution ?? task.executionID,
        story: task.story,
        module: task.module,
        assignedTo: extractAccount(task.assignedTo),
        estimate: task.estimate,
        consumed: task.consumed,
        left: task.left,
        estStarted: task.estStarted,
        deadline: task.deadline,
    });
}
export function compactProduct(product) {
    return omitEmpty({
        id: product.id,
        name: product.name,
        code: product.code,
        status: product.status,
        PO: extractAccount(product.PO),
        QD: extractAccount(product.QD),
        RD: extractAccount(product.RD),
    });
}
export function compactProject(project) {
    return omitEmpty({
        id: project.id,
        name: project.name,
        code: project.code,
        status: project.status,
        begin: project.begin,
        end: project.end,
        PM: extractAccount(project.PM),
    });
}
export function compactExecution(exec) {
    return omitEmpty({
        id: exec.id,
        name: exec.name,
        code: exec.code,
        project: exec.project,
        status: exec.status,
        begin: exec.begin,
        end: exec.end,
        PM: extractAccount(exec.PM),
    });
}
export function compactPlan(plan) {
    return omitEmpty({
        id: plan.id,
        product: plan.product,
        title: plan.title,
        status: plan.status,
        begin: plan.begin,
        end: plan.end,
    });
}
