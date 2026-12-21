import { test } from "node:test";
import assert from "node:assert/strict";
import { connectMcp, readBody, startMockZentao } from "../helper.js";

/* ---------------------------------------------------------------------------
 * 真实禅道页面的最小复刻：模块列带 rowspan，第二行起没有该单元格。
 * 按固定列序取 tds[1] 会整体错位 —— 这是最容易写错的地方，用测试锁住。
 * ------------------------------------------------------------------------- */
function listHtml({ extraRecord = false } = {}) {
  const extra = extraRecord
    ? `
        <div>
          <div style="font-weight: bold;color:#000">
            <span class="action-actor">test_user</span>
            <span class="action-time">2026-10-28 11:05:00</span>
            <span class="text-success">评审通过</span>
            <a href='/zentao/reviewreport-reqedit-47570-3267999.html?onlybody=yes' class='iframe'></a>
          </div>
        </div>
        <div class="text-muted">【需求简析】机构注册申请与回执闭环完整；【评审意见】范围明确，同意通过</div>`
    : "";

  return `<!DOCTYPE html><html><body>
<table id="mytable_detail" class="table">
  <thead><tr>
    <th>模块</th><th>需求</th><th>预评审/同行评审</th><th>评审次数</th><th>最终评审意见</th>
  </tr></thead>
  <tbody>
    <tr>
      <td rowspan="2">模块A</td>
      <td><span class='label label-info'>计划内</span><a href='/zentao/execution-storyView-47570.html?onlybody=yes'>#47570 门户机构注册</a></td>
      <td class='strict-lineheight'>
        <div>
          <div class="alert-warning" style="font-weight: bold;color:#000;">
            <span class="action-actor">李华</span>
            <span class="action-time">2026-10-28 10:42:47</span>
            <span style="margin-left:10px;" class="text-success ">评审通过</span>
            <a href='/zentao/reviewreport-reqedit-47570-3267160.html?onlybody=yes' class='iframe'></a>
          </div>
        </div>
        <div class="text-muted">评审通过，无异议。</div>${extra}
        <div class="text-center"><a href='/zentao/reviewreport-reqadd-47570-manage.html'>+ 新增评审意见</a></div>
      </td>
      <td>1</td>
      <td class='strict-lineheight'>
        <div>
          <div style="font-weight: bold;color:#000">
            <span class="action-actor">系统</span>
            <span class="action-time">2026-10-28 10:42:47</span>
            <span style="margin-left:10px;" class="text-success">评审通过</span>
          </div>
          <div class="text-muted">同意各人的审批意见</div>
        </div>
      </td>
    </tr>
    <tr>
      <td><a href='/zentao/execution-storyView-47591.html?onlybody=yes'>#47591 生成教学案例AI能力开发</a></td>
      <td class='strict-lineheight'>
        <div>
          <div style="font-weight: bold;color:#000">
            <span class="action-actor">张三</span>
            <span class="action-time">2026-10-27 18:54:25</span>
            <span style="margin-left:10px;" class="text-danger">不通过</span>
            <a href='/zentao/reviewreport-reqedit-47591-3267058.html?onlybody=yes' class='iframe'></a>
          </div>
        </div>
        <div class="text-muted">需补充验收标准</div>
      </td>
      <td>1</td>
      <td class='strict-lineheight'>
        <div>
          <div style="font-weight: bold;color:#000">
            <span class="action-actor">系统</span>
            <span class="action-time">2026-10-27 19:00:00</span>
            <span style="margin-left:10px;" class="text-success">评审通过</span>
          </div>
          <div class="text-muted">同意</div>
        </div>
      </td>
    </tr>
  </tbody>
  <tfoot><tr><td class="text-center"></td><td colspan="4" class="text-left">评审总结 评审通过【1】个，未评审【1】个。</td></tr></tfoot>
</table>
<div class="text-center">评审最终评价分 97.5</div>
</body></html>`;
}

const LIST_HTML = listHtml();

