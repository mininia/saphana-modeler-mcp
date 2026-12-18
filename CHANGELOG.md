# Changelog

> 回溯自 git 提交与版本标签，只记对外可见的变化。
>
> 约定：每次提交前把变化补到对应版本条目下；每条 1–3 行，只写对外可见变化。

## 1.7.0 - 2026-12-18

- `hana_table_storage`：表级口径支持 `sortBy` / `order` 按需指定任意排序字段与方向，`subtype` 过滤对所有表级口径生效（筛选与排序自由组合，如 `mode=partition` + `subtype=CHANGE_LOG` + `sortBy=diskMiB`）；按磁盘排序改为直接对 `M_TABLE_PERSISTENCE_STATISTICS.DISK_SIZE` 聚合排序取 TOP（不再按内存序预筛候选），修复低内存大磁盘表（如 CHANGE_LOG）被 TOP N 漏掉的问题，并补齐 BW 分类。
- `hana_view_update` 的计算列能力增强：支持输出度量（`kind:"measure"`）、基字段套公式重绑（`field`）、`DECIMAL(p,s)` 精度拆分与 `scale`；按公式自动判定 SQL / COLUMN_ENGINE 方言（每个计算字段独立，混用拒绝）并校验列引用；激活因方言错配失败时自动切换语言重试一次并回报 `autoCorrected`；激活失败回执附 `activationDiagnosis`（报错字段/节点/原因）与 `knowledgeLinks`（官方文档链接）。
- `hana_view_update` 新增 `set_calculated_column` op：原地修改已有节点计算列的公式/类型（自动判定方言并校验列引用，沿用方言自动纠错；公式/类型变更纳入破坏性判定 `calculated_column_changed`）；`drop_field` 删除计算字段时连带清理不再被引用的节点计算列。
- 新增 `hana_calc_function_lookup`（`modeling` 分类，与 CV 建模共享 `write` 权限组；静态查询不访问 HANA）：按函数名 / 通配 / 引擎 / 分组查支持情况与语法模板，或传公式静态检查并建议方言。
- 新增 `npm run catalog:sync` / `catalog:check`：从 HANA 同步 HANA IDE 表达式编辑器前端函数模型快照，供方言判定与函数查询共用。

## 1.6.0 - 2026-12-15

- 新增 SDA 数据联邦能力（admin 组）：基于已有 remote source 的远端表创建虚拟表（支持仅生成创建 SQL 的模式），remote source 创建为空占位。
- SDA 能力作为独立 admin 权限组，不受仓库写包/读取 schema 边界与只读环境闸门限制，访问范围由 HANA 账号权限决定。
- 新增 Remote Source 公共层能力（admin 组）：`hana_remote_source_create`（占位）与 `hana_remote_source_monitor`（remote source 清单与 SDA/SDI/SYSTEM 归类、虚拟表元数据、远端连接总览）。
- 新增 SDA 与 SDI 监控能力（admin 组，按域隔离）：`hana_sda_monitor` 仅覆盖 SDA（虚拟表/远端连接/远端语句/内置 SDA 适配器）；`hana_sdi_monitor` 仅覆盖 SDI（订阅/健康/统计/延迟/查询统计/源级统计/DP Agent 适配器/远端表副本）；`SYS.VIRTUAL_TABLES` 无映射的虚拟表以 UNMAPPED 呈现（该视图可能不完整），仅当传 `explain=true`（用户追问时）在回执附带 `explanations.UNMAPPED` 原因说明。

## 1.5.7 - 2026-12-14

- `hana_view_update` 新增 `set_output_order`：按给定顺序重排输出字段（只改 order 属性，非破坏、幂等）。
- 整段 XML 更新新增三种大载荷通道：`xmlGzipBase64`（gzip+base64 内联）、`xmlFile`（服务器工作目录内的相对路径）、`stage`/`xmlStage`（分片暂存上传）——不再受客户端单次工具参数长度限制。
- Calculation View 的 create / update / import 不再受 `HANA_READ_SCHEMA` 约束：创建/更新/导入不执行取数，实际取数由读/执行侧的权限管理负责；SQL 分析/执行的读取范围校验按调用期钉住的有效可读 schema（全局 ∩ 调用方档案）判定。

