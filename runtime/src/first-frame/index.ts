import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { STORAGE_DIR } from '../storage';
import type { Segment } from '../types';

const execFileAsync = promisify(execFile);
const previousShot = new WeakMap<DatabaseSync, StatementSync>();

/**
 * 首帧链（v1.1）：上一块的尾帧作为下一块的首帧参考，
 * 消除跨片段的画面漂移（角色/场景/灯光跳变）。
 *
 * 链路：视频生成成功 → ffmpeg 抽尾帧存
 * storage/videos/{segmentId}/segment-{segmentId}-lastframe.png
 * → 下一块提交时作为 firstFramePath 传入 Provider（i2v 首帧模式）。
 *
 * 断链规则：场景切换（相邻块 sceneSummary 不同）时断链，
 * 避免把上一场的画面错误延续到新场景。
 *
 * 联调期默认关闭（ENABLE_FIRST_FRAME_CHAIN=false），
 * 因首帧参数与各 Provider 的实际兼容性需逐一验证后再开启。
 */

/** 首帧链是否启用 */
export function isFirstFrameChainEnabled(): boolean {
  return process.env.ENABLE_FIRST_FRAME_CHAIN === 'true';
}

/** 尾帧图路径：storage/videos/{segmentId}/segment-{segmentId}-lastframe.png */
export function lastFramePath(segmentId: string): string {
  return resolve(
    STORAGE_DIR,
    'videos',
    segmentId,
    `segment-${segmentId}-lastframe.png`,
  );
}

/**
 * 抽取视频最后一帧并存盘，返回尾帧图路径。
 * 使用 -sseof -0.1 从文件末尾前 0.1s 定位，取 1 帧输出 PNG。
 */
export async function extractLastFrame(
  videoPath: string,
  segmentId: string,
  outPath = lastFramePath(segmentId),
): Promise<string> {
  await execFileAsync('ffmpeg', [
    '-nostdin', '-y', '-protocol_whitelist', 'file', '-f', 'mov',
    '-sseof',
    '-0.1',
    '-i',
    videoPath,
    '-frames:v',
    '1',
    outPath,
  ], { timeout: 30_000 });
  return outPath;
}

/**
 * 获取当前块的首帧参考图路径（上一块的尾帧）。
 * 返回 undefined 的情形（均视为断链/不启用）：
 * - 首帧链开关关闭
 * - 第一块（order = 1）
 * - 上一块不存在
 * - 上一块尾帧图尚未生成（前块未完成或抽取失败）
 * - 场景切换：相邻块 sceneSummary 不同（初版用全等判断，
 *   后续可升级为场景圣经 name 匹配）
 */
export function getFirstFrameRef(
  db: DatabaseSync,
  segment: Segment,
): string | undefined {
  if (!isFirstFrameChainEnabled()) return undefined;
  if (segment.order <= 1) return undefined;
  if (!segment.sceneSummary.trim()) return undefined;
  let lookup = previousShot.get(db);
  if (!lookup) {
    lookup = db.prepare(`SELECT id FROM video_segments
      WHERE project_id = ? AND seq_order = ? AND scene_summary = ?
      AND status IN ('succeeded','approved')`);
    previousShot.set(db, lookup);
  }
  const prev = lookup.get(segment.projectId, segment.order - 1, segment.sceneSummary) as { id: string } | undefined;
  if (!prev) return undefined;
  const framePath = lastFramePath(prev.id);
  return existsSync(framePath) ? framePath : undefined;
}
