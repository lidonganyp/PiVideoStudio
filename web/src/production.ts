import type { Job, Segment, SegmentSummary } from './api';

const labels: Record<string, string> = {
  planning: '筹备中', splitting: '拆分中', asset_extracting: '提取资产中',
  prompt_building: '编写提示词中', reference_generating: '绘制参考图中',
  segment_generating: '生成片段中', reviewing: '审核中', composing: '合成中',
  delivering: '导出中', done: '已完成', draft: '待编写提示词', prompt_ready: '待生成',
  queued: '排队中', submitted: '已提交', polling: '生成中', running: '执行中',
  succeeded: '已生成', failed: '失败', approved: '已通过', rejected: '已退回', suspect: '需复核',
};

export function statusText(status: string) {
  return labels[status] || status;
}

// 新版本或新计划可能改变提示词，不能用旧内容拼出新版本。
export function mergeSegmentStatus(previous: Segment[], summary: SegmentSummary[]) {
  if (previous.length !== summary.length) return;
  let next = previous;
  for (let i = 0; i < summary.length; i++) {
    const old = previous[i];
    const { id, currentVersion, status } = summary[i];
    if (old.id !== id || old.currentVersion !== currentVersion) return;
    if (old.status === status) continue;
    if (old.status === 'draft' || status === 'draft' || status === 'prompt_ready') return;
    if (next === previous) next = previous.slice();
    next[i] = { ...old, status };
  }
  return next;
}

export const PAGE_SIZE = 60;
export function segmentPage(segments: Segment[], selected: string) {
  const index = Math.max(0, segments.findIndex(s => s.id === selected));
  const start = index - index % PAGE_SIZE;
  return {
    start, items: segments.slice(start, start + PAGE_SIZE),
    count: Math.ceil(segments.length / PAGE_SIZE),
  };
}

export function fileUrl(path?: string, revision?: string): string {
  if (!path) return '';
  if (/^https?:\/\//i.test(path)) return path;
  const normalized = path.replace(/\\/g, '/');
  if (normalized.split('/').includes('..')) return '';
  const local = normalized.replace(/^(?:.*\/)?(videos|images|output)\//i, '/files/$1/');
  if (!local.startsWith('/files/')) return '';
  return local + (revision ? '?v=' + encodeURIComponent(revision) : '');
}

// 只取每段最新视频任务。重做尚未完成时不可预览或通过旧版本。
export function latestVideoJobs(jobs: Job[]) {
  const videos = new Map<string, Job>();
  for (const job of jobs) {
    if (!job.segmentId || !['t2v', 'i2v'].includes(job.kind)) continue;
    const previous = videos.get(job.segmentId);
    if (!previous || previous.createdAt <= job.createdAt) videos.set(job.segmentId, job);
  }
  return videos;
}

export function videoUrl(segment?: Segment, job?: Job) {
  if (!segment || !job || job.segmentId !== segment.id || job.status !== 'succeeded'
    || !['succeeded', 'approved'].includes(segment.status)) return '';
  const url = fileUrl(job.resultPath, job.id);
  const version = /^\/files\/videos\/([^/]+)\/v(\d+)\.mp4(?:\?|$)/.exec(url);
  if (version && (version[1] !== segment.id || Number(version[2]) !== segment.currentVersion)) return '';
  return url;
}

export function jobsChanged(previous: Job[], current: Job[]) {
  return previous.length !== current.length || current.some((job, i) => {
    const old = previous[i];
    return job.id !== old.id || job.status !== old.status || job.qcResult !== old.qcResult
      || job.error !== old.error || job.resultPath !== old.resultPath;
  });
}

export function parseTimeRange(value: string) {
  const match = /^(\d+(?:\.\d+)?)s?\s*[-~–]\s*(\d+(?:\.\d+)?)s?$/i.exec(value.trim());
  return match ? { start: Number(match[1]), end: Number(match[2]) } : { start: 0, end: 0 };
}

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
