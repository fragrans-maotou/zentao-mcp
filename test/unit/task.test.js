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

test("unit/task: create_task 成功创建任务并回查完整详情", { timeout: 15_000 }, async () => {
  const captured = { post: null, get: null };
  const { server, base } = await setupMockServer(async (req, res) => {
    if (req.method === "POST" && req.url === "/zentao/api.php/v1/executions/10/tasks") {
      captured.post = {
        method: req.method,
        url: req.url,
        body: JSON.parse(await readBody(req)),
      };
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: 201, status: "success" }));
      return;
    }

    if (req.method === "GET" && req.url === "/zentao/api.php/v1/tasks/201") {
      captured.get = { method: req.method, url: req.url };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: 201,
          name: "实现禅道任务MCP工具",
          execution: 10,
          executionID: 10,
          type: "devel",
          story: 55,
          assignedTo: "admin",
          estimate: 6,
          pri: 1,
          status: "wait",
          deadline: "2026-10-20",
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
    const result = await client.callTool({
      name: "create_task",
      arguments: {
        execution: 10,
        name: "实现禅道任务MCP工具",
        type: "devel",
        story: 55,
        assignedTo: "admin",
        estimate: 6,
        pri: 1,
        deadline: "2026-10-20",
      },
    });

    assert.notEqual(result.isError, true);
    assert.ok(captured.post);
    assert.equal(captured.post.url, "/zentao/api.php/v1/executions/10/tasks");
    assert.equal(captured.post.body.name, "实现禅道任务MCP工具");
    assert.equal(captured.post.body.story, 55);
    assert.equal(captured.post.body.execution, undefined);
    assert.equal(captured.post.body.executionID, undefined);
    assert.equal(captured.post.body.estimate, 6);

    const text = result.content[0].text;
    const task = JSON.parse(text);
    assert.equal(task.id, 201);
    assert.equal(task.name, "实现禅道任务MCP工具");
    assert.equal(task.execution, 10);
    assert.equal(task.story, 55);
  } finally {
    await client.close();
    server.close();
  }
});

test("unit/task: get_task 获取任务详情", { timeout: 15_000 }, async () => {
  const { server, base } = await setupMockServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/zentao/api.php/v1/tasks/301") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: 301,
          name: "编写单元测试与接口集成",
          execution: 12,
          type: "test",
          story: 88,
          status: "doing",
          pri: 2,
          estimate: 4,
          consumed: 2,
          left: 2,
          assignedTo: { account: "tester1", realname: "测试员" },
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
    const result = await client.callTool({
      name: "get_task",
      arguments: { task_id: 301 },
    });

    assert.notEqual(result.isError, true);
    const text = result.content[0].text;
    const task = JSON.parse(text);
    assert.equal(task.id, 301);
    assert.equal(task.name, "编写单元测试与接口集成");
    assert.equal(task.execution, 12);
    assert.equal(task.story, 88);
  } finally {
    await client.close();
    server.close();
  }
});

test("unit/task: update_task 更新任务属性时自动保留未修改的执行(execution)、需求(story)等字段并全量返回", {
  timeout: 15_000,
}, async () => {
  const currentTaskData = {
    id: 501,
    name: "原任务标题",
    execution: 15,
    executionID: 15,
    type: "devel",
    story: 99,
    module: 4,
    pri: 3,
    estimate: 5,
    assignedTo: { account: "dev_user", realname: "研发" },
    desc: "原本的任务详细描述",
    estStarted: "2026-10-15",
    deadline: "2026-10-18",
  };

  let getCallCount = 0;
  let putBody = null;

  const { server, base } = await setupMockServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/zentao/api.php/v1/tasks/501") {
      getCallCount++;
      res.writeHead(200, { "Content-Type": "application/json" });
      if (getCallCount === 1) {
        res.end(JSON.stringify(currentTaskData));
      } else {
        res.end(
          JSON.stringify({
            ...currentTaskData,
            ...putBody,
            id: 501,
          })
        );
      }
      return;
    }

    if (req.method === "PUT" && req.url === "/zentao/api.php/v1/tasks/501") {
      putBody = JSON.parse(await readBody(req));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "success" }));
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
    // 仅修改工时 estimate 与优先级 pri，未修改 execution、story、module、assignedTo
    const result = await client.callTool({
      name: "update_task",
      arguments: {
        task_id: 501,
        estimate: 10,
        pri: 1,
      },
    });

    assert.notEqual(result.isError, true);
    assert.ok(putBody, "应当发送 PUT 请求");

    // 验证原有字段被完整保留并提交，防止被禅道清空
    assert.equal(putBody.execution, 15, "原有 execution 应当完整保留");
    assert.equal(putBody.executionID, 15, "原有 executionID 应当完整保留");
    assert.equal(putBody.story, 99, "原有 story 应当完整保留");
    assert.equal(putBody.module, 4, "原有 module 应当完整保留");
    assert.equal(putBody.name, "原任务标题", "原有 name 应当完整保留");
    assert.equal(putBody.type, "devel", "原有 type 应当完整保留");
    assert.equal(putBody.assignedTo, "dev_user", "原有 assignedTo 应当规范化提取账号保留");

    // 验证更新字段已生效
    assert.equal(putBody.estimate, 10, "修改后的工时应当生效");
    assert.equal(putBody.pri, 1, "修改后的优先级应当生效");

    // 验证全量返回了完整详情
    const task = JSON.parse(result.content[0].text);
    assert.equal(task.id, 501);
    assert.equal(task.estimate, 10);
    assert.equal(task.pri, 1);
    assert.equal(task.execution, 15);
    assert.equal(task.story, 99);
    assert.equal(task.module, 4);
  } finally {
    await client.close();
    server.close();
  }
});

