import { execFile } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import {
  buildVideoInput, DEFAULT_CONFIG, extractLastFrame, failVideoJob,
  getProviderByName, getSegment, isFirstFrameChainEnabled,
  isRetryableError, lastFramePath, LEASE_MS, rateLimitedCall, releaseJob, renewLease,
  runQC, STORAGE_DIR, transitionProjectStatus, transitionSegmentStatus, updateJob,
  type ClaimedJob, type Segment,
} from '@pivideo/runtime';
import { composeVideo } from './composer';

const MAX_QUERY_RETRIES = 3;
const JOB_TIMEOUT_MS = 2 * 60 * 60 * 1000;
const MAX_VIDEO_BYTES = 512 * 1024 * 1024;
const exec = promisify(execFile);

function messageOf(error: unknown): string {
  return (error instanceof Error ? error.message : String(error))
    .replaceAll(STORAGE_DIR, 'storage').slice(0, 1000);
}

async function downloadVideo(url: string, path: string): Promise<void> {
  if (!['https:', 'http:'].includes(new URL(url).protocol)) throw new Error('无效的视频地址');
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(`下载视频失败 HTTP ${response.status}`);
  }
  const body = response.body;
  let size = 0;
  // 保持背压，只写临时文件，避免在内存里同时持有多份视频。
  await pipeline(async function* () {
    for await (const chunk of body) {
      size += chunk.byteLength;
      if (size > MAX_VIDEO_BYTES) throw new Error('单个视频超过 512 MiB');
      yield chunk;
    }
  }, createWriteStream(path, { flags: 'wx' }));
  if (!size) throw new Error('下载的视频为空');
}

// Mock 全程离线，测试卡明确标识为占位素材，时长和方向跟随项目。
async function renderTestCard(db: DatabaseSync, segment: Segment, path: string): Promise<void> {
  const project = db.prepare('SELECT aspect_ratio FROM video_projects WHERE id=?').get(segment.projectId);
  const size = project?.aspect_ratio === '9:16' ? '720x1280' : '1280x720';
  const args = [
    '-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=12`,
    '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo', '-t', String(segment.estimatedSeconds),
    '-vf', `drawtext=text=MOCK ${segment.order}:fontsize=64:fontcolor=white:box=1:boxcolor=black:x=(w-text_w)/2:y=(h-text_h)/2`,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '2', '-crf', '30', '-c:a', 'aac', path,
  ];
  await exec('ffmpeg', args, { timeout: 60_000 });
}

async function publishVideo(db: DatabaseSync, task: ClaimedJob, segment: Segment, url?: string) {
  const { job } = task;
  const dir = resolve(STORAGE_DIR, 'videos', segment.id);
  mkdirSync(dir, { recursive: true });
  const path = resolve(dir, `v${segment.currentVersion}.mp4`);
  const tmp = resolve(dir, `.${job.id}.${task.leaseUntil}.mp4`);
  const frame = tmp + '.png';
  try {
    if (job.provider === 'mock') await renderTestCard(db, segment, tmp);
    else if (url) await downloadVideo(url, tmp);
    else throw new Error('供应商未提供视频地址');

    const report = await runQC(segment, tmp, job.provider);
    const issues = report.issues.map(i => i.message).join('；');
    if (report.verdict === 'rejected') {
      releaseJob(db, task, () => {
        updateJob(db, job.id, { status: 'failed', qcResult: 'rejected', error: issues });
        transitionSegmentStatus(db, segment.id, 'failed');
      });
      return;
    }
    if (isFirstFrameChainEnabled()) {
      try {
        await extractLastFrame(tmp, segment.id, frame);
      } catch (error) {
        rmSync(frame, { force: true });
        console.warn(`[worker] 分镜 ${segment.id} 尾帧提取失败，回退资产参考图`, messageOf(error));
      }
    }
    releaseJob(db, task, () => {
      const current = db.prepare(`SELECT 1 FROM video_segments
        WHERE id = ? AND current_version = ? AND status IN ('submitted','polling')`)
        .get(segment.id, segment.currentVersion);
      if (!current) {
        throw new Error('分镜已变更，忽略过期结果');
      }
      renameSync(tmp, path);
      if (existsSync(frame)) renameSync(frame, lastFramePath(segment.id));
      else rmSync(lastFramePath(segment.id), { force: true });
      updateJob(db, job.id, {
        status: 'succeeded', resultPath: path, qcResult: report.verdict, error: issues || undefined,
      });
      transitionSegmentStatus(db, segment.id, 'succeeded');
    });
  } finally {
    rmSync(tmp, { force: true });
    rmSync(frame, { force: true });
  }
}