## 1.5.6 - 2026-12-07

- `hana_system_trend` 新增 `volume` 指标：按 DATA/LOG 卷给出日级历史用量与保留期覆盖，不再只有 data+log 的汇总磁盘曲线。
- `hana_table_storage` 新增 `growth` 模式：按时间窗对比表级磁盘快照，输出增长榜（`hours` 控制窗口）。
- `hana_system_health` 备份检查补充「距上次成功日志备份」与「近 7 天失败日志备份」读数。

## 1.5.5 - 2026-12-04

- `hana_tool_search` 的 discover 候选卡新增 `params` / `exampleArgs`；contract/goal 不再签发 `contextHandle`，改为回传 `manifestRev`（纯读可省略；写/管理/SQL/带 preflight 的能力必须回传）。
- `hana_invoke` 以 `manifestRev` 作为无状态清单引用，清单变化返回 `context_stale: manifest`，缺少契约返回 `contract_required`；移除 per-contract `contextHandle` 与 `capability_not_disclosed`（不保留兼容层）。
- HTTP 新增 `X-HANA-Surface: readonly|full` 与 `X-HANA-Toolsets` 按请求收窄可见面（与 token entitlement 取交集，只收窄不放大），支持同一服务多客户端。

## 1.5.4 - 2026-12-03

- `hana_system_health` 新增 `memoryDetail`：附带当前内存占用明细——按服务与内存对象类别（TYPE 路径第一段，父子层级不重复计数）的 TOP 占用、各服务占数据库驻留内存比例；需 `checks` 含 `memory`，对象类别条数由 `thresholds.topN` 控制。
- 明细层取不到时逐层写入 `memoryAnalysis.caveats`（空集不等于没有占用）；不传 `memoryDetail` 时输出与原来一致。
- 可回收性梯度改为 `includeDispositions=true` 才查询：`M_MEMORY_OBJECT_DISPOSITIONS` 在部分实例上会长时间挂起（`LIMIT 1` 也超时），默认跳过并写入 caveats。
- 修正内存对象层的重复计数：`M_MEMORY_OBJECTS.TYPE` 是层级路径，原先把父/子/根行全部相加；现取 `TYPE='/'` 根行（缺失时退回顶层 TYPE），总量与计数器恢复真实值。
- 修正主机驻留内存取数：`HOST_LOAD_HISTORY_HOST` 按 `HOST` 过滤、用 `TIME` 取最新样本（`SERVER_TIMESTAMP` 同值多行且可能混入其他主机，原排序会取到旧样本/别的主机）。
- 修复 `set_attribute_filter` 写入后不生效：按 HANA 方言生成属性过滤器，运行时查询真正应用过滤条件。
- 新增 `set_field_description` 批量设置字段 Label；`hana_view_create` 的 `columns` 支持 `{ name, description }`，未显式给时自动继承源 CV 输出描述/表列注释（语言不限，仍没有才取列名）。
- 修复自动布局：`Output` 不再与节点重叠、父节点对齐输入；单 Projection 创建默认写自动布局。

## 1.5.3 - 2026-12-01

- 新增 `hana_data_export`（`data` 分类 / read 层）：把视图或表数据导出为本地文件——`format=xlsx`（默认）多 sheet 单工作簿，`format=csv` 每个数据集一个文件（UTF-8 带 BOM）；仅当用户明确要求导出时调用，普通查看仍用 `hana_data_preview`。
- xlsx 单 sheet 上限 1048575 数据行、CSV 硬上限 5000000 行；未给 `limit` 且超限时整体失败、零输出；`filePath` 限服务器工作目录内相对路径，默认拒绝覆盖已有文件。
- **破坏性**：`hana_invoke` 的上下文凭证由签名 `contextToken` 改为服务端短句柄 `contextHandle`（`ctx_` + 22 字符）：空闲 30 分钟滑动续期、绝对上限 8 小时；环境/代际/策略/清单/披露集合仍逐次校验，`discover` 不再签发可执行句柄。
- 失效错误拆分为 `malformed` / `unknown` / `expired` / 环境/代际/策略/清单等可操作原因，并明确“原样复制、重新 contract”，避免长上下文里模型重建签名串导致的 `invalid` 循环。
- `HANA_TOOL_GROUPS` 支持 `*`：显式启用全部分组；`*` 只作用于能力分组，`HANA_TOOL_DENY`、调用方档案、写包边界与 schema 读取范围仍各自生效。

