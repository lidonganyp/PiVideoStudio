import type { DatabaseSync } from 'node:sqlite';
import { listJobsByProject } from '../store';

/** 计费单元类型 */
export type BillingUnit = 'seconds' | 'calls' | 'tokens';

/** 单条计费记录 */
export interface BillingRecord {
  jobId: string;
  segmentId?: string;
  provider: string;
  kind: string;
  unit: BillingUnit;
  amount: number;
  cost: number;
}

/** 项目级成本汇总 */
export interface ProjectCostSummary {
  unpriced: boolean;
  projectId: string;
  totalCost: number;
  records: BillingRecord[];
  byProvider: Map<string, number>;
  byKind: Map<string, number>;
}

/** Provider 计费费率表（可配置化，后续从环境变量或数据库加载） */
const PROVIDER_RATES: Record<string, Record<string, { unit: BillingUnit; rate: number }>> = {
  mock: {
    t2v: { unit: 'calls', rate: 0 },
    t2i: { unit: 'calls', rate: 0 },
    i2v: { unit: 'calls', rate: 0 },
    tts: { unit: 'calls', rate: 0 },
    compose: { unit: 'calls', rate: 0 },
  },
  keling: {
    t2v: { unit: 'seconds', rate: 0.5 },
    i2v: { unit: 'seconds', rate: 0.6 },
    t2i: { unit: 'calls', rate: 0.2 },
  },
  jimeng: {
    t2v: { unit: 'seconds', rate: 0.4 },
    i2v: { unit: 'seconds', rate: 0.5 },
    t2i: { unit: 'calls', rate: 0.15 },
  },
};

// 秘塔按账户和输出档位计费。未配置用户自己的折算单价时不显示虚构金额。
function ratesFor(provider: string) {
  if (provider !== 'minimax') return PROVIDER_RATES[provider];
  const rate = Number(process.env.MINIMAX_ESTIMATE_CNY_PER_SECOND);
  if (!Number.isFinite(rate) || rate <= 0) return undefined;
  const video = { unit: 'seconds' as const, rate };
  const rates: typeof PROVIDER_RATES[string] = { t2v: video, i2v: video };
  return rates;
}

function pricedSeconds(provider: string, seconds: number) {
  return provider === 'minimax' && seconds > 15 ? 2 * seconds : seconds;
}

/**
 * 根据任务计算计费记录。
 */
function calculateBilling(seconds: number | undefined, job: {
  id: string;
  segmentId?: string;
  provider: string;
  kind: string;
  status: string;
  resultPath?: string;
}): BillingRecord | null {
  if (job.status !== 'succeeded') return null;

  const providerRates = ratesFor(job.provider);
  if (!providerRates) return null;

  const rateInfo = providerRates[job.kind];
  if (!rateInfo) return null;

  let amount = 1;
  if (rateInfo.unit === 'seconds') {
    if (!seconds) return null;
    amount = seconds;
  } else if (rateInfo.unit === 'calls') {
    amount = 1;
  }

  return {
    jobId: job.id,
    segmentId: job.segmentId,
    provider: job.provider,
    kind: job.kind,
    unit: rateInfo.unit,
    amount,
    cost: (rateInfo.unit === 'seconds' ? pricedSeconds(job.provider, amount) : amount) * rateInfo.rate,
  };
}

/**
 * 计算项目级成本汇总。
 */