const ADD_FORM_HTML = `<!DOCTYPE html><html><body>
<form method='post' target='hiddenwin' id="reqaddmutiForm">
  <select name='story[1]' id='story1' class='form-control chosen'>
    <option value='' selected='selected' title=''></option>
    <option value='0' title=''></option>
    <option value='47570' title='47570:门户机构注册 (优先级:普通,预计工时:0)'>47570:门户机构注册</option>
    <option value='47591' title='47591:教学案例 (优先级:普通,预计工时:0)'>47591:教学案例</option>
  </select>
  <select name='reviewer[1]' id='reviewer1'>
    <option value='' selected='selected'></option>
    <option value='lihua' title='L:李华'>L:李华</option>
  </select>
  <select name='result[1]' id='result1'>
    <option value='' title=''></option>
    <option value='pass' selected='selected' title='评审通过'>评审通过</option>
    <option value='clarify' title='有条件通过'>有条件通过</option>
    <option value='reject' title='不通过'>不通过</option>
  </select>
  <textarea name='comment[1]' id='comment[1]'></textarea>
</form>
</body></html>`;

const EDIT_FORM_HTML = `<!DOCTYPE html><html><body>
<form method='post' target='hiddenwin'>
  <select name='reviewer' id='reviewer' disabled>
    <option value='lihua' selected='selected' title='L:李华'>L:李华</option>
  </select>
  <select name='result' id='result'>
    <option value='pass' selected='selected' title='评审通过'>评审通过</option>
    <option value='reject' title='不通过'>不通过</option>
  </select>
  <textarea name='comment' id='comment' rows='8'>评审通过，无异议。</textarea>
  <input type='hidden' name='uid' value='abc123' />
</form>
</body></html>`;

const OK_HTML = `<html><script>parent.parent.$.closeModal();</script></html>`;
/** 单条新增页用的是 window.close 而不是 closeModal */
const OK_SINGLE_HTML = `<html><script>window.close();</script></html>`;

/* ---------------------------------------------------------------------------
 * 概要设计评审（带评分）：用可变分数模拟「改完分再回查」的闭环
 * ------------------------------------------------------------------------- */
function hldListHtml(scores) {
  const rows = scores
    .map((score, i) => {
      const id = 5001 + i;
      const rid = 3268001 + i;
      return `    <tr>
      <td>模块H</td>
      <td><a href='/zentao/execution-storyView-${id}.html?onlybody=yes'>#${id} 概设${i + 1}</a></td>
      <td class='strict-lineheight'>
        <div>
          <div style="font-weight: bold;color:#000">
            <span class="action-actor">李华</span>
            <span class="action-time">2026-10-28 10:42:47</span>
            <span class="text-success">评审通过</span>
            <span class="action-score">${score}分</span>
            <a href='/zentao/reviewreport-hldedit-${id}-${rid}.html?onlybody=yes' class='iframe'></a>
          </div>
        </div>
        <div class="text-muted">概设完整</div>
      </td>
      <td>1</td>
      <td>${score}</td>
      <td class='strict-lineheight'>
        <div>
          <div style="font-weight: bold;color:#000">
            <span class="action-actor">系统</span>
            <span class="action-time">2026-10-28 10:42:47</span>
            <span class="text-success">评审通过</span>
          </div>
          <div class="text-muted">同意</div>
        </div>
      </td>
    </tr>`;
    })
    .join("\n");

  const avg = (scores.reduce((a, b) => a + b, 0) / scores.length).toFixed(1);

  return `<!DOCTYPE html><html><body>
<table id="mytable_detail" class="table">
  <thead><tr>
    <th>模块</th><th>需求</th><th>预评审/同行评审</th><th>评审次数</th><th>平均分</th><th>最终评审意见</th>
  </tr></thead>
  <tbody>
${rows}
  </tbody>
  <tfoot><tr><td class="text-center"></td><td colspan="5" class="text-left">评审总结 评审通过【${scores.length}】个。</td></tr></tfoot>
</table>
<div class="text-center">评审最终评价分 ${avg}</div>
</body></html>`;
}

function hldEditForm(score) {
  return `<!DOCTYPE html><html><body>
<form method='post' target='hiddenwin'>
  <select name='reviewer' id='reviewer' disabled>
    <option value='lihua' selected='selected' title='L:李华'>L:李华</option>
  </select>
  <select name='result' id='result'>
    <option value='pass' selected='selected' title='评审通过'>评审通过</option>
    <option value='reject' title='不通过'>不通过</option>
  </select>
  <input type='text' name='ttcheckScore' id='ttcheckScore' value='${score}' />
  <textarea name='comment' id='comment' rows='8'>概设完整</textarea>
  <input type='hidden' name='uid' value='u1' />
</form>
</body></html>`;
}

