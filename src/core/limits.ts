/**
 * 并发与超时的默认值：单一事实源。
 *
 * 为什么单独一个**无依赖**的叶子模块：这些数值同时被 config.ts 的 zod 默认值、各核心模块的运行时
 * 兜底、单元测试的期望值引用；分散写时改一处就会出现「配置默认值 ≠ 运行时兜底值」的分叉。
 * 不做成 config.ts 的导出：core/* 反向依赖 config 会连出运行期循环，且会把 @sap/hana-client
 * 拖进只读探针脚本的加载路径。本模块只放常量与无依赖的纯函数（normalizeWaitMs），不 import 任何东西。
 */

/** HANA 连接池并发上限（HANA_POOL_MAX）：池位 = 到数据库的连接数，N 个代理进程 = N×该值 */
export const POOL_MAX_DEFAULT = 4;

/** 池满时的排队上限（HANA_POOL_MAX_WAITERS）：超出立即失败，防请求无限堆积 */
export const POOL_MAX_WAITERS_DEFAULT = 64;

/** 池排队等待超时 ms（HANA_POOL_WAIT_MS）：到时仍未获得连接即失败 */
export const POOL_ACQUIRE_TIMEOUT_MS_DEFAULT = 30_000;

/**
 * 写路径 SQL 语句超时 ms（HANA_SQL_TIMEOUT_MS）。
 * **只给写路径的五条语句**（存在性检查/兜底直写/行探测/影响半径的下游查询/REPOSITORY_REST 调用）设限——
 * 不设全局默认是有意的：`hana_sql_analyze analyze=true`（分钟级，取值见 ANALYZE_EXECUTION_TIMEOUT_MS）与元数据搜索（5–30s）
 * 都是合法的长语句，全局超时会把它们误杀。
 */
export const SQL_TIMEOUT_MS_DEFAULT = 60_000;

/** XS REST 请求默认超时 ms（HANA_XS_TIMEOUT_MS）：覆盖走 request() 出口的**全部**调用（含读内容/读元数据） */
export const XS_TIMEOUT_MS_DEFAULT = 30_000;

/** XS REST 传输（xfer 导入/导出）超时 ms（HANA_XS_XFER_TIMEOUT_MS）：整包上传/下载天然慢 */
export const XS_XFER_TIMEOUT_MS_DEFAULT = 300_000;

/**
 * 登录/取 CSRF token 的超时 ms（无 env 旋钮）：这两步只碰 XS 登录端点，
 * 与写动词共用 30s 默认值会在登录端挂死时白等 30s；短超时让"连不上"更快暴露。
 */
export const XS_LOGIN_TIMEOUT_MS = 10_000;

/**
 * 激活并发上限（HANA_ACTIVATION_CONCURRENCY）：**所有会触发服务端激活的写**共享的并发上限。
 * 为什么不是「仅 activate=true 的写」：本 SPS 写入即激活（任何合法 PUT 都触发服务端激活，activate 只决定
 * 失败是否透出），只按参数限流拦不住并发激活。激活是重操作（2–10s/次），不流控会互相打爆。
 */
export const ACTIVATION_CONCURRENCY_DEFAULT = 2;

/**
 * 激活信号量名（keyed lock 管"同对象"，信号量管"全局并发"，不可互相替代）。已知边界：
 * xfer 导入通道有意不取；createPackage（POST 建包）与 deleteFile（DELETE）无实测证据表明触发激活。
 */
export const ACTIVATION_SEMAPHORE = 'hana-activation';

/** keyed lock 排队等待超时 ms（withKeyedLock 的 waitMs 默认值；到点即拒——超时者立刻失败且 fn 永不执行） */
export const LOCK_WAIT_MS_DEFAULT = 60_000;

/** 信号量排队等待超时 ms（与 keyed lock 同形态、同量级） */
export const SEMAPHORE_WAIT_MS_DEFAULT = 60_000;

/**
 * waitMs 入参收敛（keyed lock 与信号量共用：两模块自称同一套语义，非法值行为必须一致）：
 * - undefined = 该项未配置 → 回落 fallback；
 * - 显式 0 原样保留：它是合法语义（只给无需等待的调用留预算），不能当缺省处理；
 * - NaN / Infinity / 负数回落 fallback：三者直接进 setTimeout 会被 Node 钳到 1ms（实测分别发
 *   TimeoutNaNWarning / TimeoutOverflowWarning / TimeoutNegativeWarning），等价于偷偷写了个
 *   1ms 超时——与「排队有上界」的承诺相反，且调用方无从察觉。
 */
export function normalizeWaitMs(waitMs: number | undefined, fallback: number): number {
  if (waitMs === undefined) return fallback;
  if (waitMs === 0) return 0;
  return Number.isFinite(waitMs) && waitMs > 0 ? waitMs : fallback;
}

/*
 * 异步任务（工具化任务 API）：进程内注册表的三个边界值。
 * 单一事实源同款：此处是唯一常量落点（task-registry 引用、单测引用，不各写一份）。
 */

/** 同时运行的异步任务上限：超出的提交被拒（长批次各占激活信号量，不限并发会互相饿死） */
export const TASK_MAX_RUNNING_DEFAULT = 4;