test("unit/task: update_task 参数为空时提示拦截", { timeout: 15_000 }, async () => {
  const { server, base } = await setupMockServer(async (req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({}));
  });

  const client = await connectMcp({
    ZENTAO_BASE: base,
    ZENTAO_ACCOUNT: "test_user",
    ZENTAO_PASSWORD: "test_password",
  });

  try {
    const result = await client.callTool({
      name: "update_task",
      arguments: { task_id: 123 },
    });

    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /请至少提供一个要编辑修改的任务字段/);
  } finally {
    await client.close();
    server.close();
  }
});

test("unit/task: update_task 读取当前任务失败时中止更新", { timeout: 15_000 }, async () => {
  const { server, base } = await setupMockServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/zentao/api.php/v1/tasks/999") {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "任务不存在" }));
      return;
    }
    res.writeHead(500);
    res.end();
  });

  const client = await connectMcp({
    ZENTAO_BASE: base,
    ZENTAO_ACCOUNT: "test_user",
    ZENTAO_PASSWORD: "test_password",
  });

  try {
    const result = await client.callTool({
      name: "update_task",
      arguments: { task_id: 999, name: "新名称" },
    });

    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /无法读取任务 #999 的当前详情/);
  } finally {
    await client.close();
    server.close();
  }
});

/* ---------------------------------------------------------------------------
 * 任务类型 / 任务子类型
 *
 * ttsubtasktype 在 REST 接口上是「假成功」：POST 创建时传被静默丢弃，
 * PUT 返回 ok 但值不变。只能读 task-edit 表单 → 覆盖字段 → 原样提交回去。
 * 下面两个用例锁住这条通道：必须带 uid、必须保留其它字段、提交后要回查。
 * ------------------------------------------------------------------------- */
const EDIT_FORM_HTML = `<!DOCTYPE html><html><body>
<input type='text' name='name' value='HEADER' />
<form method='post' enctype='multipart/form-data' target='hiddenwin' id='dataform'>
<input type='hidden' name='uid' value='abc123' />
<input type='hidden' name='color' value='' />
<input type='text' name='name' value='任务A' />
<input type='text' name='estimate' value='6' />
<select name='type'>
  <option value=''></option>
  <option value='devel' selected='selected'>开发</option>
  <option value='test'>测试</option>
</select>
<select name='ttsubtasktype'>
  <option value=''></option>
  <option value='develfront' selected='selected'>前端</option>
  <option value='develback'>后端</option>
</select>
<textarea name='desc'>原描述</textarea>
<input type='submit' value='保存' />
</form>
<script><input name="name" value="" /><input name="estimate" value="0" /></script>
<!--${"padding".repeat(300)}-->
</body></html>`;

