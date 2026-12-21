# 禅道（ZenTao）MCP Server

基于 Model Context Protocol (MCP) 构建的禅道项目管理工具集服务，采用按领域分层的模块化架构，支持 AI 助手（如 Antigravity、Claude、Cursor 等）直接通过标准协议操作禅道需求、任务、计划、执行、图片附件与评审报告。

支持**两种运行模式**：

| 模式 | 适用场景 | 客户端要求 | 多人隔离 |
| :--- | :--- | :--- | :--- |
| **中心服务器模式（HTTP / SSE + Docker）** | **团队共享推荐**：部署在一台内网/云服务器上，全员直连线上地址 | **免装 Node.js / Git**，直接填 URL 与自己的禅道账号密码 | ✅ 会话级隔离，各用各的账号，绝不串号 |
| **本地进程模式（Stdio / `npx`）** | 个人本机使用，由 MCP 客户端拉起本地子进程 | 需本机安装 Node.js（≥ 18）和 Git | 单机独享 |

---

## 方式一：中心服务器远程部署（Docker + HTTP / SSE，团队推荐）

本服务原生支持 **Streamable HTTP（`/mcp`）** 与 **传统 SSE（`/sse` + `/messages`）** 双协议，并内置**会话过期自动重登重试**、**东八区时区固定**、**接口超时保护**与**多用户 Token 隔离**。

### 1. 服务端部署（管理员操作一次，不写死任何个人账号）

#### 方法 A：克隆仓库后 Docker Compose 一键启动（推荐）

```bash
git clone https://github.com/fragrans-maotou/zentao-mcp.git
cd zentao-mcp

# 仅需指定公司禅道地址即可启动（不配置个人账号密码）
ZENTAO_BASE="http://192.168.1.150:88/zentao" docker compose up -d --build
```

#### 方法 B：免 `git clone`，单文件 `docker-compose.yml` 直接从 GitHub 拉取构建

如果不想在服务器上手动克隆代码目录，可在任意目录新建 `docker-compose.yml`：

```yaml
services:
  zentao-mcp:
    build: https://github.com/fragrans-maotou/zentao-mcp.git#main
    container_name: zentao-mcp
    restart: unless-stopped
    ports:
      - "${MCP_HTTP_PORT:-3000}:3000"
    environment:
      TZ: Asia/Shanghai
      ZENTAO_TIMEZONE: Asia/Shanghai
      MCP_TRANSPORT: http
      MCP_HTTP_HOST: 0.0.0.0
      MCP_HTTP_PORT: 3000
      ZENTAO_BASE: ${ZENTAO_BASE:-http://192.168.1.150:88/zentao}
      ZENTAO_DISABLE_LOCAL_FILE: "true"
```

然后直接执行：

```bash
ZENTAO_BASE="http://192.168.1.150:88/zentao" docker compose up -d --build
```

#### 方法 C：不用 Docker，直接用 Node.js 启动

```bash
git clone https://github.com/fragrans-maotou/zentao-mcp.git
cd zentao-mcp
npm install
npm run build
MCP_HTTP_PORT=3000 ZENTAO_BASE="http://192.168.1.150:88/zentao" npm run start:http
```

#### 验证部署与常用运维命令

```bash
# 1. 健康检查（返回 {"status":"ok", ...} 即表示服务正常）
curl http://你的服务器IP:3000/health

# 2. 查看实时日志
docker compose logs -f

# 3. 拉取最新代码并重建更新容器
git pull && ZENTAO_BASE="http://192.168.1.150:88/zentao" docker compose up -d --build

# 4. 停止并移除容器
docker compose down
```

启动后线上提供以下端点：
- **Streamable HTTP（MCP 新标准）**：`http://<server-ip>:3000/mcp`
- **SSE（兼容传统 SSE 客户端）**：`http://<server-ip>:3000/sse`（消息投递：`POST /messages`）
- **健康检查**：`http://<server-ip>:3000/health`

---

### 2. 团队成员接入指南（每个人填自己的禅道账号密码）

团队成员**无需安装 Node.js 或 Git**，在自己的 MCP 客户端里直接配置线上地址，并带上**自己的禅道账号密码**即可（支持以下 3 种传参方式，服务端内存中按会话完全隔离，绝不串号）：

#### 接入方式 1：通过 `headers` 传入个人账号密码（推荐）

```json
{
  "mcpServers": {
    "zentao": {
      "type": "streamable-http",
      "url": "http://你的MCP服务器IP:3000/mcp",
      "headers": {
        "X-Zentao-Account": "你自己的禅道账号",
        "X-Zentao-Password": "你自己的禅道密码"
      }
    }
  }
}
```

> 若服务端启用了 `MCP_AUTH_TOKEN`，在 `headers` 中额外增加 `"Authorization": "Bearer 你的服务端密钥"` 即可；也支持标准 HTTP Basic Auth（`Authorization: Basic <base64(账号:密码)>`）。

#### 接入方式 2：在 URL 参数中带个人账号密码（适合只支持填一个 URL 的客户端或 SSE 客户端）

- **Streamable HTTP**：
  ```json
  {
    "mcpServers": {
      "zentao": {
        "type": "streamable-http",
        "url": "http://你的MCP服务器IP:3000/mcp?account=你自己的禅道账号&password=你自己的禅道密码"
      }
    }
  }
  ```
- **SSE**：
  ```json
  {
    "mcpServers": {
      "zentao": {
        "type": "sse",
        "url": "http://你的MCP服务器IP:3000/sse?account=你自己的禅道账号&password=你自己的禅道密码"
      }
    }
  }
  ```

#### 接入方式 3：只配纯 URL，在对话中用 `login` 工具登录

客户端只填 `http://你的MCP服务器IP:3000/mcp`（或 `/sse`），连接后在对话中直接让 AI 调用 `login` 传入你的禅道账号和密码，登录态仅绑定在当前会话内。

