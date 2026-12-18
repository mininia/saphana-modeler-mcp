# saphana-modeler-mcp

> 🌐 中文 | [English](README.en.md)

SAP HANA 经典 Modeler 能力的 MCP 服务器（TypeScript，Node >= 22.0.0）。面向本地部署 HANA 2.0
（经典 `_SYS_REPO` 仓库建模），提供视图与仓库对象的**元数据浏览、数据预览、血缘查询与建模写操作**。
通过 MCP 协议接入 Claude / IDE 等客户端（**stdio / Streamable HTTP 双传输**），无需打开 HANA Studio。

**让 AI 独立完成 SAP HANA 开发**：看懂仓库里已有什么、对象怎么关联，判断该改什么、动手改、再自己确认改对了——
语义能被理解、动作能被完成、边界可控。

## 功能概览

下表最后一列是**能力 id**，不是 `tools/list` 中的工具：所有能力都经 `hana_tool_search` 选择、用 `hana_invoke` 执行（见「工具面」）。

| 分类 | 能力 | 能力 id（经 hana_invoke 执行） |
| --- | --- | --- |
| 基础信息 | 版本信息（HANA 与本 MCP 服务自身版本）、用户权限与建模能力自检 | `hana_system_get_info`、`hana_check_privileges` |
| 环境管理（多环境） | 环境列表、只读/可写标识、一次性 token 切换 | `hana_env_list`、`hana_env_switch` |
| 稳定性诊断 | 实例体检、会话与阻塞深潜、表存储画像、历史趋势 | `hana_system_health`、`hana_system_activity`、`hana_table_storage`、`hana_system_trend` |
| 包 | 包清单/包树、包内对象、新建包 | `hana_package_list`、`hana_package_list_objects`、`hana_package_create` |
| 元数据 | 对象搜索（名称/描述）、字段清单、字段逻辑、血缘 | `hana_metadata_get_view`、`hana_metadata_search_objects`、`hana_metadata_list_fields`、`hana_metadata_get_field_logic`、`hana_metadata_where_used` |
| 表目录 | 可访问表清单、表注释搜索、表/视图列结构（含 BW CALC 视图） | `hana_table_list`、`hana_table_columns` |
| 数据预览 | 视图/表数据预览与预览诊断 | `hana_data_preview`、`hana_data_preview_diagnose` |
| 数据导出 | 视图/表数据导出为本地文件（Excel/CSV） | `hana_data_export` |
| 建模写操作 | 新建/激活/更新/删除计算视图、设计时+运行时校验；计算列公式函数支持与语法查询（辅助） | `hana_view_create`、`hana_view_activate`、`hana_view_update`、`hana_view_delete`、`hana_view_validate`、`hana_view_check_actions`、`hana_calc_function_lookup` |
| 数据联邦与监控（Remote Source / SDA / SDI） | remote source 创建（占位）与虚拟表创建、remote source 清单与连接/虚拟表元数据、SDA/SDI 域监控 | `hana_remote_source_create`、`hana_remote_source_monitor`、`hana_virtual_table_create`、`hana_sda_monitor`、`hana_sdi_monitor` |
| 仓库传输 | 包导出备份、设计时文件导入、变更列表 | `hana_repo_export`、`hana_repo_import`、`hana_repo_changelist` |
| SQL 分析 | 可读分析结论；PlanViz 逐算子实测 | `hana_sql_analyze` |
| SQL 执行 | 在 HANA 上直接执行 SQL（默认 `select-only` 仅 SELECT 类；`HANA_SQL_ACCESS=readwrite` 才允许写/管理类）。**sql 组默认关闭**，需显式启用 | `hana_sql_execute` |

## 快速开始

**npx 一键启动（npm 预构建包，无需克隆/编译）：**

```bash
npx -y @mininia/saphana-modeler-mcp
```

最小 `mcp.json` 见下方「配置」。

> 从源码安装（需 Node >= 22）：`npx -y github:mininia/saphana-modeler-mcp`。

**克隆本地运行：**

```bash
git clone https://github.com/mininia/saphana-modeler-mcp.git
cd saphana-modeler-mcp
npm install          # 构建工具链在 optionalDependencies，勿用 --omit=optional
cp .env.example .env # 填写真实 HANA 连接
npm run build
node scripts/smoke-stdio.mjs   # 冒烟：握手 + 工具注册（无需真实 HANA）
```

## 配置

**必填参数（单环境）：**