/** 终态任务（completed/failed/cancelled）的保留时长 ms：到期在后继提交时被清理（惰性清扫，无定时器） */
export const TASK_TTL_MS_DEFAULT = 30 * 60_000;

/** 注册表容量上限（含运行中）：装满时从最旧的终态任务开始淘汰 */
export const TASK_MAX_RETAINED_DEFAULT = 100;

/*
 * hana_sql_analyze（analyze=true）执行侧护栏：不暴露为工具参数——实际执行任意 SELECT 必须有硬边界，
 * 参数化只会把"跑飞"变成"可配置地跑飞"。三个值同时被服务层执行守卫（services/sql-analyze.service）
 * 与模型可见文案（capabilities 的工具描述、rules=sql_analyze 正文）引用：文案用模板插值生成，
 * 改这里会一起变。
 */

/** analyze 模式单次执行最多回读的数据行数（取满即关闭结果集，不返回数据行） */
export const ANALYZE_MAX_ROWS = 100;

/**
 * **实际执行**（analyze=true 真跑那条语句）的超时（毫秒）。
 * 大 CV 本身就要 2–3 min，30s 会掐断合法分析；5 min 同时把"整个调用"的墙钟压在一处：
 * 执行 5 min + PlanViz 控制面 4 次各 30s = 7 min 最坏。再长的语句该去查为什么慢。
 */
export const ANALYZE_EXECUTION_TIMEOUT_MS = 300_000;

/**
 * **控制面调用**（PlanViz 的建会话/编译/取计划 XML/关会话）的超时（毫秒）。
 * 都是元数据级操作，30s 足够；**不跟着执行一起放宽**——这类调用一挂住就占着池位（上限 4），
 * 放宽等于把"一次卡死拖垮全部工具调用"的时间窗放大 10 倍。
 */
export const ANALYZE_CONTROL_TIMEOUT_MS = 30_000;

/*
 * hana_sql_execute（直接执行 HANA SQL）的默认值与硬上限：
 * - maxRows / timeoutMs 是**工具参数**（schema 的默认值与合法上限），不放环境变量；
 * - maxResultBytes / maxStatements 是**部署级环境变量**（HANA_SQL_MAX_RESULT_BYTES / HANA_SQL_MAX_STATEMENTS）；
 * - 单格二进制上限是内部常量。
 * 文案用模板插值生成，改这里会一起变。
 */

/** 单条 SELECT 最多回读的行数（默认 500；取满即关闭结果集） */
export const SQL_MAX_ROWS_DEFAULT = 500;
export const SQL_MAX_ROWS_LIMIT = 10_000;

/** 单条语句的执行超时 ms（默认 60s；上限 1h） */
export const SQL_EXEC_TIMEOUT_MS_DEFAULT = 60_000;
export const SQL_EXEC_TIMEOUT_MS_LIMIT = 3_600_000;

/** 单次结果累计字节上限（默认 1MB；最小 1KB，上限 50MB） */
export const SQL_MAX_RESULT_BYTES_DEFAULT = 1_000_000;
export const SQL_MAX_RESULT_BYTES_MIN = 1_024;
export const SQL_MAX_RESULT_BYTES_LIMIT = 50 * 1024 * 1024;

/** 单次调用允许的语句条数（默认 20；上限 100） */
export const SQL_MAX_STATEMENTS_DEFAULT = 20;
export const SQL_MAX_STATEMENTS_LIMIT = 100;

/**
 * 单个二进制单元格进入结果前的最大字节数（不暴露为 env）：Base64 会膨胀约 4/3，
 * 不设单格上限时一个 BLOB 就能吃掉整个结果预算，其它列全被挤掉。
 */
export const SQL_MAX_CELL_BYTES_DEFAULT = 64 * 1024;

/*
 * hana_data_export（数据导出为本地文件）的硬边界。
 * 这些值同时被工具 schema 的默认上限、能力声明里 preflight 的提示与服务层执行守卫引用——
 * 文案用模板插值生成，改这里会一起变。刻意不做成环境变量：
 * 导出是长语句（占池位），能调大上限就等于能用一个调用把连接池按到超时。
 */

/** xlsx 单 sheet 允许的数据行数（Excel 单表上限 1,048,576 行，减去 1 行表头） */
export const EXPORT_XLSX_MAX_DATA_ROWS = 1_048_575;

/** CSV 单 sheet 的硬行数上限（无 limit 时超过即整体失败，不静默截断） */
export const EXPORT_CSV_MAX_ROWS = 5_000_000;

/** 单次导出允许的 sheet（数据集）数 */
export const EXPORT_MAX_SHEETS = 20;

/**
 * 单个 sheet 的语句超时 ms（10 分钟）：导出会持续占着一个池位，
 * 不设上限时一条慢查询能把连接池拖到所有调用方排队超时。
 */
export const EXPORT_SHEET_TIMEOUT_MS = 600_000;

/** Excel 单元格文本上限（OOXML 规范；超过会损坏工作簿，必须在写入前拒绝） */
export const EXPORT_XLSX_MAX_CELL_CHARS = 32_767;