let base = "";

function makeServer(handlers) {
  return startMockZentao(async (req, res) => {
    if (req.method === "POST" && req.url.includes("/api.php/v1/tokens")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ token: "mock-token" }));
      return;
    }
    const handler = handlers.find((h) => h.match(req));
    if (handler) {
      await handler.handle(req, res);
      return;
    }
    res.writeHead(404);
    res.end();
  });
}

function html(body) {
  return async (_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(body);
  };
}

const env = () => ({ ZENTAO_BASE: base, ZENTAO_ACCOUNT: "test_user", ZENTAO_PASSWORD: "pw" });

test("unit/reviewreport: 列表解析正确处理 rowspan（第二行没有模块列）", { timeout: 20_000 }, async () => {
  const server = await makeServer([
    { match: (r) => r.url.includes("reviewreport-reqlist-1436"), handle: html(LIST_HTML) },
  ]);
  base = server.base;
  const client = await connectMcp(env());

  try {
    const res = await client.callTool({
      name: "list_review_reports",
      arguments: { execution_id: 1436, type: "req" },
    });
    const data = JSON.parse(res.content[0].text);
    const report = data.reports[0];

    assert.equal(report.reviewed_total, 2);
    assert.match(report.summary, /评审总结/);
    assert.equal(report.final_score, 97.5, "页脚的评审最终评价分要单独解析出来");

    // 第一行：有模块单元格
    assert.equal(report.items[0].target_id, 47570);
    assert.equal(report.items[0].module, "模块A");
    assert.equal(report.items[0].title, "门户机构注册");
    assert.deepEqual(report.items[0].labels, ["计划内"]);
    assert.equal(report.items[0].reviews[0].reviewer, "李华");
    assert.equal(report.items[0].reviews[0].review_id, 3267160);
    assert.equal(report.items[0].reviews[0].is_myself, true);
    assert.equal(report.items[0].reviews[0].comment, "评审通过，无异议。");
    assert.equal(report.items[0].reviews[0].score, null, "需求评审没有评分项");

    // 第二行：模块列被 rowspan 合并，仍要正确落到各列上
    assert.equal(report.items[1].target_id, 47591, "第二行 ID 不能解析成 0");
    assert.equal(report.items[1].module, "模块A");
    assert.equal(report.items[1].title, "生成教学案例AI能力开发");
    assert.equal(report.items[1].review_count, "1");
    assert.equal(report.items[1].reviews[0].reviewer, "张三");
    assert.equal(report.items[1].reviews[0].result, "不通过");
    assert.equal(report.items[1].reviews[0].is_myself, false);
    assert.equal(report.items[1].reviews[0].comment, "需补充验收标准");
  } finally {
    await client.close();
    server.server.close();
  }
});

test("unit/reviewreport: 可评审清单排除 value=0 占位项并标注是否已评审", { timeout: 20_000 }, async () => {
  const server = await makeServer([
    { match: (r) => r.url.includes("reviewreport-reqaddmuti-1436"), handle: html(ADD_FORM_HTML) },
    { match: (r) => r.url.includes("reviewreport-reqlist-1436"), handle: html(LIST_HTML) },
  ]);
  base = server.base;
  const client = await connectMcp(env());

  try {
    const res = await client.callTool({
      name: "list_reviewable_targets",
      arguments: { execution_id: 1436, type: "req" },
    });
    const data = JSON.parse(res.content[0].text);

    assert.equal(data.total, 2, "空占位与 value=0 都要被过滤掉");
    assert.deepEqual(data.targets.map((t) => t.target_id), [47570, 47591]);
    assert.equal(data.targets[0].reviewed, true);
    assert.equal(data.targets[1].reviewed, true);
    assert.equal(data.targets[0].title, "门户机构注册");
    assert.equal(data.final_score, 97.5);

    // 下拉候选 2 个，报告统计为「已评审 2 + 未评审 1 = 3」，对不上要给出提示
    assert.match(data.notices.join(" "), /下拉候选 2 个/);
  } finally {
    await client.close();
    server.server.close();
  }
});

