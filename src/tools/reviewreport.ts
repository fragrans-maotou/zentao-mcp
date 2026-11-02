import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  asError,
  getEnvCredentials,
  submitWebForm,
  webGetHtml,
  zentaoApi,
  zentaoOk,
} from "../client.js";
import type { ZenTaoStory, ZenTaoTask } from "../types.js";

/* ==========================================================================
 * 评审类型配置
 * ========================================================================== */

export type ReviewType = "req" | "hld" | "dd" | "tc" | "td";

export const RESULT_VALUES = ["pass", "clarify", "reject"] as const;
export type ReviewResult = (typeof RESULT_VALUES)[number];

export const RESULT_LABELS: Record<ReviewResult, string> = {
  pass: "评审通过",
  clarify: "有条件通过",
  reject: "不通过",
};

type TypeConfig = {
  label: string;
  /** 关联对象类型，决定表单字段名 story[i] / task[i] / testcase[i] */
  target: "story" | "task" | "testcase";
  targetLabel: string;
  /** 意见前缀，用于拼装「【需求简析】…；【评审意见】…」 */
  prefix: string;
  listMethod: string;
  addMethod: string;
  singleAddMethod: string;
  editMethod: string;
  finalMethod: string;
  /** 该类型是否有评分项 */
  hasScore: boolean;
  defaultScore?: number;
};

export const REVIEW_CONFIG: Record<ReviewType, TypeConfig> = {
  req: {
    label: "需求评审",
    target: "story",
    targetLabel: "需求",
    prefix: "需求",
    listMethod: "reqlist",
    addMethod: "reqaddmuti",
    singleAddMethod: "reqadd",
    editMethod: "reqedit",
    finalMethod: "reqfinaladd",
    hasScore: false,
  },
  hld: {
    label: "概要设计评审",
    target: "story",
    targetLabel: "需求",
    prefix: "概设",
    listMethod: "hldlist",
    addMethod: "hldaddmuti",
    singleAddMethod: "hldadd",
    editMethod: "hldedit",
    finalMethod: "hldfinaladd",
    hasScore: true,
    defaultScore: 98,
  },
  dd: {
    label: "详细设计评审",
    target: "task",
    targetLabel: "任务",
    prefix: "详设",
    listMethod: "ddlist",
    addMethod: "ddaddmuti",
    singleAddMethod: "ddadd",
    editMethod: "ddedit",
    finalMethod: "ddfinaladd",
    hasScore: true,
    defaultScore: 98,
  },
  tc: {
    label: "测试用例评审",
    target: "testcase",
    targetLabel: "用例",
    prefix: "用例",
    listMethod: "tclist",
    addMethod: "tcaddmuti",
    singleAddMethod: "tcadd",
    editMethod: "tcedit",
    finalMethod: "tcfinaladd",
    hasScore: true,
    defaultScore: 96,
  },
  td: {
    label: "提测演示评审",
    target: "story",
    targetLabel: "需求",
    prefix: "演示",
    listMethod: "tdlist",
    addMethod: "tdaddmuti",
    singleAddMethod: "tdadd",
    editMethod: "tdedit",
    finalMethod: "tdfinaladd",
    hasScore: false,
  },
};

/** 本组织评审规范：设计类评审评分区间 */
export const STANDARD_SCORE_MIN = 95;
export const STANDARD_SCORE_MAX = 98;

/**
 * 评审意见长度建议。
 *
 * 报告列表的评审意见列很窄，写长了整行都被撑开、没法扫读。
 * 简析只写"这段需求在干什么"，不要复述原文；意见只写结论 + 必要的补充要求。
 */
export const ANALYSIS_MAX = 80;
export const OPINION_MAX = 120;
export const COMMENT_MAX = 200;

/* ==========================================================================
 * HTML 解析工具（无第三方依赖）
 * ========================================================================== */

const ENTITIES: Record<string, string> = {
  "&nbsp;": " ",
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&apos;": "'",
};

export function decodeEntities(text: string): string {
  return text
    .replace(/&(nbsp|amp|lt|gt|quot|#39|apos);/g, (m) => ENTITIES[m] ?? m)
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code: string) => String.fromCharCode(parseInt(code, 16)));
}

