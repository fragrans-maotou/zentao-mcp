import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { asError, submitWebFormPairs, webGetHtml, zentaoApi, zentaoOk } from "../client.js";
import type { ZenTaoTask } from "../types.js";

export function registerTaskTools(server: McpServer) {
  registerCreateTask(server);
  registerGetTask(server);
  registerUpdateTask(server);
  registerSetTaskType(server);
}

/* ---------------------------------------------------------------------------
 * 任务类型 / 任务子类型
 *
 * 取值与中文标签来自真实 task-edit 页面的下拉框，不要凭记忆改。
 * 这两项在 REST 接口上的行为不一样：
 *   - type：REST 接受，但**不保证生效**（服务端会按自己的规则兜底成 devel）
 *   - ttsubtasktype：REST 完全忽略（POST 创建时传被静默丢弃，PUT 返回 ok 但值不变）
 * 所以统一走「创建/更新后回查 → 不一致就用 Web 编辑表单回填 → 再回查确认」。
 * ------------------------------------------------------------------------- */
export const TASK_TYPES = {
  study: "前期研究",
  analysis: "需求分析",
  prototype: "原型设计",
  ui: "UI",
  design: "设计",
  devel: "开发",
  test: "测试",
  codereview: "代码走查",
  security: "安全检查",
  discuss: "会议讨论",
  support: "支持-出差支持",
  support_req: "支持-需求确认",
  support_bug: "支持-缺陷处理",
  support_cfg: "支持-操作指导",
  support_env: "支持-环境问题",
  pm: "项目管理",
  verification: "产品验证",
  affair: "部门事务",
  leave: "请假事项",
  biztravel: "出差事宜",
  sale: "营销支持",
  operate: "运营支持",
  intellectual: "知识产权",
  market: "市场研究",
  innovate: "产品创新",
  customer: "客户调研",
  industry: "行业交流",
  training: "培训学习",
  document: "文档资料",
  misc: "其他工作",
} as const;
export type TaskType = keyof typeof TASK_TYPES;

export const SUBTASK_TYPES = {
  develfront: "前端",
  develback: "后端",
} as const;
export type SubtaskType = keyof typeof SUBTASK_TYPES;

const TASK_TYPE_VALUES = Object.keys(TASK_TYPES) as [TaskType, ...TaskType[]];
const SUBTASK_TYPE_VALUES = Object.keys(SUBTASK_TYPES) as [SubtaskType, ...SubtaskType[]];

const TASK_TYPE_HINT = Object.entries(TASK_TYPES)
  .map(([k, v]) => `${k}=${v}`)
  .join(", ");

/* ---------------------------------------------------------------------------
 * Web 编辑表单回填
 * ------------------------------------------------------------------------- */

function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&amp;/g, "&");
}

function attr(tag: string, key: string): string | undefined {
  const m = tag.match(new RegExp(`\\b${key}\\s*=\\s*(['"])([\\s\\S]*?)\\1`, "i"));
  return m ? decodeEntities(m[2]) : undefined;
}

/**
 * 只解析真正提交的那张表单。
 * task-edit 的页头、页脚和 `<script>` 模板里会再出现同名 input，
 * PHP 保留最后一个值，会把 name、estimate 这类不该动的字段改掉。
 */