test("unit/reviewreport: add_reviews 走单条接口并回查确认落库", { timeout: 20_000 }, async () => {
  let captured = "";
  let posted = false;
  const server = await makeServer([
    { match: (r) => r.url.includes("reviewreport-reqaddmuti-1436"), handle: html(ADD_FORM_HTML) },
    {
      match: (r) => r.url.includes("reviewreport-reqlist-1436"),
      handle: async (_req, res) => {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(posted ? listHtml({ extraRecord: true }) : LIST_HTML);
      },
    },
    {
      match: (r) => r.url.includes("reviewreport-reqadd-47570-manage") && r.method === "POST",
      handle: async (req, res) => {
        captured = await readBody(req);
        posted = true;
        await html(OK_SINGLE_HTML)(req, res);
      },
    },
  ]);
  base = server.base;
  const client = await connectMcp(env());

  try {
    const res = await client.callTool({
      name: "add_reviews",
      arguments: {
        execution_id: 1436,
        type: "req",
        items: [
          {
            target_id: 47570,
            result: "pass",
            analysis: "机构注册申请与回执闭环完整",
            opinion: "范围明确，同意通过",
          },
        ],
      },
    });
    const data = JSON.parse(res.content[0].text);

    // 单条新增页：字段不带 [i] 下标，也没有 reviewTime
    const params = new URLSearchParams(captured);
    assert.equal(params.get("uid"), "");
    assert.equal(params.get("reviewer"), "test_user");
    assert.equal(params.get("result"), "pass");
    assert.equal(params.has("reviewTime"), false, "单条接口没有 reviewTime 字段");
    assert.equal(params.has("story[1]"), false, "不能再用批量接口的 story[i] 字段");
    const expected = "【需求简析】机构注册申请与回执闭环完整；【评审意见】范围明确，同意通过";
    assert.equal(params.get("comment"), expected);

    assert.equal(data.success, true);
    assert.equal(data.submitted, 1);
    assert.equal(data.count, 1, "回查后确实出现在报告里才算落库");
    assert.equal(data.items[0].landed, true);
    assert.equal(data.items[0].comment, expected);
    assert.equal(data.final_score, 97.5);
  } finally {
    await client.close();
    server.server.close();
  }
});

test("unit/reviewreport: add_reviews 提交成功但报告里没出现时给出系统限制提示", { timeout: 20_000 }, async () => {
  const server = await makeServer([
    { match: (r) => r.url.includes("reviewreport-reqaddmuti-1436"), handle: html(ADD_FORM_HTML) },
    // 列表始终不变：模拟「支持/管理类任务接受提交但不计入评审」
    { match: (r) => r.url.includes("reviewreport-reqlist-1436"), handle: html(LIST_HTML) },
    {
      match: (r) => r.url.includes("reviewreport-reqadd-47570-manage") && r.method === "POST",
      handle: html(OK_SINGLE_HTML),
    },
  ]);
  base = server.base;
  const client = await connectMcp(env());

  try {
    const res = await client.callTool({
      name: "add_reviews",
      arguments: { execution_id: 1436, type: "req", items: [{ target_id: 47570, comment: "同意" }] },
    });
    const data = JSON.parse(res.content[0].text);

    assert.equal(data.success, false, "没落库就不能报成功");
    assert.equal(data.submitted, 1);
    assert.equal(data.count, 0);
    assert.equal(data.items[0].landed, false);
    assert.match(data.notices.join(" "), /请稍后重试，或在报告页人工核对/);
    assert.doesNotMatch(data.notices.join(" "), /接受提交但不计入评审/);
  } finally {
    await client.close();
    server.server.close();
  }
});