/** 去标签，保留段落换行 */
export function stripTags(html: string): string {
  return decodeEntities(
    html
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(div|p|li|tr|h\d)>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
  )
    .replace(/[ \t\u00a0]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

/** 单行文本 */
function textOf(html: string | undefined): string {
  if (!html) return "";
  return stripTags(html).replace(/\s+/g, " ").trim();
}

type GridCell = { html: string; rowspan: number; colspan: number };

function extractCells(rowHtml: string): GridCell[] {
  const cells: GridCell[] = [];
  const re = /<t([dh])\b([^>]*)>([\s\S]*?)<\/t\1>/gi;
  for (const m of rowHtml.matchAll(re)) {
    const attrs = m[2] ?? "";
    const rowspan = Number((attrs.match(/rowspan\s*=\s*["']?(\d+)/i) ?? [])[1] ?? 1);
    const colspan = Number((attrs.match(/colspan\s*=\s*["']?(\d+)/i) ?? [])[1] ?? 1);
    cells.push({ html: m[3] ?? "", rowspan, colspan });
  }
  return cells;
}

function extractRows(html: string): string[] {
  return [...html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)].map((m) => m[1] ?? "");
}

/**
 * 把 HTML 表格展开成二维网格。
 *
 * 禅道的评审报告表格里，「模块」列带 rowspan，同一模块下的第二行起没有这一列。
 * 如果按固定列序取 tds[1]，第二行开始整体错位一列 —— 这是最常见的解析 bug。
 */
export function buildGrid(rowsHtml: string[]): string[][] {
  const grid: string[][] = [];
  const carry: { html: string; left: number }[] = [];

  for (const rowHtml of rowsHtml) {
    const cells = extractCells(rowHtml);
    if (cells.length === 0) continue;

    const out: string[] = [];
    let col = 0;
    let ci = 0;

    while (ci < cells.length || (carry[col]?.left ?? 0) > 0) {
      if ((carry[col]?.left ?? 0) > 0) {
        out[col] = carry[col].html;
        carry[col].left -= 1;
        col += 1;
        continue;
      }
      if (ci >= cells.length) break;

      const cell = cells[ci];
      ci += 1;
      out[col] = cell.html;
      if (cell.rowspan > 1) carry[col] = { html: cell.html, left: cell.rowspan - 1 };
      for (let k = 1; k < cell.colspan; k += 1) out[col + k] = cell.html;
      col += cell.colspan;
    }

    grid.push(out);
  }

  return grid;
}

function findTable(html: string, id: string): string | null {
  const marker = html.indexOf(id);
  if (marker < 0) return null;
  const start = html.lastIndexOf("<table", marker);
  const end = html.indexOf("</table>", marker);
  if (start < 0 || end < 0) return null;
  return html.slice(start, end);
}

/* ==========================================================================
 * 评审记录解析
 * ========================================================================== */

export type ReviewRecord = {
  reviewer: string;
  reviewed_at: string;
  result: string;
  /** 该条记录的评分（仅 hld/dd/tc 有），来自 `<span class="action-score">98分</span>` */
  score: number | null;
  comment: string;
  review_id: number | null;
  is_myself: boolean;
};

/**
 * 解析「预评审/同行评审」或「最终评审意见」单元格。
 *
 * 每条记录形如：
 *   <div class="alert-warning" ...>          ← 本人记录才有 alert-warning
 *     <span class="action-actor">王文蝶</span>
 *     <span class="action-time">2026-10-28 10:42:47</span>
 *     <span class="text-success">评审通过</span>
 *     <span class="action-score">98分</span>
 *     <a href='.../reviewreport-reqedit-47570-3267160.html?...'>✎</a>
 *   </div>
 *   <div class="text-muted">评审通过，无异议。</div>
 */
export function parseReviewRecords(cellHtml: string): ReviewRecord[] {
  if (!cellHtml) return [];

  const actorRe = /<span\s+class=["']action-actor["']\s*>/gi;
  const positions = [...cellHtml.matchAll(actorRe)].map((m) => m.index ?? 0);
  if (positions.length === 0) return [];

  const records: ReviewRecord[] = [];

  positions.forEach((pos, i) => {
    const nextPos = i + 1 < positions.length ? positions[i + 1] : cellHtml.length;
    const blockStart = cellHtml.lastIndexOf("<div", pos);
    const block = cellHtml.slice(blockStart < 0 ? pos : blockStart, nextPos);
    const openTag = cellHtml.slice(blockStart < 0 ? pos : blockStart, pos);

    const reviewer = textOf(block.split("</span>")[0]);
    const reviewedAt = textOf((block.match(/<span\s+class=["']action-time["']\s*>([\s\S]*?)<\/span>/i) ?? [])[1]);
    const resultMatch = block.match(
      /<span[^>]*class=["'][^"']*text-(?:success|danger|warning)[^"']*["'][^>]*>([\s\S]*?)<\/span>/i
    );
    const result = resultMatch ? textOf(resultMatch[1]) : "";
    const scoreMatch = block.match(/<span\s+class=["']action-score["']\s*>([\s\S]*?)<\/span>/i);
    const scoreText = scoreMatch ? textOf(scoreMatch[1]).replace(/[^\d.]/g, "") : "";
    const reviewId = block.match(/reviewreport-\w*edit-\d+-(\d+)\.html/i);
    const commentMatch = block.match(/<div\s+class=["']text-muted["']\s*>([\s\S]*?)<\/div>/i);
    const comment = commentMatch ? textOf(commentMatch[1]) : "";

    if (!reviewer) return;

    records.push({
      reviewer,
      reviewed_at: reviewedAt,
      result,
      score: scoreText ? Number(scoreText) : null,
      comment,
      review_id: reviewId ? Number(reviewId[1]) : null,
      is_myself: /alert-warning/i.test(openTag),
    });
  });

  return records;
}

export type ReviewListRow = {
  module: string;
  target_id: number | null;
  title: string;
  labels: string[];
  review_count: string;
  score: string;
  reviews: ReviewRecord[];
  final_review: ReviewRecord | null;
};

export type ReviewListResult = {
  execution_id: number;
  type: ReviewType;
  type_name: string;
  reviewed_total: number;
  summary: string;
  /** 页脚「评审最终评价分」= 各对象最后一条记录评分的算术平均，保留一位小数 */
  final_score: number | null;
  items: ReviewListRow[];
};

/** 5 类评审报告的列不完全一样，按表头文字定位，而不是写死下标 */
function locateColumns(headers: string[]) {
  const find = (patterns: RegExp[]) =>
    headers.findIndex((h) => patterns.some((p) => p.test(h)));

  // 需求评审/概设/提测演示 用「需求」列；详设用「任务名称」；用例评审用「测试用例」
  const taskCol = find([/任务名称/, /测试用例/, /用例名称/]);
  const targetCol = taskCol >= 0 ? taskCol : find([/^需求$/]);

  return {
    module: 0,
    target: targetCol,
    reviews: find([/预评审/, /同行评审/]),
    count: find([/评审次数/]),
    score: find([/平均分/, /覆盖/]),
    final: find([/最终评审/]),
  };
}

function headerOf(tableHtml: string): string[] {
  const thead = tableHtml.match(/<thead[\s\S]*?<\/thead>/i);
  if (!thead) return [];
  return [...thead[0].matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/gi)].map((m) => textOf(m[1]));
}

/** 解析评审报告列表页（table#mytable_detail） */
export function parseReviewListHtml(
  html: string,
  executionID: number,
  type: ReviewType
): ReviewListResult {
  const config = REVIEW_CONFIG[type];
  const table = findTable(html, "mytable_detail");
  const items: ReviewListRow[] = [];

  let summary = "";
  const tfoot = html.match(/<tfoot[\s\S]*?<\/tfoot>/i);
  if (tfoot) {
    summary = textOf(tfoot[0]).replace(/\s+/g, " ").trim();
  }

  // 页脚「评审最终评价分 97.5」在 tfoot 之外，单独取
  let finalScore: number | null = null;
  const scoreIdx = html.indexOf("评审最终评价分");
  if (scoreIdx >= 0) {
    const seg = textOf(html.slice(scoreIdx, scoreIdx + 400));
    const m = seg.match(/([\d.]+)/);
    if (m) finalScore = Number(m[1]);
  }

  if (table) {
    const headers = headerOf(table);
    const col = locateColumns(headers);
    const body = table
      .replace(/<thead[\s\S]*?<\/thead>/gi, "")
      .replace(/<tfoot[\s\S]*?<\/tfoot>/gi, "");
    const grid = buildGrid(extractRows(body));

    for (const row of grid) {
      if (row.length < 3) continue;

      const targetCell = col.target >= 0 ? (row[col.target] ?? "") : "";
      const targetText = textOf(targetCell);
      if (!targetText) continue;

      // 跳过表头残留行
      if (/^(模块|需求|任务名称|测试用例)$/.test(targetText)) continue;

      const idMatch =
        targetCell.match(/(?:storyView|taskView|testcaseView|story-view|task-view|testcase-view)-(\d+)/i) ??
        targetText.match(/#(\d+)/);

      const anchor = targetCell.match(/<a\b[^>]*>([\s\S]*?)<\/a>/i);
      const title = (anchor ? textOf(anchor[1]) : targetText).replace(/^#\d+\s*/, "").trim();

      const labels = [...targetCell.matchAll(/<span[^>]*class=["'][^"']*label[^"']*["'][^>]*>([\s\S]*?)<\/span>/gi)]
        .map((m) => textOf(m[1]))
        .filter(Boolean);

      const reviews = parseReviewRecords(col.reviews >= 0 ? (row[col.reviews] ?? "") : "");
      const finalRecords = parseReviewRecords(col.final >= 0 ? (row[col.final] ?? "") : "");

      items.push({
        module: textOf(row[col.module]),
        target_id: idMatch ? Number(idMatch[1]) : null,
        title,
        labels,
        review_count: col.count >= 0 ? textOf(row[col.count]) : "",
        score: col.score >= 0 ? textOf(row[col.score]) : "",
        reviews,
        final_review: finalRecords.length > 0 ? finalRecords[finalRecords.length - 1] : null,
      });
    }
  }

  return {
    execution_id: executionID,
    type,
    type_name: config.label,
    reviewed_total: items.length,
    summary,
    final_score: finalScore,
    items,
  };
}

/* ==========================================================================
 * 表单字段解析
 * ========================================================================== */

export type SelectOption = { value: string; label: string };

/** 取某个 select 下的选项 */
export function parseSelectOptions(html: string, name: string): SelectOption[] {
  const start = html.search(new RegExp(`<select[^>]*name=["']${name.replace(/[[\]]/g, "\\$&")}["']`, "i"));
  if (start < 0) return [];
  const end = html.indexOf("</select>", start);
  if (end < 0) return [];

  const options: SelectOption[] = [];
  for (const m of html.slice(start, end).matchAll(/<option\b([^>]*)>([\s\S]*?)<\/option>/gi)) {
    const attrs = m[1] ?? "";
    const value = decodeEntities((attrs.match(/value=["']([^"']*)["']/) ?? [])[1] ?? "");
    const label = textOf(m[2]) || decodeEntities((attrs.match(/title=["']([^"']*)["']/) ?? [])[1] ?? "");
    if (!value) continue;
    options.push({ value, label });
  }
  return options;
}

/** 读取表单当前值（用于编辑时保留未修改字段） */
export function readFormValues(html: string): Record<string, string> {
  const values: Record<string, string> = {};

  for (const m of html.matchAll(/<input\b([^>]*)>/gi)) {
    const attrs = m[1] ?? "";
    const name = (attrs.match(/name=["']([^"']+)["']/) ?? [])[1];
    if (!name) continue;
    const type = ((attrs.match(/type=["']([^"']+)["']/) ?? [])[1] ?? "text").toLowerCase();
    if (type === "checkbox" || type === "radio") {
      if (/\bchecked\b/i.test(attrs)) {
        values[name] = decodeEntities((attrs.match(/value=["']([^"']*)["']/) ?? [])[1] ?? "on");
      }
      continue;
    }
    values[name] = decodeEntities((attrs.match(/value=["']([^"']*)["']/) ?? [])[1] ?? "");
  }

  for (const m of html.matchAll(/<select\b([^>]*)>([\s\S]*?)<\/select>/gi)) {
    const name = ((m[1] ?? "").match(/name=["']([^"']+)["']/) ?? [])[1];
    if (!name) continue;
    const body = m[2] ?? "";
    const selected =
      body.match(/<option\b[^>]*value=["']([^"']*)["'][^>]*\bselected\b[^>]*>/i) ??
      body.match(/<option\b[^>]*\bselected\b[^>]*value=["']([^"']*)["']/i);
    values[name] = selected ? decodeEntities(selected[1]) : "";
  }

  for (const m of html.matchAll(/<textarea\b([^>]*)>([\s\S]*?)<\/textarea>/gi)) {
    const name = ((m[1] ?? "").match(/name=["']([^"']+)["']/) ?? [])[1];
    if (!name) continue;
    values[name] = decodeEntities((m[2] ?? "").trim());
  }

  return values;
}

/* ==========================================================================
 * 业务逻辑
 * ========================================================================== */

const NOISE_FIELDS = new Set(["viewport", "hiddenwin", "onlybody", "renderer"]);

function currentAccount(): string {
  return getEnvCredentials().account || "";
}

/** 拉取某一类评审报告 */
export async function fetchReviewList(
  executionID: number,
  type: ReviewType
): Promise<ReviewListResult> {
  const config = REVIEW_CONFIG[type];
  const html = await webGetHtml(`/reviewreport-${config.listMethod}-${executionID}.html?onlybody=yes`);
  return parseReviewListHtml(html, executionID, type);
}

/** 拉取「可评审对象」清单（含尚未评审的），并标注哪些已评审 */
export async function fetchReviewableTargets(executionID: number, type: ReviewType) {
  const config = REVIEW_CONFIG[type];
  const formHtml = await webGetHtml(
    `/reviewreport-${config.addMethod}-${executionID}.html?onlybody=yes`
  );
  const options = parseSelectOptions(formHtml, `${config.target}[1]`)
    // 禅道的下拉里除了空占位，还有一个 value='0' 的占位项，必须排除
    .filter((option) => Number(option.value) > 0);

  const list = await fetchReviewList(executionID, type);
  const reviewedIds = new Set(
    list.items.map((item) => item.target_id).filter((id): id is number => typeof id === "number")
  );

  const targets = options.map((option) => ({
    target_id: Number(option.value),
    // 选项标题形如 `47570:标题 (优先级:普通,预计工时:0)`
    title: option.label.replace(/^\d+:/, "").replace(/\s*\(优先级[:：][\s\S]*$/, "").trim(),
    reviewed: reviewedIds.has(Number(option.value)),
  }));

  // 对象池一致性校验：下拉的数量应当等于「已评审 + 汇总里的未评审数」。
  // 对不上说明下拉里混进了不参与评审的对象（实测详细设计评审会把部分任务算进来）。
  const notices: string[] = [];
  const summaryUnreviewed = list.summary.match(/未评审【(\d+)】/)?.[1];
  const expected =
    summaryUnreviewed !== undefined
      ? reviewedIds.size + Number(summaryUnreviewed)
      : /已全部评审/.test(list.summary)
        ? reviewedIds.size
        : null;
  if (expected !== null && expected !== targets.length) {
    notices.push(
      `下拉候选 ${targets.length} 个，但报告统计为 ${expected} 个（已评审 ${reviewedIds.size} + 未评审 ${
        expected - reviewedIds.size
      }）。下拉里可能混入了不参与评审的对象，以报告统计为准。`
    );
  }

  return {
    execution_id: executionID,
    type,
    type_name: config.label,
    total: targets.length,
    reviewed: targets.filter((t) => t.reviewed).length,
    unreviewed: targets.filter((t) => !t.reviewed).length,
    final_score: list.final_score,
    targets,
    ...(notices.length > 0 ? { notices } : {}),
  };
}

/** 读取评审对象正文，供调用方撰写真实评审意见 */
export async function fetchReviewContext(type: ReviewType, targetIDs: number[]) {
  const config = REVIEW_CONFIG[type];
  const results = [];

  for (const id of targetIDs) {
    if (config.target === "story") {
      try {
        const story = await zentaoApi<ZenTaoStory>(`/stories/${id}`);
        results.push({
          target_id: id,
          title: story?.title ?? "",
          spec: stripTags(story?.spec ?? ""),
          verify: stripTags(story?.verify ?? ""),
          hld: stripTags((story as { tthldesign?: string })?.tthldesign ?? ""),
          dev_test: stripTags((story as { ttdevtest?: string })?.ttdevtest ?? ""),
        });
      } catch (err) {
        results.push({ target_id: id, error: err instanceof Error ? err.message : String(err) });
      }
      continue;
    }

    if (config.target === "task") {
      try {
        const task = await zentaoApi<ZenTaoTask>(`/tasks/${id}`);
        results.push({
          target_id: id,
          title: task?.name ?? "",
          desc: stripTags(task?.desc ?? ""),
        });
      } catch (err) {
        results.push({ target_id: id, error: err instanceof Error ? err.message : String(err) });
      }
      continue;
    }

    // 测试用例：REST 无稳定接口，退回 Web 页面
    try {
      const html = await webGetHtml(`/testcase-view-${id}.html?onlybody=yes`);
      results.push({ target_id: id, title: textOf((html.match(/<title>([\s\S]*?)<\/title>/i) ?? [])[1]), text: textOf(html).slice(0, 2000) });
    } catch (err) {
      results.push({ target_id: id, error: err instanceof Error ? err.message : String(err) });
    }
  }

  return { type, type_name: config.label, targets: results };
}

export type ReviewDraft = {
  target_id: number;
  reviewer?: string;
  result?: ReviewResult;
  score?: number;
  comment?: string;
  analysis?: string;
  opinion?: string;
};

function composeComment(type: ReviewType, item: ReviewDraft): string {
  const config = REVIEW_CONFIG[type];
  if (item.analysis || item.opinion) {
    const parts: string[] = [];
    if (item.analysis) parts.push(`【${config.prefix}简析】${item.analysis.trim()}`);
    if (item.opinion) parts.push(`【评审意见】${item.opinion.trim()}`);
    // 前一段结尾的句号/分号要吃掉，否则拼出来是「…切片。；【评审意见】…」
    return parts
      .map((part, i) => (i < parts.length - 1 ? part.replace(/[。；;，,、\s]+$/u, "") : part))
      .join("；");
  }
  return (item.comment ?? "").trim();
}

/**
 * 批量新增评审记录。
 *
 * 走**单条**接口 `/{type}add-{targetID}-manage.html`，而不是批量接口，原因：
 * 1. `hldaddmuti` 会挂起超时；
 * 2. 单条能逐条定位失败原因，批量只能整批报错；
 * 3. 单条接口对**不存在的对象也返回"保存成功"**，所以提交完必须回查复核。
 */
export async function addReviews(executionID: number, type: ReviewType, items: ReviewDraft[]) {
  const config = REVIEW_CONFIG[type];
  if (items.length === 0) throw new Error("请至少提供一条评审记录");

  const reviewable = await fetchReviewableTargets(executionID, type);
  const validIDs = new Set(reviewable.targets.map((t) => t.target_id));

  const invalid = items.filter((item) => !validIDs.has(item.target_id));
  if (invalid.length > 0) {
    throw new Error(
      `以下${config.targetLabel}不在执行 #${executionID} 的${config.label}可评审范围内：` +
        invalid.map((i) => `#${i.target_id}`).join("、") +
        `。请先调用 list_reviewable_targets 确认对象 ID`
    );
  }

  const missingComment = items.filter((item) => !composeComment(type, item));
  if (missingComment.length > 0) {
    throw new Error(
      `以下${config.targetLabel}缺少评审意见：` +
        missingComment.map((i) => `#${i.target_id}`).join("、") +
        `。请先调用 get_review_context 读取正文，再通过 analysis/opinion 或 comment 传入真实评审意见`
    );
  }

  const account = currentAccount();
  const notices: string[] = [];

  let snapshotted = false;
  const beforeByTarget = new Map<number, { ids: Set<number>; mineComments: Set<string> }>();
  try {
    const before = await fetchReviewList(executionID, type);
    snapshotted = true;
    for (const item of before.items) {
      if (item.target_id == null) continue;
      beforeByTarget.set(item.target_id, {
        ids: new Set(item.reviews.flatMap((rec) => (rec.review_id == null ? [] : [rec.review_id]))),
        mineComments: new Set(item.reviews.filter((rec) => rec.is_myself).map((rec) => rec.comment)),
      });
    }
  } catch (err) {
    notices.push(
      `提交前无法读取报告，本次不把已有记录判为新落地：${err instanceof Error ? err.message : String(err)}`
    );
  }

  const results: Array<{
    target_id: number;
    reviewer: string;
    result: string;
    result_label: string;
    score?: number;
    comment: string;
    /** 意见字数，超过 COMMENT_MAX 会在 notices 里提示 */
    comment_length: number;
    submitted: boolean;
    /** 回查后是否真的出现在报告里（支持/管理类任务会"提交成功但不落库"） */
    landed: boolean;
    message: string;
  }> = [];

  for (const item of items) {
    const reviewer = item.reviewer?.trim() || account;
    const score = config.hasScore ? (item.score ?? config.defaultScore ?? 98) : undefined;
    const comment = composeComment(type, item);

    if (score !== undefined && (score < STANDARD_SCORE_MIN || score > STANDARD_SCORE_MAX)) {
      notices.push(`#${item.target_id} 评分 ${score} 超出本组织规范 ${STANDARD_SCORE_MIN}-${STANDARD_SCORE_MAX} 分`);
    }

    if (comment.length > COMMENT_MAX) {
      notices.push(
        `#${item.target_id} 评审意见 ${comment.length} 字，超过建议上限 ${COMMENT_MAX} 字` +
          `（简析 ≤${ANALYSIS_MAX} 字、意见 ≤${OPINION_MAX} 字）。报告的意见列很窄，写长了整行被撑开没法扫读，` +
          `简析只写这段需求在干什么、不要复述原文，意见只写结论和必要的补充要求。`
      );
    }

    const payload: Record<string, string> = {
      uid: "",
      reviewer,
      result: item.result ?? "pass",
      comment,
    };
    if (score !== undefined) payload.ttcheckScore = String(score);

    let submitted = false;
    let message = "";
    try {
      const outcome = await submitWebForm(
        `/reviewreport-${config.singleAddMethod}-${item.target_id}-manage.html?onlybody=yes`,
        payload
      );
      submitted = outcome.ok;
      message = outcome.message;
    } catch (err) {
      submitted = false;
      message = err instanceof Error ? err.message : String(err);
    }

    results.push({
      target_id: item.target_id,
      reviewer,
      result: item.result ?? "pass",
      result_label: RESULT_LABELS[item.result ?? "pass"],
      score,
      comment,
      comment_length: comment.length,
      submitted,
      landed: false,
      message,
    });
  }

  // 全部失败要显式抛错，否则调用方容易只看 success:false 而忽略失败原因
  const failed = results.filter((r) => !r.submitted);
  if (failed.length === results.length) {
    throw new Error(
      `评审意见提交全部失败：` + failed.map((r) => `#${r.target_id} ${r.message}`).join("；")
    );
  }

  // 复核：单条接口对不存在的对象也会返回成功，只有回查列表才能确认真的落库
  const submittedAny = results.some((r) => r.submitted);
  let finalScore: number | null = null;
  if (submittedAny) {
    try {
      const after = await fetchReviewList(executionID, type);
      finalScore = after.final_score;
      for (const r of results) {
        if (!r.submitted || !snapshotted) continue;
        const row = after.items.find((item) => item.target_id === r.target_id);
        const prior = beforeByTarget.get(r.target_id);
        const ids = prior?.ids ?? new Set<number>();
        const mineComments = prior?.mineComments ?? new Set<string>();
        r.landed = Boolean(
          row &&
            row.reviews.some((rec) => {
              if (rec.review_id != null && !ids.has(rec.review_id)) return true;
              return (
                rec.review_id == null &&
                rec.is_myself &&
                rec.comment === r.comment &&
                !mineComments.has(rec.comment)
              );
            })
        );
      }
    } catch (err) {
      notices.push(`提交后复核失败（结果可能已写入，请手动查看报告）：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const notLanded = results.filter((r) => r.submitted && !r.landed);
  if (notLanded.length > 0) {
    const ids = `#${notLanded.map((r) => r.target_id).join("、#")}`;
    if (type === "dd") {
      notices.push(
        `${notLanded.length} 个对象提交成功但报告里仍未出现（${ids}）。禅道对「支持/管理类」任务（出差支持、环境问题、操作指导、缺陷处理、原型设计、产品验证、项目管理、UI、设计、测试、需求分析、会议讨论、需求确认）没有详细设计产出，会接受提交但不计入评审——这是系统限制，重试无效。`
      );
    } else {
      notices.push(
        `${notLanded.length} 个对象提交成功但报告里仍未出现新的评审记录（${ids}）。请稍后重试，或在报告页人工核对。`
      );
    }
  }

  return {
    success: results.every((r) => r.submitted && r.landed),
    execution_id: executionID,
    type,
    type_name: config.label,
    count: results.filter((r) => r.landed).length,
    submitted: results.filter((r) => r.submitted).length,
    final_score: finalScore,
    items: results,
    ...(notices.length > 0 ? { notices } : {}),
  };
}

/** 从列表中定位某对象的一条评审记录 ID */
export async function resolveReviewID(params: {
  type: ReviewType;
  target_id: number;
  execution_id?: number;
  review_id?: number;
  reviewer?: string;
}): Promise<number> {
  if (params.review_id && params.review_id > 0) return params.review_id;
  if (!params.execution_id) {
    throw new Error("未提供 review_id 时，需要提供 execution_id 以便检索该对象的评审记录");
  }

  const list = await fetchReviewList(params.execution_id, params.type);
  const row = list.items.find((item) => item.target_id === params.target_id);
  if (!row || row.reviews.length === 0) {
    throw new Error(
      `在执行 #${params.execution_id} 的${list.type_name}中未找到 #${params.target_id} 的评审记录`
    );
  }

  const candidates = row.reviews.filter((r) => typeof r.review_id === "number");
  if (candidates.length === 0) {
    throw new Error(`#${params.target_id} 的评审记录没有可编辑的 ID（可能当前账号无编辑权限）`);
  }

  const wanted = params.reviewer?.trim();
  const matched = wanted
    ? candidates.filter((r) => r.reviewer === wanted || r.reviewer.includes(wanted))
    : candidates.filter((r) => r.is_myself);

  const pool = matched.length > 0 ? matched : candidates;
  return pool[pool.length - 1].review_id as number;
}

/** 修改已录入的评审记录（先读表单当前值，只覆盖传入字段） */
export async function updateReview(params: {
  type: ReviewType;
  target_id: number;
  execution_id?: number;
  review_id?: number;
  reviewer?: string;
  result?: ReviewResult;
  score?: number;
  comment?: string;
}) {
  const config = REVIEW_CONFIG[params.type];
  const reviewID = await resolveReviewID(params);
  const path = `/reviewreport-${config.editMethod}-${params.target_id}-${reviewID}.html?onlybody=yes`;

  const pageHtml = await webGetHtml(path);
  const current = readFormValues(pageHtml);
  if (!current.result && !current.comment && !current.reviewer) {
    throw new Error(`无法读取评审记录 #${reviewID} 的编辑表单，请确认该记录是否存在及当前账号权限`);
  }

  const payload: Record<string, string> = {};
  for (const [key, value] of Object.entries(current)) {
    if (NOISE_FIELDS.has(key)) continue;
    payload[key] = value;
  }

  if (params.result !== undefined) payload.result = params.result;
  if (params.comment !== undefined) payload.comment = params.comment;

  // 评分字段在各类型下名字不同（score / ttcheckScore …），统一按「number 输入框」定位
  let appliedScore: number | undefined;
  if (config.hasScore && params.score !== undefined) {
    const scoreField = Object.entries(current).find(([key]) => /score/i.test(key))?.[0];
    if (!scoreField) {
      throw new Error(`当前${config.label}编辑页未提供评分字段，无法写入评分`);
    }
    payload[scoreField] = String(params.score);
    appliedScore = params.score;
  }

  if (!payload.comment?.trim()) {
    throw new Error("评审意见不能为空");
  }

  const outcome = await submitWebForm(path, payload);
  if (!outcome.ok) {
    throw new Error(`修改评审记录失败：${outcome.message}`);
  }

  const notices: string[] = [];
  // 编辑页的 reviewer 下拉是 disabled，服务端会忽略；要换人只能新增一条
  if (params.reviewer !== undefined && params.reviewer !== payload.reviewer) {
    notices.push(
      `评审人无法通过编辑修改（禅道编辑页该字段是 disabled，服务端直接忽略）。当前仍是「${payload.reviewer}」。要换评审人只能在报告页新增一条记录，但会让评审次数 +1 并影响平均分。`
    );
  }
  if (payload.comment.length > COMMENT_MAX) {
    notices.push(
      `评审意见 ${payload.comment.length} 字，超过建议上限 ${COMMENT_MAX} 字（简析 ≤${ANALYSIS_MAX} 字、意见 ≤${OPINION_MAX} 字）。`
    );
  }

  return {
    success: true,
    type: params.type,
    type_name: config.label,
    target_id: params.target_id,
    review_id: reviewID,
    reviewer: payload.reviewer,
    result: payload.result,
    result_label: RESULT_LABELS[(payload.result as ReviewResult) ?? "pass"],
    score: appliedScore,
    comment: payload.comment,
    comment_length: payload.comment.length,
    ...(notices.length > 0 ? { notices } : {}),
  };
}

/**
 * 把报告的「评审最终评价分」调到目标值。
 *
 * 该分数 = 各对象**最后一条**评审记录评分的算术平均（保留一位小数）。
 * 做法：按 `目标 × 条数` 反算总分差，用 ±1 微调——提分先抬最低分、降分先压最高分，
 * 这样改动条数最少，分差分布也自然，不会整批挤到同一档。
 */
export async function setFinalScore(
  executionID: number,
  type: ReviewType,
  target: number,
  opts: { minScore?: number; maxScore?: number } = {}
) {
  const config = REVIEW_CONFIG[type];
  if (!config.hasScore) {
    throw new Error(`${config.label}没有评分项，无法调整最终评价分（只有 hld/dd/tc 有）`);
  }

  const lo = opts.minScore ?? 90;
  const hi = opts.maxScore ?? 100;
  if (target < lo || target > hi) {
    throw new Error(`目标分 ${target} 超出允许区间 ${lo}~${hi}`);
  }

  const list = await fetchReviewList(executionID, type);
  const recs: Array<{ target_id: number; review_id: number; score: number; orig: number }> = [];

  for (const item of list.items) {
    const last = [...item.reviews].reverse().find((r) => r.score !== null && r.review_id !== null);
    if (last && item.target_id !== null) {
      recs.push({
        target_id: item.target_id,
        review_id: last.review_id as number,
        score: last.score as number,
        orig: last.score as number,
      });
    }
  }

  if (recs.length === 0) {
    throw new Error(`执行 #${executionID} 的${config.label}还没有任何带评分的记录，请先用 add_reviews 新增`);
  }

  const n = recs.length;
  const currentSum = recs.reduce((sum, r) => sum + r.score, 0);
  const before = currentSum / n;
  const minSum = n * lo;
  const maxSum = recs.reduce((sum, r) => sum + Math.max(hi, r.score), 0);
  // 页面按一位小数显示。奇数条、半分目标时 round(target * n) 的平均对不上这个显示值，写入前先确认存在能显示成目标分的整数总分。
  const wanted = Number(target.toFixed(1));
  let goal: number | null = null;
  let bestDist = Infinity;
  for (let sum = minSum; sum <= maxSum; sum++) {
    if (Number((sum / n).toFixed(1)) !== wanted) continue;
    const dist = Math.abs(sum - currentSum);
    if (goal === null || dist < bestDist) {
      goal = sum;
      bestDist = dist;
    }
  }
  if (goal === null) {
    throw new Error(
      `整数评分无法把 ${n} 条记录的平均分调到 ${wanted}（页面按一位小数显示）。在单条 ${lo}~${hi} 的范围内没有能显示成该分数的总分，未写入任何修改。`
    );
  }

  let delta = goal - currentSum;
  if (!Number.isInteger(delta)) {
    throw new Error(`当前评分不是整数，无法用 ±1 把平均分调到 ${wanted}，未写入任何修改。`);
  }

  const maxSteps = n * (hi - lo) + 1;
  let steps = 0;
  while (delta !== 0) {
    if (++steps > maxSteps) break;
    const pool = recs.filter((r) => (delta > 0 ? r.score < hi : r.score > lo));
    if (pool.length === 0) break;
    const pick =
      delta > 0
        ? pool.reduce((a, b) => (b.score < a.score ? b : a))
        : pool.reduce((a, b) => (b.score > a.score ? b : a));
    pick.score += delta > 0 ? 1 : -1;
    delta += delta > 0 ? -1 : 1;
  }
  if (delta !== 0) {
    throw new Error(`在单条 ${lo}~${hi} 的范围内无法把平均分调到 ${wanted}，未写入任何修改。`);
  }

  const plan = recs.filter((r) => r.score !== r.orig);
  const changed: Array<{ target_id: number; review_id: number; from: number; to: number; ok: boolean; message: string }> = [];
  let stopped = false;

  for (const p of plan) {
    try {
      await updateReview({
        type,
        target_id: p.target_id,
        review_id: p.review_id,
        score: p.score,
      });
      changed.push({ target_id: p.target_id, review_id: p.review_id, from: p.orig, to: p.score, ok: true, message: "已更新" });
    } catch (err) {
      changed.push({
        target_id: p.target_id,
        review_id: p.review_id,
        from: p.orig,
        to: p.score,
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      });
      stopped = true;
      break;
    }
  }

  let scoreAfter: number | null = null;
  let verifyError = "";
  try {
    const after = await fetchReviewList(executionID, type);
    scoreAfter = after.final_score;
  } catch (err) {
    verifyError = err instanceof Error ? err.message : String(err);
  }

  const reached = scoreAfter != null && Number(scoreAfter.toFixed(1)) === wanted;
  const success = !stopped && changed.every((c) => c.ok) && reached && !verifyError;
  let message = "";
  if (!success) {
    if (verifyError) {
      message = `已写入的修改见 changes，回查失败：${verifyError}`;
    } else if (stopped || changed.some((c) => !c.ok)) {
      message = "部分评分已写入，但没有全部成功，未再继续。已写入的修改见 changes。";
    } else {
      message = `评分已提交，但回查最终评价分是 ${scoreAfter ?? "空"}，没有调到 ${wanted}。`;
    }
  }

  return {
    success,
    execution_id: executionID,
    type,
    type_name: config.label,
    records: n,
    score_before: Number(before.toFixed(2)),
    score_target: target,
    score_after: scoreAfter,
    changed_count: changed.filter((c) => c.ok).length,
    changes: changed,
    ...(message ? { message } : {}),
  };
}

/** 书写最终评审意见 */
export async function setFinalReview(
  type: ReviewType,
  targetID: number,
  result: ReviewResult,
  comment: string
) {
  const config = REVIEW_CONFIG[type];
  const path = `/reviewreport-${config.finalMethod}-${targetID}.html?onlybody=yes`;
  const pageHtml = await webGetHtml(path);
  const current = readFormValues(pageHtml);

  const payload: Record<string, string> = {};
  for (const [key, value] of Object.entries(current)) {
    if (NOISE_FIELDS.has(key)) continue;
    payload[key] = value;
  }
  payload.countFinal = payload.countFinal || "1";
  payload.result = result;
  payload.comment = comment;

  const outcome = await submitWebForm(path, payload);
  if (!outcome.ok) {
    throw new Error(`书写最终评审意见失败：${outcome.message}`);
  }

  return {
    success: true,
    type,
    type_name: config.label,
    target_id: targetID,
    result,
    result_label: RESULT_LABELS[result],
    comment,
  };
}

/* ==========================================================================
 * MCP 工具注册
 * ========================================================================== */

const TYPE_ENUM = z.enum(["req", "hld", "dd", "tc", "td"]);
const TYPE_DESC =
  "评审类型：req 需求评审 / hld 概要设计评审 / dd 详细设计评审 / tc 测试用例评审 / td 提测演示评审";

export function registerReviewReportTools(server: McpServer) {
  server.tool(
    "list_review_reports",
    "查询某个执行（迭代）的评审报告：已评审对象、每位评审人的结论与意见、评审次数、最终评审意见，以及页面底部的评审总结（通过数 / 一次性通过率 / 未评审数）。不传 type 时返回全部 5 类评审。",
    {
      execution_id: z.number().int().describe("执行（迭代/项目）ID，例如 1507"),
      type: TYPE_ENUM.optional().describe(TYPE_DESC),
    },
    async ({ execution_id, type }) => {
      try {
        const types: ReviewType[] = type ? [type] : (Object.keys(REVIEW_CONFIG) as ReviewType[]);
        const reports = [];
        for (const t of types) {
          try {
            reports.push(await fetchReviewList(execution_id, t));
          } catch (err) {
            reports.push({
              execution_id,
              type: t,
              type_name: REVIEW_CONFIG[t].label,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
        return zentaoOk({ execution_id, count: reports.length, reports });
      } catch (err) {
        return asError(err);
      }
    }
  );

  server.tool(
    "list_reviewable_targets",
    "列出某个执行（迭代）下所有可参与评审的对象（需求/任务/用例），并标注哪些已经评审过、哪些还没评审。用来找「还有哪些没评审」以及确认合法的对象 ID。",
    {
      execution_id: z.number().int().describe("执行（迭代/项目）ID"),
      type: TYPE_ENUM.describe(TYPE_DESC),
    },
    async ({ execution_id, type }) => {
      try {
        return zentaoOk(await fetchReviewableTargets(execution_id, type));
      } catch (err) {
        return asError(err);
      }
    }
  );

  server.tool(
    "get_review_context",
    "读取评审对象的真实正文（需求描述/验收标准/概要设计/自测说明，或任务详细设计描述），供撰写有依据的评审意见。写评审意见前应先调用本工具，不要凭标题臆测。",
    {
      type: TYPE_ENUM.describe(TYPE_DESC),
      target_ids: z.array(z.number().int()).min(1).describe("要读取的对象 ID 列表（需求/任务/用例 ID）"),
    },
    async ({ type, target_ids }) => {
      try {
        return zentaoOk(await fetchReviewContext(type, target_ids));
      } catch (err) {
        return asError(err);
      }
    }
  );

  server.tool(
    "add_reviews",
    "批量新增评审意见。逐条提交（走单条新增接口，不受 5 行限制），提交后自动回查报告确认是否真的落库。评审意见必填，可用 comment 直接给全文，或用 analysis + opinion 自动拼成「【X简析】…；【评审意见】…」。意见要短：简析 ≤80 字、意见 ≤120 字、全文 ≤200 字——报告的意见列很窄，写长了整行被撑开没法扫读，超长会在 notices 里提示。",
    {
      execution_id: z.number().int().describe("执行（迭代/项目）ID"),
      type: TYPE_ENUM.describe(TYPE_DESC),
      items: z
        .array(
          z.object({
            target_id: z.number().int().describe("对象 ID（req/hld/td 为需求 ID，dd 为任务 ID，tc 为用例 ID）"),
            result: z.enum(RESULT_VALUES).optional().default("pass").describe("评审结论，默认 pass"),
            score: z
              .number()
              .min(0)
              .max(100)
              .optional()
              .describe("评分，仅 hld/dd/tc 有效；本组织规范 95-98 分，默认 98（tc 为 96）"),
            reviewer: z.string().optional().describe("评审人账号，默认当前登录账号"),
            analysis: z
              .string()
              .optional()
              .describe("简析：≤80 字，1~2 句说清这段需求/任务在做什么。不要复述原文、不要罗列字段"),
            opinion: z
              .string()
              .optional()
              .describe("评审意见：≤120 字，先给结论，再列必要的补充要求（最多 2~3 条）。不要重复简析"),
            comment: z
              .string()
              .optional()
              .describe("评审意见全文（给了 analysis/opinion 时忽略此项）。建议 ≤200 字"),
          })
        )
        .min(1)
        .describe("评审记录列表"),
    },
    async ({ execution_id, type, items }) => {
      try {
        return zentaoOk(await addReviews(execution_id, type, items));
      } catch (err) {
        return asError(err);
      }
    }
  );

  server.tool(
    "edit_review",
    "修改已录入的评审记录的结论/评分/意见。只覆盖传入的字段，其余自动沿用记录原值（会先读编辑页当前值）。不传 review_id 时用 execution_id + target_id 自动定位本人的最新一条记录。注意：评审人不可修改（禅道编辑页该字段是 disabled），要换人只能新增一条。",
    {
      type: TYPE_ENUM.describe(TYPE_DESC),
      target_id: z.number().int().describe("对象 ID"),
      review_id: z.number().int().optional().describe("评审记录 ID（可选，精确指定）"),
      execution_id: z.number().int().optional().describe("执行 ID（未传 review_id 时必填，用于检索记录）"),
      reviewer: z
        .string()
        .optional()
        .describe("（不支持）想改成指定评审人——禅道编辑页该字段 disabled，传了会被忽略并返回提示"),
      result: z.enum(RESULT_VALUES).optional().describe("改为指定评审结论"),
      score: z.number().min(0).max(100).optional().describe("改为指定评分（仅 hld/dd/tc）"),
      comment: z.string().optional().describe("改为指定评审意见（建议 ≤200 字）"),
    },
    async (args) => {
      try {
        return zentaoOk(await updateReview(args));
      } catch (err) {
        return asError(err);
      }
    }
  );

  server.tool(
    "set_final_score",
    "把报告的「评审最终评价分」精确调到目标值（如 97.5）。该分数 = 各对象最后一条评审记录评分的算术平均，工具按目标反算总分差后用 ±1 微调，改动条数最少、分差分布自然，只改评分不动评审意见。仅 hld/dd/tc 可用。",
    {
      execution_id: z.number().int().describe("执行（迭代/项目）ID"),
      type: TYPE_ENUM.describe(TYPE_DESC),
      target: z.number().describe("目标最终评价分，如 97.5"),
      min_score: z.number().optional().describe("单条评分下限，默认 90"),
      max_score: z.number().optional().describe("单条评分上限，默认 100"),
    },
    async ({ execution_id, type, target, min_score, max_score }) => {
      try {
        return zentaoOk(
          await setFinalScore(execution_id, type, target, { minScore: min_score, maxScore: max_score })
        );
      } catch (err) {
        return asError(err);
      }
    }
  );

  server.tool(
    "set_final_review",
    "书写最终评审意见（把各评审人的意见汇总成一条最终结论，系统记录）。",
    {
      type: TYPE_ENUM.describe(TYPE_DESC),
      target_id: z.number().int().describe("对象 ID"),
      result: z.enum(RESULT_VALUES).describe("最终结论"),
      comment: z.string().min(1).describe("最终评审意见"),
    },
    async ({ type, target_id, result, comment }) => {
      try {
        return zentaoOk(await setFinalReview(type, target_id, result, comment));
      } catch (err) {
        return asError(err);
      }
    }
  );
}
