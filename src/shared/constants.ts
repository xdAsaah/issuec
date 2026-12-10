// 共享常量。错误码为契约的一部分（SPEC §10），改动需走 ADR。
export const SCHEMA_VERSION = 1;

/** M0 脚手架用的连通性探测消息，契约冻结后仅用于自检 */
export const PING = 'PING' as const;

export const ERROR_CODES = {
  AUTH_REQUIRED: 'AUTH_REQUIRED',
  MODEL_NOT_CONFIGURED: 'MODEL_NOT_CONFIGURED',
  MODEL_UNREACHABLE: 'MODEL_UNREACHABLE',
  RATE_LIMITED: 'RATE_LIMITED',
  PARSE_FAILED: 'PARSE_FAILED',
  SCHEMA_INVALID: 'SCHEMA_INVALID',
  /** 只读模式下拒绝写操作（SPEC §9） */
  READ_ONLY_MODE: 'READ_ONLY_MODE',
  /** 无该仓库写权限 */
  FORBIDDEN: 'FORBIDDEN',
  /** 网络不可达（ADR-016）：断网、DNS 失败、连接被拒 */
  NETWORK_ERROR: 'NETWORK_ERROR',
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

/** 错误码 → 用户可见文案与是否可重试（SPEC §10） */
export const ERROR_META: Record<
  ErrorCode,
  { message: string; retryable: boolean; action?: string }
> = {
  AUTH_REQUIRED: { message: '请先连接 GitHub', retryable: false, action: 'auth' },
  MODEL_NOT_CONFIGURED: { message: '请先在设置中配置模型', retryable: false, action: 'settings' },
  MODEL_UNREACHABLE: {
    message: '无法连接模型服务，请检查设置里的端点地址与 API Key 是否正确',
    retryable: true,
  },
  RATE_LIMITED: { message: 'GitHub 请求受限，请稍后重试', retryable: true },
  PARSE_FAILED: { message: '无法识别当前页面结构', retryable: true },
  SCHEMA_INVALID: { message: '分析结果格式异常，已降级为基础信息', retryable: true },
  READ_ONLY_MODE: { message: '当前为只读模式，已阻止写操作', retryable: false },
  FORBIDDEN: { message: '没有该仓库的写权限', retryable: false },
  NETWORK_ERROR: { message: '网络连接失败，请检查网络后重试', retryable: true },
};

/** 质量评分扣分表（SPEC §7.2），规则层使用 */
export const QUALITY_DEDUCTIONS = {
  MISSING_TEMPLATE_FIELD: 15,
  BODY_TOO_SHORT: 20,
  NO_REPRO_STEPS: 15,
  NO_ENV_INFO: 10,
  NO_EXPECTED_ACTUAL: 10,
  LIKELY_AI_GENERATED: 10,
} as const;

/** 模型只允许在规则分基础上做该幅度内的调整（spike-report §2.3） */
export const MODEL_SCORE_ADJUST_LIMIT = 10;

export const BODY_MIN_LENGTH = 100;

/** 预取模式约束（ADR-009） */
export const PREFETCH = {
  CONCURRENCY: 2,
  MAX_ITEMS: 30,
} as const;

/**
 * 仓库概览扫描约束（ADR-055）。
 *
 * 为什么默认上限只有 100：本地 7B 单条 4–20s，100 条已是一小时量级。
 * 用户需要的是「先把最要紧的几十条看一遍」，不是「把整个仓库跑完」。
 * 上限可调，但必须显式改，避免误点后 GPU 被占满几小时。
 */
export const REPO_SCAN = {
  /** 一次扫描最多分析多少条（成本护栏） */
  DEFAULT_LIMIT: 100,
  /** 每页拉取条数（GitHub GraphQL 上限 100） */
  PAGE_SIZE: 50,
  /** 并发分析的条数：与列表预取一致，避免同时压垮本地模型 */
  CONCURRENCY: 2,
} as const;

export const CACHE = {
  TTL_MS: 24 * 60 * 60 * 1000,
  MAX_ENTRIES: 300,
  MAX_BYTES: 4 * 1024 * 1024,
} as const;

/** 超过该时长仍未更新的 job 视为失效（ADR-014），避免僵尸状态让 UI 永远等待 */
export const JOB_STALE_MS = 5 * 60 * 1000;

/**
 * 撤销有效期（ADR-019）。
 *
 * 过期后 issue 状态可能已被他人改变，盲目回滚比不撤销更危险，因此超时即拒绝。
 */
export const UNDO_TTL_MS = 5 * 60 * 1000;

export const REPO_STYLE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** 模型调用超时（SPEC §6.3） */
export const MODEL_TIMEOUT_MS = 30_000;

/** 低置信阈值：低于此值的建议降级为「仅供参考」（SPEC §8.2） */
export const LOW_CONFIDENCE = 0.6;

/**
 * 高置信阈值：达到此值才允许进入「一键批量执行」队列（T3.5）。
 *
 * 刻意高于 LOW_CONFIDENCE：批量操作的影响面更大，门槛必须更严。
 */
export const HIGH_CONFIDENCE = 0.8;

/**
 * 当前提示词版本，参与缓存键（SPEC §5.1）。
 *
 * v2（ADR-026）：新增 isSpam 判定 + 把规则层本地信号传给模型。
 * v3（ADR-034）：分诊输出新增 severity / severityReason / oneLiner。
 * 提示词变了，旧缓存结论不可复用，必须升版。
 */
export const PROMPT_VERSION = 'v3';

/**
 * 重复检测展示阈值（M1.4 用真实基准集校准，ADR-018）。
 *
 * 校准数据（50 条标注 issue、106 对正例 / 250 对负例）：
 *   同簇 p50 = 0.137、p90 = 0.321、max = 0.519
 *   簇外 p50 = 0.025、p90 = 0.058、max = 0.113
 *   阈值 0.05 → 召回 87.7% / 误报 16.0%
 *   阈值 0.10 → 召回 63.2% / 误报  0.8%   ← 选此
 *   阈值 0.15 → 召回 44.3% / 误报  0.0%
 *
 * 原值 0.5 是错的：它接近该归一化方式的理论上限，导致召回仅 0.9%，
 * 功能上线后几乎永远返回空。误报 16% 会让维护者失去信任，故不取 0.05。
 */
export const DUPLICATE_MIN_SIMILARITY = 0.1;

/** 输入截断（SPEC §11） */
export const INPUT_LIMITS = {
  BODY_HEAD: 3000,
  BODY_TAIL: 1000,
  HISTORY_EXCERPT: 300,
  COMMENT_EXCERPT: 400,
  STYLE_SAMPLE: 400,
  STYLE_MAX_SAMPLES: 30,
  STYLE_MIN_SAMPLES: 5,
} as const;

/** storage 键前缀 */
export const STORAGE_KEYS = {
  SETTINGS: 'settings',
  AUTH: 'auth',
  DISMISSALS: 'dismissals',
  CURRENT_ISSUE: 'currentIssue',
  cacheKey: (owner: string, repo: string, n: number) => `cache:${owner}/${repo}#${n}`,
  repoStyleKey: (owner: string, repo: string) => `repoStyle:${owner}/${repo}`,
  jobKey: (owner: string, repo: string, n: number) => `job:${owner}/${repo}#${n}`,
} as const;