test("unit/task: create_task 传 subtask_type 时走 Web 编辑表单回填并回查确认", { timeout: 20_000 }, async () => {
  let webPosted = null;
  let storedSubtype = "";

  const { server, base } = await setupMockServer(async (req, res) => {
    if (req.method === "POST" && req.url === "/zentao/api.php/v1/executions/20/tasks") {
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: 601, status: "success" }));
      return;
    }

    if (req.method === "GET" && req.url.startsWith("/zentao/task-edit-601.html")) {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(EDIT_FORM_HTML);
      return;
    }

    if (req.method === "POST" && req.url.startsWith("/zentao/task-edit-601.html")) {
      webPosted = new URLSearchParams(await readBody(req));
      storedSubtype = webPosted.get("ttsubtasktype") ?? "";
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("<script>parent.location='/zentao/task-view-601.html';</script>");
      return;
    }

    if (req.method === "GET" && req.url === "/zentao/api.php/v1/tasks/601") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: 601,
          name: "任务A",
          execution: 20,
          type: "devel",
          ttsubtasktype: storedSubtype,
          estimate: 6,
          pri: 3,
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
    const result = await client.callTool({
      name: "create_task",
      arguments: {
        execution: 20,
        name: "任务A",
        type: "devel",
        subtask_type: "develfront",
        estimate: 6,
        deadline: "2026-11-10",
      },
    });

    assert.notEqual(result.isError, true);
    assert.ok(webPosted, "子类型未生效时应当走 Web 编辑表单回填");

    // uid 是禅道编辑页的必带隐藏字段，漏了会被判非法请求
    assert.equal(webPosted.get("uid"), "abc123", "必须带上原表单的 uid");
    // 页头和 script 里的同名控件不能混进提交
    assert.deepEqual(webPosted.getAll("name"), ["任务A"]);
    assert.equal(webPosted.get("desc"), "原描述");
    assert.deepEqual(webPosted.getAll("estimate"), ["6"]);
    assert.equal(webPosted.get("type"), "devel");
    // 目标字段被覆盖
    assert.equal(webPosted.get("ttsubtasktype"), "develfront");

    const task = JSON.parse(result.content[0].text);
    assert.equal(task.id, 601);
    assert.equal(task.ttsubtasktype, "develfront", "回查应返回真实生效的子类型");
    assert.equal(task.type_label, "开发");
    assert.equal(task.notices, undefined, "落库成功时不应有提示");
  } finally {
    await client.close();
    server.close();
  }
});

test("unit/task: set_task_type 只改子类型时不发送 PUT，不动其它字段", { timeout: 20_000 }, async () => {
  let putCount = 0;
  let webPosted = null;
  let storedSubtype = "develfront";

  const { server, base } = await setupMockServer(async (req, res) => {
    if (req.method === "PUT" && req.url === "/zentao/api.php/v1/tasks/701") {
      putCount++;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "success" }));
      return;
    }

    if (req.method === "GET" && req.url === "/zentao/api.php/v1/tasks/701") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: 701,
          name: "历史任务",
          execution: 30,
          type: "devel",
          ttsubtasktype: storedSubtype,
          estimate: 8,
          pri: 2,
        })
      );
      return;
    }

    if (req.method === "GET" && req.url.startsWith("/zentao/task-edit-701.html")) {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(EDIT_FORM_HTML);
      return;
    }

    if (req.method === "POST" && req.url.startsWith("/zentao/task-edit-701.html")) {
      webPosted = new URLSearchParams(await readBody(req));
      storedSubtype = webPosted.get("ttsubtasktype") ?? "";
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("<script>parent.location='/zentao/task-view-701.html';</script>");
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
    const result = await client.callTool({
      name: "set_task_type",
      arguments: { task_id: 701, subtask_type: "develback" },
    });

    assert.notEqual(result.isError, true);
    assert.equal(putCount, 0, "只改子类型时不应发送 PUT 请求");
    assert.ok(webPosted, "应当走 Web 编辑表单");
    assert.equal(webPosted.get("ttsubtasktype"), "develback");

    const task = JSON.parse(result.content[0].text);
    assert.equal(task.id, 701);
    assert.equal(task.ttsubtasktype, "develback");
    assert.equal(task.subtask_type_label, "后端");
    assert.equal(task.name, "历史任务");
  } finally {
    await client.close();
    server.close();
  }
});

test("unit/task: set_task_type 参数全空时拦截", { timeout: 15_000 }, async () => {
  const { server, base } = await setupMockServer(async (req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({}));
  });

  const client = await connectMcp({
    ZENTAO_BASE: base,
    ZENTAO_ACCOUNT: "test_user",
    ZENTAO_PASSWORD: "test_password",
  });

  try {
    const result = await client.callTool({
      name: "set_task_type",
      arguments: { task_id: 801 },
    });

    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /请至少提供 type 或 subtask_type/);
  } finally {
    await client.close();
    server.close();
  }
});

