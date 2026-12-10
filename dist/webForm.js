/**
 * 禅道 Web 编辑页表单解析与合并工具（供 task / story / reviewreport 复用）
 */
export function decodeHtmlEntities(s) {
    return s
        .replace(/&nbsp;/g, " ")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&#0?39;/g, "'")
        .replace(/&amp;/g, "&");
}
export function extractHtmlAttr(tag, key) {
    const m = tag.match(new RegExp(`\\b${key}\\s*=\\s*(['"])([\\s\\S]*?)\\1`, "i"));
    return m ? decodeHtmlEntities(m[2]) : undefined;
}
/**
 * 只解析真正提交的那张表单。
 * 编辑页的页头、页脚和 `<script>` 模板里会再出现同名 input，
 * PHP 保留最后一个值，会把不该动的字段改掉。
 */
export function formScope(page) {
    const stripped = page
        .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
        .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "");
    const dataform = stripped.match(/<form\b[^>]*\bid\s*=\s*(['"])dataform\1[^>]*>[\s\S]*?<\/form>/i);
    if (dataform)
        return dataform[0];
    const post = stripped.match(/<form\b[^>]*\bmethod\s*=\s*(['"])post\1[^>]*>[\s\S]*?<\/form>/i);
    return post ? post[0] : stripped;
}
/**
 * 解析禅道编辑页表单，拍平成 `[name, value]` 列表。
 *
 * 为什么要拍平而不是塞进 Record：表单里有 `team[]`、`plan[]`、`stages[0]`、`reviewer[]` 这类
 * 名字本身带方括号的字段，按数组展开会变成 `plan[][]`，字段直接丢掉。
 * 另外 `lastEditedDate` 与 `uid` 是必须原样回传的隐藏字段，绝不能做格式/时区转换。
 */
export function parseFormFields(page) {
    const scope = formScope(page);
    const fields = [];
    const skipped = new Set(["submit", "button", "reset", "file", "image"]);
    for (const m of scope.matchAll(/<input\b[^>]*>/gi)) {
        const tag = m[0];
        const name = extractHtmlAttr(tag, "name");
        if (!name)
            continue;
        const type = (extractHtmlAttr(tag, "type") ?? "text").toLowerCase();
        if (skipped.has(type))
            continue;
        if (/\bdisabled\b/i.test(tag))
            continue;
        const value = extractHtmlAttr(tag, "value") ?? "";
        if (type === "checkbox" || type === "radio") {
            if (/\bchecked\b/i.test(tag))
                fields.push([name, value]);
        }
        else {
            fields.push([name, value]);
        }
    }
    for (const m of scope.matchAll(/<select\b([^>]*)>([\s\S]*?)<\/select>/gi)) {
        const attrs = m[1];
        const name = extractHtmlAttr(attrs, "name");
        if (!name)
            continue;
        if (/\bdisabled\b/i.test(attrs))
            continue;
        const all = [];
        const chosen = [];
        for (const o of m[2].matchAll(/<option\b([^>]*)>/gi)) {
            const value = extractHtmlAttr(o[1], "value") ?? "";
            all.push(value);
            if (/\bselected\b/i.test(o[1]))
                chosen.push(value);
        }
        if (/\bmultiple\b/i.test(attrs)) {
            for (const c of chosen)
                fields.push([name, c]);
        }
        else {
            // 没有 selected 时浏览器会提交第一个 option
            fields.push([name, chosen.length ? chosen[0] : (all[0] ?? "")]);
        }
    }
    for (const m of scope.matchAll(/<textarea\b([^>]*)>([\s\S]*?)<\/textarea>/gi)) {
        const name = extractHtmlAttr(m[1], "name");
        if (!name)
            continue;
        if (/\bdisabled\b/i.test(m[1]))
            continue;
        fields.push([name, decodeHtmlEntities(m[2])]);
    }
    return fields;
}
/** 取某个 select 的全部可选值 */
export function selectOptionValues(page, name) {
    const scope = formScope(page);
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const m = scope.match(new RegExp(`<select[^>]*name=['"]${escaped}['"][^>]*>([\\s\\S]*?)</select>`, "i"));
    if (!m)
        return [];
    return [...m[1].matchAll(/<option\b([^>]*)>/gi)].map((o) => extractHtmlAttr(o[1], "value") ?? "");
}
/** 用一组覆盖键值替换原始表单字段中的同名项，保留其它所有原字段不变 */
export function mergeFormPairs(baseFields, overrides) {
    const overriddenKeys = new Set(overrides.map(([k]) => k));
    const merged = baseFields.filter(([k]) => !overriddenKeys.has(k));
    for (const pair of overrides) {
        merged.push(pair);
    }
    return merged;
}
