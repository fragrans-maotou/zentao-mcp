import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { asError, zentaoApi, zentaoOk } from "../client.js";
import type { ZenTaoExecution, ZenTaoPagination, ZenTaoProject, ZenTaoStory } from "../types.js";
import { compactExecution, compactProject, compactStory, matchesKeyword } from "../utils.js";

export function registerProjectTools(server: McpServer) {
  registerListProjects(server);
  registerGetProject(server);
  registerListProjectExecutions(server);
  registerListProjectStories(server);
}

function registerListProjects(server: McpServer) {
  server.tool(
    "list_projects",
    "获取禅道项目列表（支持状态与关键词筛选，默认返回精简字段），便于快速定位项目 ID (project_id)。",
    {
      page: z.number().int().min(1).optional().default(1).describe("页码，默认 1"),
      limit: z.number().int().min(1).max(200).optional().default(50).describe("每页条数，默认 50"),
      status: z.string().optional().describe("按项目状态筛选，如 wait(未开始), doing(进行中), suspended(挂起), closed(关闭) 等"),
      keyword: z.string().optional().describe("按项目名称、代号或 ID 关键词筛选"),
      compact: z.boolean().optional().default(true).describe("是否返回精简字段（默认 true）"),
    },
    async ({ page = 1, limit = 50, status, keyword, compact = true }) => {
      try {
        const query: Record<string, unknown> = {
          page,
          limit: keyword ? Math.max(limit, 200) : limit,
        };
        if (status) query.status = status;

        const res = await zentaoApi<ZenTaoPagination<ZenTaoProject> | ZenTaoProject[]>("/projects", {
          query,
        });
        const raw: ZenTaoProject[] = Array.isArray(res) ? res : (res?.projects ?? []);
        const filtered = keyword
          ? raw.filter((p) => matchesKeyword(p as Record<string, unknown>, ["name", "code", "status"], keyword))
          : raw;
        const projects = compact ? filtered.map(compactProject) : filtered;
        return zentaoOk({
          page,
          total: Array.isArray(res) ? raw.length : Number(res?.total ?? raw.length),
          ...(keyword ? { matched: filtered.length } : {}),
          limit,
          projects,
        });
      } catch (err) {
        return asError(err);
      }
    }
  );
}

function registerGetProject(server: McpServer) {
  server.tool(
    "get_project",
    "根据项目 ID 获取单个禅道项目的详细信息（包含项目名称、代号、状态、负责人 PM、起止日期等）。",
    {
      project_id: z.number().int().describe("禅道项目 ID"),
    },
    async ({ project_id }) => {
      try {
        const res = await zentaoApi<ZenTaoProject>(`/projects/${project_id}`);
        return zentaoOk(res);
      } catch (err) {
        return asError(err);
      }
    }
  );
}

function registerListProjectExecutions(server: McpServer) {
  server.tool(
    "list_project_executions",
    "获取指定项目下的所有执行/迭代（Sprint/Execution）列表（支持关键词筛选，默认精简返回）。",
    {
      project_id: z.number().int().describe("所属项目 ID"),
      page: z.number().int().min(1).optional().default(1).describe("页码，默认 1"),
      limit: z.number().int().min(1).max(200).optional().default(50).describe("每页条数，默认 50"),
      keyword: z.string().optional().describe("按执行名称、代号或 ID 关键词筛选"),
      compact: z.boolean().optional().default(true).describe("是否返回精简字段（默认 true）"),
    },
    async ({ project_id, page = 1, limit = 50, keyword, compact = true }) => {
      try {
        const res = await zentaoApi<ZenTaoPagination<ZenTaoExecution> | ZenTaoExecution[]>(
          `/projects/${project_id}/executions`,
          { query: { page, limit: keyword ? Math.max(limit, 200) : limit } }
        );
        const raw: ZenTaoExecution[] = Array.isArray(res) ? res : (res?.executions ?? []);
        const filtered = keyword
          ? raw.filter((e) => matchesKeyword(e as Record<string, unknown>, ["name", "code", "status"], keyword))
          : raw;
        const executions = compact ? filtered.map(compactExecution) : filtered;
        return zentaoOk({
          project_id,
          page,
          total: Array.isArray(res) ? raw.length : Number(res?.total ?? raw.length),
          ...(keyword ? { matched: filtered.length } : {}),
          executions,
        });
      } catch (err) {
        return asError(err);
      }
    }
  );
}

function registerListProjectStories(server: McpServer) {
  server.tool(
    "list_project_stories",
    "获取指定项目关联的研发需求列表（支持关键词筛选，默认精简返回以节省 90% Token）。",
    {
      project_id: z.number().int().describe("所属项目 ID"),
      page: z.number().int().min(1).optional().default(1).describe("页码，默认 1"),
      limit: z.number().int().min(1).max(200).optional().default(50).describe("每页条数，默认 50"),
      keyword: z.string().optional().describe("按需求标题或 ID 关键词筛选"),
      compact: z.boolean().optional().default(true).describe("是否返回精简字段（默认 true）"),
    },
    async ({ project_id, page = 1, limit = 50, keyword, compact = true }) => {
      try {
        const res = await zentaoApi<ZenTaoPagination<ZenTaoStory> | ZenTaoStory[]>(
          `/projects/${project_id}/stories`,
          { query: { page, limit: keyword ? Math.max(limit, 200) : limit } }
        );
        const raw: ZenTaoStory[] = Array.isArray(res) ? res : (res?.stories ?? []);
        const filtered = keyword
          ? raw.filter((s) =>
              matchesKeyword(s as Record<string, unknown>, ["title", "keywords", "stage", "assignedTo"], keyword)
            )
          : raw;
        const stories = compact ? filtered.map(compactStory) : filtered;
        return zentaoOk({
          project_id,
          page,
          total: Array.isArray(res) ? raw.length : Number(res?.total ?? raw.length),
          ...(keyword ? { matched: filtered.length } : {}),
          stories,
        });
      } catch (err) {
        return asError(err);
      }
    }
  );
}
