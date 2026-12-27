import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import type { JobKind, VideoJob } from '../types';

export type JobStatus = VideoJob['status'];

interface JobRow {
  id: string;
  project_id: string;
  segment_id: string | null;
  kind: string;
  provider: string;
  provider_job_id: string | null;
  status: string;
  retry_count: number;
  priority: number;
  qc_result: string | null;
  provider_model: string | null;
  result_path: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

function rowToJob(row: JobRow): VideoJob {
  return {
    id: row.id,
    projectId: row.project_id,
    segmentId: row.segment_id ?? undefined,
    kind: row.kind as JobKind,
    provider: row.provider,
    providerJobId: row.provider_job_id ?? undefined,
    status: row.status as JobStatus,
    retryCount: row.retry_count,
    priority: row.priority,
    qcResult: (row.qc_result as VideoJob['qcResult']) ?? undefined,
    providerModel: row.provider_model ?? undefined,
    resultPath: row.result_path ?? undefined,
    error: row.error ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface CreateJobInput {
  projectId: string;
  segmentId?: string;
  kind: JobKind;
  provider: string;
  providerJobId?: string;
  providerModel?: string;
  /** 队列优先级：2=人工确认 regenerate / 1=失败重试 / 0=批量生成（默认） */
  priority?: number;
}

export function createJob(db: DatabaseSync, input: CreateJobInput): VideoJob {
  const now = new Date().toISOString();
  const job: VideoJob = {
    id: randomUUID(),
    projectId: input.projectId,
    segmentId: input.segmentId,
    kind: input.kind,
    provider: input.provider,
    providerJobId: input.providerJobId,
    providerModel: input.providerModel,
    status: 'queued',
    retryCount: 0,
    priority: input.priority ?? 0,
    createdAt: now,
    updatedAt: now,
  };
  // 判重和写入必须是同一条语句。多个 API 进程同时接到点击也只能入队一次。
  let guard = '';
  const guardParams: string[] = [];
  if (job.kind === 't2v' || job.kind === 'i2v') {
    if (!job.segmentId) throw new Error('视频任务缺少分镜');
    guard = `WHERE EXISTS (SELECT 1 FROM video_segments WHERE id = ? AND project_id = ?)
         AND NOT EXISTS (SELECT 1 FROM video_jobs WHERE segment_id = ?
           AND kind IN ('t2v','i2v') AND status IN ('queued','running'))`;
    guardParams.push(job.segmentId, job.projectId, job.segmentId);
  } else if (job.kind === 'compose' || job.kind === 'tts') {
    guard = `WHERE NOT EXISTS (SELECT 1 FROM video_jobs WHERE project_id = ?
         AND kind IN ('compose','tts') AND status IN ('queued','running'))`;
    guardParams.push(job.projectId);
  }
  const result = db.prepare(
    `INSERT INTO video_jobs
       (id, project_id, segment_id, kind, provider, provider_job_id, provider_model,
        status, retry_count, priority, created_at, updated_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? ${guard}`,
  ).run(
    job.id,
    job.projectId,
    job.segmentId ?? null,
    job.kind,
    job.provider,
    job.providerJobId ?? null,
    job.providerModel ?? null,
    job.status,
    job.retryCount,
    job.priority ?? 0,
    job.createdAt,
    job.updatedAt,
    ...guardParams,
  );
  if (!result.changes) throw new Error(job.segmentId ? '分镜不存在或已有生成中的任务' : '该项目正在配音或合成');
  return job;
}

export function getJob(db: DatabaseSync, id: string): VideoJob | undefined {
  const row = db.prepare('SELECT * FROM video_jobs WHERE id = ?').get(id) as
    | JobRow
    | undefined;
  return row ? rowToJob(row) : undefined;
}

/** 进度查询只取仍存在的分镜各自最后入队的 t2v/i2v；配音、合成等任务原样保留。 */
export function listJobsByProject(db: DatabaseSync, projectId: string, latestOnly = false): VideoJob[] {
  const rows = (latestOnly
    ? db.prepare(`SELECT * FROM video_jobs WHERE rowid IN (
        SELECT (
          SELECT j.rowid FROM video_jobs j
          WHERE j.segment_id = s.id AND j.project_id = s.project_id AND j.kind IN ('t2v','i2v')
          ORDER BY j.rowid DESC LIMIT 1
        ) FROM video_segments s WHERE s.project_id = ?
        UNION ALL
        SELECT rowid FROM video_jobs WHERE project_id = ? AND kind NOT IN ('t2v','i2v')
      ) ORDER BY created_at, rowid`).all(projectId, projectId)
    : db.prepare('SELECT * FROM video_jobs WHERE project_id = ? ORDER BY created_at, rowid')
      .all(projectId)) as unknown as JobRow[];
  return rows.map(rowToJob);
}

export function listJobsByStatus(db: DatabaseSync, status: JobStatus): VideoJob[] {
  const rows = db
    .prepare('SELECT * FROM video_jobs WHERE status = ? ORDER BY created_at ASC')
    .all(status) as unknown as JobRow[];
  return rows.map(rowToJob);
}

export interface UpdateJobFields {
  providerJobId?: string;
  status?: JobStatus;
  retryCount?: number;
  priority?: number;
  qcResult?: VideoJob['qcResult'];
  providerModel?: string;
  resultPath?: string;
  error?: string;
}

/** 更新任务字段，自动维护 updated_at。 */
export function updateJob(
  db: DatabaseSync,
  id: string,
  fields: UpdateJobFields,
): VideoJob | undefined {
  // 只更新传入字段，防止并发 QC/轮询用旧快照覆盖彼此的结果。
  const columns: Record<keyof UpdateJobFields, string> = {
    providerJobId: 'provider_job_id', status: 'status', retryCount: 'retry_count',
    priority: 'priority', qcResult: 'qc_result', providerModel: 'provider_model',
    resultPath: 'result_path', error: 'error',
  };
  const sets = ['updated_at = ?'];
  const values: Array<string | number | null> = [new Date().toISOString()];
  for (const key of Object.keys(columns) as Array<keyof UpdateJobFields>) {
    if (!Object.hasOwn(fields, key)) continue;
    sets.push(`${columns[key]} = ?`);
    values.push(fields[key] ?? null);
  }
  const row = db.prepare(`UPDATE video_jobs SET ${sets.join(', ')} WHERE id = ? RETURNING *`)
    .get(...values, id) as JobRow | undefined;
  return row ? rowToJob(row) : undefined;
}