> [!WARNING]
> **线上安全提示**：
> 1. 仅限公司内网使用时可直接用 `http://`；若需公网访问，请在前方加一层 **HTTPS 反向代理**（如 Nginx / Caddy）。
> 2. 推荐优先使用 **方式 1（Headers）** 或 **方式 3（`login`）**，避免 URL 参数中的密码落入反向代理访问日志。

---

### 3. 服务端环境变量一览

| 环境变量 | 必填 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `ZENTAO_BASE` | 是 | - | 公司禅道地址，如 `http://192.168.1.150:88/zentao`（客户端也可通过 `X-Zentao-Base` 或 `?base=` 覆盖） |
| `MCP_TRANSPORT` | 否 | `stdio` | 设为 `http`（或传入 `--http` 参数）时启动远程 HTTP/SSE 中心服务 |
| `MCP_HTTP_PORT` | 否 | `3000` | HTTP/SSE 监听端口 |
| `MCP_HTTP_HOST` | 否 | `0.0.0.0` | HTTP/SSE 监听地址 |
| `MCP_AUTH_TOKEN` | 否 | 空（不鉴权） | 可选网关访问密钥；设置后客户端需携带 `Authorization: Bearer <token>` 或 `X-MCP-Token` |
| `MCP_SESSION_TTL_MS` | 否 | `7200000` (2h) | 远程闲置会话自动回收超时时间（毫秒） |
| `ZENTAO_TIMEZONE` | 否 | `Asia/Shanghai` | 防并发时间戳格式化时区，避免 UTC 容器时区偏差 |
| `ZENTAO_WEB_TIMEOUT_MS` | 否 | `60000` | 请求禅道 REST / Web 接口超时毫秒数 |
| `ZENTAO_MAX_IMAGE_MB` | 否 | `10` | `upload_image` 单张图片最大体积（MB） |
| `ZENTAO_DISABLE_LOCAL_FILE` | 否 | Docker 下默认 `true` | 远程模式下禁止通过 `image_path` 读取服务器本地文件，仅允许 `image_base64` |

---

## 方式二：本地进程模式（Stdio / `npx`，个人本机使用）

如果你希望由 MCP 客户端在本机直接拉起子进程，本机需先安装 **Node.js（≥ 18）** 和 **Git**（拉取公开仓库**不需要 GitHub 账号或登录**）。

### 1. 安装 Node.js 与 Git

