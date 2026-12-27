import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { updateJob } from '../store';
import type { Segment } from '../types';
import { checkAdaptation } from './vision';

const execFileAsync = promisify(execFile);

/**
 * 文件、视频流和对白音轨为必检项。ENABLE_AUTO_QC 启用时长和分辨率提示。
 * 视觉抽检单独开启，仅提供人工复核线索。技术质检通过仍需用户审核分镜。
 */

export type QCVerdict = 'approved' | 'suspect' | 'rejected';

export interface QCIssue {
  /** 检查项：duration/resolution/file/vision */
  check: string;
  /** 问题描述 */
  message: string;
  /** 置信度 0~1，越高越可信 */
  confidence: number;
}

export interface QCReport {
  verdict: QCVerdict;
  issues: QCIssue[];
  /** 是否进入人工抽检池 */
  needsHumanReview: boolean;
  checkedAt: string;
}

/** 自动 QC 是否启用 */
export function isAutoQCEnabled(): boolean {
  return process.env.ENABLE_AUTO_QC === 'true';
}

/** 人工抽检比例（0~1），默认 0.2（20%） */
function humanSampleRate(): number {
  const rate = Number(process.env.QC_HUMAN_SAMPLE_RATE ?? '0.2');
  if (Number.isNaN(rate) || rate < 0 || rate > 1) return 0.2;
  return rate;
}

/**
 * 确定性人工抽检：以 segmentId 哈希为种子，保证同一块多次 QC 结论稳定。
 * 命中率约等于 humanSampleRate。
 */
export function shouldSampleForHumanReview(segmentId: string): boolean {
  const hash = createHash('sha256').update(segmentId).digest();
  const bucket = hash.readUInt16BE(0) % 10_000; // 0~9999
  return bucket < Math.round(humanSampleRate() * 10_000);
}

interface ProbeResult {
  hasAudio: boolean;
  durationSeconds: number;
  width: number;
  height: number;
}

async function probeVideo(videoPath: string): Promise<ProbeResult> {
  const { stdout } = await execFileAsync('ffprobe', [
    '-v', 'error', '-protocol_whitelist', 'file',
    '-show_entries', 'stream=codec_type,width,height,duration:format=duration',
    '-of', 'json',
    videoPath,
  ], { timeout: 15_000 });
  const data = JSON.parse(stdout) as {
    streams?: Array<{ codec_type: string; width?: number; height?: number; duration?: string }>;
    format?: { duration?: string };
  };
  const video = data.streams?.find(stream => stream.codec_type === 'video');
  return {
    hasAudio: data.streams?.some(stream => stream.codec_type === 'audio') ?? false,
    durationSeconds: Number(video?.duration ?? data.format?.duration ?? 0),
    width: video?.width ?? 0,
    height: video?.height ?? 0,
  };
}

/**
 * 对单个叙事块视频执行自动 QC。
 * @param segment 目标块
 * @param videoPath 已落盘的视频文件路径
 * @param provider 任务记录的实际供应商，省略时仅执行本地检查
 * @returns QC 报告（verdict + issues + 是否需人工抽检）
 */
export async function runQC(
  segment: Segment,
  videoPath: string,
  provider?: string,
): Promise<QCReport> {
  const issues: QCIssue[] = [];
  const checkedAt = new Date().toISOString();

  // 1. 文件完整性
  if (!existsSync(videoPath)) {
    return {
      verdict: 'rejected',
      issues: [{ check: 'file', message: `视频文件不存在: ${videoPath}`, confidence: 1 }],
      needsHumanReview: false,
      checkedAt,
    };
  }

  // 2. 元数据检查（ffprobe）
  let probe: ProbeResult | undefined;
  try {
    probe = await probeVideo(videoPath);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      verdict: 'rejected',
      issues: [{ check: 'file', message: `ffprobe 解析失败（文件可能损坏）: ${message}`, confidence: 0.9 }],
      needsHumanReview: false,
      checkedAt,
    };
  }

  if (!probe.width || !probe.height || !Number.isFinite(probe.durationSeconds) || probe.durationSeconds <= 0) {
    issues.push({ check: 'file', message: '未检测到有效视频流或时长', confidence: 1 });
  }
  if (segment.prompt?.lipSync === 'speak' && !probe.hasAudio) {
    issues.push({ check: 'file', message: '本段有对白，视频缺少音轨', confidence: 1 });
  }

  // 3. 时长偏差：与预估偏差 >40% 标 suspect（阈值宽松）
  const expected = segment.estimatedSeconds;
  if (isAutoQCEnabled() && expected > 0 && probe.durationSeconds > 0) {
    const deviation = Math.abs(probe.durationSeconds - expected) / expected;
    if (deviation > 0.4) {
      issues.push({
        check: 'duration',
        message: `时长偏差 ${(deviation * 100).toFixed(1)}%（实际 ${probe.durationSeconds.toFixed(1)}s / 预估 ${expected}s）`,
        confidence: 0.6,
      });
    }
  }

  // 4. 分辨率下限：低于 720p 标 suspect
  if (isAutoQCEnabled() && Math.min(probe.width, probe.height) < 720) {
    issues.push({
      check: 'resolution',
      message: `分辨率 ${probe.width}x${probe.height} 低于 720p`,
      confidence: 0.7,
    });
  }

  // 5. 仅允许明确开启、来源已知、文件合格的真实片段进入视觉抽检。
  const failed = issues.some(issue => issue.check === 'file');
  const vision = !failed && process.env.QC_VISION_LLM === 'true'
    && (provider === 'minimax' || provider === 'seedance');
  if (vision) {
    issues.push(...await checkAdaptation(segment, videoPath, probe.durationSeconds));
  }

  const verdict: QCVerdict = failed ? 'rejected' : issues.length ? 'suspect' : 'approved';

  // 人工抽检：suspect 必检；approved 按比例抽检
  const needsHumanReview =
    vision || verdict === 'suspect' ||
    (verdict === 'approved' && shouldSampleForHumanReview(segment.id));

  return { verdict, issues, needsHumanReview, checkedAt };
}

/**
 * 将 QC 报告写入该块最近一次视频生成 job 的 qcResult 字段。
 * 找不到对应 job 时静默跳过（QC 结果仅作标注，不阻断流程）。
 */
export function persistQCResult(
  db: DatabaseSync,
  segmentId: string,
  report: QCReport,
): void {
  const latest = db.prepare(`SELECT id FROM video_jobs WHERE segment_id=? AND status='succeeded'
    AND kind IN ('t2v','i2v') ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(segmentId);
  if (latest) updateJob(db, String(latest.id), { qcResult: report.verdict });
}
