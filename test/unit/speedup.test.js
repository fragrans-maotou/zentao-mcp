import { test } from "node:test";
import assert from "node:assert/strict";
import { connectMcp, readBody, startMockZentao } from "../helper.js";

function setupMockServer(handler) {
  return startMockZentao(async (req, res) => {
    if (req.method === "POST" && req.url === "/zentao/api.php/v1/tokens") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ token: "mock-token" }));
      return;
    }
    return handler(req, res);
  });
}

test("unit/speedup: MCP 服务端握手自动下发 instructions 避坑手册", { timeout: 15_000 }, async () => {
  const client = await connectMcp({
    ZENTAO_BASE: "http://127.0.0.1:9999/zentao",
  });
  try {
    const instructions = client.getInstructions();
    assert.ok(instructions && instructions.includes("batch_create_tasks"));
    assert.ok(instructions.includes("get_sprint_overview"));
    assert.ok(instructions.includes("95~98"));
  } finally {
    await client.close();
  }
});

test("unit/speedup: list_users 与 list_modules 支持关键词检索与内存缓存", { timeout: 15_000 }, async () => {
  let userHits = 0;
  let moduleHits = 0;

  const { server, base } = await setupMockServer(async (req, res) => {
    if (req.method === "GET" && req.url.startsWith("/zentao/api.php/v1/users")) {
      userHits += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          users: [
            { id: 1, account: "lihua", realname: "李华", role: "qa", pinyin: "lihua" },
            { id: 2, account: "zhangsan", realname: "张三", role: "pm", pinyin: "zhangsan" },
            { id: 3, account: "olduser", realname: "已离职", deleted: "1" },
          ],
        })
      );
      return;
    }

    if (req.method === "GET" && req.url.includes("tree-ajaxGetOptionMenu-48-story")) {
      moduleHits += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          "3045": "/教学管理中心/病例库",
          "3046": "/教学管理中心/教学资源管理",
        })
      );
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
    const u1 = await client.callTool({ name: "list_users", arguments: { keyword: "李华" } });
    assert.notEqual(u1.isError, true);
    const u1Data = JSON.parse(u1.content[0].text);
    assert.equal(u1Data.total, 2); // deleted 用户被过滤
    assert.equal(u1Data.matched, 1);
    assert.equal(u1Data.users[0].account, "lihua");

    // 第二次查询应命中 5 分钟缓存，不再请求禅道
    const u2 = await client.callTool({ name: "list_users", arguments: { keyword: "zhangsan" } });
    const u2Data = JSON.parse(u2.content[0].text);
    assert.equal(u2Data.users[0].realname, "张三");
    assert.equal(userHits, 1, "二次查询用户应命中内存缓存");

    // 模块查询（REST 404 后自动回退到 tree-ajaxGetOptionMenu 并缓存）
    const m1 = await client.callTool({
      name: "list_modules",
      arguments: { product_id: 48, keyword: "教学资源" },
    });
    assert.notEqual(m1.isError, true);
    const m1Data = JSON.parse(m1.content[0].text);
    assert.equal(m1Data.matched, 1);
    assert.equal(m1Data.modules[0].id, 3046);
    assert.equal(m1Data.modules[0].name, "教学资源管理");

    await client.callTool({
      name: "list_modules",
      arguments: { product_id: 48, keyword: "病例库" },
    });
    assert.equal(moduleHits, 1, "二次查询模块应命中内存缓存");
  } finally {
    await client.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("unit/speedup: list_stories 默认 compact=true 压缩长 HTML 并支持 keyword 过滤", { timeout: 15_000 }, async () => {
  const hugeHtml = "<p>" + "很长的需求描述文本".repeat(500) + "</p>";
  const { server, base } = await setupMockServer(async (req, res) => {
    if (req.method === "GET" && req.url.startsWith("/zentao/api.php/v1/products/48/stories")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          page: 1,
          total: 2,
          limit: 200,
          stories: [
            { id: 47536, title: "教学画板手工编排", status: "draft", spec: hugeHtml, verify: hugeHtml, pri: 2 },
            { id: 47537, title: "登录验证码优化", status: "active", spec: hugeHtml, verify: hugeHtml, pri: 3 },
          ],
        })
      );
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
    const res = await client.callTool({
      name: "list_stories",
      arguments: { product_id: 48, keyword: "教学画板" },
    });
    assert.notEqual(res.isError, true);
    const data = JSON.parse(res.content[0].text);
    assert.equal(data.matched, 1);
    assert.equal(data.stories[0].id, 47536);
    assert.equal(data.stories[0].spec, undefined, "compact 模式不应输出巨型 spec HTML");
    assert.ok(res.content[0].text.length < 500, "精简返回体积应远小于原始数据");
  } finally {
    await client.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("unit/speedup: list_execution_tasks 支持状态/指派人/需求/关键词筛选", { timeout: 15_000 }, async () => {
  const { server, base } = await setupMockServer(async (req, res) => {
    if (req.method === "GET" && req.url.startsWith("/zentao/api.php/v1/executions/1507/tasks")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          total: 3,
          tasks: [
            { id: 901, name: "前端画板开发", type: "devel", ttsubtasktype: "develfront", status: "doing", story: 47536, assignedTo: { account: "lihua" }, estimate: 8 },
            { id: 902, name: "后端接口开发", type: "devel", ttsubtasktype: "develback", status: "wait", story: 47536, assignedTo: "zhangsan", estimate: 6 },
            { id: 903, name: "回归测试", type: "test", status: "done", story: 47537, assignedTo: "lihua", estimate: 4 },
          ],
        })
      );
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
    const res = await client.callTool({
      name: "list_execution_tasks",
      arguments: { execution_id: 1507, assignedTo: "lihua", story: 47536 },
    });
    assert.notEqual(res.isError, true);
    const data = JSON.parse(res.content[0].text);
    assert.equal(data.matched, 1);
    assert.equal(data.tasks[0].id, 901);
    assert.equal(data.tasks[0].type_label, "开发");
    assert.equal(data.tasks[0].subtask_type_label, "前端");
  } finally {
    await client.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("unit/speedup: batch_create_tasks 自动补关联缺失需求并并发创建任务", { timeout: 20_000 }, async () => {
  let nextTaskId = 1000;
  let linkedBody = "";
  const createdNames = [];

  const { server, base } = await setupMockServer(async (req, res) => {
    // 迭代里原本只有需求 47536，缺 47537
    if (req.method === "GET" && req.url.startsWith("/zentao/api.php/v1/executions/1507/stories")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ total: 1, stories: [{ id: 47536, product: 48 }] }));
      return;
    }
    if (req.method === "GET" && req.url === "/zentao/api.php/v1/stories/47537") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: 47537, product: 48, title: "新需求" }));
      return;
    }
    if (req.method === "POST" && req.url.includes("/zentao/execution-linkStory-1507.json")) {
      linkedBody = await readBody(req);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ result: "success" }));
      return;
    }
    if (req.method === "POST" && req.url === "/zentao/api.php/v1/executions/1507/tasks") {
      const body = JSON.parse(await readBody(req));
      const id = ++nextTaskId;
      createdNames.push(body.name);
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id, name: body.name, type: body.type, story: body.story }));
      return;
    }
    if (req.method === "GET" && /^\/zentao\/api\.php\/v1\/tasks\/(\d+)$/.test(req.url)) {
      const id = Number(req.url.match(/(\d+)$/)[1]);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id,
          name: `任务-${id}`,
          execution: 1507,
          type: "devel",
          story: id === 1001 ? 47536 : 47537,
          estimate: 4,
        })
      );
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
    const res = await client.callTool({
      name: "batch_create_tasks",
      arguments: {
        execution: 1507,
        tasks: [
          { name: "任务A", type: "devel", story: 47536, estimate: 4, estStarted: "2026-12-10", deadline: "2026-12-12" },
          { name: "任务B", type: "devel", story: 47537, estimate: 4, estStarted: "2026-12-10", deadline: "2026-12-12" },
        ],
      },
    });
    assert.notEqual(res.isError, true);
    const data = JSON.parse(res.content[0].text);
    assert.equal(data.total, 2);
    assert.equal(data.succeeded, 2);
    assert.deepEqual(data.auto_linked_stories, [47537], "应自动发现并关联缺失的需求 47537");
    assert.ok(linkedBody.includes("47537"));
    assert.equal(createdNames.length, 2);
  } finally {
    await client.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("unit/speedup: batch_create_stories 批量建需求并一键关联到迭代", { timeout: 15_000 }, async () => {
  let nextStoryId = 50000;
  let linkBody = "";

  const { server, base } = await setupMockServer(async (req, res) => {
    if (req.method === "POST" && req.url === "/zentao/api.php/v1/stories") {
      const body = JSON.parse(await readBody(req));
      const id = ++nextStoryId;
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id, title: body.title, product: body.product, status: "draft", plan: body.plan }));
      return;
    }
    if (req.method === "POST" && req.url.includes("/zentao/execution-linkStory-1507.json")) {
      linkBody = await readBody(req);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ result: "success" }));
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
    const res = await client.callTool({
      name: "batch_create_stories",
      arguments: {
        product: 48,
        plan: 662,
        execution_id: 1507,
        stories: [
          { title: "批量需求1", spec: "描述1" },
          { title: "批量需求2", spec: "描述2" },
        ],
      },
    });
    assert.notEqual(res.isError, true);
    const data = JSON.parse(res.content[0].text);
    assert.equal(data.succeeded, 2);
    assert.equal(data.execution_linked, true);
    assert.ok(linkBody.includes("50001") && linkBody.includes("50002"));
  } finally {
    await client.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("unit/speedup: get_sprint_overview 一次并发返回执行全景（详情+需求+任务统计+5类评审）", { timeout: 15_000 }, async () => {
  const { server, base } = await setupMockServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/zentao/api.php/v1/executions/1507") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: 1507, name: "教学平台 V1.2", status: "doing", begin: "2026-12-01", end: "2026-12-20" }));
      return;
    }
    if (req.method === "GET" && req.url.startsWith("/zentao/api.php/v1/executions/1507/stories")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ stories: [{ id: 47536, title: "需求1", status: "active", spec: "很长正文" }] }));
      return;
    }
    if (req.method === "GET" && req.url.startsWith("/zentao/api.php/v1/executions/1507/tasks")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          tasks: [
            { id: 901, name: "前端开发", type: "devel", status: "doing", story: 47536, estimate: 8, consumed: 3, left: 5 },
            { id: 902, name: "后端开发", type: "devel", status: "done", story: 47536, estimate: 6, consumed: 6, left: 0 },
          ],
        })
      );
      return;
    }
    if (req.method === "GET" && req.url.includes("reviewreport-") && req.url.includes("list-1507.html")) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<table id="mytable_detail"><tfoot><tr><td>评审总结</td><td colspan="4">评审通过【1】个</td></tr></tfoot></table>`);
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
    const res = await client.callTool({
      name: "get_sprint_overview",
      arguments: { execution_id: 1507 },
    });
    assert.notEqual(res.isError, true);
    const data = JSON.parse(res.content[0].text);
    assert.equal(data.execution.name, "教学平台 V1.2");
    assert.equal(data.stories_total, 1);
    assert.equal(data.stories[0].spec, undefined);
    assert.equal(data.tasks_summary.total, 2);
    assert.equal(data.tasks_summary.by_status.doing, 1);
    assert.equal(data.tasks_summary.by_status.done, 1);
    assert.equal(data.tasks_summary.hours.estimate, 14);
    assert.equal(data.reviews_summary.length, 5);
  } finally {
    await client.close();
    await new Promise((resolve) => server.close(resolve));
  }
});
