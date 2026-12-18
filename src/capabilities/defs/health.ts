/**
 * 稳定性诊断（category: diagnostics）清单条目：health / activity / table_storage / trend。
 * 全部只读，kind=admin 仅作暴露面收敛；顺序 = 注册顺序（注册侧见 tools/health.tools.ts）。
 */

import { z } from 'zod';
import { cap, type Capability } from '../types.js';
import { tagResource } from '../resources.js';
import { planSystemViewRead, planTableStorage } from '../planners.js';
import { ALL_CHECKS, DEFAULT_THRESHOLDS } from '../../services/health.service.js';
import { ALL_SECTIONS } from '../../services/activity.service.js';
import { ALL_TREND_METRICS, DEFAULT_BUCKET_MINUTES, MAX_HOURS } from '../../services/trend.service.js';
import {
  ALL_MODES,
  ALL_SUBTYPES,
  DEFAULT_GROWTH_HOURS,
  MAX_GROWTH_HOURS,
  TABLE_SORT_KEYS,
  SORT_ORDERS,
} from '../../services/storage.service.js';

/** 阈值覆盖参数（全可选，未传用 DEFAULT_THRESHOLDS；单位写进 describe——错单位会给出错阈值）。 */
const thresholdSchema = z
  .object({
    diskWarnPct: z
      .number()
      .int()
      .min(0)
      .max(100)
      .optional()
      .describe(`磁盘/文件系统使用率 warn 阈值（%，默认 ${DEFAULT_THRESHOLDS.diskWarnPct}）`),
    diskCritPct: z
      .number()
      .int()
      .min(0)
      .max(100)
      .optional()
      .describe(`磁盘/文件系统使用率 critical 阈值（%，默认 ${DEFAULT_THRESHOLDS.diskCritPct}）`),
    memWarnPct: z
      .number()
      .int()
      .min(0)
      .max(100)
      .optional()
      .describe(`内存使用率 warn 阈值（%，默认 ${DEFAULT_THRESHOLDS.memWarnPct}）`),
    memCritPct: z
      .number()
      .int()
      .min(0)
      .max(100)
      .optional()
      .describe(`内存使用率 critical 阈值（%，默认 ${DEFAULT_THRESHOLDS.memCritPct}）`),
    cpuWarnPct: z
      .number()
      .int()
      .min(0)
      .max(100)
      .optional()
      .describe(`CPU 使用率 warn 阈值（%，默认 ${DEFAULT_THRESHOLDS.cpuWarnPct}）`),
    cpuCritPct: z
      .number()
      .int()
      .min(0)
      .max(100)
      .optional()
      .describe(`CPU 使用率 critical 阈值（%，默认 ${DEFAULT_THRESHOLDS.cpuCritPct}）`),
    backupWarnHours: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(`距上次成功全备的时长 warn 阈值（小时，默认 ${DEFAULT_THRESHOLDS.backupWarnHours}）`),
    backupCritHours: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(`距上次成功全备的时长 critical 阈值（小时，默认 ${DEFAULT_THRESHOLDS.backupCritHours}）`),
    txWarnSec: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(`未提交活跃事务的时长 warn 阈值（秒，默认 ${DEFAULT_THRESHOLDS.txWarnSec}）`),
    txCritSec: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(`未提交活跃事务的时长 critical 阈值（秒，默认 ${DEFAULT_THRESHOLDS.txCritSec}）`),
    blockedWarnSec: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(`被阻塞事务的等待时长 warn 阈值（秒，默认 ${DEFAULT_THRESHOLDS.blockedWarnSec}）`),
    blockedCritSec: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(`被阻塞事务的等待时长 critical 阈值（秒，默认 ${DEFAULT_THRESHOLDS.blockedCritSec}）`),
    // ⚠ 这两个是百分比的**小数**阈值，故刻意**不加 .int()**：加了会让默认值本身都无法显式传入。
    memPutFailWarnPct: z
      .number()
      .min(0)
      .max(100)
      .optional()
      .describe(`内存分配失败率 warn 阈值（%，默认 ${DEFAULT_THRESHOLDS.memPutFailWarnPct}）`),
    memPutFailCritPct: z
      .number()
      .min(0)
      .max(100)
      .optional()
      .describe(`内存分配失败率 critical 阈值（%，默认 ${DEFAULT_THRESHOLDS.memPutFailCritPct}）`),
    memShrinkFailWarn: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(`内存收缩失败次数 warn 阈值（次，达到即告警，默认 ${DEFAULT_THRESHOLDS.memShrinkFailWarn}）`),
    ioFailedWarn: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(`卷读写失败次数 warn 阈值（次，达到即告警，默认 ${DEFAULT_THRESHOLDS.ioFailedWarn}）`),
    ioBlockedWriteWarn: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(`卷阻塞写次数 warn 阈值（次，达到即告警，默认 ${DEFAULT_THRESHOLDS.ioBlockedWriteWarn}）`),
    configRestartWarn: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(`待重启才生效的配置项数量 warn 阈值（项，达到即告警，默认 ${DEFAULT_THRESHOLDS.configRestartWarn}）`),
    deprecatedFeatureWarn: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(`在用的已弃用特性数量 warn 阈值（项，达到即告警，默认 ${DEFAULT_THRESHOLDS.deprecatedFeatureWarn}）`),
    topN: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .describe(`各排行榜明细返回条数（默认 ${DEFAULT_THRESHOLDS.topN}）`),
  })
  .optional();

