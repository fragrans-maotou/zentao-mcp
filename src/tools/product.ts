import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { asError, zentaoApi, zentaoOk } from "../client.js";
import type { ZenTaoPagination, ZenTaoProduct } from "../types.js";
import { compactProduct, matchesKeyword } from "../utils.js";

export function registerProductTools(server: McpServer) {
  server.tool(
    "list_products",
    "获取禅道产品列表（支持关键词筛选，默认返回精简字段以节省上下文 Token），便于快速获取产品 ID (product)。",
    {
      page: z.number().int().min(1).optional().default(1).describe("页码，默认 1"),
      limit: z.number().int().min(1).max(200).optional().default(50).describe("每页条数，默认 50"),
      keyword: z.string().optional().describe("按产品名称、代号或 ID 关键词筛选"),
      compact: z.boolean().optional().default(true).describe("是否返回精简字段（默认 true）"),
    },
    async ({ page = 1, limit = 50, keyword, compact = true }) => {
      try {
        const res = await zentaoApi<ZenTaoPagination<ZenTaoProduct> | ZenTaoProduct[]>("/products", {
          query: { page, limit: keyword ? Math.max(limit, 200) : limit },
        });
        const raw: ZenTaoProduct[] = Array.isArray(res) ? res : (res?.products ?? []);
        const filtered = keyword
          ? raw.filter((p) => matchesKeyword(p, ["name", "code", "status"], keyword))
          : raw;
        const products = compact ? filtered.map(compactProduct) : filtered;
        return zentaoOk({
          page,
          total: Array.isArray(res) ? raw.length : Number(res?.total ?? raw.length),
          ...(keyword ? { matched: filtered.length } : {}),
          limit,
          products,
        });
      } catch (err) {
        return asError(err);
      }
    }
  );

  server.tool(
    "get_product",
    "根据产品 ID 获取单个禅道产品的详细信息。",
    {
      product_id: z.number().int().describe("禅道产品 ID"),
    },
    async ({ product_id }) => {
      try {
        const res = await zentaoApi<ZenTaoProduct>(`/products/${product_id}`);
        return zentaoOk(res);
      } catch (err) {
        return asError(err);
      }
    }
  );
}
