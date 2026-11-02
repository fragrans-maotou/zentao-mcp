import { z } from "zod";
import { asError, getBaseUrl, submitWebForm, webGetHtml, zentaoApi, zentaoOk } from "../client.js";
/* ==========================================================================
 * 删除一律禁用：delete_* 不向禅道发任何请求，只返回 Web 页面指引。
 * 关闭和解除关联仍要显式 confirm=true 才执行。
 * ========================================================================== */
function errText(err) {
    return err instanceof Error ? err.message : String(err);
}
function deletionBlocked(operation, ids, webPath, message) {
    let webHint = "";
    try {
        webHint = `${getBaseUrl()}${webPath}`;
    }
    catch {
        /* 未配置地址时仍返回拦截结果 */
    }
    return zentaoOk({
        safetyBlocked: true,
        executed: false,
        operation,
        ...ids,
        message,
        webHint,
    });
}
async function statusOf(path) {
    const entity = await zentaoApi(path);
    return entity?.status;
}
function storyRows(payload) {
    if (Array.isArray(payload))
        return payload;
    return payload?.stories ?? [];
}
/** 回查执行下的需求列表，确认这条关联是否还在 */
async function storyStillLinked(executionId, storyId) {
    const limit = 100;
    const first = await zentaoApi(`/executions/${executionId}/stories`, { query: { page: 1, limit } });
    const firstRows = storyRows(first);
    if (firstRows.some((row) => Number(row?.id) === storyId))
        return true;
    const total = Array.isArray(first) ? firstRows.length : Number(first?.total ?? firstRows.length);
    const pages = Math.min(Math.ceil(total / limit), 10);
    for (let page = 2; page <= pages; page++) {
        const next = await zentaoApi(`/executions/${executionId}/stories`, {
            query: { page, limit },
        });
        if ((next?.stories ?? []).some((row) => Number(row?.id) === storyId))
            return true;
    }
    return false;
}
function confirmRequired(payload) {
    return zentaoOk({
        executed: false,
        confirm_required: true,
        ...payload,
        warning: "⚠️ 这是不可逆的破坏性操作。确认上面列出的对象无误后，带上 confirm=true 重新调用才会真正执行。",
    });
}
/* ==========================================================================
 * 工具注册
 * ========================================================================== */