| 参数 | 说明 |
| --- | --- |
| `HANA_HOST` / `HANA_PORT` | HANA 主机与 SQL 端口（端口必填，纯数字） |
| `HANA_USER` / `HANA_PASSWORD` | 数据库用户名与密码 |

单环境指定 MDC 租户时填 `HANA_DB_NAME`；非 MDC 可省略。单环境缺失必填项时服务启动即失败。

单环境下 `HANA_XS_PORT`（XS 设计时 REST 端口）**非必填，默认 8010**；非默认实例/租户请显式覆盖。

**完整参数、配置来源、工具分组与可见性、调用方档案、传输方式、安全边界、HANA 授权要求：见 [CONFIG.md](CONFIG.md)。**

最小 `mcp.json`（npx 启动）：

```jsonc
{
  "mcpServers": {
    "saphana-modeler-mcp": {
      "command": "npx",
      "args": ["-y", "@mininia/saphana-modeler-mcp"],
      "env": {
        "HANA_HOST": "hana-host.example",
        "HANA_PORT": "31015",
        "HANA_USER": "YOUR_USERNAME",
        "HANA_PASSWORD": "YOUR_PASSWORD"
      }
    }
  }
}
```

**多 HANA 环境（可选）**：用 `HANA_<PARAM>_ENV_<XXXX>` 定义多个环境。连接参数按环境写（扁平 `HANA_HOST` 等会被忽略），`HOST/PORT/USER/PASSWORD` 每个环境必填；`HANA_TOOL_GROUPS` / `HANA_TOOL_DENY` / `HANA_WRITE_PACKAGES` / `HANA_READ_SCHEMA` / `HANA_SQL_ACCESS` 扁平写 = 共享，`_ENV_` 覆盖单个环境。**多环境的 entitlement（search + invoke）按当前环境编译，等价于多个单环境**。环境标识就是 `<XXXX>`（大小写不敏感），用 `hana_env_list` / `hana_env_switch`（经 `hana_invoke` 执行）切换；HTTP 用 `MCP_HTTP_CLIENT_ENVS` 绑定 Token。完整规则见 [CONFIG.md 的「多 HANA 环境」](CONFIG.md#多-hana-环境单进程单-active)。

多环境 `mcp.json` 示例（npx 启动，三个环境）：

```jsonc
{
  "mcpServers": {
    "saphana-modeler-mcp-multi": {
      "command": "npx",
      "args": ["-y", "@mininia/saphana-modeler-mcp"],
      "env": {
        "HANA_HOST_ENV_DEV": "hana-dev.example",
        "HANA_PORT_ENV_DEV": "31015",
        "HANA_USER_ENV_DEV": "DEV_USER",
        "HANA_PASSWORD_ENV_DEV": "***",

        "HANA_HOST_ENV_UAT": "hana-uat.example",
        "HANA_PORT_ENV_UAT": "31015",
        "HANA_USER_ENV_UAT": "UAT_USER",
        "HANA_PASSWORD_ENV_UAT": "***",

        "HANA_HOST_ENV_PROD": "hana-prod.example",
        "HANA_PORT_ENV_PROD": "31015",
        "HANA_USER_ENV_PROD": "PROD_USER",
        "HANA_PASSWORD_ENV_PROD": "***",

        "HANA_WRITE_PACKAGES_ENV_DEV": "ZDEMO",

        "HANA_ENV_START": "DEV",
        "HANA_ENV_SWITCHABLE": "DEV,UAT,PROD"
      }
    }
  }
}
```

> 说明：
> 多环境下扁平的连接参数(`HANA_HOST`等)，此类配置会被忽略。
> 每个环境必须显式提供 `HANA_HOST_ENV_*` / `HANA_PORT_ENV_*` / `HANA_USER_ENV_*` / `HANA_PASSWORD_ENV_*`。
> `HANA_WRITE_PACKAGES_ENV_DEV` 仅为 DEV 启用写边界（DEV=readwrite）；UAT 与 PROD 没有写包（只读）。
> 非默认 XS 端口通过`HANA_XS_PORT_ENV_<XXXX>` 配置；HTTP 模式下使用 `MCP_HTTP_CLIENT_ENVS` 将 Token 绑定到环境。

> **stdio 下的环境切换是进程级的**：只影响之后的调用，已提交任务与在途调用仍绑定原环境；并发 agent 共享同一 active 环境，建议一进程一环境。

## 运行方式

- **stdio（默认）**：不设置 `MCP_HTTP_PORT`，由 MCP 客户端拉起进程。
- **Streamable HTTP**：设置 `MCP_HTTP_PORT=3000` 后 `npm start`，端点 `http://127.0.0.1:3000/mcp`。
  对外暴露需配置 `MCP_HTTP_HOST` / `MCP_HTTP_ALLOWED_HOSTS` / `MCP_HTTP_TOKENS`；无 Token 的非回环监听默认拒绝启动。
  详见 [CONFIG.md](CONFIG.md) 的「传输方式」。

## 工具面

对外工具面恒定只有两个平台入口：`hana_tool_search`（按能力清单发现/披露能力）与 `hana_invoke`（唯一执行入口，统一授权、schema 校验、预检与审批）。具体能力（SQL 执行、环境切换、操作级别名等）不注册为独立工具；所有调用都经同一能力清单与授权闸门，调用不改变工具面（无 `list_changed`）。

调用流程、`manifestRev`、预算护栏、审批与安全语义见 [CONFIG.md 的「工具面与调用流程」](CONFIG.md#工具面与调用流程discover--contract--goal)。

## 权限与安全

- **能力可见性**：按 `read` / `write` / `admin` / `sql` 四组控制（`HANA_TOOL_GROUPS` / `HANA_TOOL_DENY`，`sql` 默认关闭）；所有调用都经同一授权闸门，可再用 `MCP_PROFILES` 按调用方收紧。
- **资源边界**：`HANA_WRITE_PACKAGES` 限定可写仓库包（留空时写请求会被 `boundary_off` 拒绝）；`HANA_READ_SCHEMA` 限定按名读取的 schema；`HANA_SQL_ACCESS` 控制直接执行 SQL（默认 `select-only`）。只读环境仅拦截 `effects.mutates=persistent` 的持久写入。
- **权限自检**：`hana_check_privileges` 返回当前 HANA 用户的角色、系统权限、可读 schema 与仓库/建模能力摘要；`hana_data_preview_diagnose` 定位视图/上游预览权限阻塞；写操作前可用 `npm run preflight -- <包名>` 做权限预检。
- **审批与审计**：`HANA_APPROVAL_POLICY=destructive` 时删除、导入与变更集删除需宿主确认（默认 `off`）；每次能力调用落 `capability-audit` 日志（不含凭据）。

完整参数与规则见 [CONFIG.md 的「权限参数（4 个 + SQL 模式）」](CONFIG.md#权限参数4-个--sql-模式)、[「安全边界」](CONFIG.md#安全边界) 与 [「HANA 授权要求」](CONFIG.md#hana-授权要求)。

## 常用命令

| 命令 | 说明 |
| --- | --- |
| `npm run dev` | tsx 直接运行（开发调试） |
| `npm run build` | tsc 构建到 dist |
| `npm start` | 运行 dist/index.js（stdio） |
| `npm test` | 单元测试（node --test + tsx） |
| `npm run smoke` / `smoke:http` | stdio / HTTP 冒烟（无需真实 HANA） |
| `npm run check` | 工具名守卫 + 类型检查 + 单测（提交前跑这个） |
| `npm run format` | Prettier 格式化 |
| `npm run preflight -- <包名...>` | 写操作权限预检（退出码 0/1/2） |
| `npm run catalog:check` | 检查公式函数目录快照是否与 HANA 一致（只读 HANA；有漂移退出码 1） |
| `npm run catalog:sync` | 从 HANA 更新公式函数说明文件 `src/model/calc-function-catalog.ts`（可加 `-- --raw-dir <目录>` 落原始模型 JSON） |
| `npm run verify:*` / `probe:*` | 实机验收/探针；脚本在本地 `test-verification/`（不入库），需真实 HANA |

> `tests/`、`test-verification/`、`docs/` 均不入库；克隆后相关命令需自备本地文件。

## 架构简介

一次业务操作分两个阶段：先用 `hana_tool_search` 选能力、拿契约（`discover` 找候选、`contract` 取完整契约、`goal` 拿固定步骤模板；纯读且无跨字段校验的能力可跳过契约，直接 `hana_invoke`）；再用 `hana_invoke` 执行，业务结果以统一信封返回。除 AI 客户端与 SAP HANA 外，图中各层都是同一个 Node 进程内的模块或数据——本体层是只读声明源，规则库是按需读取的规则数据，都不是独立服务。

```mermaid
sequenceDiagram
    actor Client as AI / MCP 客户端

    box 工具层（同进程）
        participant Search as hana_tool_search
        participant Invoke as hana_invoke
    end
    box 本体层（同进程声明源）
        participant Manifest as 能力清单 CAPABILITY_LIST
    end
    box 预检层（同进程）
        participant Gate as 授权执行壳 dispatchAuthorized
    end
    box 服务与领域层（同进程）
        participant Svc as 能力 handler → services / model / core
    end
    participant HANA as SAP HANA
    box 规则库（同进程数据）
        participant Rules as 规则库 src/rules
    end

    Note over Client,Manifest: 除 AI 客户端与 SAP HANA 外，以上都是同一 Node 进程内的模块或数据

    Note over Client,Gate: ① 选择能力：只读投影 + policy 预判（不执行、不授权）
    Client->>Search: discover / contract / goal
    Search->>Manifest: 只读投影
    Manifest-->>Search: 能力声明 + manifestRev
    Search->>Gate: evaluate(preview)
    Gate-->>Search: policy 预判
    Search-->>Client: 统一信封：候选 或 完整契约（manifestRev、call.via = hana_invoke、policy 预判）

    Note over Client,Svc: ② 执行能力：唯一入口校验 → 授权执行壳 → 派发 handler
    Client->>Invoke: capability + args + manifestRev
    Invoke->>Manifest: 解析目标，校验 manifestRev / 参数 schema / 跨字段
    Manifest-->>Invoke: 目标能力声明
    Note over Invoke: 校验失败 → 直接回 isError（原因码 / 契约卡），不进入闸门
    Invoke->>Gate: dispatchAuthorized（目标能力 + args）
    Gate->>Gate: authorizeCall = evaluate(enforce)：能力 / 资源 / 环境 / 档案<br/>写审计；拦截即返回 blocked
    alt 放行
        opt HANA_APPROVAL_POLICY=destructive 且命中审批（默认 off，宿主确认后重试）
            Gate-->>Client: input_required（协议级，宿主确认后重试）
        end
        Gate->>Svc: 调用目标 handler
        opt 目标为 hana_system_get_info（rules=…）
            Svc->>Rules: 读规则正文
            Rules-->>Svc: 规则正文
        end
        Svc->>HANA: SQL 连接池（读）/ XS REST（仓库写）
        HANA-->>Svc: 数据 / 激活结果 / 报错
        Svc-->>Gate: handler 结果
        Gate-->>Invoke: 执行结果（写能力记终态审计）
        Invoke-->>Client: 统一信封：success:true + data 或 success:false + messages
    else 拦截
        Gate-->>Invoke: blocked + 原因码
        Invoke-->>Client: isError：被 MCP 安全策略拦截，请求未执行
    end
```

结果怎么看：

| 情形 | 返回给 AI 的结果 |
| --- | --- |
| 业务成功 | 统一信封 `success:true` + `data`（可带 `resultInfo` / `empty`） |
| HANA 业务失败、写路径 412 冲突 / 404 对象不存在 | 统一信封 `success:false` + `messages` / `raw` |
| 入口校验失败：目标能力未知/不在可见范围、`manifestRev` 过期或必需时缺失、参数 schema / 跨字段校验失败 | `isError` 文本：原因码，或附完整契约卡（参数 schema / 示例 / 约束）；未进入闸门 |
| 策略拒绝（闸门拦截） | `isError` 文本：被 MCP 安全策略拦截（原因码 + 资源计划），请求未执行 |
| 需要人工审批（`HANA_APPROVAL_POLICY=destructive`） | 协议级 `input_required`：宿主（MCP 客户端）确认后重试（默认 `off` 时不要求确认） |

`data` 承载业务数据；`messages` 是提示或业务错误文本；`raw` 是诊断 / 冲突等原始详情；`resultInfo` 与 `empty` 分别表示截断与合法空集。截断与空集语义见 [CONFIG.md 的「回执信封」](CONFIG.md#回执信封)。

> 名称区分：本节「预检层」指策略 / 授权判定层（`src/config/`）；能力清单里的 `preflight` 字段是参数跨字段约束校验；`npm run preflight` 是复用同一套判定的命令行自检。

- **工具层（`src/tools/`，入口在 `src/index.ts` / `http.ts` / `server.ts`）**：客户端经 stdio 或 HTTP 连接 MCP Server 后，`tools/list` 只有两个平台入口（权限收窄到零可见能力时为空）——`hana_tool_search`（选择：`discover` 找候选、`contract` 取完整契约、`goal` 拿固定步骤模板）与 `hana_invoke`（唯一执行入口：解析目标，校验 `manifestRev`（能力清单版本，只在 `contract` / `goal` 回执中给出，`discover` 不返回；写 / 管理 / SQL、带跨字段校验或操作级别名（如 `hana_view_update#add_join`）等能力必须先 `contract` 再回传，纯读可省略）/ 参数 schema / 跨字段约束校验（清单里的 `preflight`），再交预检层授权执行壳派发）。具体能力永不注册为独立工具；平台入口自身的调用也会先过同一授权闸门（只判入口可否调用，放行不记审计，被拦返回 `isError`）。
- **本体层（`src/capabilities/`）**：能力清单 `CAPABILITY_LIST` 是同进程的只读声明源，也是唯一事实源——声明每个能力的分类、权限组、副作用 `effects`（是否写库 / 破坏性 / 幂等，用于只读环境拦截与访问风险分级）、参数 schema 与路由。`hana_tool_search` 的候选 / 完整契约（schema、约束、示例与 `call.via = hana_invoke`）/ 配方（固定步骤模板），`hana_invoke` 的目标解析与校验，以及 `evaluate` 的资源计划（会读写的包 / schema），都读这份声明；`capabilities/` 不反向 import `tools/` 或 `config/`（声明方向 `tools/config → capabilities`）。它不执行、不授权、不连 HANA。
- **预检层（`src/config/`）**：策略与边界的唯一判定入口，核心是授权执行壳 `dispatchAuthorized`：先 `authorizeCall`（`evaluate(enforce)` 判能力可见性、资源边界（可写包 / 可读数据库 schema / SQL 访问级别）、环境只读与调用方档案（`MCP_PROFILES` 的按调用方权限约束），并记审计日志），拦截即返回 blocked；放行后按策略触发 `approvalGate` 人工审批（`HANA_APPROVAL_POLICY=destructive` 时删除 / 导入等操作需宿主确认，默认 `off`），再调用目标 handler 并回传结果 / 写终态审计。搜索回执里的 `policy` 预判（`evaluate(preview)`）、启动自检和 `npm run preflight` 共用同一套判定。
- **规则库（`src/rules/`）**：同进程的规则数据模块，不是独立服务；给 AI 的方言、边界、回执等长文说明只写在这里，能力描述与 instructions 只留 `rules=<id>` 指针。AI 要正文时经 `hana_invoke` 调 `hana_system_get_info`（`args` 传 `rules=…`；它本身也是经工具面发现、执行的普通能力），按需读取，不占常驻上下文。
- **服务与领域层（`src/services/` `src/model/` `src/core/`）**：工具层的能力 handler 调用这一层，真正访问 HANA——读取走 SQL 连接池（`core/hana-client.ts`），仓库写 / 激活走 XS REST（`core/xs-rest.ts`）；`services/` 实现元数据、预览、仓库写、SQL 分析、稳定性诊断等，`model/` 负责视图 XML 构造 / 解析 / diff、计算列方言分析与函数目录、激活报错诊断，`core/` 提供连接池、锁、错误信封、日志脱敏等公共设施。

模块分层与开发约定见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## MCP 客户端接入

**stdio（Claude Desktop / Cursor / VS Code）**：见上方「配置」的最小 `mcp.json`（npx 启动）；
本地构建产物把 `command`/`args` 换成 `node` / `["<仓库绝对路径>/dist/index.js"]`。

**Streamable HTTP**（服务端先设置 `MCP_HTTP_PORT` 启动）：

```jsonc
{
  "mcpServers": {
    "saphana-modeler-mcp": {
      "url": "http://127.0.0.1:3000/mcp",
      "headers": { "Authorization": "Bearer <MCP_HTTP_TOKENS 中该客户端对应的 Token>" }
    }
  }
}
```

> **长分析 / 长变更集**：用 `hana_sql_analyze(async=true)` / `hana_view_update(async=true)` 拿 taskId 轮询，
> 避开客户端单次调用超时；同步模式的客户端超时设置见 [CONFIG.md](CONFIG.md) 的「工具调用超时」。

## 许可

本项目自有代码以 [MIT](LICENSE) 授权。第三方依赖经 npm 声明引用、由使用者自行安装；许可清单与
`@sap/hana-client`（SAP Developer License 3.2）的使用边界见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。