export const healthCapabilities = {
  // 稳定性诊断四件套：只读系统视图（SYS.M_* / _SYS_STATISTICS.*），零副作用；kind=admin 是暴露面收敛，
  // 故各自显式声明叙述型规划器（不落写兜底）。需要收敛时用 HANA_TOOL_DENY。
  hana_system_health: cap({
    id: 'hana_system_health',
    category: 'diagnostics',
    kind: 'admin',
    effects: {
      plan: planSystemViewRead('hana_system_health', '实例稳定性体检（内存/CPU/挂载点/备份/阻塞/告警）'),
      destructive: false,
      idempotent: true,
      mutates: 'none',
    },
    routing: {
      intent: '对 HANA 实例做稳定性体检（内存/CPU/磁盘/备份/阻塞/告警）',
      whenToUse: [
        '整体健康/资源/告警排查',
        '需要 verdict + 读数两层结论',
        '需要看当前内存被谁占用（配 memoryDetail=true）',
      ],
      notFor: ['会话阻塞细节用 hana_system_activity', '表存储/碎片/表级内存排行用 hana_table_storage'],
      priority: 'primary',
      exampleArgs: { checks: ['memory'], memoryDetail: true },
    },
    title: 'HANA 稳定性体检',
    // 口径解释与实测说明在 rules=health_check（按需经 hana_system_get_info 查询）——描述只留骨架与查询指针。
    description:
      '对 HANA 实例做一次稳定性体检（只读），返回结论 + 读数两层：\n' +
      '① metrics：具体占用情况（实例/主机内存、CPU、挂载点与卷、备份、阻塞与长事务、告警、服务数等；容量单位 GiB），无论正常与否都会给出；\n' +
      '② findings：逐项结论——整体 verdict（ok/warn/critical/indeterminate）+ 每项级别、结论、证据与建议。\n' +
      'memoryDetail=true 时另在报告顶层返回 memoryAnalysis：按服务（SYS.M_SERVICE_MEMORY）与内存对象类别' +
      '（SYS.M_MEMORY_OBJECTS，按 TYPE 路径第一段归因、父子层级不重复计数）的 TOP 占用、' +
      '各服务占数据库驻留内存比例；需 checks 含 memory（默认全含），对象类别明细条数由 thresholds.topN 控制（服务明细不截断）。' +
      '可回收性梯度（SYS.M_MEMORY_OBJECT_DISPOSITIONS）默认**不查**——该视图在部分实例（实测）上会长时间挂起；' +
      '确认实例可查时用 includeDispositions=true 显式开启。\n' +
      `检查项（checks 选择，默认全做）：${ALL_CHECKS.join(', ')}。\n` +
      '三态语义：监视视图按权限行级过滤，权限不足时静默返回空集——无法判定一律标 unknown，整体 verdict 至多 indeterminate，绝不谎报 ok（visibility/coverage 说明覆盖与缺口）。\n' +
      '每项查什么、单位口径与阈值语义见 rules=health_check（hana_system_get_info）。',
    inputSchema: z.object({
      // 刻意用 z.string() 而非 z.enum(ALL_CHECKS)：非法值要落到 handler 的中文硬错误并列出合法值；
      // z.enum 会在协议层被英文拒绝（别改回枚举）。
      checks: z
        .array(z.string())
        .optional()
        .describe(`要执行的检查项（默认全部：${ALL_CHECKS.join(', ')}）`),
      thresholds: thresholdSchema.describe(
        `阈值覆盖（只覆盖传入项，其余用默认值，如磁盘 warn ${DEFAULT_THRESHOLDS.diskWarnPct} / critical ${DEFAULT_THRESHOLDS.diskCritPct}）`,
      ),
      includeOk: z
        .boolean()
        .default(false)
        .describe('true=findings 里也返回通过项（ok），便于确认「到底查了哪些」；默认 false 只返回非 ok 项'),
      memoryDetail: z
        .boolean()
        .default(false)
        .describe(
          'true=附带内存占用明细 memoryAnalysis：按服务与内存对象类别（TYPE 路径第一段）的 TOP 占用、' +
            '各服务占数据库驻留内存比例；需 checks 含 memory（默认全含），' +
            '对象类别明细条数由 thresholds.topN 控制（服务不截断）',
        ),
      includeDispositions: z
        .boolean()
        .default(false)
        .describe(
          'true=查询内存可回收性梯度（SYS.M_MEMORY_OBJECT_DISPOSITIONS）。默认关闭：该视图在部分实例（实测）上会长时间挂起；' +
            '仅在确认目标实例可查时开启',
        ),
    }),
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  }),
  hana_system_activity: cap({
    id: 'hana_system_activity',
    category: 'diagnostics',
    kind: 'admin',
    effects: {
      plan: planSystemViewRead('hana_system_activity', '阻塞事务/长事务/长语句深潜'),
      destructive: false,
      idempotent: true,
      mutates: 'none',
    },
    routing: {
      intent: '回答“问题在哪、谁造成的”：阻塞/长事务/长语句深潜',
      whenToUse: ['谁堵了谁、长时间未提交事务', '长时间运行语句'],
      notFor: ['整体健康用 hana_system_health'],
      priority: 'primary',
      exampleArgs: { minDurationSec: 30, limit: 20 },
    },
    title: 'HANA 会话与阻塞深潜',
    // 描述只留骨架与高频踩坑的一句（M_LOCKS 不存在）；逐项口径见 rules=activity_locks。
    description:
      '回答「问题在哪、谁造成的」：当前被阻塞的事务（含谁堵了谁）、长时间未提交的事务、长时间运行的语句。sections 选择段落，默认全查。\n' +
      'HANA 2.0 没有 M_LOCKS 视图（实测 2.00.085 报 259）：阻塞信息走 M_BLOCKED_TRANSACTIONS，自带 LOCK_OWNER_CONNECTION_ID，可直接建链。\n' +
      '数据来源、长语句耗时口径与权限影响（缺权限时「0 条」可能是「看不见」）见 rules=activity_locks。',
    inputSchema: z.object({
      // 同 checks：非法段落由 normalizeSections 给中文硬错误（verify-health 锁定的契约）
      sections: z
        .array(z.string())
        .optional()
        .describe(`要查询的段落（默认全部：${ALL_SECTIONS.join(', ')}）`),
      minDurationSec: z
        .number()
        .int()
        .min(0)
        .max(86400)
        .default(30)
        .describe('事务/语句的时长下限（秒），低于该值不返回；阻塞段不受此参数影响（只要有阻塞就报）'),
      limit: z.number().int().min(1).max(200).default(20).describe('每段最多返回的条数'),
    }),
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  }),
  hana_table_storage: cap({
    id: 'hana_table_storage',
    category: 'diagnostics',
    kind: 'admin',
    effects: { plan: planTableStorage, destructive: false, idempotent: true, mutates: 'none' },
    routing: {
      intent: '列存表存储与碎片画像（内存/磁盘/碎片/分区/热表）',
      whenToUse: ['表级存储/碎片/分区/读写热度排查', '时间窗内磁盘增长归因（growth）'],
      notFor: ['实例整体资源用 hana_system_health'],
      priority: 'primary',
      exampleArgs: { mode: 'memory', topN: 20 },
    },
    title: 'HANA 表存储与碎片画像',
    // 实测坑、成本量级与逐列口径在 rules=storage_profile；这里只留口径名、返回结构与单位。
    description:
      '列存表存储画像，八种口径（5 个表级排行榜 + growth 增长榜 + 2 个列/索引下钻），表级每行带内存/磁盘占用、分区数、碎片率、读写次数、上次 merge：\n' +
      '• 表级排行榜 mode 决定默认排序与筛选语义：memory 内存 / disk 磁盘（直接按 M_TABLE_PERSISTENCE_STATISTICS.DISK_SIZE 聚合排序，不按内存预筛）/ fragmentation 碎片率 / hotness 读写次数 / partition 分区数；\n' +
      '• sortBy + order 可在表级口径上按需指定任意排序字段与方向（如 mode=partition + subtype=CHANGE_LOG + sortBy=diskMiB 按磁盘量看变更日志表），筛选条件（schema/table/subtype）与排序指标可自由组合；\n' +
      '• partition 同时给 schema 与 table 时改为该表逐分区明细；\n' +
      '• growth 时间窗内磁盘增长 TOP N（谁在长；hours 控制回溯窗口，回答“data 卷涨的 2 TB 落在哪些表”）；\n' +
      '• column/index 列级与索引内存 TOP N（明细在 columns / indexes 字段）。\n' +
      'subtype 对表级口径生效：partition 省略=按 ACTIVE 过滤，其余表级口径省略=不过滤（磁盘大户常是 CHANGE_LOG/PSA 等 delta 侧表）；显式指定则严格匹配。\n' +
      '体量单位 MiB；只诊断不执行（merge 等请人工在低峰期做）。口径陷阱与实测数值见 rules=storage_profile。',
    inputSchema: z.object({
      // 同 checks：宽松 schema + handler 中文硬错误（normalizeMode 列出合法值）。
      mode: z
        .string()
        .default('memory')
        .describe(`画像口径（默认 memory）；合法值：${ALL_MODES.join(', ')}`),
      schema: tagResource(
        z
          .string()
          .trim()
          .min(1)
          .max(127)
          .optional()
          .describe('限定 schema（可选，不传则统计当前用户可见的全部 schema）'),
        'readSchema',
      ),
      table: z
        .string()
        .min(1)
        .max(256)
        .optional()
        .describe(
          '限定单表（所有口径都生效）：返回完整画像（内存/磁盘 MiB、分区数、碎片率、记录数、读写次数、上次 merge）；' +
            '配合 schema + mode=partition 时额外返回逐分区明细。BW 对象名形如 /BIC/AZDEMO001（斜杠合法）',
        ),
      topN: z.number().int().min(1).max(200).default(20).describe('返回条数'),
      sortBy: z
        .string()
        .optional()
        .describe(
          '表级口径（memory/disk/fragmentation/hotness/partition）的排序字段，覆盖 mode 的默认排序；' +
            '与筛选条件自由组合（如 mode=partition + subtype=CHANGE_LOG + sortBy=diskMiB）。' +
            `省略=mode 默认；合法值：${TABLE_SORT_KEYS.join(', ')}`,
        ),
      order: z
        .string()
        .optional()
        .describe(`排序方向（表级口径，与 sortBy 配合）：${SORT_ORDERS[0]} 降序（默认）/ ${SORT_ORDERS[1]} 升序`),
      minSizeMiB: z
        .number()
        .min(0)
        .max(1024 * 1024)
        .default(100)
        .describe('仅 fragmentation 模式：忽略小于该体积（MiB）的表，避免小表噪声'),
      hours: z
        .number()
        .int()
        .min(1)
        .max(MAX_GROWTH_HOURS)
        .default(DEFAULT_GROWTH_HOURS)
        .describe(
          `仅 growth 模式：回溯窗口（小时，默认 ${DEFAULT_GROWTH_HOURS} = 7 天，上限 ${MAX_GROWTH_HOURS}）。` +
            '窗口起点取不晚于该时刻的最近表级磁盘快照（统计服务实测约 6 小时一个快照）',
        ),
      // 同 mode：宽松 schema + handler 中文硬错误（normalizeSubtype 列出合法值）。
      subtype: z
        .string()
        .optional()
        .describe(
          'BW 分类过滤（所有表级口径：memory/disk/fragmentation/hotness/partition）。' +
            'partition 省略=按 ACTIVE 处理但未分类/非 BW 表照常列出；其余表级口径省略=不过滤，显式指定则严格匹配。' +
            '同一个 BW 对象在 HANA 上是一组物理表：活动表=ACTIVE、入站队列=QUEUE、变更日志=CHANGE_LOG、' +
            `PSA=PSA、InfoCube 事实表=FACT_IMO。传 ALL 不过滤；合法值：${ALL_SUBTYPES.join(', ')}`,
        ),
    }),
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  }),
  hana_system_trend: cap({
    id: 'hana_system_trend',
    category: 'diagnostics',
    kind: 'admin',
    effects: {
      plan: planSystemViewRead('hana_system_trend', '历史趋势（_SYS_STATISTICS 时间轴聚合）'),
      destructive: false,
      idempotent: true,
      mutates: 'none',
    },
    routing: {
      intent: '回答“这周比上周差了吗”：历史趋势时间轴聚合',
      whenToUse: ['需要时间轴对比/趋势判断', '确认历史保留期是否覆盖'],
      notFor: ['当前状态用 hana_system_health'],
      priority: 'primary',
      exampleArgs: { hours: 24, bucketMinutes: 60 },
    },
    title: 'HANA 历史趋势',
    // 实测结构（采样粒度、TIME vs SERVER_TIMESTAMP）与保留期口径见 rules=trend_timeline。
    description:
      '回答「这周比上周差了吗」——对 _SYS_STATISTICS.HOST_LOAD_HISTORY_HOST 做时间轴聚合：hours 回溯窗口（默认 24）、bucketMinutes 桶宽（默认 60）、metrics 指标组（cpu/memory/disk/network/swap/volume），每桶给所选指标的 min/max/avg 与采样点数。\n' +
      'volume 与其余五组不同源：按卷（DATA/LOG）的日级历史来自 HOST_DISK_USAGE，返回在 volume.series，不随 bucketMinutes 聚合——汇总 disk 曲线无法区分 data 与 log 卷，volume 用来回答「log 卷周末涨了多少」。\n' +
      '单位：内存/磁盘 GiB（与 Cockpit 一致）、CPU 与占比 %、网络 KiB（网络与 swap 是每采样周期内的量，不是速率）。\n' +
      '保留期有限：窗口超出时 retention.coversWindow=false——未覆盖段不读作正常。时间轴口径（用 TIME 而非 SERVER_TIMESTAMP）与判定边界见 rules=trend_timeline。',
    inputSchema: z.object({
      hours: z
        .number()
        .min(1)
        .max(MAX_HOURS)
        .default(24)
        .describe(`回溯窗口（小时，默认 24，上限 ${MAX_HOURS}）。超出历史层保留期时会如实说明只取到哪一段`),
      bucketMinutes: z
        .number()
        .int()
        .min(1)
        .max(1440)
        .default(DEFAULT_BUCKET_MINUTES)
        .describe('聚合桶宽（分钟，默认 60）。每个桶给 min/max/avg'),
      // 同 mode：宽松 schema + handler 中文硬错误（normalizeTrendMetrics 把非法值与合法值一并列出）。
      metrics: z
        .array(z.string())
        .optional()
        .describe(
          `要返回的指标组（默认全部：${ALL_TREND_METRICS.join(', ')}）。` +
            'cpu=CPU%，memory=内存已用 GiB 与占配额%，disk=磁盘已用 GiB 与占比%，' +
            'network=网络进出 KiB，swap=swap 字节数，' +
            'volume=按卷（DATA/LOG）的日级 usedGiB/fileGiB（来自 HOST_DISK_USAGE，不随 bucketMinutes 聚合）',
        ),
    }),
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  }),
} satisfies Record<string, Capability<z.ZodType>>;
