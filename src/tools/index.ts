import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerAuthTools } from "./auth.js";
import { registerPlanTools } from "./plan.js";
import { registerProductTools } from "./product.js";
import { registerProjectTools } from "./project.js";
import { registerExecutionTools } from "./execution.js";
import { registerStoryTools } from "./story.js";
import { registerTaskTools } from "./task.js";
import { registerFileTools } from "./file.js";
import { registerReviewReportTools } from "./reviewreport.js";
import { registerDestructiveTools } from "./destructive.js";
import { registerMetaTools } from "./meta.js";

export function registerTools(server: McpServer) {
  registerAuthTools(server);
  registerMetaTools(server);
  registerProductTools(server);
  registerProjectTools(server);
  registerExecutionTools(server);
  registerPlanTools(server);
  registerStoryTools(server);
  registerTaskTools(server);
  registerFileTools(server);
  registerReviewReportTools(server);
  registerDestructiveTools(server);
}