## 1.5.2 - 2026-11-25

- 修复 `hana_invoke` 未校验披露集合的边界问题：必须携带 `contract` / `goal` 签发的 `contextToken`，集合外能力在参数校验前返回 `capability_not_disclosed`。
- 移除 `expectedEnvironment` / `expectedEpoch` / `disclosure` / `disclosureId` 旧入参、披露 registry 与对应错误码；环境/代际统一由 `contextToken` 校验。
- 执行流程统一为 discover → contract/goal → invoke；示例标识统一脱敏为 ZDEMO 中性编号。

## 1.5.1 - 2026-11-23

- 修复 `hana_env_switch` 在未声明 `elicitation` 的客户端上永远无法切换：控制面切换改为非破坏性（不写 HANA、可再次切回，确认由一次性 `switchToken` + epoch/from + `confirm` 完成），不再要求宿主审批。
- 审批闸门在派发前检查客户端是否声明表单式 `elicitation`（2025 initialize / 2026 每请求 envelope）：未声明时返回明确硬错误且不派发（审计记 `failed/approval_unsupported`），不再把无法满足的 `input_required` 交给 SDK 变成晦涩的协议层失败。
- 新增 `HANA_APPROVAL_POLICY`（默认 `off`；显式 `destructive` 开启）：审批只覆盖 `hana_view_delete`、`hana_repo_import` 与 `hana_view_update` changeset 含 delete 动作；默认不逐次确认，无法承载 `elicitation` 的宿主（如 DSH）不再被卡死。
- `hana_view_update` 的 `dryRun=true` 只读预演不再触发审批（零写入）；`hana_system_get_info` 与 `hana_tool_search`（discover/contract/goal）新增 `approval` 块（策略/客户端 elicitation/实际姿态）。
- `hana_table_columns` 支持 BW CALC 视图：名称允许冒号（值仍参数绑定），`SYS.TABLE_COLUMNS` 为空时回退 `SYS.VIEW_COLUMNS`；`hana_view_validate` runtime 对 SQL 模式视图返回 `VALIDATE_UNSUPPORTED`（不再误报一致性失败）。
- 契约集合整包拒绝时提示拆成单个 contract；`hana_view_create` 描述明确禁止在用户要求可视化时静默改用 SQL 模式。
- **破坏性变更**：图形化节点组合改为 **graph 模块图**（`sources` + `nodes` + `output`）——`hana_view_create` / `hana_view_update` 直接收 graph；节点按 id/inputs 接线，同一模块可实例化多遍（Join_1/Join_2 都是 join），服务端拓扑排序后一次写入。
- `hana_view_update` 的 graph 是**增量补丁**：按 id 合并 sources/nodes（未提及的保留），`remove` 删除，`output` / `outputFields` / `removeOutputFields` 可改；保留描述/变量等非图段，默认重写自动布局。
- 移除 operations 公开的 `add_join` / `add_union` / `add_projection` / `add_aggregation` / `add_rank` 操作级别名（节点渲染器内化到 graph）；operations 仅保留 8 个视图级 op（`auto_layout` / `set_script` / `set_description` / `rename_field` / `drop_field` / `add_calculated_column` / `set_attribute_filter` / `set_variable`）。
- `auto_layout`（Auto Layout / auto-layer）：按节点 DAG 最长路径自动分层，重写顶层 `<layout><shapes>`（含 `Output` MeasureGroup 形状）；纯展示、幂等，不影响激活；graph 构建/合并默认调用它。
- 限制：graph update 改变 output 且 logicalModel 含计算/限制度量时拒绝；graph 更新不支持 `DATA_BASE_VIEW` 源；CV 初始源只能引用 `_SYS_BIC` 运行时视图实际暴露的列。