test("unit/reviewreport: add_reviews 拦截范围外的对象与空评审意见", { timeout: 20_000 }, async () => {
  const server = await makeServer([
    { match: (r) => r.url.includes("reviewreport-reqaddmuti-1436"), handle: html(ADD_FORM_HTML) },
    { match: (r) => r.url.includes("reviewreport-reqlist-1436"), handle: html(LIST_HTML) },
  ]);
  base = server.base;
  const client = await connectMcp(env());

  try {
    const outOfRange = await client.callTool({
      name: "add_reviews",
      arguments: { execution_id: 1436, type: "req", items: [{ target_id: 99999, comment: "x" }] },
    });
    assert.equal(outOfRange.isError, true);
    assert.match(outOfRange.content[0].text, /不在执行 #1436 的需求评审可评审范围内/);

    const noComment = await client.callTool({
      name: "add_reviews",
      arguments: { execution_id: 1436, type: "req", items: [{ target_id: 47570 }] },
    });
    assert.equal(noComment.isError, true);
    assert.match(noComment.content[0].text, /缺少评审意见/);
  } finally {
    await client.close();
    server.server.close();
  }
});

test("unit/reviewreport: edit_review 保留未修改字段，只覆盖传入项", { timeout: 20_000 }, async () => {
  let captured = "";
  const server = await makeServer([
    { match: (r) => r.url.includes("reviewreport-reqedit-47570-3267160") && r.method === "GET", handle: html(EDIT_FORM_HTML) },
    {
      match: (r) => r.url.includes("reviewreport-reqedit-47570-3267160") && r.method === "POST",
      handle: async (req, res) => {
        captured = await readBody(req);
        await html(OK_HTML)(req, res);
      },
    },
  ]);
  base = server.base;
  const client = await connectMcp(env());

  try {
    const res = await client.callTool({
      name: "edit_review",
      arguments: { type: "req", target_id: 47570, review_id: 3267160, comment: "改为有条件通过" },
    });
    const data = JSON.parse(res.content[0].text);
    assert.equal(data.success, true);

    const params = new URLSearchParams(captured);
    assert.equal(params.get("comment"), "改为有条件通过");
    assert.equal(params.get("reviewer"), "lihua", "未传 reviewer 时应沿用原值");
    assert.equal(params.get("result"), "pass", "未传 result 时应沿用原值");
    assert.equal(params.get("uid"), "abc123", "隐藏令牌要一并带回");
  } finally {
    await client.close();
    server.server.close();
  }
});

test("unit/reviewreport: edit_review 想改评审人时如实告知改不了", { timeout: 20_000 }, async () => {
  const server = await makeServer([
    { match: (r) => r.url.includes("reviewreport-reqedit-47570-3267160") && r.method === "GET", handle: html(EDIT_FORM_HTML) },
    { match: (r) => r.url.includes("reviewreport-reqedit-47570-3267160") && r.method === "POST", handle: html(OK_HTML) },
  ]);
  base = server.base;
  const client = await connectMcp(env());

  try {
    const res = await client.callTool({
      name: "edit_review",
      arguments: { type: "req", target_id: 47570, review_id: 3267160, reviewer: "zhangsan" },
    });
    const data = JSON.parse(res.content[0].text);
    assert.equal(data.reviewer, "lihua", "评审人字段是 disabled，服务端会忽略");
    assert.match(data.notices.join(" "), /评审人无法通过编辑修改/);
  } finally {
    await client.close();
    server.server.close();
  }
});

test("unit/reviewreport: 表单返回表单页而非成功标记时判定为失败", { timeout: 20_000 }, async () => {
  const server = await makeServer([
    { match: (r) => r.url.includes("reviewreport-reqaddmuti-1436"), handle: html(ADD_FORM_HTML) },
    { match: (r) => r.url.includes("reviewreport-reqlist-1436"), handle: html(LIST_HTML) },
    {
      match: (r) => r.url.includes("reviewreport-reqadd-47570-manage") && r.method === "POST",
      // 缺 Referer 时禅道就会这样：把表单原样吐回来，HTTP 200
      handle: html(ADD_FORM_HTML),
    },
  ]);
  base = server.base;
  const client = await connectMcp(env());

  try {
    const res = await client.callTool({
      name: "add_reviews",
      arguments: { execution_id: 1436, type: "req", items: [{ target_id: 47570, comment: "同意" }] },
    });
    assert.equal(res.isError, true, "全部提交失败必须抛错，不能静默返回 success:false");
    assert.match(res.content[0].text, /提交未生效/);
  } finally {
    await client.close();
    server.server.close();
  }
});

test("unit/reviewreport: 简析结尾的句号不会拼出「。；」", { timeout: 20_000 }, async () => {
  let captured = "";
  const server = await makeServer([
    { match: (r) => r.url.includes("reviewreport-reqaddmuti-1436"), handle: html(ADD_FORM_HTML) },
    { match: (r) => r.url.includes("reviewreport-reqlist-1436"), handle: html(LIST_HTML) },
    {
      match: (r) => r.url.includes("reviewreport-reqadd-47570-manage") && r.method === "POST",
      handle: async (req, res) => {
        captured = await readBody(req);
        await html(OK_SINGLE_HTML)(req, res);
      },
    },
  ]);
  base = server.base;
  const client = await connectMcp(env());

  try {
    await client.callTool({
      name: "add_reviews",
      arguments: {
        execution_id: 1436,
        type: "req",
        items: [{ target_id: 47570, analysis: "状态闭环清晰。", opinion: "同意通过。" }],
      },
    });
    const comment = new URLSearchParams(captured).get("comment");
    assert.equal(comment, "【需求简析】状态闭环清晰；【评审意见】同意通过。");
    assert.doesNotMatch(comment, /。；/);
  } finally {
    await client.close();
    server.server.close();
  }
});

test("unit/reviewreport: 评审意见过长时给出精简提示并返回字数", { timeout: 20_000 }, async () => {
  const server = await makeServer([
    { match: (r) => r.url.includes("reviewreport-reqaddmuti-1436"), handle: html(ADD_FORM_HTML) },
    { match: (r) => r.url.includes("reviewreport-reqlist-1436"), handle: html(LIST_HTML) },
    {
      match: (r) => r.url.includes("reviewreport-reqadd-47570-manage") && r.method === "POST",
      handle: html(OK_SINGLE_HTML),
    },
  ]);
  base = server.base;
  const client = await connectMcp(env());

  try {
    const longText = "这一段需求在描述病例管理的完整生命周期".repeat(12);
    const res = await client.callTool({
      name: "add_reviews",
      arguments: {
        execution_id: 1436,
        type: "req",
        items: [{ target_id: 47570, analysis: longText, opinion: "同意通过" }],
      },
    });
    const data = JSON.parse(res.content[0].text);

    assert.ok(data.items[0].comment_length > 200);
    assert.match(data.notices.join(" "), /超过建议上限 200 字/);
    assert.match(data.notices.join(" "), /简析只写这段需求在干什么/);
  } finally {
    await client.close();
    server.server.close();
  }
});

test("unit/reviewreport: set_final_score 用 ±1 微调把平均分调到目标值", { timeout: 20_000 }, async () => {
  const scores = [98, 98];
  const server = await makeServer([
    {
      match: (r) => r.url.includes("reviewreport-hldlist-1436"),
      handle: async (_req, res) => {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(hldListHtml(scores));
      },
    },
    {
      match: (r) => /reviewreport-hldedit-(\d+)-(\d+)/.test(r.url) && r.method === "GET",
      handle: async (req, res) => {
        const idx = Number(req.url.match(/reviewreport-hldedit-(\d+)-/)[1]) - 5001;
        await html(hldEditForm(scores[idx]))(req, res);
      },
    },
    {
      match: (r) => /reviewreport-hldedit-(\d+)-(\d+)/.test(r.url) && r.method === "POST",
      handle: async (req, res) => {
        const idx = Number(req.url.match(/reviewreport-hldedit-(\d+)-/)[1]) - 5001;
        const params = new URLSearchParams(await readBody(req));
        assert.equal(params.has("ttcheckScore"), true, "hld 的评分字段名是 ttcheckScore");
        scores[idx] = Number(params.get("ttcheckScore"));
        await html(OK_HTML)(req, res);
      },
    },
  ]);
  base = server.base;
  const client = await connectMcp(env());

  try {
    const res = await client.callTool({
      name: "set_final_score",
      arguments: { execution_id: 1436, type: "hld", target: 97.5 },
    });
    const data = JSON.parse(res.content[0].text);

    assert.equal(data.success, true);
    assert.equal(data.records, 2);
    assert.equal(data.score_before, 98);
    assert.equal(data.score_after, 97.5, "回查页面确认真的调到 97.5");
    assert.equal(data.changed_count, 1, "只改 1 条就能到 97.5，不能整批改");
    assert.equal(data.changes[0].target_id, 5001);
    assert.equal(data.changes[0].from, 98);
    assert.equal(data.changes[0].to, 97);

    // 没有评分项的类型直接拒绝
    const bad = await client.callTool({
      name: "set_final_score",
      arguments: { execution_id: 1436, type: "req", target: 97.5 },
    });
    assert.equal(bad.isError, true);
    assert.match(bad.content[0].text, /没有评分项/);
  } finally {
    await client.close();
    server.server.close();
  }
});

test("unit/reviewreport: delete_story 已禁用，不读取也不删除需求", { timeout: 20_000 }, async () => {
  let storyCalled = false;
  const server = await makeServer([
    {
      match: (r) => r.url.includes("/api.php/v1/stories/47570"),
      handle: async (_req, res) => {
        storyCalled = true;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: 47570, title: "门户机构注册", status: "active", deleted: false }));
      },
    },
  ]);
  base = server.base;
  const client = await connectMcp(env());

  try {
    const preview = await client.callTool({
      name: "delete_story",
      arguments: { story_id: 47570, confirm: true },
    });
    const data = JSON.parse(preview.content[0].text);

    assert.equal(data.safetyBlocked, true);
    assert.equal(data.executed, false);
    assert.match(data.message, /安全保护拦截/);
    assert.equal(storyCalled, false, "禁用的删除不能访问需求接口");
  } finally {
    await client.close();
    server.server.close();
  }
});