function formScope(page: string): string {
  const stripped = page
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "");
  const dataform = stripped.match(/<form\b[^>]*\bid\s*=\s*(['"])dataform\1[^>]*>[\s\S]*?<\/form>/i);
  if (dataform) return dataform[0];
  const post = stripped.match(/<form\b[^>]*\bmethod\s*=\s*(['"])post\1[^>]*>[\s\S]*?<\/form>/i);
  return post ? post[0] : stripped;
}

/**
 * 解析禅道编辑页表单，拍平成 `[name, value]` 列表。
 *
 * 为什么要拍平而不是塞进 Record：表单里有 `team[]`、`labels[]`、`files[]` 这类
 * 名字本身带方括号的字段，按数组展开会变成 `team[][]`，字段直接丢掉。
 * 另外 `uid` 是必须一起提交的隐藏字段，漏了会被判成非法请求。
 */
function parseFormFields(page: string): Array<[string, string]> {
  const scope = formScope(page);
  const fields: Array<[string, string]> = [];
  const skipped = new Set(["submit", "button", "reset", "file", "image"]);

  for (const m of scope.matchAll(/<input\b[^>]*>/gi)) {
    const tag = m[0];
    const name = attr(tag, "name");
    if (!name) continue;
    const type = (attr(tag, "type") ?? "text").toLowerCase();
    if (skipped.has(type)) continue;
    if (/\bdisabled\b/i.test(tag)) continue;
    const value = attr(tag, "value") ?? "";
    if (type === "checkbox" || type === "radio") {
      if (/\bchecked\b/i.test(tag)) fields.push([name, value]);
    } else {
      fields.push([name, value]);
    }
  }

  for (const m of scope.matchAll(/<select\b([^>]*)>([\s\S]*?)<\/select>/gi)) {
    const attrs = m[1];
    const name = attr(attrs, "name");
    if (!name) continue;
    if (/\bdisabled\b/i.test(attrs)) continue;

    const all: string[] = [];
    const chosen: string[] = [];
    for (const o of m[2].matchAll(/<option\b([^>]*)>/gi)) {
      const value = attr(o[1], "value") ?? "";
      all.push(value);
      if (/\bselected\b/i.test(o[1])) chosen.push(value);
    }

    if (/\bmultiple\b/i.test(attrs)) {
      for (const c of chosen) fields.push([name, c]);
    } else {
      // 没有 selected 时浏览器会提交第一个 option
      fields.push([name, chosen.length ? chosen[0] : (all[0] ?? "")]);
    }
  }

  for (const m of scope.matchAll(/<textarea\b([^>]*)>([\s\S]*?)<\/textarea>/gi)) {
    const name = attr(m[1], "name");
    if (!name) continue;
    if (/\bdisabled\b/i.test(m[1])) continue;
    fields.push([name, decodeEntities(m[2])]);
  }

  return fields;
}

export type WebFieldOutcome = {
  ok: boolean;
  message: string;
  /** 实际提交的字段个数，便于排查「表单没解析到」 */
  fieldCount: number;
};

/**
 * 用 Web 编辑表单改任务的指定字段。
 *
 * 禅道 task-edit 页面只认 XHR + Referer + zentaosid，且必须带上表单原有的全部字段
 * （尤其 `uid`），否则要么被拒，要么把没传的字段清空。
 */
export async function applyTaskFieldsViaWeb(
  taskID: number,
  overrides: Record<string, string>,
  page?: string
): Promise<WebFieldOutcome> {
  const path = `/task-edit-${taskID}.html`;
  const html = page ?? (await webGetHtml(path));

  if (html.length < 2000) {
    throw new Error(
      `读取任务 #${taskID} 的编辑表单失败（响应仅 ${html.length} 字节）：${html.slice(0, 200)}`
    );
  }

  const fields = parseFormFields(html);
  if (!fields.length) {
    throw new Error(`任务 #${taskID} 的编辑表单没有解析到任何字段，可能当前账号无编辑权限`);
  }

  const overridden = new Set(Object.keys(overrides));
  const merged = fields.filter(([k]) => !overridden.has(k));
  for (const [k, v] of Object.entries(overrides)) merged.push([k, v]);

  const outcome = await submitWebFormPairs(path, merged);
  return { ok: outcome.ok, message: outcome.message, fieldCount: merged.length };
}

type TaskFieldPatch = {
  type?: TaskType;
  subtask_type?: SubtaskType;
  story?: number;
};

/** 取某个 select 的全部可选值，用于判断「这个需求能不能挂到当前任务上」 */
function selectOptionValues(page: string, name: string): string[] {
  const scope = formScope(page);
  const m = scope.match(
    new RegExp(`<select[^>]*name=['"]${name}['"][^>]*>([\\s\\S]*?)</select>`, "i")
  );
  if (!m) return [];
  return [...m[1].matchAll(/<option\b([^>]*)>/gi)].map((o) => attr(o[1], "value") ?? "");
}

/**
 * 回查任务，把 type / ttsubtasktype / story 里没生效的项补上。
 *
 * 三个字段的脾气不一样：
 *   - type：REST 一般接受，但不保证，走 Web 兜底
 *   - ttsubtasktype：REST 完全忽略，必须走 Web
 *   - story：REST 会静默丢掉（尤其需求还没关联到执行时），Web 下拉里没有这个需求也改不了，
 *            这种情况只能提示用户先去做「关联需求」
 */
async function syncTaskFields(
  taskID: number,
  patch: TaskFieldPatch
): Promise<{
  detail: ZenTaoTask | undefined;
  applied: Record<string, string>;
  notices: string[];
}> {
  const notices: string[] = [];
  const applied: Record<string, string> = {};

  let detail: ZenTaoTask | undefined;
  try {
    detail = await zentaoApi<ZenTaoTask>(`/tasks/${taskID}`);
  } catch (err) {
    notices.push(`回查任务 #${taskID} 失败：${err instanceof Error ? err.message : String(err)}`);
    return { detail, applied, notices };
  }

  const overrides: Record<string, string> = {};
  if (patch.type && String(detail.type ?? "") !== patch.type) overrides.type = patch.type;
  if (patch.subtask_type && String(detail.ttsubtasktype ?? "") !== patch.subtask_type) {
    overrides.ttsubtasktype = patch.subtask_type;
  }

  const storyMismatch =
    patch.story !== undefined && Number(detail.story ?? 0) !== Number(patch.story);

  if (!Object.keys(overrides).length && !storyMismatch) {
    applied.type = String(detail.type ?? "");
    if (patch.subtask_type) applied.ttsubtasktype = String(detail.ttsubtasktype ?? "");
    if (patch.story !== undefined) applied.story = String(detail.story ?? 0);
    return { detail, applied, notices };
  }

  // REST 不接受这些字段（或接受了但没生效），走 Web 编辑表单补
  let page: string | undefined;
  try {
    page = await webGetHtml(`/task-edit-${taskID}.html`);
  } catch (err) {
    notices.push(
      `任务已保存，但读取编辑表单失败，无法补写「${
        Object.keys(overrides).join("、") || "story"
      }」：${err instanceof Error ? err.message : String(err)}`
    );
  }

  if (page) {
    if (storyMismatch) {
      const options = selectOptionValues(page, "story");
      if (options.includes(String(patch.story))) {
        overrides.story = String(patch.story);
      } else {
        notices.push(
          `关联需求 #${patch.story} 未生效：该需求还没有关联到当前执行/项目，任务编辑页的需求下拉里没有它。` +
            `请先在「执行 → 需求 → 关联需求」里把它加进来，再用 update_task 设置 story。`
        );
      }
    }

    if (Object.keys(overrides).length) {
      try {
        const outcome = await applyTaskFieldsViaWeb(taskID, overrides, page);
        if (!outcome.ok) {
          notices.push(
            `任务已保存，但「${Object.keys(overrides).join("、")}」回填失败：${outcome.message}`
          );
        }
      } catch (err) {
        notices.push(
          `任务已保存，但「${Object.keys(overrides).join("、")}」回填失败：${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
    }
  }

  // 无论成功失败都再回查一次，用服务端的真实值说话
  try {
    const latest = await zentaoApi<ZenTaoTask>(`/tasks/${taskID}`);
    detail = latest;
    applied.type = String(latest.type ?? "");
    if (patch.subtask_type) applied.ttsubtasktype = String(latest.ttsubtasktype ?? "");
    if (patch.story !== undefined) applied.story = String(latest.story ?? 0);
  } catch {
    /* 回查失败时沿用上一次结果 */
  }

  for (const [key, value] of Object.entries(overrides)) {
    const actual = String((detail as Record<string, unknown> | undefined)?.[key] ?? "");
    if (actual !== value) {
      const label = key === "type" ? "任务类型" : key === "story" ? "关联需求" : "任务子类型";
      notices.push(
        `「${label}」未能设为 ${value}（当前实际为 ${actual || "空"}）。` +
          `常见原因：${
            key === "type"
              ? "该类型在当前执行下不可用"
              : key === "story"
                ? "该需求尚未关联到当前执行"
                : "只有任务类型为 devel（开发）时子类型才有意义"
          }`
      );
    }
  }

  return { detail, applied, notices };
}

function withNotices<T extends Record<string, unknown>>(data: T, notices: string[]) {
  return notices.length ? { ...data, notices } : data;
}

/* ---------------------------------------------------------------------------
 * create_task
 * ------------------------------------------------------------------------- */

function registerCreateTask(server: McpServer) {
  server.tool(
    "create_task",
    "在禅道中创建新任务（Task）。支持指定所属执行(迭代)、任务名称、任务类型与任务子类型、指派人、预计工时、关联需求(Story)、截止日期、优先级等。创建成功后回查并返回完整任务详情；若任务类型/子类型未生效会自动用 Web 编辑表单补写并再次确认。",
    {
      execution: z.number().int().describe("所属执行/迭代 ID（必填，对应 executionID）"),
      name: z.string().min(1).describe("任务名称/标题（必填）"),
      type: z
        .enum(TASK_TYPE_VALUES)
        .optional()
        .default("devel")
        .describe(`任务类型，默认 devel。可选值：${TASK_TYPE_HINT}`),
      subtask_type: z
        .enum(SUBTASK_TYPE_VALUES)
        .optional()
        .describe(
          "任务子类型：develfront=前端，develback=后端。只在 type=devel 时有意义；REST 接口不接受该字段，工具会自动走 Web 编辑表单补写并回查确认。"
        ),
      assignedTo: z.string().optional().describe("指派给的用户账号（可选）"),
      estimate: z
        .number()
        .optional()
        .describe("预计工时 (小时)。禅道 REST 创建任务必填，且必须大于 0，否则返回 400"),
      story: z
        .number()
        .int()
        .optional()
        .describe(
          "关联的相关研发需求 ID（可选）。注意：需求必须已关联到目标执行/项目，否则 REST 会静默丢掉这个值（工具会在 notices 里提示）"
        ),
      module: z.number().int().optional().describe("所属模块 ID（可选）"),
      estStarted: z
        .string()
        .optional()
        .describe("预计开始日期（格式 YYYY-MM-DD）。禅道 REST 创建任务必填，缺失会报『预计开始不能为空』"),
      deadline: z.string().optional().describe("截止日期（格式 YYYY-MM-DD）。禅道 REST 创建任务必填"),
      pri: z.number().int().min(1).max(4).optional().default(3).describe("优先级：1 (最高) 到 4 (最低)，默认 3"),
      desc: z.string().optional().describe("任务描述或实现要求（可选）"),
    },
    async (args) => {
      try {
        const payload: Record<string, unknown> = {
          name: args.name,
          type: args.type,
          pri: args.pri,
        };

        if (args.assignedTo !== undefined && args.assignedTo !== null) {
          payload.assignedTo = args.assignedTo;
        }
        if (args.estimate !== undefined && args.estimate !== null) {
          payload.estimate = args.estimate;
        }
        if (args.story !== undefined && args.story !== null) {
          payload.story = args.story;
        }
        if (args.module !== undefined && args.module !== null) {
          payload.module = args.module;
        }
        if (args.estStarted !== undefined && args.estStarted !== null) {
          payload.estStarted = args.estStarted;
        }
        if (args.deadline !== undefined && args.deadline !== null) {
          payload.deadline = args.deadline;
        }
        if (args.desc !== undefined && args.desc !== null) {
          payload.desc = args.desc;
        }

        let res: unknown;
        try {
          res = await zentaoApi<{ id?: number; status?: string } | ZenTaoTask>(
            `/executions/${args.execution}/tasks`,
            { method: "POST", body: payload }
          );
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          // 只在服务端明确说缺字段时补充必填说明。所有 400 都套这句会把权限、执行 ID 错误说成没填字段。
          if (/预计开始|不能为空|ArgumentCountError/i.test(detail)) {
            throw new Error(
              `创建任务失败：${detail}。禅道 REST 创建任务要求 name + estStarted（预计开始日期）+ deadline（截止日期）+ estimate（工时，须大于 0）四项齐全，且必须走 /executions/{id}/tasks 端点。`
            );
          }
          throw err;
        }

        const taskId = (res as { id?: number })?.id;
        if (!taskId) {
          return zentaoOk(
            withNotices(
              { success: true, created: res },
              [
                "禅道未返回任务 ID，无法回查任务类型/子类型是否生效，也无法继续补写子类型。请在禅道里核对这次创建是否成功；若已经能看到任务 ID，再用 get_task 回查。",
              ]
            )
          );
        }

        const { detail, applied, notices } = await syncTaskFields(taskId, {
          type: args.type,
          subtask_type: args.subtask_type,
          story: args.story,
        });

        const storedType = String(detail?.type ?? args.type);
        const storedSub = detail ? detail.ttsubtasktype : args.subtask_type;
        return zentaoOk(
          withNotices(
            {
              ...(detail ?? (res as Record<string, unknown>)),
              id: taskId,
              type_label: TASK_TYPES[storedType as TaskType] ?? storedType,
              ...(storedSub !== undefined && storedSub !== null && String(storedSub) !== ""
                ? { subtask_type_label: SUBTASK_TYPES[storedSub as SubtaskType] ?? String(storedSub) }
                : {}),
              ...(Object.keys(applied).length ? { applied } : {}),
            },
            notices
          )
        );
      } catch (err) {
        return asError(err);
      }
    }
  );
}

function registerGetTask(server: McpServer) {
  server.tool(
    "get_task",
    "根据任务 ID (task_id) 获取单个禅道任务的完整详情，包含任务名称、类型、任务子类型、所属执行(execution)、关联需求(story)、指派人、状态、工时、优先级、截止日期、描述等全部信息。",
    {
      task_id: z.number().int().describe("禅道任务 ID"),
    },
    async ({ task_id }) => {
      try {
        const res = await zentaoApi<ZenTaoTask>(`/tasks/${task_id}`);
        const data: Record<string, unknown> = { ...res };
        data.type_label = TASK_TYPES[res.type as TaskType] ?? res.type;
        const sub = res.ttsubtasktype;
        if (sub !== undefined && sub !== null && sub !== "") {
          data.subtask_type_label = SUBTASK_TYPES[sub as SubtaskType] ?? sub;
        }
        return zentaoOk(data);
      } catch (err) {
        return asError(err);
      }
    }
  );
}

/* ---------------------------------------------------------------------------
 * update_task
 * ------------------------------------------------------------------------- */

function registerUpdateTask(server: McpServer) {
  server.tool(
    "update_task",
    "编辑/修改任务属性（自动采用 Fetch-and-Merge 策略，绝不删除或清空所属执行、关联需求、模块等未修改字段；所有详情完整返回，修改的返回修改后的值，未修改的完整保留）。支持更新任务名称、执行、类型、任务子类型、指派人、工时、关联需求、模块、截止日期、优先级、描述等。任务子类型 REST 接口不接受，会自动走 Web 编辑表单补写并回查确认。",
    {
      task_id: z.number().int().describe("需要修改的任务 ID"),
      name: z.string().min(1).optional().describe("任务名称/标题"),
      execution: z.number().int().optional().describe("所属执行/迭代 ID（若不修改请留空，原所属执行将被自动完整保留）"),
      type: z
        .enum(TASK_TYPE_VALUES)
        .optional()
        .describe(`任务类型。可选值：${TASK_TYPE_HINT}`),
      subtask_type: z
        .enum(SUBTASK_TYPE_VALUES)
        .optional()
        .describe(
          "任务子类型：develfront=前端，develback=后端。只在 type=devel 时有意义；REST 接口不接受该字段，工具会自动走 Web 编辑表单补写并回查确认。"
        ),
      assignedTo: z.string().optional().describe("指派给的用户账号"),
      estimate: z.number().optional().describe("预计工时 (小时)"),
      story: z.number().int().optional().describe("关联的相关需求 ID（若不修改请留空，原关联需求将被自动完整保留）"),
      module: z.number().int().optional().describe("所属模块 ID"),
      estStarted: z.string().optional().describe("预计开始日期（YYYY-MM-DD）"),
      deadline: z.string().optional().describe("截止日期（YYYY-MM-DD）"),
      pri: z.number().int().min(1).max(4).optional().describe("优先级：1 到 4"),
      desc: z.string().optional().describe("任务描述或实现要求"),
    },
    async ({ task_id, subtask_type, ...updates }) => {
      const inputUpdates: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(updates)) {
        if (value !== undefined && value !== null) {
          inputUpdates[key] = value;
        }
      }

      if (Object.keys(inputUpdates).length === 0 && subtask_type === undefined) {
        return asError(new Error("请至少提供一个要编辑修改的任务字段"));
      }

      try {
        // 第一步：先查当前任务详情，防止丢失原有未修改的关联字段
        let currentTask: ZenTaoTask;
        try {
          currentTask = await zentaoApi<ZenTaoTask>(`/tasks/${task_id}`);
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          return asError(
            new Error(`无法读取任务 #${task_id} 的当前详情，已中止修改以免覆盖已有数据：${detail}`)
          );
        }

        // 第二步：提取未变动的基准字段（如 execution, story, module, assignedTo 等）
        const preservedExecution =
          currentTask.execution ??
          (currentTask as { executionID?: number }).executionID ??
          currentTask.project;
        const preservedStory = currentTask.story;
        const preservedModule = currentTask.module;
        const preservedName = currentTask.name;
        const preservedType = currentTask.type;
        const preservedPri = currentTask.pri;
        const preservedEstimate = currentTask.estimate;
        const preservedDesc = currentTask.desc;
        const preservedEstStarted = currentTask.estStarted;
        const preservedDeadline = currentTask.deadline;

        let preservedAssignedTo: string | undefined;
        if (typeof currentTask.assignedTo === "string") {
          preservedAssignedTo = currentTask.assignedTo;
        } else if (currentTask.assignedTo && typeof currentTask.assignedTo === "object") {
          preservedAssignedTo = (currentTask.assignedTo as { account?: string }).account;
        }

        // 合并保留字段与更新字段
        const mergedBody: Record<string, unknown> = {};
        if (preservedExecution !== undefined && preservedExecution !== null) {
          mergedBody.execution = preservedExecution;
          mergedBody.executionID = preservedExecution;
        }
        if (preservedStory !== undefined && preservedStory !== null && preservedStory !== 0) {
          mergedBody.story = preservedStory;
        }
        if (preservedModule !== undefined && preservedModule !== null && preservedModule !== 0) {
          mergedBody.module = preservedModule;
        }
        if (preservedName) mergedBody.name = preservedName;
        if (preservedType) mergedBody.type = preservedType;
        if (preservedPri !== undefined) mergedBody.pri = preservedPri;
        if (preservedEstimate !== undefined) mergedBody.estimate = preservedEstimate;
        if (preservedDesc !== undefined) mergedBody.desc = preservedDesc;
        if (preservedEstStarted) mergedBody.estStarted = preservedEstStarted;
        if (preservedDeadline) mergedBody.deadline = preservedDeadline;
        if (preservedAssignedTo) mergedBody.assignedTo = preservedAssignedTo;

        // 应用用户明确传入的更新字段
        for (const [key, value] of Object.entries(inputUpdates)) {
          mergedBody[key] = value;
          if (key === "execution") {
            mergedBody.executionID = value;
          }
        }

        // 第三步：提交修改（没有普通字段要改时跳过 PUT，只走下面的 Web 回填）
        if (Object.keys(inputUpdates).length > 0) {
          await zentaoApi(`/tasks/${task_id}`, {
            method: "PUT",
            body: mergedBody,
          });
        }

        // 第四步：回查 + 补写 type / ttsubtasktype（REST 对后者无效）
        const { detail, applied, notices } = await syncTaskFields(task_id, {
          type: inputUpdates.type as TaskType | undefined,
          subtask_type,
          story: inputUpdates.story as number | undefined,
        });

        return zentaoOk(
          withNotices(
            {
              ...(detail ?? { ...currentTask, ...mergedBody, id: task_id }),
              id: task_id,
              ...(Object.keys(applied).length ? { applied } : {}),
            },
            notices
          )
        );
      } catch (err) {
        return asError(err);
      }
    }
  );
}

/* ---------------------------------------------------------------------------
 * set_task_type：只改类型/子类型，不动其它任何字段
 * ------------------------------------------------------------------------- */

function registerSetTaskType(server: McpServer) {
  server.tool(
    "set_task_type",
    "只修改任务的任务类型(type)与任务子类型(ttsubtasktype)，不触碰名称、工时、指派等其它字段。适合批量纠正历史任务缺失的类型信息。任务子类型 REST 接口不接受，工具会自动走 Web 编辑表单补写并回查确认。",
    {
      task_id: z.number().int().describe("需要修改的任务 ID"),
      type: z
        .enum(TASK_TYPE_VALUES)
        .optional()
        .describe(`任务类型。可选值：${TASK_TYPE_HINT}`),
      subtask_type: z
        .enum(SUBTASK_TYPE_VALUES)
        .optional()
        .describe("任务子类型：develfront=前端，develback=后端。只在 type=devel 时有意义。"),
    },
    async ({ task_id, type, subtask_type }) => {
      if (type === undefined && subtask_type === undefined) {
        return asError(new Error("请至少提供 type 或 subtask_type 其中之一"));
      }

      try {
        const { detail, applied, notices } = await syncTaskFields(task_id, {
          type,
          subtask_type,
        });

        if (!detail) {
          return asError(new Error(`无法读取任务 #${task_id}，修改可能未生效`));
        }

        return zentaoOk(
          withNotices(
            {
              id: task_id,
              name: detail.name,
              type: detail.type,
              type_label: TASK_TYPES[detail.type as TaskType] ?? detail.type,
              ttsubtasktype: detail.ttsubtasktype ?? null,
              subtask_type_label:
                SUBTASK_TYPES[detail.ttsubtasktype as SubtaskType] ??
                (detail.ttsubtasktype ?? null),
              applied,
            },
            notices
          )
        );
      } catch (err) {
        return asError(err);
      }
    }
  );
}