## 1.5.0 - 2026-11-19

- **破坏性变更（单一入口）**：`tools/list` 只保留 `hana_tool_search`（discover/contract/goal 三模式）与 `hana_invoke`（唯一执行入口）；删除六个分类门面、`hana_sql_execute` 根工具、分类提升与 `list_changed`、`MCP_CAPABILITY_SURFACE_MAX`。
- 所有具体能力（含 SQL 执行、环境切换、`hana_view_update#<op>` 操作级别名）一律先经本体层发现/披露，再由 `hana_invoke({capability,args})` 执行；契约 `call.via` 恒为 `hana_invoke`，未知与无权能力逐字同形。
- 新增 `contextToken`（`hana_tool_search` 签发，绑定调用方/环境/epoch/策略/清单，10 分钟有效）：多环境调用用它替代 `expectedEnvironment`/`disclosure`（旧字段兼容一个版本）；`HANA_TOOL_SEARCH_GOAL=off` 可关闭 goal 模式。
- 权限参数收口为 `HANA_TOOL_GROUPS` / `HANA_TOOL_DENY` / `HANA_WRITE_PACKAGES` / `HANA_READ_SCHEMA` + `HANA_SQL_ACCESS`：移除 `HANA_ACCESS` / `HANA_READONLY_SQL` / `HANA_APPROVAL` / `HANA_TOOL_ALLOW` / `MCP_POLICY`；只读由写包是否为空推导，破坏性操作固定要求人工确认。

## 1.4.5 - 2026-11-16

- 修复多环境参数配置无法按预期生效：连接参数严格按 `HANA_<PARAM>_ENV_<XXXX>` 解析，扁平连接键忽略；策略/授权参数支持扁平共享 + `_ENV_` 按环境覆盖。
- 环境标识取 `_ENV_<XXXX>` 的 `<XXXX>`（大小写不敏感），移除 `HANA_LABEL`；环境变量改为按需读取，未知 `_ENV_` 键忽略。
- `package-lock.json` 依赖源改用 npmjs，修复 npm 12 安装报 `EALLOWREMOTE`；规避 `@sap/hana-client` 内部 IPC 管道未捕获错误导致的进程崩溃。

## 1.4.3 - 2026-11-13

- 依赖：把 `debug@3.1.0` 声明为直接依赖，兜底 `@sap/hana-client` 运行时与安装脚本对它的 `require`——部分用户 npx 安装树缺失该传递依赖时会报 `Cannot find module 'debug'`。
- 同步 `THIRD-PARTY-NOTICES` 的 `debug`（MIT）许可声明。

## 1.4.2 - 2026-11-12

- 元数据查询功能优化：`hana_metadata_search_objects` 支持按描述/注释搜索（`by=description|both`）——模型读仓库 caption 文本表（不解析 XML），表/列视图读 `COMMENTS`；表函数目录无描述列。
- 同一工具新增对象类别 `category=model|table|columnView|tableFunction|all`（对齐 HANA Studio Find 页签）与 `packageId`/`schema`/`lang` 过滤；`category=all` 按类别分组返回 `groups`+`counts`。
- `hana_table_list` 支持 `by=name|comment|both` 与 `tableType`（ROW/COLUMN/VIRTUAL）过滤。

## 1.4.1 - 2026-11-12

- 修复新增权限维度与工具权限控制的冲突：环境只读闸门改按清单 `effects.mutates` 判定，只拦持久写入；`hana_data_preview` 等临时对象能力在 `HANA_ACCESS=readonly` 下恢复可用。
- 多环境 `expectedEnvironment` 与审计终态同步该口径：非纯读（含临时对象）才要求断言，只有持久写入记 `completed/failed`。

## 1.4.0 - 2026-11-10