test("unit/reviewreport: 后一条提交抛错时保留前一条的落库结果", { timeout: 20_000 }, async () => {
  let postedFirst = false;
  const server = await makeServer([
    { match: (r) => r.url.includes("reviewreport-reqaddmuti-1436"), handle: html(ADD_FORM_HTML) },
    {
      match: (r) => r.url.includes("reviewreport-reqlist-1436"),
      handle: async (_req, res) => {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(postedFirst ? listHtml({ extraRecord: true }) : LIST_HTML);
      },
    },
    {
      match: (r) => r.url.includes("reviewreport-reqadd-47570-manage") && r.method === "POST",
      handle: async (_req, res) => {
        postedFirst = true;
        await html(OK_SINGLE_HTML)(_req, res);
      },
    },
    {
      match: (r) => r.url.includes("reviewreport-reqadd-47591-manage") && r.method === "POST",
      handle: async (_req, res) => {
        res.writeHead(401);
        res.end("unauthorized");
      },
    },
  ]);
  base = server.base;
  const client = await connectMcp(env());

  try {
    const res = await client.callTool({
      name: "add_reviews",
      arguments: {
        execution_id: 1436,
        type: "req",
        items: [
          { target_id: 47570, comment: "【需求简析】机构注册申请与回执闭环完整；【评审意见】范围明确，同意通过" },
          { target_id: 47591, comment: "补充验收标准后再评" },
        ],
      },
    });
    assert.notEqual(res.isError, true, "部分失败要返回逐条结果，不能整批抛掉");
    const data = JSON.parse(res.content[0].text);
    assert.equal(data.success, false);
    assert.equal(data.items[0].submitted, true);
    assert.equal(data.items[0].landed, true);
    assert.equal(data.items[1].submitted, false);
    assert.equal(data.items[1].landed, false);
    assert.match(data.items[1].message, /Token|401|无效/);
  } finally {
    await client.close();
    server.server.close();
  }
});

test("unit/reviewreport: 奇数条记录无法显示成半分目标时不写评分", { timeout: 20_000 }, async () => {
  let edits = 0;
  const server = await makeServer([
    {
      match: (r) => r.url.includes("reviewreport-hldlist-1436"),
      handle: html(hldListHtml([98, 98, 98])),
    },
    {
      match: (r) => /reviewreport-hldedit-/.test(r.url) && r.method === "POST",
      handle: async (_req, res) => {
        edits += 1;
        await html(OK_HTML)(_req, res);
      },
    },
  ]);
  base = server.base;
  const client = await connectMcp(env());

  try {
    const res = await client.callTool({
      name: "set_final_score",
      arguments: { execution_id: 1436, type: "hld", target: 97.5 },
    });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /未写入任何修改/);
    assert.equal(edits, 0);
  } finally {
    await client.close();
    server.server.close();
  }
});
