#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMcpServer, startHttpServer } from "./httpServer.js";
const args = process.argv.slice(2);
const portArgIdx = args.findIndex((a) => a === "--port" || a === "-p");
const cliPort = portArgIdx >= 0 && args[portArgIdx + 1] ? Number(args[portArgIdx + 1]) : undefined;
const useHttp = args.includes("--http") ||
    args.includes("--sse") ||
    cliPort !== undefined ||
    /^(http|sse)$/i.test((process.env.MCP_TRANSPORT ?? "").trim()) ||
    Boolean(process.env.MCP_HTTP_PORT);
if (useHttp) {
    process.env.MCP_TRANSPORT = "http";
    const handle = await startHttpServer({
        ...(cliPort !== undefined && Number.isFinite(cliPort) ? { port: cliPort } : {}),
    });
    console.error(`[zentao-mcp] 远程中心服务已启动: http://${handle.host}:${handle.port}\n` +
        `  - Streamable HTTP: http://${handle.host}:${handle.port}/mcp\n` +
        `  - SSE Endpoint:    http://${handle.host}:${handle.port}/sse\n` +
        `  - Health Check:    http://${handle.host}:${handle.port}/health`);
    const shutdown = async () => {
        await handle.close();
        process.exit(0);
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
}
else {
    const server = createMcpServer();
    await server.connect(new StdioServerTransport());
}
