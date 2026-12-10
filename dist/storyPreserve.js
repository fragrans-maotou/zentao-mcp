import { mergeFormPairs } from "./webForm.js";
/** REST PUT 时只回填这些易被禅道清空的属性，不带回 title/spec/product 等。 */
export const PRESERVE_KEYS = [
    "plan",
    "module",
    "pri",
    "assignedTo",
    "category",
    "estimate",
];
export const CUSTOM_FIELD_KEYS = [
    "tthldesign",
    "ttdevtest",
    "bz",
    "ttmedicalrisk",
    "ttisdatasafe",
    "ttnetsafe",
    "ttplan",
    "ttisperformance",
    "ttisdesigncheck",
    "ttcustomerid",
    "ttcustomername",
    "ttengineerprojectid",
    "ttengineerproject",
    "ttishighlightstory",
];
const FORM_CONTENT_KEYS = ["title", "spec", "verify"];
export function isNotFoundError(err) {
    const msg = err instanceof Error ? err.message : String(err);
    return /\b404\b/.test(msg);
}
export function normalizeAssignedTo(value) {
    if (value === undefined || value === null || value === "")
        return undefined;
    if (typeof value === "string")
        return value;
    if (typeof value === "object" && "account" in value) {
        const account = value.account;
        if (typeof account === "string" && account)
            return account;
    }
    return undefined;
}
export function normalizePlan(value) {
    if (value === undefined || value === null || value === "")
        return undefined;
    if (typeof value === "number" && Number.isFinite(value))
        return value;
    if (typeof value === "string")
        return value;
    if (Array.isArray(value)) {
        const joined = value.map(String).filter((item) => item && item !== "0").join(",");
        return joined || undefined;
    }
    return undefined;
}
function copyIfPresent(target, key, value) {
    if (value !== undefined && value !== null) {
        target[key] = value;
    }
}
export function preservedAttributes(story) {
    const out = {};
    copyIfPresent(out, "plan", normalizePlan(story.plan));
    copyIfPresent(out, "module", story.module);
    copyIfPresent(out, "pri", story.pri);
    copyIfPresent(out, "assignedTo", normalizeAssignedTo(story.assignedTo));
    copyIfPresent(out, "category", story.category);
    copyIfPresent(out, "estimate", story.estimate);
    return out;
}
export function customFieldsFromStory(story) {
    const out = {};
    for (const key of CUSTOM_FIELD_KEYS) {
        copyIfPresent(out, key, story[key]);
    }
    return out;
}
export function formContentFromStory(story) {
    const out = {};
    for (const key of FORM_CONTENT_KEYS) {
        copyIfPresent(out, key, story[key]);
    }
    return out;
}
export function isCustomFieldKey(key) {
    return CUSTOM_FIELD_KEYS.includes(key);
}
export function formatToZentaoDate(dateStr) {
    if (!dateStr)
        return "";
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(dateStr)) {
        return dateStr;
    }
    // 禅道从未编辑过的需求库里原始值为 0001-01-01 00:00:00 或 0000-00-00 00:00:00，
    // REST API 会序列化成 0001-01-01T00:00:00Z。绝不能做时区换算（否则公元1年按上海 LMT 会偏移成 +08:05:43），
    // 必须还原成字面零值以匹配防并发校验。
    const zeroMatch = dateStr.trim().match(/^(000[01]-0[01]-0[01])[T ]00:00:00/);
    if (zeroMatch) {
        return `${zeroMatch[1]} 00:00:00`;
    }
    const d = new Date(dateStr);
    if (isNaN(d.getTime()))
        return dateStr;
    const timeZone = (process.env.ZENTAO_TIMEZONE ?? "").trim() || "Asia/Shanghai";
    try {
        const formatter = new Intl.DateTimeFormat("en-CA", {
            timeZone,
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
            hour12: false,
        });
        const parts = formatter.formatToParts(d);
        const get = (type) => parts.find((p) => p.type === type)?.value ?? "00";
        const hour = get("hour") === "24" ? "00" : get("hour");
        return `${get("year")}-${get("month")}-${get("day")} ${hour}:${get("minute")}:${get("second")}`;
    }
    catch {
        const pad = (n) => String(n).padStart(2, "0");
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    }
}
/**
 * 基于真实 story-edit 页面解析出来的原始表单字段叠加修改项。
 *
 * 关键保障：
 * 1. `lastEditedDate`、`uid`、`stages[0]` 等防并发/隐藏字段 100% 保留页面字面原值（如 `0001-01-01 00:00:00`），
 *    彻底杜绝 REST ISO 格式或时区换算导致的并发令牌拒绝；
 * 2. 只覆盖用户显式传入的字段，未传入的原字段（包括 `plan[]` 和自定义字段）原封不动；
 * 3. 仅当企业定制必填项（医疗风险、计划性质、提测演示等）在原表单为空时补上安全默认值。
 */