test("unit/task: create_task 关联需求未生效时给出可执行的提示", { timeout: 20_000 }, async () => {
  const { server, base } = await setupMockServer(async (req, res) => {
    if (req.method === "POST" && req.url === "/zentao/api.php/v1/executions/40/tasks") {
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: 901, status: "success" }));
      return;
    }

    // 编辑页的需求下拉里没有 999 —— 说明该需求还没关联到执行
    if (req.method === "GET" && req.url.startsWith("/zentao/task-edit-901.html")) {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(EDIT_FORM_HTML);
      return;
    }

    if (req.method === "GET" && req.url === "/zentao/api.php/v1/tasks/901") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: 901,
          name: "任务B",
          execution: 40,
          type: "devel",
          ttsubtasktype: "develfront",
          story: 0,
          estimate: 4,
          pri: 3,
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
    const result = await client.callTool({
      name: "create_task",
      arguments: {
        execution: 40,
        name: "任务B",
        type: "devel",
        subtask_type: "develfront",
        story: 999,
        estimate: 4,
        estStarted: "2026-10-30",
        deadline: "2026-11-02",
      },
    });

    assert.notEqual(result.isError, true);
    const task = JSON.parse(result.content[0].text);
    assert.equal(task.id, 901);
    assert.ok(Array.isArray(task.notices) && task.notices.length > 0, "应当给出提示");
    assert.match(
      task.notices.join(" "),
      /关联需求 #999 未生效.*关联需求/,
      "应提示需求还没关联到执行，并指出先去做关联需求"
    );
    // 类型字段本身是对的，不应该被误报
    assert.equal(task.type, "devel");
    assert.equal(task.ttsubtasktype, "develfront");
  } finally {
    await client.close();
    server.close();
  }
});

test("unit/task: 无关的 400 不能改写成必填字段缺失", { timeout: 15_000 }, async () => {
  const { server, base } = await setupMockServer(async (req, res) => {
    if (req.method === "POST" && req.url === "/zentao/api.php/v1/executions/10/tasks") {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "没有权限访问该执行" }));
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
    const result = await client.callTool({
      name: "create_task",
      arguments: {
        execution: 10,
        name: "任务",
        estimate: 1,
        estStarted: "2026-11-01",
        deadline: "2026-11-02",
      },
    });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /没有权限/);
    assert.doesNotMatch(result.content[0].text, /四项齐全/);
  } finally {
    await client.close();
    server.close();
  }
});

test("unit/task: 创建未返回 ID 时指向 get_task，标签跟随实际落库值", { timeout: 20_000 }, async () => {
  const { server, base } = await setupMockServer(async (req, res) => {
    if (req.method === "POST" && req.url === "/zentao/api.php/v1/executions/11/tasks") {
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "success" }));
      return;
    }
    if (req.method === "POST" && req.url === "/zentao/api.php/v1/executions/12/tasks") {
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: 612, status: "success" }));
      return;
    }
    if (req.method === "GET" && req.url === "/zentao/api.php/v1/tasks/612") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: 612, name: "任务", execution: 12, type: "devel", ttsubtasktype: "" }));
      return;
    }
    if (req.method === "GET" && req.url.startsWith("/zentao/task-edit-612.html")) {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(EDIT_FORM_HTML);
      return;
    }
    if (req.method === "POST" && req.url.startsWith("/zentao/task-edit-612.html")) {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("<script>parent.location='/zentao/task-view-612.html';</script>");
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
    const missing = await client.callTool({
      name: "create_task",
      arguments: { execution: 11, name: "没有 ID", estimate: 1, deadline: "2026-11-02" },
    });
    assert.notEqual(missing.isError, true);
    const missingBody = JSON.parse(missing.content[0].text);
    assert.match(missingBody.notices.join(" "), /get_task/);
    assert.doesNotMatch(missingBody.notices.join(" "), /list_tasks/);

    const labeled = await client.callTool({
      name: "create_task",
      arguments: {
        execution: 12,
        name: "任务",
        type: "test",
        subtask_type: "develback",
        estimate: 1,
        deadline: "2026-11-02",
      },
    });
    assert.notEqual(labeled.isError, true);
    const task = JSON.parse(labeled.content[0].text);
    assert.equal(task.type, "devel");
    assert.equal(task.type_label, "开发");
    assert.equal(task.subtask_type_label, undefined);
  } finally {
    await client.close();
    server.close();
  }
});