- 新增 `hana_sql_execute`：独立的第七个根工具（`sql` 组，默认关闭且对模型完全不可见），直接执行读/写/管理类 SQL；默认单条语句+单物理行，多语句自动事务，`async=true` 返回 taskId；审计只记 SQL 指纹与字符数，不落原文。
- 支持单进程多 HANA 环境：共用 `HANA_*` + `HANA_<PARAM>_ENV_<XXXX>` 只覆盖差异、`LABEL` 系统标识、一次性 token 切换、只读闸门与 HTTP `MCP_HTTP_CLIENT_ENVS` Token→环境绑定；同库多 `LABEL` 共享对象锁与预览占用。
- 安全/修复：拒绝修改会话状态的 `SET`；LOB 结果异步取值；单环境 `HANA_ACCESS=readonly` 生效；只读环境不误拦行为只读的 admin；门面索引补齐 `expectedEnvironment`；切换后 `task-draining` 自动回收。

## 1.3.1 - 2026-10-29

- Node 下限从 `>=24.18.1` 降至 `>=22.0.0`（22.23.4 上 typecheck/build/1070 单测/两条 smoke 全绿；Node 20 已 EOL，运行时在 20.12.2 上实测可跑）。
- 修复 stdio/HTTP 冒烟脚本的 dummy 配置：`HANA_PORT` 为空导致 `npm run smoke` 启动即失败；同时移除已废弃的 `HANA_INSTANCE`。
- 发布到 npm：`npx -y @mininia/saphana-modeler-mcp`（预构建 dist，无需本地编译）。

## 1.3.0 - 2026-10-27

- 结果契约：新增 `resultInfo`（截断原因）与 `empty`（合法空集）；旧字段 `data.truncated/count/limit` 兼容保留。
- 审计：写能力每次尝试一条终态 `denied | completed | failed`。
- 工具面：门面回执新增 `status/warnings/notes` 与 `surface` 说明；`HANA_EXPLAIN_SURFACE=names` 调试开关。
- `hana_sql_analyze` 新增 `async=true`：后台任务 + `hana_task_get` 轮询，不受客户端单次调用超时限制。
- `HANA_XS_PORT` 改为非必填、默认 `8010`（非默认实例/租户仍需显式覆盖）。
- 修复：异步分析失败落 `failed`；提升失败可重试；并发 COUNT 竞态不再报内部错误。
- 安全/工程：XS `Location` 同源校验；`check:tool-names` 与面预算守卫。
- 文档：README 精简，详细配置与权限移至 `CONFIG.md`。

## 1.2.2 - 2026-10-26

- 元数据读取支持 `version=inactive`；写回执在目标无激活版本时标注 `noActiveVersion`。
- 精简全部工具说明与工具层注释。

## 1.2.1 - 2026-10-14

- 环境变量面收窄：无别名层；`HANA_PORT` 必填；`HANA_SCHEMA_ALLOW → HANA_READ_SCHEMA`；`MCP_TOOL_* → HANA_TOOL_*`。
- 代码自审查修复。

## 1.2.0 - 2026-10-10

- 架构升级：能力清单单一事实源、六个分类门面 + 动态提升、调用期统一闸门。
- 框架与代码风格统一、环境变量调整。

## 1.1.1 - 2026-09-24

- 补充 admin 模块工具。

## 1.1.0 - 2026-09-21

- `analyze=true` 接入 PlanViz：六栏 + 逐算子实测，通道不可用时自动降级。

## 1.0.2 - 2026-09-18（未打 tag）

- 新增 `hana_sql_analyze`（执行计划分析）。
- Calculation View script mode：声明式 SQL 视图、错误明细、基表勘察。
- 修复：引号标识符内点号误判、plan_id 读取范围与失败清理线索。

## 1.0.1 - 2026-09-15

- 新增 Streamable HTTP 传输（与 stdio 并存）；权限策略层（能力级 + 资源级）与写操作预规划闸门。
- HTTP 多客户端加固（写串行化、ETag 读时取、Token 归因）；节点预览中间视图确定性命名/复用/释放。
- 修复 npx github 安装；新增英文 README。

## 1.0.0 - 2026-09-09

- 初始版本：HANA 经典 Modeler MCP 服务（元数据读取、数据预览、建模写操作、仓库传输、稳定性诊断）。