export function applyStoryUpdatesToFormFields(baseFields, updates, formHtml) {
    const hasKey = (key) => baseFields.some(([k]) => k === key);
    const hasFieldInForm = (key) => hasKey(key) ||
        Boolean(formHtml &&
            new RegExp(`name\\s*=\\s*['"]${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}['"]`, "i").test(formHtml));
    const firstVal = (key) => baseFields.find(([k]) => k === key)?.[1] ?? "";
    const overrides = [];
    const overriddenSet = new Set();
    const setOverride = (key, value) => {
        overrides.push([key, value]);
        overriddenSet.add(key);
    };
    for (const [key, raw] of Object.entries(updates)) {
        if (raw === undefined || raw === null)
            continue;
        // 防并发令牌和隐藏 uid 永远以编辑页原值为准
        if (key === "lastEditedDate" || key === "uid")
            continue;
        if (key === "plan") {
            const planKey = hasKey("plan") && !hasKey("plan[]") ? "plan" : "plan[]";
            if (Array.isArray(raw)) {
                for (const p of raw)
                    setOverride(planKey, String(p));
            }
            else {
                setOverride(planKey, String(raw));
            }
            continue;
        }
        if (key === "reviewer") {
            const revKey = hasKey("reviewer") && !hasKey("reviewer[]") ? "reviewer" : "reviewer[]";
            const revs = (Array.isArray(raw) ? raw : [raw]).map(String).filter((s) => s.trim() !== "");
            for (const r of revs)
                setOverride(revKey, r);
            if (revs.length > 0) {
                setOverride("needNotReview", "0");
            }
            continue;
        }
        if (key === "assignedTo") {
            setOverride("assignedTo", normalizeAssignedTo(raw) ?? "");
            continue;
        }
        if (key === "ttisperformance") {
            const s = String(raw).trim();
            setOverride("ttisperformance", s === "2" || s === "是" || s.toLowerCase() === "yes" ? "2" : "1");
            continue;
        }
        if (key === "ttplan") {
            const s = String(raw).trim();
            setOverride("ttplan", s === "outplan" || s === "计划外" ? "outplan" : "inplan");
            continue;
        }
        if (key === "ttmedicalrisk" || key === "ttnetsafe") {
            const val = String(raw);
            setOverride("ttnetsafe", val);
            if (hasKey("ttmedicalrisk"))
                setOverride("ttmedicalrisk", val);
            continue;
        }
        setOverride(key, String(raw));
    }
    // 补齐企业定制必填项默认值（仅当原表单存在该字段、当前值为空且用户未显式传入时，兼容未勾选的 radio/select）
    if (!overriddenSet.has("ttnetsafe") && hasFieldInForm("ttnetsafe") && !firstVal("ttnetsafe").trim()) {
        setOverride("ttnetsafe", "无");
    }
    if (!overriddenSet.has("ttmedicalrisk") && hasFieldInForm("ttmedicalrisk") && !firstVal("ttmedicalrisk").trim()) {
        setOverride("ttmedicalrisk", "无");
    }
    if (!overriddenSet.has("ttplan") && hasFieldInForm("ttplan") && !firstVal("ttplan").trim()) {
        setOverride("ttplan", "inplan");
    }
    if (!overriddenSet.has("ttisperformance") && hasFieldInForm("ttisperformance") && !firstVal("ttisperformance").trim()) {
        setOverride("ttisperformance", "1");
    }
    if (!overriddenSet.has("ttisdatasafe") && hasFieldInForm("ttisdatasafe") && !firstVal("ttisdatasafe").trim()) {
        setOverride("ttisdatasafe", "1");
    }
    if (!overriddenSet.has("ttisdesigncheck") && hasFieldInForm("ttisdesigncheck") && !firstVal("ttisdesigncheck").trim()) {
        setOverride("ttisdesigncheck", "1");
    }
    // 若用户未指定评审人，且表单本身未勾选任何评审人，则补上 needNotReview=1 防止被拦截
    if (!overriddenSet.has("needNotReview") && updates.reviewer === undefined) {
        const hasReviewerSelected = baseFields.some(([k, v]) => (k === "reviewer" || k === "reviewer[]") && v.trim() !== "");
        if (!hasReviewerSelected && firstVal("needNotReview") !== "1") {
            setOverride("needNotReview", "1");
        }
    }
    return mergeFormPairs(baseFields, overrides);
}
export function buildStoryEditForm(currentStory, updates) {
    const storyObj = currentStory;
    const currentPlan = normalizePlan(currentStory.plan);
    const targetPlan = updates.plan !== undefined ? normalizePlan(updates.plan) : currentPlan;
    // 1. 医疗风险和数据安全：在禅道 Web 表单中字段为 ttnetsafe（兼容 ttmedicalrisk），有就不动，没有默认填 "无"
    const rawMedicalRisk = updates.ttnetsafe ??
        updates.ttmedicalrisk ??
        storyObj.ttnetsafe ??
        storyObj.ttmedicalrisk;
    const medicalRisk = rawMedicalRisk !== undefined && rawMedicalRisk !== null && String(rawMedicalRisk).trim() !== ""
        ? String(rawMedicalRisk)
        : "无";
    // 2. 需提测演示：禅道中选项为 '1' (否) 和 '2' (是)，有就不动，没有默认填 否 ("1")
    const rawPerf = updates.ttisperformance ?? storyObj.ttisperformance;
    let isPerformance = "1"; // 默认：否
    if (rawPerf !== undefined && rawPerf !== null && String(rawPerf).trim() !== "") {
        const perfStr = String(rawPerf).trim();
        if (perfStr === "2" || perfStr === "是" || perfStr.toLowerCase() === "yes") {
            isPerformance = "2";
        }
        else {
            isPerformance = "1";
        }
    }
    // 3. 计划性质：禅道中选项为 'inplan' (计划内) 和 'outplan' (计划外)，有就不动，没有默认填 计划内 ("inplan")
    const rawPlanType = updates.ttplan ?? storyObj.ttplan;
    let planType = "inplan"; // 默认：计划内
    if (rawPlanType !== undefined && rawPlanType !== null && String(rawPlanType).trim() !== "") {
        const planStr = String(rawPlanType).trim();
        if (planStr === "outplan" || planStr === "计划外") {
            planType = "outplan";
        }
        else {
            planType = "inplan";
        }
    }
    // 4. 数据安全与架构设计评审 (默认 1)
    const isDataSafe = updates.ttisdatasafe !== undefined && updates.ttisdatasafe !== null && String(updates.ttisdatasafe).trim() !== ""
        ? String(updates.ttisdatasafe)
        : (currentStory.ttisdatasafe && String(currentStory.ttisdatasafe).trim() !== "")
            ? String(currentStory.ttisdatasafe)
            : "1";
    const isDesignCheck = updates.ttisdesigncheck !== undefined && updates.ttisdesigncheck !== null && String(updates.ttisdesigncheck).trim() !== ""
        ? String(updates.ttisdesigncheck)
        : (storyObj.ttisdesigncheck && String(storyObj.ttisdesigncheck).trim() !== "")
            ? String(storyObj.ttisdesigncheck)
            : "1";
    const form = {
        color: updates.color ?? storyObj.color ?? "",
        title: updates.title !== undefined ? String(updates.title) : (currentStory.title ?? ""),
        needNotReview: 1,
        spec: updates.spec !== undefined ? String(updates.spec) : (currentStory.spec ?? ""),
        verify: updates.verify !== undefined ? String(updates.verify) : (currentStory.verify ?? ""),
        ttnetsafe: medicalRisk,
        ttisdatasafe: isDataSafe,
        tthldesign: updates.tthldesign ?? currentStory.tthldesign ?? "",
        ttdevtest: updates.ttdevtest ?? currentStory.ttdevtest ?? "",
        comment: updates.comment ?? "",
        lastEditedDate: formatToZentaoDate(currentStory.lastEditedDate),
        product: currentStory.product,
        branch: currentStory.branch ?? 0,
        module: updates.module !== undefined ? updates.module : (currentStory.module ?? 0),
        parent: updates.parent !== undefined ? updates.parent : (currentStory.parent ?? 0),
        plan: targetPlan !== undefined ? [targetPlan] : (currentPlan !== undefined ? [currentPlan] : [0]),
        source: updates.source !== undefined ? updates.source : (currentStory.source ?? ""),
        sourceNote: currentStory.sourceNote ?? "",
        status: updates.status || currentStory.status || "draft",
        category: updates.category !== undefined ? updates.category : (currentStory.category ?? "feature"),
        pri: updates.pri !== undefined ? updates.pri : (currentStory.pri ?? 3),
        estimate: updates.estimate !== undefined ? updates.estimate : (currentStory.estimate ?? 0),
        ttcustomerid: updates.ttcustomerid ?? storyObj.ttcustomerid ?? "",
        ttcustomername: updates.ttcustomername ?? storyObj.ttcustomername ?? "",
        ttengineerprojectid: updates.ttengineerprojectid ?? storyObj.ttengineerprojectid ?? "",
        ttengineerproject: updates.ttengineerproject ?? storyObj.ttengineerproject ?? "",
        ttplan: planType,
        ttisdesigncheck: isDesignCheck,
        ttisperformance: isPerformance,
        ttmedicalrisk: medicalRisk,
        ttishighlightstory: updates.ttishighlightstory ?? storyObj.ttishighlightstory ?? "",
        feedbackBy: updates.feedbackBy ?? storyObj.feedbackBy ?? "",
        notifyEmail: updates.notifyEmail ?? storyObj.notifyEmail ?? "",
        keywords: updates.keywords ?? currentStory.keywords ?? "",
        assignedTo: updates.assignedTo !== undefined
            ? normalizeAssignedTo(updates.assignedTo) ?? ""
            : normalizeAssignedTo(currentStory.assignedTo) ?? "",
        reviewer: [],
        uid: "",
    };
    const currentStage = currentStory.stage || "projected";
    form["stages[0]"] = currentStage;
    form.stage = currentStage;
    // 显式指定评审人时才关闭 needNotReview
    if (updates.reviewer !== undefined) {
        const revs = Array.isArray(updates.reviewer)
            ? updates.reviewer.map(String)
            : [String(updates.reviewer)];
        form.reviewer = revs;
        if (revs.length > 0) {
            form.needNotReview = 0;
        }
    }
    // 补上现有的自定义扩展字段
    const custom = customFieldsFromStory(currentStory);
    for (const [k, v] of Object.entries(custom)) {
        if (v !== undefined && v !== null && form[k] === undefined) {
            form[k] = v;
        }
    }
    // 用用户传入的更新字段覆盖
    for (const [k, v] of Object.entries(updates)) {
        if (v !== undefined && v !== null) {
            if (isCustomFieldKey(k)) {
                form[k] = v;
            }
        }
    }
    return form;
}
export function shouldSubmitStoryEditForm(currentStory, updates) {
    // 1. 如果传了 spec 或 verify，由于 REST API PUT 会静默忽略富文本，必须通过 Web 表单提交
    if (updates.spec !== undefined || updates.verify !== undefined)
        return true;
    // 2. 如果包含自定义扩展字段（概要设计、自测说明、医疗风险等），必须通过 Web 表单提交
    if (Object.keys(updates).some(isCustomFieldKey))
        return true;
    // 3. 如果当前需求是草稿状态（draft），统一走 Web 编辑表单直改，避免 REST PUT 的副作用与字段丢失
    if (currentStory.status === "draft")
        return true;
    return false;
}
export const STANDARD_UPDATE_KEYS = [
    "title",
    "spec",
    "verify",
    "pri",
    "module",
    "plan",
    "assignedTo",
    "category",
    "source",
    "estimate",
];