/** 每次只执行一次提交或一次查询，下一轮时间落库。重启不依赖本地计时器。 */
export async function processVideoJob(
  db: DatabaseSync, task: ClaimedJob, providerFor = getProviderByName,
): Promise<void> {
  const { job } = task;
  const pollMs = DEFAULT_CONFIG.pollIntervalMs;
  let submitting = false;
  try {
    if (!job.segmentId) throw new Error('分镜已移除');
    const segmentId = job.segmentId;
    // 轮询期间只取状态、版本和有效性，提交或交付时才解析分镜及提示词 JSON。
    const state = db.prepare(`
      SELECT s.status, s.current_version, EXISTS (
        SELECT 1 FROM video_jobs WHERE segment_id = s.id AND kind IN ('t2v','i2v')
          AND rowid > (SELECT rowid FROM video_jobs WHERE id = ?)
      ) AS superseded FROM video_segments s WHERE s.id = ? AND s.project_id = ?
    `).get(job.id, segmentId, job.projectId);
    if (!state) throw new Error('分镜已移除');
    if (state.superseded) {
      releaseJob(db, task, () => updateJob(db, job.id, {
        status: 'failed', error: '已有较新的分镜任务，忽略旧任务结果',
      }));
      return;
    }
    const id = job.providerJobId;
    if (!id && !job.providerModel && job.provider !== 'mock') {
      throw new Error('旧任务缺少模型和任务号，未自动重发。请核对供应商记录后再重试。');
    }
    const provider = providerFor(job.provider, job.providerModel);
    if (!id) {
      const segment = getSegment(db, segmentId);
      if (!segment || segment.status !== 'queued') throw new Error('分镜状态已变更，取消提交');
      const input = buildVideoInput(db, segment, job);
      submitting = true;
      const { providerJobId } = await rateLimitedCall(() => provider.submit(input));
      if (!providerJobId) throw new Error('提交后未收到任务号，请核对供应商状态');
      releaseJob(db, task, () => {
        updateJob(db, job.id, { providerJobId, error: undefined });
        transitionSegmentStatus(db, segment.id, 'submitted');
      }, pollMs);
      return;
    }

    // 兼容旧版断点恢复后任务号仍存在、分镜却回到 queued 的记录。
    if (state.status === 'queued') transitionSegmentStatus(db, segmentId, 'submitted');
    else if (state.status !== 'submitted' && state.status !== 'polling') {
      throw new Error('分镜已变更，取消轮询');
    }
    const result = await rateLimitedCall(() => provider.query(id));
    if (result.status === 'failed') throw new Error(result.error || '供应商生成失败');
    if (result.status === 'succeeded') {
      const segment = getSegment(db, segmentId);
      if (!segment || segment.currentVersion !== state.current_version) throw new Error('分镜版本已变更');
      await publishVideo(db, task, segment, result.videoUrl);
      return;
    }
    if (Date.now() - Date.parse(job.updatedAt) >= JOB_TIMEOUT_MS) {
      throw new Error('任务连续 2 小时未完成，请核对供应商状态');
    }
    releaseJob(db, task, () => {
      if (state.status !== 'polling') transitionSegmentStatus(db, segmentId, 'polling');
      if (job.retryCount) updateJob(db, job.id, { retryCount: 0, error: undefined });
    }, pollMs);
  } catch (error) {
    let message = messageOf(error);
    // 已经受理的任务只重试查询和下载。提交超时可能已计费，不能盲目重发。
    if (job.providerJobId && job.retryCount < MAX_QUERY_RETRIES && isRetryableError(error)) {
      releaseJob(db, task, () => updateJob(db, job.id, {
        retryCount: job.retryCount + 1,
        error: `正在重试查询或下载（${job.retryCount + 1}/${MAX_QUERY_RETRIES}） · ${message}`,
      }), pollMs * 2 ** job.retryCount);
    } else {
      if (submitting && !/\b429\b/.test(message) &&
          (isRetryableError(error) || /未收到任务号|未返回|JSON/.test(message))) {
        message = '无法确认提交结果，重试可能重复扣费。请先核对供应商记录。' + message;
      }
      if (job.providerJobId && isRetryableError(error)) {
        message = '供应商已受理，查询或下载失败。请先核对任务结果，以免重复扣费。' + message;
      }
      failVideoJob(db, task, message);
    }
  }
}

export async function processComposeJob(db: DatabaseSync, task: ClaimedJob): Promise<void> {
  const { job } = task;
  try {
    // 处理 ffmpeg 已完成，但进程在写回 job 前退出的窗口。
    const project = db.prepare('SELECT status FROM video_projects WHERE id=?').get(job.projectId);
    let output = resolve(STORAGE_DIR, 'output', job.projectId, 'final.mp4');
    if (project?.status === 'done' || project?.status === 'delivering') {
      if (!existsSync(output)) throw new Error('合成结果已丢失');
      if (project.status === 'delivering') transitionProjectStatus(db, job.projectId, 'done');
    } else {
      output = (await composeVideo(db, job.projectId)).outputPath;
    }
    releaseJob(db, task, () => updateJob(db, job.id, {
      status: 'succeeded', resultPath: output, error: undefined,
    }));
  } catch (error) {
    releaseJob(db, task, () => updateJob(db, job.id, {
      status: 'failed', error: messageOf(error),
    }));
  }
}

export async function runTask(db: DatabaseSync, task: ClaimedJob): Promise<void> {
  const refresh = setInterval(() => {
    try {
      if (!renewLease(db, task)) clearInterval(refresh);
    } catch (error) {
      console.error('[worker] 续租失败', error);
    }
  }, LEASE_MS / 3);
  try {
    if (task.job.kind === 'compose') await processComposeJob(db, task);
    else await processVideoJob(db, task);
  } catch (error) {
    console.error(`[worker] 任务 ${task.job.id} 状态更新失败`, error);
  } finally {
    clearInterval(refresh);
  }
}