export function getProjectCostSummary(
  db: DatabaseSync,
  projectId: string,
): ProjectCostSummary {
  const rows = db.prepare('SELECT id,estimated_seconds FROM video_segments WHERE project_id=?').all(projectId);
  const durations = new Map(rows.map(row => [String(row.id), Number(row.estimated_seconds)]));
  const jobs = listJobsByProject(db, projectId);
  const records: BillingRecord[] = [];
  const byProvider = new Map<string, number>();
  const byKind = new Map<string, number>();
  let totalCost = 0;
  let unpriced = false;

  for (const job of jobs) {
    const record = calculateBilling(durations.get(job.segmentId ?? ''), job);
    if (!record) {
      if (job.status === 'succeeded' && ['t2v', 'i2v'].includes(job.kind)) unpriced = true;
      continue;
    }
    records.push(record);
    totalCost += record.cost;
    byProvider.set(
      record.provider,
      (byProvider.get(record.provider) ?? 0) + record.cost,
    );
    byKind.set(
      record.kind,
      (byKind.get(record.kind) ?? 0) + record.cost,
    );
  }

  return { projectId, totalCost, records, byProvider, byKind, unpriced };
}

/**
 * 预留接口：对接 PiNovelStudio budget ledger。
 * 融合期将成本数据同步到主项目的预算账本。
 */
export interface BudgetLedgerEntry {
  projectId: string;
  totalCost: number;
  records: BillingRecord[];
  syncedAt: string;
}

export function createBudgetLedgerEntry(
  db: DatabaseSync,
  projectId: string,
): BudgetLedgerEntry {
  const summary = getProjectCostSummary(db, projectId);
  return {
    projectId,
    totalCost: summary.totalCost,
    records: summary.records,
    syncedAt: new Date().toISOString(),
  };
}

/** N3 费用预估结果 */
export interface CostEstimate {
  longSegments: number;
  unpriced: boolean;
  provider: string;
  /** 分镜数 */
  segmentCount: number;
  /** 预估总时长（秒） */
  totalSeconds: number;
  /** 视频生成费用（元） */
  videoCost: number;
  /** 参考图费用（元，角色卡×1 + 首场景×1） */
  imageCost: number;
  /** TTS 费用（元） */
  ttsCost: number;
  /** 合计（元） */
  totalCost: number;
  /** 费率说明 */
  rateDetail: { unit: BillingUnit; rate: number };
}

/**
 * N3 费用预估：按分镜预估总时长 × provider 费率计算。
 * 规则：
 * - t2v 按分镜 estimatedSeconds 累计 × 秒费率；calls 计费则按分镜数
 * - t2i 固定 2 张（主角参考图 + 首场景概念图），按张计费
 * - tts 按分镜数 × 次费率
 */
export function estimateProjectCost(
  provider: string,
  segments: Array<{ estimatedSeconds: number }>,
): CostEstimate {
  const configured = ratesFor(provider);
  const rates = configured ?? PROVIDER_RATES.mock;
  const t2vRate = rates.t2v ?? { unit: 'calls' as BillingUnit, rate: 0 };
  const t2iRate = rates.t2i ?? { unit: 'calls' as BillingUnit, rate: 0 };
  const ttsRate = rates.tts ?? { unit: 'calls' as BillingUnit, rate: 0 };

  const segmentCount = segments.length;
  const totalSeconds = segments.reduce(
    (sum, s) => sum + (Number(s.estimatedSeconds) || 5),
    0,
  );

  const videoCost =
    t2vRate.unit === 'seconds'
      ? segments.reduce((sum, s) => sum + pricedSeconds(provider, Number(s.estimatedSeconds) || 5), 0) * t2vRate.rate
      : segmentCount * t2vRate.rate;
  const imageCost = 2 * t2iRate.rate;
  const ttsCost = segmentCount * ttsRate.rate;

  return {
    provider,
    unpriced: !configured?.t2v,
    longSegments: provider === 'minimax' ? segments.filter(s => s.estimatedSeconds > 15).length : 0,
    segmentCount,
    totalSeconds: Math.round(totalSeconds * 10) / 10,
    videoCost: Math.round(videoCost * 100) / 100,
    imageCost: Math.round(imageCost * 100) / 100,
    ttsCost: Math.round(ttsCost * 100) / 100,
    totalCost: Math.round((videoCost + imageCost + ttsCost) * 100) / 100,
    rateDetail: t2vRate,
  };
}
