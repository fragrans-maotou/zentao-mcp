import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { asError, submitWebFormPairs, webGetHtml, zentaoApi, zentaoOk } from "../client.js";
import type { ZenTaoPagination, ZenTaoStory, ZenTaoTask } from "../types.js";
import { compactTask, extractAccount, mapWithConcurrency, matchesKeyword } from "../utils.js";
import { parseFormFields, selectOptionValues } from "../webForm.js";
import { linkStoriesToExecutionCore } from "./execution.js";

export function registerTaskTools(server: McpServer) {
  registerListExecutionTasks(server);
  registerCreateTask(server);
  registerBatchCreateTasks(server);
  registerGetTask(server);
  registerUpdateTask(server);
  registerBatchUpdateTasks(server);
  registerSetTaskType(server);
  registerBatchSetTaskType(server);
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

/* ---------------------------------------------------------------------------
 * list_execution_tasks：查询执行/迭代下的任务列表
 * ------------------------------------------------------------------------- */

function registerListExecutionTasks(server: McpServer) {
  server.tool(
    "list_execution_tasks",
    "获取指定执行/迭代下的任务列表（支持按状态、指派人、关联需求、任务类型与关键词筛选），默认返回精简字段以节省上下文 Token。",
    {
      execution_id: z.number().int().describe("所属执行/迭代 ID（例如 1507）"),
      page: z.number().int().min(1).optional().default(1).describe("页码，默认 1"),
      limit: z.number().int().min(1).max(500).optional().default(100).describe("每页条数，默认 100"),
      status: z
        .string()
        .optional()
        .describe("按任务状态筛选：wait(未开始), doing(进行中), done(已完成), pause(已暂停), cancel(已取消), closed(已关闭)"),
      assignedTo: z.string().optional().describe("按指派人账号筛选（如 lihua）"),
      story: z.number().int().optional().describe("按关联需求 ID 筛选"),
      type: z.enum(TASK_TYPE_VALUES).optional().describe("按任务类型筛选"),
      keyword: z.string().optional().describe("按任务名称或 ID 关键词筛选"),
      compact: z.boolean().optional().default(true).describe("是否返回精简字段（默认 true）"),
    },
    async ({ execution_id, page = 1, limit = 100, status, assignedTo, story, type, keyword, compact = true }) => {
      try {
        const hasFilter = Boolean(status || assignedTo || story !== undefined || type || keyword);
        const query: Record<string, unknown> = {
          page,
          limit: hasFilter ? Math.max(limit, 200) : limit,
        };
        if (status) query.status = status;

        const res = await zentaoApi<ZenTaoPagination<ZenTaoTask> | ZenTaoTask[]>(
          `/executions/${execution_id}/tasks`,
          { query }
        );
        const raw: ZenTaoTask[] = Array.isArray(res) ? res : (res?.tasks ?? []);
        let filtered = raw;

        if (status) filtered = filtered.filter((t) => String(t.status ?? "") === status);
        if (assignedTo) {
          const want = assignedTo.trim().toLowerCase();
          filtered = filtered.filter((t) => extractAccount(t.assignedTo).toLowerCase() === want);
        }
        if (story !== undefined) {
          filtered = filtered.filter((t) => Number(t.story ?? 0) === story);
        }
        if (type) filtered = filtered.filter((t) => String(t.type ?? "") === type);
        if (keyword) {
          filtered = filtered.filter((t) =>
            matchesKeyword(t as Record<string, unknown>, ["name", "desc", "assignedTo"], keyword)
          );
        }

        const tasks = compact
          ? filtered.map((t) => compactTask(t, TASK_TYPES, SUBTASK_TYPES))
          : filtered;

        return zentaoOk({
          execution_id,
          page,
          total: Array.isArray(res) ? raw.length : Number(res?.total ?? raw.length),
          ...(hasFilter ? { matched: filtered.length } : {}),
          tasks,
        });
      } catch (err) {
        return asError(err);
      }
    }
  );
}

/* ---------------------------------------------------------------------------
 * batch_create_tasks：并发批量创建任务（自动关联缺失需求 + 回填子类型）
 * ------------------------------------------------------------------------- */

async function createSingleTaskForBatch(
  execution: number,
  item: {
    name: string;
    type?: TaskType;
    subtask_type?: SubtaskType;
    assignedTo?: string;
    estimate?: number;
    story?: number;
    module?: number;
    estStarted?: string;
    deadline?: string;
    pri?: number;
    desc?: string;
  }
) {
  const taskType = item.type ?? "devel";
  const payload: Record<string, unknown> = {
    name: item.name,
    type: taskType,
    pri: item.pri ?? 3,
  };
  if (item.assignedTo !== undefined) payload.assignedTo = item.assignedTo;
  if (item.estimate !== undefined) payload.estimate = item.estimate;
  if (item.story !== undefined) payload.story = item.story;
  if (item.module !== undefined) payload.module = item.module;
  if (item.estStarted !== undefined) payload.estStarted = item.estStarted;
  if (item.deadline !== undefined) payload.deadline = item.deadline;
  if (item.desc !== undefined) payload.desc = item.desc;

  let res: unknown;
  try {
    res = await zentaoApi<{ id?: number } | ZenTaoTask>(`/executions/${execution}/tasks`, {
      method: "POST",
      body: payload,
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    if (/预计开始|不能为空|ArgumentCountError/i.test(detail)) {
      throw new Error(
        `创建任务失败：${detail}。需确保 name + estStarted + deadline + estimate(>0) 四项齐全`
      );
    }
    throw err;
  }

  const taskId = (res as { id?: number })?.id;
  if (!taskId) {
    return {
      ok: true,
      name: item.name,
      notices: ["禅道未返回任务 ID，无法回查子类型"],
    };
  }

  const { detail, applied, notices } = await syncTaskFields(taskId, {
    type: taskType,
    subtask_type: item.subtask_type,
    story: item.story,
  });

  const storedType = String(detail?.type ?? taskType);
  const storedSub = detail ? detail.ttsubtasktype : item.subtask_type;
  return withNotices(
    {
      ok: true,
      id: taskId,
      name: detail?.name ?? item.name,
      type: storedType,
      type_label: TASK_TYPES[storedType as TaskType] ?? storedType,
      ...(storedSub !== undefined && storedSub !== null && String(storedSub) !== ""
        ? {
            ttsubtasktype: String(storedSub),
            subtask_type_label: SUBTASK_TYPES[storedSub as SubtaskType] ?? String(storedSub),
          }
        : {}),
      ...(detail?.story !== undefined ? { story: detail.story } : item.story !== undefined ? { story: item.story } : {}),
      ...(detail?.assignedTo ? { assignedTo: extractAccount(detail.assignedTo) } : item.assignedTo ? { assignedTo: item.assignedTo } : {}),
      estimate: detail?.estimate ?? item.estimate,
      ...(Object.keys(applied).length ? { applied } : {}),
    },
    notices
  );
}

function registerBatchCreateTasks(server: McpServer) {
  server.tool(
    "batch_create_tasks",
    "【提速神器】一次并发批量创建多条任务（内置并发池，避免十几轮串行调用）。当 auto_link_stories=true（默认）时，若任务引用的需求尚未关联到目标执行，会先自动一次性批量关联需求，再创建任务并回填 subtask_type。",
    {
      execution: z.number().int().describe("所属执行/迭代 ID（必填）"),
      auto_link_stories: z
        .boolean()
        .optional()
        .default(true)
        .describe("若任务关联的 story 尚未加入当前执行，是否自动先批量关联（默认 true）"),
      concurrency: z
        .number()
        .int()
        .min(1)
        .max(8)
        .optional()
        .default(4)
        .describe("并发数，默认 4（最大 8）"),
      tasks: z
        .array(
          z.object({
            name: z.string().min(1).describe("任务名称（必填）"),
            type: z.enum(TASK_TYPE_VALUES).optional().default("devel").describe("任务类型，默认 devel"),
            subtask_type: z
              .enum(SUBTASK_TYPE_VALUES)
              .optional()
              .describe("任务子类型：develfront=前端，develback=后端（仅 type=devel 有效）"),
            assignedTo: z.string().optional().describe("指派给的用户账号"),
            estimate: z.number().describe("预计工时（小时，须大于 0，必填）"),
            estStarted: z.string().describe("预计开始日期 YYYY-MM-DD（必填）"),
            deadline: z.string().describe("截止日期 YYYY-MM-DD（必填）"),
            story: z.number().int().optional().describe("关联的研发需求 ID"),
            module: z.number().int().optional().describe("所属模块 ID"),
            pri: z.number().int().min(1).max(4).optional().default(3).describe("优先级 1~4，默认 3"),
            desc: z.string().optional().describe("任务描述"),
          })
        )
        .min(1)
        .describe("要批量创建的任务列表"),
    },
    async ({ execution, auto_link_stories = true, concurrency = 4, tasks }) => {
      try {
        let autoLinkedStories: number[] = [];
        const preNotices: string[] = [];

        if (auto_link_stories) {
          const neededStories = [
            ...new Set(
              tasks
                .map((t) => t.story)
                .filter((id): id is number => typeof id === "number" && id > 0)
            ),
          ];

          if (neededStories.length > 0) {
            try {
              const linkedRes = await zentaoApi<ZenTaoPagination<ZenTaoStory> | ZenTaoStory[]>(
                `/executions/${execution}/stories`,
                { query: { page: 1, limit: 500 } }
              );
              const existingList = Array.isArray(linkedRes) ? linkedRes : (linkedRes?.stories ?? []);
              const existingIds = new Set(existingList.map((s) => Number(s.id)));
              const missing = neededStories.filter((id) => !existingIds.has(id));
              if (missing.length > 0) {
                await linkStoriesToExecutionCore(execution, missing);
                autoLinkedStories = missing;
              }
            } catch (err) {
              preNotices.push(
                `自动关联需求预检失败（仍将继续创建任务）：${err instanceof Error ? err.message : String(err)}`
              );
            }
          }
        }

        const results = await mapWithConcurrency(tasks, concurrency, async (item, index) => {
          try {
            const created = await createSingleTaskForBatch(execution, item);
            return { index, ...created };
          } catch (err) {
            return {
              index,
              ok: false,
              name: item.name,
              error: err instanceof Error ? err.message : String(err),
            };
          }
        });

        const succeeded = results.filter((r) => r.ok).length;
        const failed = results.length - succeeded;

        return zentaoOk({
          execution,
          total: results.length,
          succeeded,
          failed,
          ...(autoLinkedStories.length > 0 ? { auto_linked_stories: autoLinkedStories } : {}),
          ...(preNotices.length > 0 ? { notices: preNotices } : {}),
          items: results,
        });
      } catch (err) {
        return asError(err);
      }
    }
  );
}

/* ---------------------------------------------------------------------------
 * batch_update_tasks：并发批量更新任务属性
 * ------------------------------------------------------------------------- */

async function updateSingleTaskForBatch(args: {
  task_id: number;
  subtask_type?: SubtaskType;
  name?: string;
  execution?: number;
  type?: TaskType;
  assignedTo?: string;
  estimate?: number;
  story?: number;
  module?: number;
  estStarted?: string;
  deadline?: string;
  pri?: number;
  desc?: string;
}) {
  const { task_id, subtask_type, ...updates } = args;
  const inputUpdates: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(updates)) {
    if (v !== undefined && v !== null) inputUpdates[k] = v;
  }
  if (Object.keys(inputUpdates).length === 0 && subtask_type === undefined) {
    throw new Error("至少需要提供一个要修改的字段");
  }

  const currentTask = await zentaoApi<ZenTaoTask>(`/tasks/${task_id}`);
  const mergedBody: Record<string, unknown> = {};
  const preservedExecution =
    currentTask.execution ??
    (currentTask as { executionID?: number }).executionID ??
    currentTask.project;
  if (preservedExecution !== undefined && preservedExecution !== null) {
    mergedBody.execution = preservedExecution;
    mergedBody.executionID = preservedExecution;
  }
  if (currentTask.story) mergedBody.story = currentTask.story;
  if (currentTask.module) mergedBody.module = currentTask.module;
  if (currentTask.name) mergedBody.name = currentTask.name;
  if (currentTask.type) mergedBody.type = currentTask.type;
  if (currentTask.pri !== undefined) mergedBody.pri = currentTask.pri;
  if (currentTask.estimate !== undefined) mergedBody.estimate = currentTask.estimate;
  if (currentTask.desc) mergedBody.desc = currentTask.desc;
  if (currentTask.estStarted) mergedBody.estStarted = currentTask.estStarted;
  if (currentTask.deadline) mergedBody.deadline = currentTask.deadline;
  const assigned = extractAccount(currentTask.assignedTo);
  if (assigned) mergedBody.assignedTo = assigned;

  for (const [k, v] of Object.entries(inputUpdates)) {
    mergedBody[k] = v;
    if (k === "execution") mergedBody.executionID = v;
  }

  if (Object.keys(inputUpdates).length > 0) {
    await zentaoApi(`/tasks/${task_id}`, { method: "PUT", body: mergedBody });
  }

  const { detail, applied, notices } = await syncTaskFields(task_id, {
    type: inputUpdates.type as TaskType | undefined,
    subtask_type,
    story: inputUpdates.story as number | undefined,
  });

  return withNotices(
    {
      ok: true,
      ...(detail ? compactTask(detail, TASK_TYPES, SUBTASK_TYPES) : { id: task_id }),
      ...(Object.keys(applied).length ? { applied } : {}),
    },
    notices
  );
}

function registerBatchUpdateTasks(server: McpServer) {
  server.tool(
    "batch_update_tasks",
    "【提速神器】并发批量修改多条任务的属性（工时、指派人、截止日期、类型/子类型、关联需求等），每条均采用先查后合策略防止丢失未修改字段。",
    {
      concurrency: z.number().int().min(1).max(8).optional().default(4).describe("并发数，默认 4"),
      tasks: z
        .array(
          z.object({
            task_id: z.number().int().describe("任务 ID（必填）"),
            name: z.string().min(1).optional(),
            execution: z.number().int().optional(),
            type: z.enum(TASK_TYPE_VALUES).optional(),
            subtask_type: z.enum(SUBTASK_TYPE_VALUES).optional(),
            assignedTo: z.string().optional(),
            estimate: z.number().optional(),
            story: z.number().int().optional(),
            module: z.number().int().optional(),
            estStarted: z.string().optional(),
            deadline: z.string().optional(),
            pri: z.number().int().min(1).max(4).optional(),
            desc: z.string().optional(),
          })
        )
        .min(1)
        .describe("要批量修改的任务项列表"),
    },
    async ({ concurrency = 4, tasks }) => {
      try {
        const results = await mapWithConcurrency(tasks, concurrency, async (item) => {
          try {
            return await updateSingleTaskForBatch(item);
          } catch (err) {
            return {
              ok: false,
              id: item.task_id,
              error: err instanceof Error ? err.message : String(err),
            };
          }
        });
        const succeeded = results.filter((r) => r.ok).length;
        return zentaoOk({
          total: results.length,
          succeeded,
          failed: results.length - succeeded,
          items: results,
        });
      } catch (err) {
        return asError(err);
      }
    }
  );
}

/* ---------------------------------------------------------------------------
 * batch_set_task_type：批量只改任务类型/子类型
 * ------------------------------------------------------------------------- */

function registerBatchSetTaskType(server: McpServer) {
  server.tool(
    "batch_set_task_type",
    "【提速神器】并发批量纠正多条任务的任务类型(type)与子类型(subtask_type)，不触碰其它字段。支持两种传参：1) 传 task_ids + 统一的 type/subtask_type；2) 传逐条定制的 items 数组。",
    {
      task_ids: z.array(z.number().int()).optional().describe("批量任务 ID 列表（配合统一的 type/subtask_type 使用）"),
      type: z.enum(TASK_TYPE_VALUES).optional().describe("统一设置的任务类型（配合 task_ids 使用）"),
      subtask_type: z
        .enum(SUBTASK_TYPE_VALUES)
        .optional()
        .describe("统一设置的任务子类型：develfront=前端 / develback=后端（配合 task_ids 使用）"),
      items: z
        .array(
          z.object({
            task_id: z.number().int(),
            type: z.enum(TASK_TYPE_VALUES).optional(),
            subtask_type: z.enum(SUBTASK_TYPE_VALUES).optional(),
          })
        )
        .optional()
        .describe("逐条定制修改列表（与 task_ids 二选一）"),
      concurrency: z.number().int().min(1).max(8).optional().default(4).describe("并发数，默认 4"),
    },
    async ({ task_ids, type, subtask_type, items, concurrency = 4 }) => {
      try {
        const workList: Array<{ task_id: number; type?: TaskType; subtask_type?: SubtaskType }> =
          items && items.length > 0
            ? items
            : (task_ids ?? []).map((id) => ({ task_id: id, type, subtask_type }));

        if (workList.length === 0) {
          return asError(new Error("请提供 task_ids 或 items 任务列表"));
        }

        const results = await mapWithConcurrency(workList, concurrency, async (item) => {
          if (item.type === undefined && item.subtask_type === undefined) {
            return { ok: false, id: item.task_id, error: "缺少 type 或 subtask_type" };
          }
          try {
            const { detail, applied, notices } = await syncTaskFields(item.task_id, {
              type: item.type,
              subtask_type: item.subtask_type,
            });
            if (!detail) {
              return { ok: false, id: item.task_id, error: `无法读取任务 #${item.task_id}` };
            }
            return withNotices(
              {
                ok: true,
                id: item.task_id,
                name: detail.name,
                type: detail.type,
                type_label: TASK_TYPES[detail.type as TaskType] ?? detail.type,
                ttsubtasktype: detail.ttsubtasktype ?? null,
                applied,
              },
              notices
            );
          } catch (err) {
            return {
              ok: false,
              id: item.task_id,
              error: err instanceof Error ? err.message : String(err),
            };
          }
        });

        const succeeded = results.filter((r) => r.ok).length;
        return zentaoOk({
          total: results.length,
          succeeded,
          failed: results.length - succeeded,
          items: results,
        });
      } catch (err) {
        return asError(err);
      }
    }
  );
}
