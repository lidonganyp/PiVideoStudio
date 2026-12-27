import type { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { getJob, getSegment, transaction, transitionSegmentStatus, updateJob } from '../store';
import type { VideoJob } from '../types';
import { isFirstFrameChainEnabled } from '../first-frame';

export interface QueueConfig {
  maxConcurrencyPerProject: number;
  maxProviderConcurrency: number;
  maxGlobalQPS: number;
  pollIntervalMs: number;
}

function concurrency(key: string, fallback: number): number {
  const value = Number(process.env[key]);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

export const DEFAULT_CONFIG: QueueConfig = {
  maxConcurrencyPerProject: concurrency('GENERATE_CONCURRENCY', 4),
  maxProviderConcurrency: concurrency('PROVIDER_MAX_CONCURRENCY', 4),
  maxGlobalQPS: 5,
  pollIntervalMs: 3000,
};

const calls: number[] = [];

async function rateLimit(config: QueueConfig): Promise<void> {
  // 同时被唤醒的等待者也要重新检查，防止并发突刺。
  for (;;) {
    const now = Date.now();
    while (calls.length && calls[0] <= now - 1000) calls.shift();
    if (calls.length < Math.max(1, config.maxGlobalQPS)) {
      calls.push(now);
      return;
    }
    await delay(calls[0] + 1000 - now);
  }
}

type Candidate = Pick<VideoJob, 'projectId' | 'segmentId'> & { jobId: string };

const VIDEO_KINDS = "('t2v','i2v')";

// 两个分支各自按 idx_video_jobs_queue 顺序读取，合并后可在凑齐一批时停止。
// 启用首帧链时，只等待同场景、紧邻、还在生成的上一镜。失败时可回退参考图。
function candidateSql(chain: boolean): string {
  const condition = chain ? `AND NOT EXISTS (
    SELECT 1 FROM video_segments current
    JOIN video_segments previous ON previous.project_id = current.project_id
      AND previous.seq_order = current.seq_order - 1
    WHERE current.id = j.segment_id AND trim(current.scene_summary) <> ''
      AND current.scene_summary = previous.scene_summary
      AND previous.status IN ('queued','submitted','polling')
      AND EXISTS (SELECT 1 FROM video_jobs active WHERE active.segment_id = previous.id
        AND active.status IN ('queued','running') AND active.kind IN ${VIDEO_KINDS})
  )` : '';
  return ['t2v', 'i2v'].map(kind => `
    SELECT j.id AS jobId, j.project_id AS projectId, j.segment_id AS segmentId,
           j.priority, j.created_at, j.rowid AS queue_order
    FROM video_jobs j WHERE j.status = 'queued' AND j.kind = '${kind}' ${condition}
  `).join(' UNION ALL ') + ' ORDER BY priority DESC, created_at, queue_order';
}

// 旧项目积累再多，也只在待处理队列的索引上查两段范围。
function hasOtherQueuedProject(db: DatabaseSync, projectId: string): boolean {
  return !!db.prepare(`
    SELECT 1 FROM video_jobs WHERE status = 'queued' AND project_id < ? AND kind IN ${VIDEO_KINDS}
    UNION ALL
    SELECT 1 FROM video_jobs WHERE status = 'queued' AND project_id > ? AND kind IN ${VIDEO_KINDS}
    LIMIT 1`).get(projectId, projectId);
}

/** 限制全局与单项目并发。每轮每项目最多一个，项目内优先级高者先出，同优先级 FIFO。 */
export function selectNextBatch(
  db: DatabaseSync,
  config: QueueConfig = DEFAULT_CONFIG,
): Candidate[] {
  const running = db.prepare(`
    SELECT project_id AS id, COUNT(*) AS count FROM video_jobs
    WHERE status = 'running' AND kind IN ${VIDEO_KINDS} GROUP BY project_id
  `).all() as Array<{ id: string; count: number }>;
  const available = config.maxProviderConcurrency - running.reduce((sum, row) => sum + row.count, 0);
  if (available <= 0) return [];

  const used = new Map(running.map(row => [row.id, row.count]));
  const queues = new Map<string, Candidate[]>();
  const rows = db.prepare(candidateSql(isFirstFrameChainEnabled())).iterate();
  let multipleProjects = false;
  for (const row of rows) {
    const { projectId, segmentId, jobId } = row as Candidate;
    const queue = queues.get(projectId) ?? [];
    const room = Math.min(available, config.maxConcurrencyPerProject - (used.get(projectId) ?? 0));
    if (queue.length >= room) {
      if (!multipleProjects && !hasOtherQueuedProject(db, projectId)) break;
      multipleProjects = true;
      continue;
    }
    queue.push({ projectId, segmentId, jobId });
    queues.set(projectId, queue);
    if (queues.size >= available) break;
  }
  const selected: Candidate[] = [];
  for (let round = 0; round < config.maxConcurrencyPerProject; round++) {
    const before = selected.length;
    for (const queue of queues.values()) {
      if (queue[round]) selected.push(queue[round]);
      if (selected.length === available) return selected;
    }
    if (selected.length === before) break;
  }
  return selected;
}

export interface ClaimedJob {
  job: VideoJob;
  leaseUntil: number;
}

export const LEASE_MS = 90_000;

function claim(db: DatabaseSync, id: string, now: number): ClaimedJob {
  const leaseUntil = now + LEASE_MS;
  db.prepare(`UPDATE video_jobs SET status = 'running', lease_until = ? WHERE id = ?`)
    .run(leaseUntil, id);
  return { job: getJob(db, id)!, leaseUntil };
}

/** 轮询与首次提交共用并发池。已持有供应商任务号的记录只查询，绝不再次付费提交。 */
export function claimVideoJobs(
  db: DatabaseSync,
  capacity: number,
  config: QueueConfig = DEFAULT_CONFIG,
): ClaimedJob[] {
  if (capacity <= 0) return [];
  return transaction(db, () => claimVideos(db, capacity, config));
}

function claimVideos(db: DatabaseSync, capacity: number, config: QueueConfig): ClaimedJob[] {
  const now = Date.now();
  const due = db.prepare(`
    SELECT id FROM video_jobs WHERE kind IN ${VIDEO_KINDS} AND status = 'running'
      AND provider_job_id IS NOT NULL AND lease_until <= ?
    ORDER BY lease_until, rowid LIMIT ?
  `).all(now, capacity) as Array<{ id: string }>;
  if (due.length < capacity) {
    for (const item of selectNextBatch(db, config)) {
      due.push({ id: item.jobId });
      if (due.length === capacity) break;
    }
  }
  return due.map(({ id }) => claim(db, id, now));
}

export function claimComposeJob(db: DatabaseSync): ClaimedJob | undefined {
  return transaction(db, () => claimComposition(db));
}

function claimComposition(db: DatabaseSync): ClaimedJob | undefined {
  const row = db.prepare(`SELECT id FROM video_jobs j WHERE kind = 'compose' AND status = 'queued'
    AND NOT EXISTS (SELECT 1 FROM video_jobs active WHERE active.project_id = j.project_id
      AND active.kind = 'compose' AND active.status = 'running')
    ORDER BY priority DESC, created_at, rowid LIMIT 1`).get();
  return row && claim(db, row.id as string, Date.now());
}

/**
 * 未到下一次租约到期时间、没有数据变化、可用槽位也没变化时，只读一次版本号。
 * data_version 检查其他连接的提交，total_changes 检查本连接的写入。
 * 这两个值只用于跳过空轮询；实际认领仍在写事务内重新检查队列和并发上限。
 */
export function createWorkerPoller(db: DatabaseSync, config: QueueConfig = DEFAULT_CONFIG) {
  const revision = db.prepare('SELECT data_version, total_changes() AS changes FROM pragma_data_version');
  const readiness = db.prepare(`
    SELECT EXISTS(SELECT 1 FROM video_jobs WHERE status='queued' AND kind='compose') AS compose,
      EXISTS(SELECT 1 FROM video_jobs WHERE status='queued' AND kind IN ${VIDEO_KINDS}) AS video,
      MIN(CASE WHEN provider_job_id IS NULL THEN lease_until END) AS recover_at,
      MIN(CASE WHEN provider_job_id IS NOT NULL THEN lease_until END) AS query_at
    FROM video_jobs WHERE status='running' AND kind IN ('compose','i2v','t2v')
  `);
  let last: { version: number; changes: number; slots: number; compose: boolean; next: number } | undefined;
  return function poll(slots: number, compose: boolean): ClaimedJob[] {
    const now = Date.now();
    const { data_version: version, changes } = revision.get() as { data_version: number; changes: number };
    if (last && last.version === version && last.changes === changes && last.slots === slots
        && last.compose === compose && now < last.next) return [];

    const state = readiness.get() as {
      compose: number; video: number; recover_at: number | null; query_at: number | null;
    };
    const recoverAt = state.recover_at ?? Infinity;
    const queryAt = slots > 0 ? state.query_at ?? Infinity : Infinity;
    const recovered = recoverAt <= now && recoverStaleJobs(db).recovered > 0;
    const wantCompose = compose && (state.compose || recovered);
    const wantVideo = slots > 0 && (state.video || queryAt <= now);
    const tasks: ClaimedJob[] = [];
    if (wantCompose || wantVideo) {
      transaction(db, () => {
        const local = wantCompose && claimComposition(db);
        if (local) tasks.push(local);
        if (wantVideo) tasks.push(...claimVideos(db, slots, config));
      });
    }
    // 记住读取之前的版本，避免把检查与认领之间的并发提交误当作已经处理。
    last = { version, changes, slots, compose, next: Math.min(recoverAt, queryAt) };
    return tasks;
  };
}

/** 长下载、合成期间续租。过期被其他 worker 接手后，原 worker 不再有权发布结果。 */
export function renewLease(db: DatabaseSync, task: ClaimedJob): boolean {
  const until = Date.now() + LEASE_MS;
  const result = db.prepare(`UPDATE video_jobs SET lease_until = ?
    WHERE id = ? AND status = 'running' AND lease_until = ?`)
    .run(until, task.job.id, task.leaseUntil);
  if (result.changes) task.leaseUntil = until;
  return !!result.changes;
}

/** 在同一事务内检查租约、发布任务结果和分镜状态，或设定下次轮询时间。 */
export function releaseJob(
  db: DatabaseSync,
  task: ClaimedJob,
  commit: () => void,
  delayMs = 0,
): boolean {
  return transaction(db, () => {
    const updated = db.prepare(`UPDATE video_jobs SET lease_until = ?
      WHERE id = ? AND status = 'running' AND lease_until = ?`)
      .run(delayMs ? Date.now() + delayMs : 0, task.job.id, task.leaseUntil);
    if (!updated.changes) return false;
    commit();
    if (task.job.kind !== 'compose' && !delayMs) completeVideoBatch(db, task.job.projectId);
    return true;
  });
}

function completeVideoBatch(db: DatabaseSync, projectId: string): void {
  db.prepare(`UPDATE video_projects SET status = 'reviewing', updated_at = ?
    WHERE id = ? AND status = 'segment_generating' AND NOT EXISTS (
      SELECT 1 FROM video_jobs WHERE project_id = ? AND kind IN ${VIDEO_KINDS}
        AND status IN ('queued','running')
    )`).run(new Date().toISOString(), projectId, projectId);
}

export function failVideoJob(db: DatabaseSync, task: ClaimedJob, error: string): boolean {
  return releaseJob(db, task, () => {
    const job = task.job;
    updateJob(db, job.id, { status: 'failed', error });
    const segment = job.segmentId && getSegment(db, job.segmentId);
    if (segment && segment.projectId === job.projectId &&
        ['queued', 'submitted', 'polling'].includes(segment.status)) {
      transitionSegmentStatus(db, segment.id, 'failed');
    }
  });
}

/**
 * 有任务号的远端任务由 claimVideoJobs 到期续查。无任务号的中断提交无法确认
 * 是否已计费，不自动重发。合成仅使用本地文件，可以安全续跑。
 */
export function recoverStaleJobs(db: DatabaseSync): { recovered: number } {
  const stale = db.prepare(`SELECT id, lease_until FROM video_jobs
    WHERE status = 'running' AND provider_job_id IS NULL AND lease_until <= ?
      AND kind IN ('t2v','i2v','compose')`).all(Date.now());
  let recovered = 0;
  for (const row of stale) {
    const job = getJob(db, row.id as string);
    if (!job) continue;
    const task = { job, leaseUntil: row.lease_until as number };
    const changed = job.kind === 'compose'
      ? releaseJob(db, task, () => updateJob(db, job.id, { status: 'queued' }))
      : failVideoJob(db, task, '提交中断，无法确认供应商是否已受理。请核对后再重试。');
    if (changed) recovered++;
  }
  return { recovered };
}

/** 判断是否为可重试错误：限流（429/too many requests）与瞬态网络/服务端错误 */
export function isRetryableError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /\b(?:408|429|50[0234])\b|rate.?limit|too many requests|timeout|etimedout|econnreset|econnrefused|fetch failed/i.test(
    msg,
  );
}

export async function rateLimitedCall<T>(
  fn: () => Promise<T>,
  config: QueueConfig = DEFAULT_CONFIG,
): Promise<T> {
  await rateLimit(config);
  return fn();
}
