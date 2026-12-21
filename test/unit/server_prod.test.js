import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { connectMcp, readBody, startMockZentao } from "../helper.js";
import { formatToZentaoDate } from "../../dist/storyPreserve.js";
import { getImageDataUrl } from "../../dist/tools/file.js";
import { startHttpServer } from "../../dist/httpServer.js";

test("unit/prod: REST 401 与 Web user-login 会话过期时自动清缓存重登并透明重试", { timeout: 20_000 }, async () => {
  let tokenVersion = 0;
  let storyGetAttempts = 0;
  let reviewListAttempts = 0;

  const { server, base } = await startMockZentao(async (req, res) => {
    if (req.method === "POST" && req.url === "/zentao/api.php/v1/tokens") {
      tokenVersion += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ token: `fresh-token-v${tokenVersion}` }));
      return;
    }

    // 1. 模拟 REST 接口第一次 Token 过期返回 401，重登换新 Token 后返回 200
    if (req.method === "GET" && req.url === "/zentao/api.php/v1/stories/101") {
      storyGetAttempts += 1;
      if (storyGetAttempts === 1) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Token expired" }));
        return;
      }
      assert.equal(req.headers["token"], "fresh-token-v2");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: 101, title: "自动重登成功需求", status: "active" }));
      return;
    }

    // 2. 模拟 Web 页面第一次会话过期返回 HTTP 200 + user-login 登录页，重登后返回正常报告表格
    if (req.method === "GET" && req.url.includes("reviewreport-reqlist-1507.html")) {
      reviewListAttempts += 1;
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      if (reviewListAttempts === 1) {
        res.end(`<script>self.location='/zentao/user-login-L3plbnRhby8=.html';</script>`);
        return;
      }
      assert.match(req.headers["cookie"] ?? "", /zentaosid=fresh-token-v3/);
      res.end(`
        <table id="mytable_detail">
          <thead><tr><th>模块</th><th>需求</th><th>预评审/同行评审</th><th>评审次数</th><th>最终评审意见</th></tr></thead>
          <tbody>
            <tr>
              <td>核心模块</td>
              <td><a href="/zentao/execution-storyView-101.html">#101 自动重登成功需求</a></td>
              <td><div class="alert-warning"><span class="action-actor">李华</span><span class="text-success">评审通过</span></div><div class="text-muted">通过</div></td>
              <td>1</td>
              <td></td>
            </tr>
          </tbody>
          <tfoot><tr><td>评审总结</td><td colspan="4">评审通过【1】个</td></tr></tfoot>
        </table>
      `);
      return;
    }

    res.writeHead(404);
    res.end();
  });

  const client = await connectMcp({
    ZENTAO_BASE: base,
    ZENTAO_ACCOUNT: "lihua",
    ZENTAO_PASSWORD: "secret",
  });

  try {
    // 第一次调用 get_story：初始拿到 v1 -> 遭遇 401 -> 自动重登拿到 v2 -> 重试成功
    const storyRes = await client.callTool({
      name: "get_story",
      arguments: { story_id: 101 },
    });
    assert.notEqual(storyRes.isError, true);
    assert.equal(storyGetAttempts, 2);
    const storyData = JSON.parse(storyRes.content[0].text);
    assert.equal(storyData.title, "自动重登成功需求");

    // 第二次调用 list_review_reports：v2 遭遇 user-login -> 自动重登拿到 v3 -> 重试成功
    const reviewRes = await client.callTool({
      name: "list_review_reports",
      arguments: { execution_id: 1507, type: "req" },
    });
    assert.notEqual(reviewRes.isError, true);
    assert.equal(reviewListAttempts, 2);
    const reviewData = JSON.parse(reviewRes.content[0].text);
    assert.equal(reviewData.reports[0].reviewed_total, 1);
  } finally {
    await client.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("unit/prod: formatToZentaoDate 固定按东八区 Asia/Shanghai 格式化 UTC 时间", () => {
  // 2026-10-13T02:34:25Z 对应北京时间 2026-10-13 10:34:25
  const formatted = formatToZentaoDate("2026-10-13T02:34:25.000Z");
  assert.equal(formatted, "2026-10-13 10:34:25");
  // 已是标准格式的原样保持
  assert.equal(formatToZentaoDate("2026-10-13 10:34:25"), "2026-10-13 10:34:25");
});

test("unit/prod: 图片上传支持远程模式禁用本地路径读取与大小上限拦截", () => {
  const prevDisable = process.env.ZENTAO_DISABLE_LOCAL_FILE;
  const prevMaxMb = process.env.ZENTAO_MAX_IMAGE_MB;
  try {
    process.env.ZENTAO_DISABLE_LOCAL_FILE = "true";
    assert.throws(
      () => getImageDataUrl("/etc/passwd.png", undefined),
      /已禁用读取服务器本地文件路径/
    );

    process.env.ZENTAO_DISABLE_LOCAL_FILE = "false";
    process.env.ZENTAO_MAX_IMAGE_MB = "0.001"; // ~1KB
    const hugeBase64 = "A".repeat(4000);
    assert.throws(
      () => getImageDataUrl(undefined, hugeBase64),
      /Base64 图片数据过大/
    );
  } finally {
    if (prevDisable === undefined) delete process.env.ZENTAO_DISABLE_LOCAL_FILE;
    else process.env.ZENTAO_DISABLE_LOCAL_FILE = prevDisable;
    if (prevMaxMb === undefined) delete process.env.ZENTAO_MAX_IMAGE_MB;
    else process.env.ZENTAO_MAX_IMAGE_MB = prevMaxMb;
  }
});

test("unit/prod: 远程 HTTP/SSE 中心服务器支持 /health、鉴权、Streamable HTTP、SSE 及多用户账号隔离", {
  timeout: 25_000,
}, async () => {
  const issuedTokens = [];
  const storyRequests = [];

  const { server: zentaoServer, base: zentaoBase } = await startMockZentao(async (req, res) => {
    if (req.method === "POST" && req.url === "/zentao/api.php/v1/tokens") {
      const body = JSON.parse(await readBody(req));
      const token = `token-for-${body.account}`;
      issuedTokens.push({ account: body.account, token });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ token }));
      return;
    }

    if (req.method === "GET" && req.url.startsWith("/zentao/api.php/v1/products/1")) {
      const token = req.headers["token"];
      storyRequests.push(token);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: 1, name: `Product seen by ${token}` }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  // 服务端只配置 ZENTAO_BASE，不配置任何默认 ZENTAO_ACCOUNT / ZENTAO_PASSWORD
  process.env.ZENTAO_BASE = zentaoBase;
  delete process.env.ZENTAO_ACCOUNT;
  delete process.env.ZENTAO_PASSWORD;

  const httpHandle = await startHttpServer({
    host: "127.0.0.1",
    port: 0,
    authToken: "mcp-secret-token",
  });

  const baseUrl = `http://127.0.0.1:${httpHandle.port}`;

  try {
    // 1. /health 健康检查无需鉴权即可访问
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.equal(healthJson.status, "ok");
    assert.equal(healthJson.service, "zentao-mcp");

    // 2. 未携带 MCP_AUTH_TOKEN 访问 /mcp 返回 401
    const unauthRes = await fetch(`${baseUrl}/mcp`, { method: "POST" });
    assert.equal(unauthRes.status, 401);

    // 3. 用户 A 通过 Streamable HTTP 连接（Header 指定自己的账号密码 user_a）
    const clientA = new Client({ name: "client-a", version: "1.0.0" });
    const transportA = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: {
        headers: {
          Authorization: "Bearer mcp-secret-token",
          "X-Zentao-Account": "user_a",
          "X-Zentao-Password": "pass_a",
        },
      },
    });
    await clientA.connect(transportA);

    // 4. 用户 B 通过传统 SSE 连接（URL 简写参数 ?account=user_b&password=pass_b）
    const clientB = new Client({ name: "client-b", version: "1.0.0" });
    const sseUrl = new URL(`${baseUrl}/sse?account=user_b&password=pass_b`);
    const transportB = new SSEClientTransport(sseUrl, {
      eventSourceInit: {
        fetch: (url, init) =>
          fetch(url, {
            ...init,
            headers: {
              ...(init?.headers ?? {}),
              Authorization: "Bearer mcp-secret-token",
            },
          }),
      },
      requestInit: {
        headers: {
          Authorization: "Bearer mcp-secret-token",
        },
      },
    });
    await clientB.connect(transportB);

    // 5. 用户 C 裸连 URL，在对话中调用 login 工具传入自己的账号密码
    const clientC = new Client({ name: "client-c", version: "1.0.0" });
    const transportC = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: {
        headers: {
          Authorization: "Bearer mcp-secret-token",
        },
      },
    });
    await clientC.connect(transportC);

    try {
      // 用户 C 未登录前直接调工具会收到清晰提示（引导配 Header/URL 或调用 login）
      const unloggedC = await clientC.callTool({ name: "get_product", arguments: { product_id: 1 } });
      assert.equal(unloggedC.isError, true);
      assert.match(unloggedC.content[0].text, /X-Zentao-Account|login/);

      // 用户 C 在会话中调用 login 登录自己的账号 user_c
      const loginC = await clientC.callTool({
        name: "login",
        arguments: { account: "user_c", password: "pass_c" },
      });
      assert.notEqual(loginC.isError, true);

      // 三个用户并发调用 get_product，验证三个用户的禅道 Token 完全隔离、互不串号
      const [resA, resB, resC] = await Promise.all([
        clientA.callTool({ name: "get_product", arguments: { product_id: 1 } }),
        clientB.callTool({ name: "get_product", arguments: { product_id: 1 } }),
        clientC.callTool({ name: "get_product", arguments: { product_id: 1 } }),
      ]);

      assert.notEqual(resA.isError, true);
      assert.notEqual(resB.isError, true);
      assert.notEqual(resC.isError, true);

      const prodA = JSON.parse(resA.content[0].text);
      const prodB = JSON.parse(resB.content[0].text);
      const prodC = JSON.parse(resC.content[0].text);

      assert.equal(prodA.name, "Product seen by token-for-user_a");
      assert.equal(prodB.name, "Product seen by token-for-user_b");
      assert.equal(prodC.name, "Product seen by token-for-user_c");
    } finally {
      await clientA.close().catch(() => {});
      await clientB.close().catch(() => {});
      await clientC.close().catch(() => {});
    }
  } finally {
    await httpHandle.close();
    await new Promise((resolve) => zentaoServer.close(resolve));
  }
});
