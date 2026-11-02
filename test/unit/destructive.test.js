import { test } from "node:test";
import assert from "node:assert/strict";
import { connectMcp, startMockZentao } from "../helper.js";

/**
 * 删除工具一律禁用，不发任何请求。
 * 关闭和解除关联：不传 confirm 只预演；传 confirm=true 才执行。
 */
const CONFIRM_TOOLS = [
  { name: "close_story", args: { story_id: 101 } },
  { name: "close_task", args: { task_id: 202 } },
  { name: "unlink_story_from_execution", args: { execution_id: 303, story_id: 101 } },
];

const DELETE_TOOLS = [
  { name: "delete_story", args: { story_id: 101, confirm: true }, hint: "/story-view-101.html" },
  { name: "delete_task", args: { task_id: 202, confirm: true }, hint: "/task-view-202.html" },
  { name: "delete_execution", args: { execution_id: 303, confirm: true }, hint: "/execution-view-303.html" },
  { name: "delete_project", args: { project_id: 404, confirm: true }, hint: "/project-view-404.html" },
];

function mockEntityApi(req, res) {
  // 只读接口一律返回一个"存在"的对象
  res.writeHead(200, { "Content-Type": "application/json" });
  if (req.url.includes("/stories/")) {
    res.end(JSON.stringify({ id: 101, title: "示例需求", status: "active", deleted: false }));
    return;
  }
  if (req.url.includes("/tasks/")) {
    res.end(JSON.stringify({ id: 202, name: "示例任务", status: "wait", deleted: false }));
    return;
  }
  res.end(JSON.stringify({ id: 303, name: "示例执行", status: "doing", deleted: false }));
}

test("unit/safety: 删除工具即使 confirm=true 也只拦截，不向禅道发请求", { timeout: 15_000 }, async () => {
  const requests = [];

  const { server, base } = await startMockZentao(async (req, res) => {
    if (!(req.method === "POST" && req.url.includes("/api.php/v1/tokens"))) {
      requests.push(`${req.method} ${req.url}`);
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ token: "mock-token" }));
  });

  const client = await connectMcp({
    ZENTAO_BASE: base,
    ZENTAO_ACCOUNT: "test_user",
    ZENTAO_PASSWORD: "test_password",
  });

  try {
    for (const item of DELETE_TOOLS) {
      const res = await client.callTool({ name: item.name, arguments: item.args });
      assert.notEqual(res.isError, true, `${item.name} 应返回拦截说明`);
      const body = JSON.parse(res.content[0].text);
      assert.equal(body.safetyBlocked, true, `${item.name} 应标记为已禁用`);
      assert.equal(body.executed, false);
      assert.match(body.message, /安全保护拦截/);
      assert.ok(String(body.webHint).endsWith(item.hint), `${item.name} 应给出页面地址`);
    }
    assert.deepEqual(requests, [], "删除工具不能向禅道发任何请求");
  } finally {
    await client.close();
    server.close();
  }
});

test("unit/safety: 不传 confirm 时关闭和解除关联只预演，不发任何写请求", { timeout: 15_000 }, async () => {
  const writes = [];

  const { server, base } = await startMockZentao(async (req, res) => {
    if (req.method === "POST" && req.url.includes("/api.php/v1/tokens")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ token: "mock-token" }));
      return;
    }
    if (req.method !== "GET") writes.push(`${req.method} ${req.url}`);
    mockEntityApi(req, res);
  });

  const client = await connectMcp({
    ZENTAO_BASE: base,
    ZENTAO_ACCOUNT: "test_user",
    ZENTAO_PASSWORD: "test_password",
  });

  try {
    for (const item of CONFIRM_TOOLS) {
      const res = await client.callTool({ name: item.name, arguments: item.args });
      assert.notEqual(res.isError, true, `${item.name} 预演阶段不应报错`);

      const body = JSON.parse(res.content[0].text);
      assert.equal(body.executed, false, `${item.name} 预演阶段不能标记为已执行`);
      assert.equal(body.confirm_required, true, `${item.name} 应要求 confirm`);
      assert.match(body.warning, /不可逆/);
    }

    assert.deepEqual(writes, [], "预演阶段绝不能发出任何 DELETE/POST 写请求");
  } finally {
    await client.close();
    server.close();
  }
});

test("unit/safety: close_story 要回查 status=closed，登录跳转不算成功", { timeout: 15_000 }, async () => {
  let posts = 0;

  const { server, base } = await startMockZentao(async (req, res) => {
    if (req.method === "POST" && req.url.includes("/api.php/v1/tokens")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ token: "mock-token" }));
      return;
    }
    if (req.url.includes("story-close-101.html") && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<form id="dataform"><input type="hidden" name="uid" value="u1" /></form>`);
      return;
    }
    if (req.url.includes("story-close-101.html") && req.method === "POST") {
      posts += 1;
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        posts === 1
          ? `<script>parent.location='/zentao/user-login.html';</script>`
          : `<script>parent.parent.$.closeModal();</script>`
      );
      return;
    }
    if (req.method === "GET" && req.url.includes("/api.php/v1/stories/101")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: 101,
          title: "示例需求",
          status: posts >= 2 ? "closed" : "active",
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const client = await connectMcp({
    ZENTAO_BASE: base,
    ZENTAO_ACCOUNT: "test_user",
    ZENTAO_PASSWORD: "test_password",
  });

  try {
    const login = await client.callTool({
      name: "close_story",
      arguments: { story_id: 101, confirm: true },
    });
    const loginBody = JSON.parse(login.content[0].text);
    assert.equal(loginBody.executed, false);
    assert.match(loginBody.message, /登录/);

    const closed = await client.callTool({
      name: "close_story",
      arguments: { story_id: 101, confirm: true },
    });
    const closedBody = JSON.parse(closed.content[0].text);
    assert.equal(closedBody.executed, true);
    assert.equal(closedBody.message, "需求已关闭");
  } finally {
    await client.close();
    server.close();
  }
});

test("unit/safety: unlink 回查关联还在时不能报已解除", { timeout: 15_000 }, async () => {
  const { server, base } = await startMockZentao(async (req, res) => {
    if (req.method === "POST" && req.url.includes("/api.php/v1/tokens")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ token: "mock-token" }));
      return;
    }
    if (req.method === "DELETE" && req.url.includes("/api.php/v1/executions/303/stories/101")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: "success" }));
      return;
    }
    if (req.method === "GET" && req.url.includes("/api.php/v1/executions/303/stories")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ total: 1, stories: [{ id: 101, title: "仍在" }] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const client = await connectMcp({
    ZENTAO_BASE: base,
    ZENTAO_ACCOUNT: "test_user",
    ZENTAO_PASSWORD: "test_password",
  });

  try {
    const res = await client.callTool({
      name: "unlink_story_from_execution",
      arguments: { execution_id: 303, story_id: 101, confirm: true },
    });
    const body = JSON.parse(res.content[0].text);
    assert.equal(body.executed, false);
    assert.match(body.message, /仍在该执行的关联列表中/);
  } finally {
    await client.close();
    server.close();
  }
});
