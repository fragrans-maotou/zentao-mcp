import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { asError, postZentaoForm, zentaoApi, zentaoOk } from "../client.js";
import type { ZenTaoExecution, ZenTaoPagination, ZenTaoStory } from "../types.js";
import { compactExecution, compactStory, mapWithConcurrency, matchesKeyword } from "../utils.js";

export function registerExecutionTools(server: McpServer) {
  registerLinkStoryToExecution(server);
  registerListExecutions(server);
  registerGetExecution(server);
  registerListExecutionStories(server);
}

/**
 * 公共关联需求到执行的函数（供 link_story_to_execution、batch_create_stories、batch_create_tasks 复用）。
 * 自动并发补全缺失的 product ID 映射。
 */
export async function linkStoriesToExecutionCore(
  execution_id: number,
  story_ids: number[],
  inputProducts?: Record<string, number>
): Promise<{
  story_ids: number[];
  products: Record<string, number>;
  result: unknown;
}> {
  const uniqueIds = [...new Set(story_ids.filter((id) => Number.isInteger(id) && id > 0))];
  if (uniqueIds.length === 0) {
    throw new Error("请至少提供一个要关联的需求 ID");
  }

  const productMap: Record<string, number> = { ...(inputProducts ?? {}) };
  const missingIds = uniqueIds.filter((sid) => productMap[String(sid)] === undefined);

  if (missingIds.length > 0) {
    await mapWithConcurrency(missingIds, 6, async (sid) => {
      try {
        const storyDetail = await zentaoApi<ZenTaoStory>(`/stories/${sid}`);
        if (storyDetail?.product) {
          productMap[String(sid)] = storyDetail.product;
        }
      } catch {
        /* 查不到时继续尝试 */
      }
    });
  }

  const formData: Record<string, unknown> = {
    stories: uniqueIds,
    products: productMap,
  };

  let linkResult: unknown;
  try {
    linkResult = await postZentaoForm(`/execution-linkStory-${execution_id}.json`, formData);
  } catch {
    try {
      linkResult = await postZentaoForm(
        `/index.php?m=execution&f=linkStory&executionID=${execution_id}`,
        formData
      );
    } catch {
      try {
        linkResult = await zentaoApi(`/executions/${execution_id}/stories`, {
          method: "POST",
          body: {
            stories: uniqueIds,
            products: productMap,
          },
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`关联需求到执行 #${execution_id} 失败：${msg}`);
      }
    }
  }

  return { story_ids: uniqueIds, products: productMap, result: linkResult };
}

function registerLinkStoryToExecution(server: McpServer) {
  server.tool(
    "link_story_to_execution",
    "将已创建的需求关联到项目执行/迭代（Execution）中。对应禅道 execution 模块的 linkStory 方法。支持批量关联需求，自动并发补全每个需求所属的产品 ID (products)，通过 Web 会话提交关联并记录 linked2execution 动态。",
    {
      execution_id: z.number().int().describe("目标执行/迭代 ID（例如 1507）"),
      story_ids: z
        .union([z.array(z.number().int()), z.number().int()])
        .describe("要关联的需求 ID，支持单个数字或数字数组（例如 [47536, 47537]）"),
      products: z
        .record(z.string(), z.number().int())
        .optional()
        .describe("每个需求所属的产品 ID 映射，例如 {\"47536\": 48}。若不传，工具将自动并发查询每个需求的 product ID 智能填充"),
    },
    async ({ execution_id, story_ids, products: inputProducts }) => {
      try {
        const storiesList = Array.isArray(story_ids) ? story_ids : [story_ids];
        if (storiesList.length === 0) {
          return asError(new Error("请至少提供一个要关联的需求 ID"));
        }

        const linked = await linkStoriesToExecutionCore(execution_id, storiesList, inputProducts);

        // 回查执行需求总数与精简摘要，避免把整张迭代需求 HTML 塞爆上下文
        let storiesSummary: { total: number; stories: Record<string, unknown>[] } | undefined;
        try {
          const latest = await zentaoApi<ZenTaoPagination<ZenTaoStory> | ZenTaoStory[]>(
            `/executions/${execution_id}/stories`
          );
          const raw = Array.isArray(latest) ? latest : (latest?.stories ?? []);
          storiesSummary = {
            total: Array.isArray(latest) ? raw.length : Number(latest?.total ?? raw.length),
            stories: raw.map(compactStory),
          };
        } catch {}

        return zentaoOk({
          success: true,
          message: `已成功将需求 [${linked.story_ids.join(", ")}] 关联到执行/迭代 #${execution_id}`,
          execution_id,
          story_ids: linked.story_ids,
          products: linked.products,
          result: linked.result,
          ...(storiesSummary ? { storiesInExecution: storiesSummary } : {}),
        });
      } catch (err) {
        return asError(err);
      }
    }
  );
}

function registerListExecutions(server: McpServer) {
  server.tool(
    "list_executions",
    "获取执行/迭代列表（支持按项目 ID、状态与关键词筛选），默认返回精简摘要以节省上下文 Token。",
    {
      project_id: z.number().int().optional().describe("所属项目 ID（可选，传则查询指定项目下的执行）"),
      page: z.number().int().min(1).optional().default(1).describe("页码，默认 1"),
      limit: z.number().int().min(1).max(200).optional().default(50).describe("每页条数，默认 50"),
      status: z.string().optional().describe("按状态筛选，如 wait(未开始), doing(进行中), suspended(已挂起), closed(已关闭) 等"),
      keyword: z.string().optional().describe("按执行名称、代号或 ID 关键词筛选"),
      compact: z.boolean().optional().default(true).describe("是否返回精简字段（默认 true，大幅减少 Token 消耗）"),
    },
    async ({ project_id, page = 1, limit = 50, status, keyword, compact = true }) => {
      try {
        const query: Record<string, unknown> = { page, limit: keyword ? Math.max(limit, 100) : limit };
        if (status) query.status = status;

        const path = project_id ? `/projects/${project_id}/executions` : "/executions";
        const res = await zentaoApi<ZenTaoPagination<ZenTaoExecution> | ZenTaoExecution[]>(path, { query });
        const raw: ZenTaoExecution[] = Array.isArray(res) ? res : (res?.executions ?? []);
        const filtered = keyword
          ? raw.filter((e) => matchesKeyword(e as Record<string, unknown>, ["name", "code", "status"], keyword))
          : raw;
        const list = compact ? filtered.map(compactExecution) : filtered;

        return zentaoOk({
          page,
          total: Array.isArray(res) ? raw.length : Number(res?.total ?? raw.length),
          ...(keyword ? { matched: filtered.length } : {}),
          limit,
          executions: list,
        });
      } catch (err) {
        return asError(err);
      }
    }
  );
}

function registerGetExecution(server: McpServer) {
  server.tool(
    "get_execution",
    "根据执行 ID 获取单个执行/迭代（Sprint/Execution）的详细信息，包含所属项目、名称、状态、起止日期等。",
    {
      execution_id: z.number().int().describe("执行 ID"),
    },
    async ({ execution_id }) => {
      try {
        const res = await zentaoApi<ZenTaoExecution>(`/executions/${execution_id}`);
        return zentaoOk(res);
      } catch (err) {
        return asError(err);
      }
    }
  );
}

function registerListExecutionStories(server: McpServer) {
  server.tool(
    "list_execution_stories",
    "获取指定执行/迭代下已关联的研发需求列表（支持关键词、状态筛选，默认返回精简字段以节省 90% Token）。",
    {
      execution_id: z.number().int().describe("执行/迭代 ID"),
      page: z.number().int().min(1).optional().default(1).describe("页码，默认 1"),
      limit: z.number().int().min(1).max(200).optional().default(50).describe("每页条数，默认 50"),
      status: z.string().optional().describe("按需求状态筛选（如 active, draft, changed, closed）"),
      keyword: z.string().optional().describe("按需求标题或 ID 关键词筛选"),
      compact: z.boolean().optional().default(true).describe("是否返回精简字段（默认 true，不含长 HTML 正文；需要正文请用 get_story 或设 false）"),
    },
    async ({ execution_id, page = 1, limit = 50, status, keyword, compact = true }) => {
      try {
        const res = await zentaoApi<ZenTaoPagination<ZenTaoStory> | ZenTaoStory[]>(
          `/executions/${execution_id}/stories`,
          { query: { page, limit: keyword || status ? Math.max(limit, 200) : limit } }
        );
        const raw: ZenTaoStory[] = Array.isArray(res) ? res : (res?.stories ?? []);
        let filtered = raw;
        if (status) filtered = filtered.filter((s) => String(s.status ?? "") === status);
        if (keyword) {
          filtered = filtered.filter((s) =>
            matchesKeyword(s as Record<string, unknown>, ["title", "keywords", "stage", "assignedTo"], keyword)
          );
        }
        const stories = compact ? filtered.map(compactStory) : filtered;
        return zentaoOk({
          execution_id,
          page,
          total: Array.isArray(res) ? raw.length : Number(res?.total ?? raw.length),
          ...(keyword || status ? { matched: filtered.length } : {}),
          stories,
        });
      } catch (err) {
        return asError(err);
      }
    }
  );
}