- **Node.js**：访问 [https://nodejs.org/](https://nodejs.org/) 下载 LTS 安装包（Windows 选 `.msi`），勾选 **Add to PATH**；终端验证 `node -v` 和 `npx -v`。
- **Git**：访问 [https://git-scm.com/download/win](https://git-scm.com/download/win) 安装，选项默认；终端验证 `git --version`。

### 2. 配置 MCP 客户端

```json
{
  "mcpServers": {
    "zentao": {
      "command": "npx",
      "args": ["-y", "git+https://github.com/fragrans-maotou/zentao-mcp.git"],
      "env": {
        "ZENTAO_BASE": "http://your-zentao-host/zentao",
        "ZENTAO_ACCOUNT": "your_account",
        "ZENTAO_PASSWORD": "your_password"
      }
    }
  }
}
```

保存后重启 MCP 客户端即可。首次启动时 `npx` 会从 GitHub 拉取并缓存，之后秒开。

### 3. 本地开发与测试

```bash
# 安装依赖
npm install

# 编译项目
npm run build

# 运行全量单元测试与集成测试
npm test

# 仅运行单元测试 (Mock)
npm run test:unit

# 仅运行集成测试 (依赖外部真实服务)
npm run test:integration
```

---

## 模块化工具清单

> [!TIP]
> **AI 高效提速特性（全客户端自动生效）**：
> - **服务端内置 `instructions`**：连接远程 HTTP/SSE 或本地 Stdio 后，MCP 握手自动下发禅道避坑指南与评审 SOP。
> - **列表默认精简（`compact: true`）+ `keyword` 模糊检索**：所有 `list_*` 工具默认剔除长 HTML 正文，上下文 Token 体积压缩 85%~95%，且可直接按关键词定位对象 ID。
> - **批量并发与聚合工具**：用 `get_sprint_overview`、`list_users`、`list_modules`、`list_execution_tasks`、`batch_create_tasks`、`batch_update_tasks`、`batch_set_task_type`、`batch_create_stories` 将十几轮串行调用压缩为 1 轮。

### 0. 聚合发现与字典服务 (`src/tools/meta.ts`)

- **`list_users`**：按姓名/账号/拼音模糊检索禅道用户（5 分钟内存缓存），快速将中文姓名（如「李华」）映射为账号（如 `lihua`）。
- **`list_modules`**：查询产品模块树（支持 `story`/`task`/`bug` 与 `keyword` 筛选，5 分钟内存缓存），快速定位 `module` ID。
- **`get_sprint_overview`**：一次并发聚合拉取「执行详情 + 需求精简表 + 任务列表与状态/工时统计 + 5 类评审进度概览」，1 次调用替代 6~10 轮查询。

### 1. 认证领域 (`src/tools/auth.ts`)

#### `login` (登录获取 Token)
- **说明**：通过禅道账号与密码登录，自动将获取的 Token 存入当前会话，后续所有接口请求将自动在 Header 中携带 `Token: <token>`。
- **参数**：
  - `account` (string, 必填)：禅道用户名/账号
  - `password` (string, 必填)：密码
- **底层接口**：`POST {ZENTAO_BASE}/api.php/v1/tokens`

---

### 2. 产品领域 (`src/tools/product.ts`)

#### `list_products` (查询产品列表)
- **说明**：获取当前账号有权限的产品列表与产品 ID，辅助创建或筛选需求时选择 `product` 参数。
- **参数**：
  - `page` (number, 可选, 默认 1)：页码
  - `limit` (number, 可选, 默认 20)：每页数量
- **底层接口**：`GET {ZENTAO_BASE}/api.php/v1/products`

#### `get_product` (获取产品详情)
- **说明**：根据产品 ID 获取单个产品的详细信息。
- **参数**：
  - `product_id` (number, 必填)：产品 ID
- **底层接口**：`GET {ZENTAO_BASE}/api.php/v1/products/{product_id}`

---

### 3. 需求领域 (`src/tools/story.ts`)

#### `create_story` (创建需求)
- **说明**：在禅道指定产品下创建新需求（Story）。
- **参数**：
  - `product` (number, 必填)：所属产品 ID（可先使用 `list_products` 查询）
  - `title` (string, 必填)：需求名称/标题
  - `spec` (string, 可选)：需求详细描述
  - `verify` (string, 可选)：验收标准
  - `pri` (number, 可选, 默认 3)：优先级 1~4
  - `category` (string, 可选, 默认 feature)：需求类型（如 feature, interface, performance, safe, experience, other）
  - `module` (number, 可选)：所属模块 ID
  - `plan` (number, 可选)：关联的产品计划 ID
  - `assignedTo` (string, 可选)：指派给的账号
  - `source` (string, 可选)：需求来源（如 customer, user, po 等）
- **底层接口**：`POST {ZENTAO_BASE}/api.php/v1/stories`

#### `get_story` (获取需求详情)
- **说明**：根据需求 ID 获取需求完整数据（包含标题、描述 spec、验收标准 verify、版本号 version、状态 status 等）。
- **参数**：
  - `story_id` (number, 必填)：需求 ID
- **底层接口**：`GET {ZENTAO_BASE}/api.php/v1/stories/{story_id}`

#### `list_stories` (查询需求列表)
- **说明**：获取指定产品下的需求列表（支持分页与状态筛选），便于查询需求 ID 进行后续查看或变更。
- **参数**：
  - `product_id` (number, 必填)：所属产品 ID
  - `page` (number, 可选, 默认 1)：页码
  - `limit` (number, 可选, 默认 20)：每页条数
  - `status` (string, 可选)：需求状态筛选（如 active, draft, changed, closed）
- **底层接口**：`GET {ZENTAO_BASE}/api.php/v1/products/{product_id}/stories`

#### `change_story` (变更需求内容)
- **说明**：**修改需求描述或验收标准请使用此工具**。符合禅道官方需求变更业务流，变更后禅道会自动生成新版本（version+1）。支持指定新的需求描述 `spec`、验收标准 `verify`、标题 `title`，以及变更原因备注 `comment`。
- **参数**：
  - `story_id` (number, 必填)：需求 ID
  - `spec` (string, 可选)：变更后的需求详细描述内容
  - `verify` (string, 可选)：变更后的验收标准
  - `title` (string, 可选)：变更后的需求标题
  - `comment` (string, 可选)：变更原因/备注说明
- **底层接口**：`PUT {ZENTAO_BASE}/api.php/v1/stories/{story_id}/change`

#### `update_story` (更新需求属性与内容)
- **说明**：编辑/更新需求属性字段与内容。采用**先查后合（Fetch-and-Merge）保护策略**，自动保留未修改的字段，绝不冲掉或清空原有所属计划 `plan`；已彻底解决禅道 RESTful API `PUT` 静默忽略 `spec`（需求描述）与 `verify`（验收标准）的问题，当传入富文本或草稿修改时，自动通过 Web 端 `story-edit` 提交并携带 `lastEditedDate` 防并发编辑令牌与 Web Cookie 会话，修改的返回修改后的值，未修改的完整保留。
- **参数**：
  - `story_id` (number, 必填)：需求 ID
  - `title` (string, 可选)：研发需求名称（标题）
  - `spec` (string, 可选)：需求详细描述 (富文本已支持通过 Web 编辑页直接保存)
  - `verify` (string, 可选)：需求分析 / 验收标准 (富文本已支持通过 Web 编辑页直接保存)
  - `plan` (number, 可选)：关联计划 ID（若不修改请留空，原计划将自动完整保留）
  - `pri` (number, 可选)：优先级 (1-4)
  - `module` (number, 可选)：所属模块 ID
  - `assignedTo` (string, 可选)：指派给的账号
  - `category` (string, 可选)：需求类型
  - `source` (string, 可选)：需求来源
  - `estimate` (number, 可选)：预估工时
  - `tthldesign` (string, 可选)：概要设计
  - `ttdevtest` (string, 可选)：开发自测说明
  - `bz` (string, 可选)：备注
  - `ttmedicalrisk` (string, 可选)：医疗风险和数据安全
  - `ttisdatasafe` (string, 可选)：需数据安全评审 ("1"/"0")
- **底层接口**：Web 端 `POST {ZENTAO_BASE}/story-edit-{storyID}-default-story.html`（防并发保护）+ REST `PUT {ZENTAO_BASE}/api.php/v1/stories/{story_id}`

#### `edit_draft_story` (直接编辑草稿需求内容)
- **说明**：**草稿状态需求直改专属工具**。直接修改草稿需求的描述（`spec`）、验收标准（`verify`）、标题、优先级、模块、所属计划等，**无版本号上升与重新评审等副作用**。完全对接禅道 Web 端 `story-edit` 页面表单提交机制，自动获取并注入 `lastEditedDate`（防并发冲突令牌）、`status: 'draft'`、所属产品、分支等隐藏必要字段，并携带 Web 会话 Cookie，保存后全量回查并返回最新需求详情。
- **参数**：
  - `story_id` (number, 必填)：需要编辑的草稿需求 ID
  - `title` (string, 可选)：需求标题
  - `spec` (string, 可选)：需求详细描述 (spec)
  - `verify` (string, 可选)：需求分析 / 验收标准 (verify)
  - `pri` (number, 可选)：优先级 1~4
  - `module` (number, 可选)：所属模块 ID
  - `plan` (number, 可选)：关联的产品计划 ID
  - `assignedTo` (string, 可选)：指派给的用户账号
  - `category` (string, 可选)：需求类型
  - `estimate` (number, 可选)：预计工时
  - `tthldesign` (string, 可选)：概要设计 (HLD)
  - `ttdevtest` (string, 可选)：开发自测说明
  - `bz` (string, 可选)：备注
- **底层接口**：`POST {ZENTAO_BASE}/story-edit-{storyID}-default-story.html`（备选动态路由 `m=story&f=edit`）

---

### 4. 产品计划领域 (`src/tools/plan.ts`)

#### `list_product_plans` (获取产品计划列表)
- **说明**：获取指定产品下的产品计划列表（包含计划 ID、名称、起止日期、状态等）。推荐工作流：需求生成/创建完成后，AI 调用本工具查询该产品下的计划列表，向用户询问确认选择哪一个计划，或直接关联用户指定的计划。
- **参数**：
  - `product_id` (number, 必填)：所属产品 ID
  - `page` (number, 可选, 默认 1)：页码
  - `limit` (number, 可选, 默认 20)：每页条数
  - `status` (string, 可选)：状态筛选（如 all, doing, wait, done）
- **底层接口**：`GET {ZENTAO_BASE}/api.php/v1/products/{product_id}/plans`（404 时回退 `.../productplans`）

#### `get_plan` (获取产品计划详情)
- **说明**：根据计划 ID 获取单个产品计划的详细信息（包含关联的需求、Bug、起止日期等）。
- **参数**：
  - `plan_id` (number, 必填)：产品计划 ID
- **底层接口**：`GET {ZENTAO_BASE}/api.php/v1/productplans/{plan_id}`

#### `link_story_to_plan` (需求关联到产品计划)
- **说明**：将已生成或创建好的需求关联到指定产品计划（业务流程：需求先创建完成，再调用本工具关联到计划上）。优先走官方关联接口，失败时再回退到更新需求 `plan` 字段，并保留易被清空的属性。
- **参数**：
  - `story_id` (number, 必填)：需求 ID
  - `plan_id` (number, 必填)：目标产品计划 ID
- **底层接口**：`POST {ZENTAO_BASE}/api.php/v1/productplans/{plan_id}/linkstories`（404 时回退 `PUT .../stories/{story_id}`）

### 5. 任务领域 (`src/tools/task.ts`)

> [!IMPORTANT]
> **任务类型 `type` 与任务子类型 `ttsubtasktype` 在 REST 接口上的表现完全不同：**
> - `type`：REST 接受，但**不保证生效**（服务端可能按自己的规则兜底）
> - `ttsubtasktype`：REST **完全忽略** —— 创建时传会被静默丢弃，`PUT` 返回 ok 但值不变
>
> 所以三个写操作都走「提交 → 回查 → 不一致就用 Web 编辑表单补写 → 再回查」的流程。
> 返回值里的 `applied` 是服务端的**真实值**，`notices` 是没补上的原因。
>
> Web 回填必须带上表单原有的全部字段（尤其隐藏字段 `uid`），漏了要么被拒、要么把字段清空。
> 表单里有 `team[]`、`labels[]` 这类**名字自带方括号**的字段，所以提交走「拍平的键值对」
> 而不是数组展开 —— 后者会变成 `team[][]`，字段直接丢失。

#### 任务类型可选值（`type`）

| 值 | 含义 | 值 | 含义 |
|---|---|---|---|
| `study` | 前期研究 | `support` | 支持-出差支持 |
| `analysis` | 需求分析 | `support_req` | 支持-需求确认 |
| `prototype` | 原型设计 | `support_bug` | 支持-缺陷处理 |
| `ui` | UI | `support_cfg` | 支持-操作指导 |
| `design` | 设计 | `support_env` | 支持-环境问题 |
| `devel` | 开发（默认） | `pm` | 项目管理 |
| `test` | 测试 | `verification` | 产品验证 |
| `codereview` | 代码走查 | `affair` | 部门事务 |
| `security` | 安全检查 | `leave` | 请假事项 |
| `discuss` | 会议讨论 | `biztravel` | 出差事宜 |
| `sale` | 营销支持 | `market` | 市场研究 |
| `operate` | 运营支持 | `innovate` | 产品创新 |
| `intellectual` | 知识产权 | `customer` | 客户调研 |
| `industry` | 行业交流 | `training` | 培训学习 |
| `document` | 文档资料 | `misc` | 其他工作 |

#### 任务子类型可选值（`ttsubtasktype`）

| 值 | 含义 |
|---|---|
| `develfront` | 前端 |
| `develback` | 后端 |

只在 `type=devel`（开发）时有意义。编辑页里这一行的容器是 `display:none`，由前端 JS 按类型显隐，但服务端照收。

#### `create_task` (创建任务)
- **说明**：在指定执行/迭代下创建任务，支持关联需求、模块、指派人、工时、开始/截止日期、优先级，以及**任务类型与任务子类型**。创建后回查，类型/子类型/关联需求没生效会自动用 Web 编辑表单补写并再次确认。
- **参数**：
  - `execution` (number, 必填)：所属执行/迭代 ID（对应 executionID）
  - `name` (string, 必填)：任务名称/标题
  - `type` (string, 可选, 默认 `devel`)：任务类型，取值见上表
  - `subtask_type` (string, 可选)：任务子类型，`develfront` 前端 / `develback` 后端
  - `assignedTo` (string, 可选)：指派给的用户账号
  - `estimate` (number, **实际必填**)：预计工时，须大于 0
  - `estStarted` (string, **实际必填**)：预计开始日期（YYYY-MM-DD）
  - `deadline` (string, **实际必填**)：截止日期（YYYY-MM-DD）
  - `story` (number, 可选)：关联的研发需求 ID
  - `module` (number, 可选)：所属模块 ID
  - `pri` (number, 可选, 默认 3)：优先级 1~4
  - `desc` (string, 可选)：任务描述或实现要求
- **底层接口**：`POST {ZENTAO_BASE}/api.php/v1/executions/{execution}/tasks`
- **三个坑**：
  1. **`estimate` / `estStarted` / `deadline` 缺一不可** —— 少一个直接 400（`『预计开始』不能为空`）。参数标成可选只是为了不触发 zod 校验，实际是硬性要求。
  2. **`story` 会静默丢失** —— 需求还没关联到目标执行时，REST 返回成功但 `story` 存成 0。工具会检测并提示先去「执行 → 需求 → 关联需求」（或用 `link_story_to_execution`），再 `update_task` 设置。
  3. **`ttsubtasktype` 一定不会生效** —— 必须靠 Web 回填，见本节开头的说明。

#### `get_task` (获取任务详情)
- **说明**：根据任务 ID 获取完整详情，额外附带 `type_label`（中文任务类型）与 `subtask_type_label`（中文子类型，为空时不返回）。
- **参数**：
  - `task_id` (number, 必填)：任务 ID
- **底层接口**：`GET {ZENTAO_BASE}/api.php/v1/tasks/{task_id}`

#### `update_task` (修改任务)
- **说明**：编辑/修改任务属性。**采用 Fetch-and-Merge 先查后合保护策略**，先读取当前任务数据，未修改的字段（如所属执行、关联需求、模块、指派人等）自动完整保留提交，绝不因部分更新被清空；更新完成后回查并全量返回最新任务详情。类型/子类型/关联需求同样会回查补写。
- **参数**：
  - `task_id` (number, 必填)：需要修改的任务 ID
  - `name` (string, 可选)：任务名称/标题
  - `execution` (number, 可选)：所属执行 ID（若不修改请留空，原执行将完整保留）
  - `type` (string, 可选)：任务类型，取值见上表
  - `subtask_type` (string, 可选)：任务子类型
  - `assignedTo` (string, 可选)：指派给的用户账号
  - `estimate` (number, 可选)：预计工时（小时）
  - `story` (number, 可选)：关联的相关需求 ID（若不修改请留空，原需求将完整保留）
  - `module` (number, 可选)：所属模块 ID
  - `estStarted` (string, 可选)：预计开始日期（YYYY-MM-DD）
  - `deadline` (string, 可选)：截止日期（YYYY-MM-DD）
  - `pri` (number, 可选)：优先级 1~4
  - `desc` (string, 可选)：任务描述或实现要求
- **底层接口**：`PUT {ZENTAO_BASE}/api.php/v1/tasks/{task_id}`（类型/子类型另有 Web 兜底）

#### `set_task_type` (只改类型/子类型)
- **说明**：只修改 `type` 与 `ttsubtasktype`，**不触碰名称、工时、指派、状态等任何其它字段**。适合批量纠正历史任务缺失的类型信息。不发 `PUT`，直接走 Web 编辑表单回填并回查。
- **参数**：
  - `task_id` (number, 必填)：任务 ID
  - `type` (string, 可选)：任务类型
  - `subtask_type` (string, 可选)：任务子类型
- **返回**：`id` / `name` / `type` / `type_label` / `ttsubtasktype` / `subtask_type_label` / `applied`，失败原因在 `notices`
- **底层接口**：`GET` + `POST {ZENTAO_BASE}/task-edit-{task_id}.html`（XHR + Referer + zentaosid）


### 6. 执行/迭代领域 (`src/tools/execution.ts`)

#### `link_story_to_execution` (需求关联到项目执行/迭代)
- **说明**：将已生成或创建的需求关联到指定项目执行/迭代（Execution/Sprint）中。对应禅道 `execution` 模块的 `linkStory` 方法。
  - **核心特性**：支持单个或批量需求关联（`story_ids`）；若调用方未提供 `products` 映射，工具**自动查询每个需求所属的 `product` 并智能补全**生成 `products[storyId] = productId`；
  - **认证机制**：自动携带 Web 会话凭证（通过 Header `Cookie: zentaosid=...` 与 URL 参数双重注入），触发并在需求历史动态中记录 `linked2execution` 动作；
  - **全量回查**：关联成功后自动回查该执行下的最新需求列表并全量返回。
- **参数**：
  - `execution_id` (number, 必填)：目标执行/迭代 ID（例如 1507）
  - `story_ids` (number 或 number[], 必填)：需求 ID 或需求 ID 列表（例如 `[47536, 47537]`）
  - `products` (Record<string, number>, 可选)：需求 ID 到产品 ID 的映射（如不提供则自动智能填充）
- **底层请求**：`POST {ZENTAO_BASE}/execution-linkStory-{executionID}.json`（自动回退到动态路由与 RESTful 端点）

#### `list_executions` (获取执行列表)
- **说明**：获取执行/迭代列表（可按项目 ID 筛选、分页与状态筛选），便于获取执行 ID 以便关联需求或拆解任务。
- **参数**：
  - `project_id` (number, 可选)：所属项目 ID（可选，传则查询指定项目下的执行）
  - `page` (number, 可选, 默认 1)：页码
  - `limit` (number, 可选, 默认 20)：每页条数
  - `status` (string, 可选)：状态筛选（如 wait, doing, suspended, closed）
- **底层接口**：`GET {ZENTAO_BASE}/api.php/v1/projects/{project_id}/executions` 或 `GET .../executions`

#### `get_execution` (获取执行详情)
- **说明**：根据执行 ID 获取单个执行/迭代（Sprint/Execution）的详细信息（名称、项目、状态、起止日期等）。
- **参数**：
  - `execution_id` (number, 必填)：执行 ID
- **底层接口**：`GET {ZENTAO_BASE}/api.php/v1/executions/{execution_id}`

#### `list_execution_stories` (获取执行需求列表)
- **说明**：获取指定执行/迭代下已关联的所有研发需求列表。
- **参数**：
  - `execution_id` (number, 必填)：执行 ID
  - `page` (number, 可选, 默认 1)：页码
  - `limit` (number, 可选, 默认 20)：每页条数
- **底层接口**：`GET {ZENTAO_BASE}/api.php/v1/executions/{execution_id}/stories`

---

### 7. 项目领域 (`src/tools/project.ts`)

#### `list_projects` (获取项目列表)
- **说明**：获取禅道项目列表（支持分页与状态筛选），便于获取项目 ID (project_id) 以便查看其下的执行或需求。
- **参数**：
  - `page` (number, 可选, 默认 1)：页码
  - `limit` (number, 可选, 默认 20)：每页条数
  - `status` (string, 可选)：项目状态（如 wait, doing, suspended, closed）
- **底层接口**：`GET {ZENTAO_BASE}/api.php/v1/projects`

#### `get_project` (获取项目详情)
- **说明**：根据项目 ID 获取单个禅道项目的详细信息（包含项目名称、代号、状态、负责人 PM、起止日期等）。
- **参数**：
  - `project_id` (number, 必填)：项目 ID
- **底层接口**：`GET {ZENTAO_BASE}/api.php/v1/projects/{project_id}`

#### `list_project_executions` (获取项目下的执行列表)
- **说明**：获取指定项目下的所有执行/迭代（Sprint/Execution）列表。
- **参数**：
  - `project_id` (number, 必填)：项目 ID
  - `page` (number, 可选, 默认 1)：页码
  - `limit` (number, 可选, 默认 20)：每页条数
- **底层接口**：`GET {ZENTAO_BASE}/api.php/v1/projects/{project_id}/executions`

#### `list_project_stories` (获取项目关联需求列表)
- **说明**：获取指定项目下关联的所有研发需求列表。
- **参数**：
  - `project_id` (number, 必填)：项目 ID
  - `page` (number, 可选, 默认 1)：页码
  - `limit` (number, 可选, 默认 20)：每页条数
- **底层接口**：`GET {ZENTAO_BASE}/api.php/v1/projects/{project_id}/stories`

---

### 8. 富文本图片服务 (`src/tools/file.ts`)

#### `upload_image` (上传富文本图片)
- **说明**：上传本地图片文件或 Base64 编码数据到禅道富文本图片服务（对应 Web 端的 `file-ajaxPasteImg` 接口）。上传成功后返回已持久化的 `<img>` 标签、图片访问 URL 与文件 ID，**可直接嵌入需求描述 (`spec`)、验收标准 (`verify`) 等富文本字段中**。
- **限制说明**：仅支持图片格式（`png, jpg, jpeg, gif, webp, svg, bmp`），单张上限默认 10MB（可通过 `ZENTAO_MAX_IMAGE_MB` 调整），严格拒绝非图片类型附件（如 zip 压缩包、文档等）。Docker 远程模式下默认禁用 `image_path`，请使用 `image_base64`。
- **参数**：
  - `image_path` (string, 可选)：本地图片完整路径（如 `C:/images/demo.png`）
  - `image_base64` (string, 可选)：图片的 Base64 字符串或 Data URL（如 `data:image/png;base64,...`）
  - `alt` (string, 可选)：图片替代说明文字 (alt 属性，默认为空)
- **底层请求**：`POST {ZENTAO_BASE}/file-ajaxPasteImg-{uid}.html`
- **返回结果**：
  ```json
  {
    "success": true,
    "file_id": 320907,
    "url": "http://your-zentao-host/zentao/file-read-320907.png",
    "relative_url": "/zentao/file-read-320907.png",
    "html": "<img src=\"/zentao/file-read-320907.png\" alt=\"\" />",
    "message": "图片上传成功，可直接将 html 字段内容嵌入需求描述(spec)或验收标准(verify)中使用"
  }
  ```

---

### 9. 评审报告服务 (`src/tools/reviewreport.ts`)

覆盖禅道「项目管理 → 项目评审」下的 5 类评审报告。所有类型共用同一组工具，用 `type` 参数区分：

| type | 名称 | 关联对象 | 有评分 |
|---|---|---|---|
| `req` | 需求评审 | 需求 story | 否 |
| `hld` | 概要设计评审 | 需求 story | 是 |
| `dd` | 详细设计评审 | 任务 task | 是 |
| `tc` | 测试用例评审 | 用例 testcase | 是 |
| `td` | 提测演示评审 | 需求 story | 否 |

#### 评审意见撰写 SOP

> [!IMPORTANT]
> 1. **先读取实体**：调用 `get_review_context` 拿到需求描述/验收标准/概要设计/自测说明，或任务的详细设计描述。
> 2. **再提炼简析**：用 1~2 句话概括核心业务价值、实现机制与关键边界，作为 `analysis`。
> 3. **最后给意见**：结合简析与验收判定写结论，作为 `opinion`。
>
> 工具会把两者拼成 `【需求简析】…；【评审意见】…`。严禁只写"同意""通过"这类空洞词汇——三者都不给会被直接拒绝。
>
> 评分仅 `hld`/`dd`/`tc` 有，默认 98（`tc` 为 96）。本组织规范区间 95~98，超出会在返回的 `notices` 里提示，不会静默改写你传入的值。

**字数上限**（报告的意见列很窄，写长了整行被撑开、没法扫读）：

| 字段 | 上限 | 要求 |
|---|---|---|
| `analysis` 简析 | 80 字 | 1~2 句说清"这段需求在干什么"，**不要复述原文、不要罗列字段** |
| `opinion` 意见 | 120 字 | 先给结论，再列必要的补充要求（最多 2~3 条），不要重复简析 |
| 拼好的全文 | 200 字 | 超长会在 `notices` 里提示，`comment_length` 会返回实际字数 |

反例（381 字，把需求描述又抄了一遍）与正例（130 字）：

```
✗ 【需求简析】把病例从录入到上线做成「草稿—审核中—已入库/驳回」的状态闭环，验收标准按 1.1~1.5.4 拆到了每个状态下允许的操作（审核中不可编辑删除、已入库修订后重新走审核），删除还要求校验示教片库/题库/教学案例的引用；概设侧用病例信息/申请/报告/关联四张表扩字段……
✓ 【需求简析】病例按草稿—审核中—已入库/驳回做状态闭环，删除前校验示教片库/题库/案例引用；概设扩四张表字段并加状态更新、数量统计服务。
  【评审意见】状态机与操作矩阵清晰，引用校验到位，同意进入详设。建议补驳回原因留痕、已入库修订的生效策略、切片大文件存储方案。
```

#### `list_review_reports` — 查询评审报告

- **参数**：`execution_id` (number, 必填)、`type` (string, 可选；不传则返回全部 5 类)
- **返回**：已评审对象清单（模块、ID、标题、标签、评审次数、平均分、每位评审人的结论/意见/评分/记录 ID、最终评审意见）+ 页面底部的评审总结（通过数、一次性通过率、未评审数）+ `final_score`（评审最终评价分）
- **注意**：列表只包含**已评审**的对象。要找没评审的用 `list_reviewable_targets`。

#### `list_reviewable_targets` — 可评审对象清单

- **参数**：`execution_id` (number, 必填)、`type` (string, 必填)
- **返回**：该执行下所有可评审对象，逐条标注 `reviewed` 是否已评审，并给出 `reviewed` / `unreviewed` 计数

#### `get_review_context` — 读取评审对象正文

- **参数**：`type` (string, 必填)、`target_ids` (number[], 必填)
- **返回**：需求的 `spec`/`verify`/`hld`/`dev_test`，或任务的 `desc`，供撰写有依据的评审意见

#### `add_reviews` — 批量新增评审意见

- **参数**：
  - `execution_id` (number, 必填)
  - `type` (string, 必填)
  - `items` (Array, 必填，每项包含)：
    - `target_id` (number, 必填)
    - `result` (string, 可选，默认 `pass`)：`pass` / `clarify` / `reject`
    - `score` (number, 可选，仅 hld/dd/tc)
    - `reviewer` (string, 可选，默认当前登录账号)
    - `analysis` (string, 可选)：简析，≤80 字
    - `opinion` (string, 可选)：评审意见，≤120 字
    - `comment` (string, 可选)：意见全文，≤200 字（给了 analysis/opinion 时忽略）
- **前置校验**：`target_id` 必须属于该执行的可评审范围，否则直接拒绝并列出非法 ID
- **提交方式**：**逐条**走单条新增接口 `/{type}add-{targetID}-manage.html`，而不是批量接口。原因：
  1. 批量页 `hldaddmuti` 会挂起超时（已加 60s 超时兜底，可用 `ZENTAO_WEB_TIMEOUT_MS` 覆盖）；
  2. 逐条能精确定位哪一条失败，批量只能整批报错；
  3. 单条接口没有 5 行上限。
- **字段**：`uid` / `reviewer` / `result` / `ttcheckScore`（仅评分类型）/ `comment`。单条接口**没有** `reviewTime` 字段。
- **落库复核**：单条接口对**不存在的对象也会返回"保存成功"**（HTTP 200 + 关窗脚本，和真成功一模一样）。所以提交后会自动回查列表，逐条给出 `landed`：
  - `success` 只有**每条都提交成功且都在报告里出现**才为 `true`；
  - 提交成功但没落库 → `landed: false` + `notices` 说明（见下方系统限制）；
  - 全部提交失败 → 直接抛错，不返回 `success: false`。

> [!WARNING]
> **系统限制：支持/管理类任务不落库。**
> 禅道对「出差支持、环境问题、操作指导、缺陷处理、原型设计、产品验证、项目管理、UI、设计、测试、需求分析、会议讨论、需求确认」这类任务没有详细设计产出，`ddadd` 会接受提交但报告里不会出现。这是禅道的规则，重试无效——`notices` 会如实指出，不要当成功处理。

#### `edit_review` — 修改评审记录

- **参数**：`type` (必填)、`target_id` (必填)、`review_id` (可选)、`execution_id` (未传 review_id 时必填)、`reviewer` / `result` / `score` / `comment` (均可选)
- **行为**：先读编辑页当前值，只覆盖你传入的字段，其余自动沿用原值；不传 `review_id` 时用 `execution_id` + `target_id` 自动定位**本人最新一条**记录
- **注意**：
  - 编辑页字段是 `reviewer` / `result` / `comment` / `uid`，**没有** `reviewTime`；评分字段在不同类型下名字不同（hld 是 `ttcheckScore`），工具按页面实际字段动态定位
  - **评审人不可修改**：编辑页的 `reviewer` 下拉是 `disabled`，服务端直接忽略。传了会在 `notices` 里说明，要换人只能新增一条记录（代价是评审次数 +1、影响平均分）

#### `set_final_score` — 把评审最终评价分调到目标值

- **参数**：`execution_id` (必填)、`type` (必填，仅 hld/dd/tc)、`target` (number, 目标分，如 `97.5`)、`min_score` / `max_score` (可选，单条评分上下限，默认 90~100)
- **原理**：`评审最终评价分` = 各对象**最后一条**评审记录评分的算术平均（保留一位小数）。工具取所有对象的末条评分，按 `round(target × 条数) − 当前总分` 反算差值，再用 **±1 微调**：
  - 要提分就抬当前**最低**分，要降分就压当前**最高**分 → 改动条数最少、分差分布自然，不会整批挤到同一档；
  - 只改评分，**不动评审意见**（逐条走 `edit_review`）。
- **返回**：`score_before` / `score_target` / `score_after`（回查页面得到的真实值）+ 逐条 `changes`（`from` → `to`、`ok`）
- **注意**：`req` / `td` 没有评分项，调用会直接报错。

#### `set_final_review` — 书写最终评审意见

- **参数**：`type` (必填)、`target_id` (必填)、`result` (必填)、`comment` (必填)

#### 为什么这一块不用 REST API

禅道自定义插件 `reviewreport` **没有 REST 接口**，只能走 Web 表单。而 Web 表单提交有三个必须同时满足的条件，缺一个就会"HTTP 200 但一个字没写"：

| 条件 | 缺失后果 |
|---|---|
| `Cookie: zentaosid=<token>` | 会话失效，跳到登录页 |
| `X-Requested-With: XMLHttpRequest` | 被重定向到 SPA 框架页（拿到一堆 JS，不是结果） |
| `Referer: <提交的 URL>` | **把表单原样吐回来**（几十 KB、HTTP 200、静默不保存）——最容易误判为成功的一条 |

成败判定也不能只看状态码，按响应特征识别：

| 响应特征 | 判定 |
|---|---|
| `closeModal`（批量/编辑页）或 `window.close()`（单条新增页） | 成功 |
| `alert('...')` | 服务端拒绝，取 alert 文案 |
| 含 `<form` | 提交未被接受（字段校验失败 / 缺 Referer） |
| `user-deny-*` | 当前账号无权限 |

`tid` 参数（如 `?tid=v7i7db28`）是禅道 17.x 的**标签页会话 ID**，只影响界面上的 tab 还原，**不是业务参数，可以省略**。

> [!NOTE]
> 禅道 reviewreport 模块**本身不提供删除**（列表页只有 list / addmuti / add / edit / finaladd 五个入口）。录错了只能 `edit_review` 改成正确内容。

---

### 10. 破坏性操作 (`src/tools/destructive.ts`)

**删除已禁用。** `delete_story`、`delete_task`、`delete_execution`、`delete_project` 不向禅道发任何请求，包括带 `confirm: true`。返回 `safetyBlocked: true` 和对应的 Web 页面地址，由管理员在页面上操作。

关闭和解除关联仍然真实执行，但要两段式确认：

| 工具 | 作用 |
|---|---|
| `close_story` | 关闭需求（`closed_reason`: done/duplicate/postponed/willnotdo） |
| `close_task` | 关闭任务 |
| `unlink_story_from_execution` | 把需求从执行中移除（不删需求本体） |

1. **不传 `confirm`**：回查对象详情，返回 `confirm_required: true`，**不发写请求**。
2. **传 `confirm: true`**：真正执行。关闭会再读一次对象，状态不是 `closed` 不算成功。解除关联会再查执行下的需求列表。


## 目录结构

```
zentao/
├── Dockerfile           # 多阶段生产容器镜像构建配置（东八区 + /health 探活）
├── docker-compose.yml   # Docker Compose 一键部署配置
├── .dockerignore        # Docker 构建忽略清单
├── config.example.json  # MCP 客户端服务配置示例（Streamable HTTP）
├── package.json         # 项目依赖与测试脚本
├── tsconfig.json        # TypeScript 编译配置
├── README.md            # 项目说明文档
├── src/
│   ├── index.ts         # 入口：支持默认 stdio 模式与 --http / MCP_TRANSPORT=http 远程模式
│   ├── httpServer.ts    # 远程中心服务：Streamable HTTP (/mcp)、SSE (/sse + /messages)、/health、服务端 instructions、多用户隔离
│   ├── client.ts        # 底层 HTTP 封装：AsyncLocalStorage 会话隔离、过期自动重登重试、超时控制、Web 表单判定
│   ├── webForm.ts       # 禅道 Web 编辑页表单公共解析器（原样保留 lastEditedDate、uid、plan[] 等隐藏与数组字段）
│   ├── utils.ts         # 受控并发池、多租户 TTL 缓存、列表精简瘦身与关键词匹配
│   ├── storyPreserve.ts # 需求属性保护、零值日期防偏移、编辑页合并与草稿表单构造
│   ├── types.ts         # 禅道相关的核心接口类型定义
│   └── tools/           # 按业务领域拆分的工具目录
│       ├── auth.ts      # 认证领域：login
│       ├── meta.ts      # 发现与全景：list_users, list_modules, get_sprint_overview
│       ├── product.ts   # 产品领域：list_products, get_product
│       ├── project.ts   # 项目领域：list_projects, get_project, list_project_executions, list_project_stories
│       ├── execution.ts # 执行领域：link_story_to_execution, list_executions, get_execution, list_execution_stories
│       ├── plan.ts      # 计划领域：list_product_plans, get_plan, link_story_to_plan
│       ├── story.ts     # 需求领域：create_story, batch_create_stories, get_story, list_stories, change_story, update_story, edit_draft_story
│       ├── task.ts      # 任务领域：list_execution_tasks, create_task, batch_create_tasks, get_task, update_task, batch_update_tasks, set_task_type, batch_set_task_type
│       ├── file.ts      # 文件图片：upload_image (富文本图片上传、大小限制与远程路径保护)
│       ├── reviewreport.ts # 评审报告（并发优化）：list_review_reports, list_reviewable_targets, get_review_context, add_reviews, edit_review, set_final_score, set_final_review
│       ├── destructive.ts # 删除已禁用；关闭/解除关联需 confirm
│       └── index.ts     # 统一汇聚注册导出
└── test/
    ├── helper.js        # 测试辅助公共函数 (MockServer / McpClient)
    ├── unit/            # Mock 单元测试
    │   ├── auth.test.js
    │   ├── product.test.js
    │   ├── project.test.js
    │   ├── execution.test.js
    │   ├── plan.test.js
    │   ├── story.test.js
    │   ├── task.test.js
    │   ├── file.test.js
    │   ├── reviewreport.test.js
    │   ├── destructive.test.js
    │   ├── server_prod.test.js
    │   └── speedup.test.js
    └── integration/     # 依赖外部环境的集成测试
        └── live.test.js
```

---

## 许可证

本项目采用 [MIT License](LICENSE) 开源。