export function registerDestructiveTools(server) {
    server.tool("delete_story", "【已禁用】删除需求。MCP 不提供删除需求，请到禅道 Web 页面由管理员操作。confirm 会被忽略。", {
        story_id: z.number().int().describe("需求 ID"),
        confirm: z.boolean().optional().describe("无效。删除已禁用，传 true 也不会执行"),
    }, async ({ story_id }) => deletionBlocked("delete_story", { story_id }, `/story-view-${story_id}.html`, "⚠️【安全保护拦截】：MCP 不提供删除需求。请到禅道 Web 页面由管理员确认后操作。"));
    server.tool("delete_task", "【已禁用】删除任务。MCP 不提供删除任务，请到禅道 Web 页面操作。confirm 会被忽略。", {
        task_id: z.number().int().describe("任务 ID"),
        confirm: z.boolean().optional().describe("无效。删除已禁用，传 true 也不会执行"),
    }, async ({ task_id }) => deletionBlocked("delete_task", { task_id }, `/task-view-${task_id}.html`, "⚠️【安全保护拦截】：MCP 不提供删除任务。请到禅道 Web 页面核对后操作。"));
    server.tool("delete_execution", "【已禁用】删除执行/迭代。MCP 不提供删除执行，请到禅道 Web 页面操作。confirm 会被忽略。", {
        execution_id: z.number().int().describe("执行/迭代 ID"),
        confirm: z.boolean().optional().describe("无效。删除已禁用，传 true 也不会执行"),
    }, async ({ execution_id }) => deletionBlocked("delete_execution", { execution_id }, `/execution-view-${execution_id}.html`, "⚠️【安全保护拦截】：MCP 不提供删除执行/迭代。请到禅道 Web 页面操作。"));
    server.tool("delete_project", "【已禁用】删除项目。MCP 不提供删除项目，请到禅道 Web 页面由管理员操作。confirm 会被忽略。", {
        project_id: z.number().int().describe("项目 ID"),
        confirm: z.boolean().optional().describe("无效。删除已禁用，传 true 也不会执行"),
    }, async ({ project_id }) => deletionBlocked("delete_project", { project_id }, `/project-view-${project_id}.html`, "⚠️【安全保护拦截】：MCP 不提供删除项目。请到禅道 Web 页面由管理员操作。"));
    server.tool("close_story", "关闭需求（真实执行，可恢复：禅道支持激活已关闭需求）。不传 confirm 时只返回详情；传 confirm=true 才真正关闭。", {
        story_id: z.number().int().describe("需求 ID"),
        closed_reason: z
            .enum(["done", "duplicate", "postponed", "willnotdo"])
            .optional()
            .default("done")
            .describe("关闭原因：done 已完成 / duplicate 重复 / postponed 延期 / willnotdo 不做"),
        comment: z.string().optional().describe("关闭说明"),
        confirm: z.boolean().optional().describe("确认执行关闭，必须显式传 true"),
    }, async ({ story_id, closed_reason, comment, confirm }) => {
        try {
            const story = await zentaoApi(`/stories/${story_id}`);
            if (!confirm) {
                return confirmRequired({
                    action: "close_story",
                    target: { id: story_id, title: story?.title, status: story?.status },
                    closed_reason,
                    comment,
                    impact: "需求状态变为「已关闭」，将退出激活需求列表；可再次激活。",
                });
            }
            const path = `/story-close-${story_id}.html?onlybody=yes`;
            const pageHtml = await webGetHtml(path);
            const payload = {
                status: "closed",
                closedReason: closed_reason ?? "done",
                comment: comment ?? "",
            };
            const uid = pageHtml.match(/name=["']uid["'][^>]*value=["']([^"']+)["']/i);
            if (uid)
                payload.uid = uid[1];
            const outcome = await submitWebForm(path, payload);
            let closed = false;
            let verifyNote = "";
            if (outcome.ok) {
                try {
                    closed = (await statusOf(`/stories/${story_id}`)) === "closed";
                    if (!closed)
                        verifyNote = "提交已接受，但回查状态仍不是 closed";
                }
                catch (err) {
                    verifyNote = `提交已接受，但回查失败：${errText(err)}`;
                }
            }
            return zentaoOk({
                executed: closed,
                action: "close_story",
                story_id,
                title: story?.title,
                closed_reason: closed_reason ?? "done",
                message: closed ? "需求已关闭" : verifyNote || outcome.message,
            });
        }
        catch (err) {
            return asError(err);
        }
    });
    server.tool("close_task", "关闭任务（真实执行）。不传 confirm 时只返回详情；传 confirm=true 才真正关闭。", {
        task_id: z.number().int().describe("任务 ID"),
        comment: z.string().optional().describe("关闭说明"),
        confirm: z.boolean().optional().describe("确认执行关闭，必须显式传 true"),
    }, async ({ task_id, comment, confirm }) => {
        try {
            const task = await zentaoApi(`/tasks/${task_id}`);
            if (!confirm) {
                return confirmRequired({
                    action: "close_task",
                    target: { id: task_id, name: task?.name, status: task?.status, consumed: task?.consumed },
                    comment,
                    impact: "任务状态变为「已完成/已关闭」，不再计入待办。",
                });
            }
            const path = `/task-close-${task_id}.html?onlybody=yes`;
            const pageHtml = await webGetHtml(path);
            const payload = { status: "closed", comment: comment ?? "" };
            const uid = pageHtml.match(/name=["']uid["'][^>]*value=["']([^"']+)["']/i);
            if (uid)
                payload.uid = uid[1];
            const outcome = await submitWebForm(path, payload);
            let closed = false;
            let verifyNote = "";
            if (outcome.ok) {
                try {
                    closed = (await statusOf(`/tasks/${task_id}`)) === "closed";
                    if (!closed)
                        verifyNote = "提交已接受，但回查状态仍不是 closed";
                }
                catch (err) {
                    verifyNote = `提交已接受，但回查失败：${errText(err)}`;
                }
            }
            return zentaoOk({
                executed: closed,
                action: "close_task",
                task_id,
                name: task?.name,
                message: closed ? "任务已关闭" : verifyNote || outcome.message,
            });
        }
        catch (err) {
            return asError(err);
        }
    });
    server.tool("unlink_story_from_execution", "把需求从执行/迭代中移除（真实执行，只解除关联，不删除需求本体）。不传 confirm 时只返回提示；传 confirm=true 才真正移除。", {
        execution_id: z.number().int().describe("执行 ID"),
        story_id: z.number().int().describe("需求 ID"),
        confirm: z.boolean().optional().describe("确认执行移除，必须显式传 true"),
    }, async ({ execution_id, story_id, confirm }) => {
        try {
            if (!confirm) {
                return confirmRequired({
                    action: "unlink_story_from_execution",
                    target: { execution_id, story_id },
                    impact: "需求将从该执行的关联列表移除，执行下由该需求生成的任务不受影响，但会失去需求来源。",
                });
            }
            try {
                await zentaoApi(`/executions/${execution_id}/stories/${story_id}`, { method: "DELETE" });
            }
            catch (err) {
                return zentaoOk({
                    executed: false,
                    action: "unlink_story_from_execution",
                    execution_id,
                    story_id,
                    message: errText(err),
                });
            }
            try {
                const stillLinked = await storyStillLinked(execution_id, story_id);
                return zentaoOk({
                    executed: !stillLinked,
                    action: "unlink_story_from_execution",
                    execution_id,
                    story_id,
                    message: stillLinked ? "接口返回成功，但需求仍在该执行的关联列表中" : "已解除关联",
                });
            }
            catch (err) {
                return zentaoOk({
                    executed: false,
                    action: "unlink_story_from_execution",
                    execution_id,
                    story_id,
                    message: `删除请求已发出，但无法回查关联是否还在：${errText(err)}`,
                });
            }
        }
        catch (err) {
            return asError(err);
        }
    });
}
