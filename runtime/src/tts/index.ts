/**
 * 按分镜生成 TTS，字幕在合成时使用实际视频时间轴。
 * 使用 node-edge-tts（Node.js 原生，无需 Python）
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdirSync, existsSync, renameSync, rmSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import type { Segment } from '../types';
import { resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { EdgeTTS } from 'node-edge-tts';
import {
  getProject,
  listSegmentsByProject,
  listAssetsByProject,
  createJob,
  updateJob,
} from '../store';
import { STORAGE_DIR } from '../storage';

const execFileAsync = promisify(execFile);

export interface TTSResult {
  audioPath: string;
  duration: number;
}

/**
 * 使用 node-edge-tts 生成旁白音频
 */
async function generateAudio(
  text: string,
  outputPath: string,
  voice?: string,
): Promise<void> {
  const maxRetries = 3;
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      const tts = new EdgeTTS({
        voice: voice ?? 'zh-CN-YunyangNeural',
        lang: 'zh-CN',
        outputFormat: 'audio-24khz-48kbitrate-mono-mp3',
        rate: '-10%',
        timeout: 30000,
      });
      await tts.ttsPromise(text, outputPath);
      return;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('429') && attempt < maxRetries - 1) {
        const delay = (attempt + 1) * 5000;
        console.warn(`[tts] 429 rate limited, retrying in ${delay}ms (attempt ${attempt + 1}/${maxRetries})`);
        await new Promise((r) => setTimeout(r, delay));
        continue;
      }
      throw err;
    }
  }
}

// 只缓存已验证的短音频时长。原样重试无需重复启动 ffprobe，替换或损坏文件后即失效。
// 以实际字节为键，临时文件原子改名后也可命中。长音频仍直接探测，不整体读入内存。
const audioDurations = new Map<string, number>();

export async function getAudioDuration(audioPath: string): Promise<number> {
  const key = (await stat(audioPath)).size <= 1024 * 1024
    ? createHash('sha256').update(await readFile(audioPath)).digest('hex')
    : undefined;
  if (key) {
    const cached = audioDurations.get(key);
    if (cached !== undefined) return cached;
  }
  const { stdout } = await execFileAsync('ffprobe', [
    '-v', 'error', '-protocol_whitelist', 'file', '-f', 'mp3',
    '-show_entries', 'format=duration', '-of', 'csv=p=0', audioPath,
  ], { timeout: 30_000 });
  const seconds = Number(stdout.trim());
  if (!(seconds > 0 && Number.isFinite(seconds))) throw new Error('配音文件时长无效，请重新生成配音');
  if (key) {
    if (audioDurations.size >= 512) audioDurations.delete(audioDurations.keys().next().value!);
    audioDurations.set(key, seconds);
  }
  return seconds;
}

/**
 * 音频策略（v1.1）：
 * - hybrid：主角按角色资产卡 voiceId 绑定固定音色（跨集锁定），
 *   配角/旁白用默认音色
 * - uniform：全部使用统一默认音色（旧行为）
 */
export type AudioStrategy = 'hybrid' | 'uniform';

export function getAudioStrategy(): AudioStrategy {
  return process.env.AUDIO_STRATEGY === 'uniform' ? 'uniform' : 'hybrid';
}

/**
 * 构建 Voice Registry：角色名 → 音色 ID 映射（来自角色资产卡 voiceId 字段）。
 * 仅 hybrid 策略下生效；未注册音色的角色回退默认音色。
 */
function buildVoiceRegistry(
  db: DatabaseSync,
  projectId: string,
): Map<string, string> {
  const registry = new Map<string, string>();
  if (getAudioStrategy() !== 'hybrid') return registry;
  const characters = listAssetsByProject(db, projectId, 'character');
  for (const asset of characters) {
    if (asset.voiceId) {
      registry.set(asset.name, asset.voiceId);
    }
  }
  return registry;
}

/** 音色、文案或版本变化时不能复用旧配音。空旁白保留原声，尤其是对白镜头。 */
export function narrationTracks(db: DatabaseSync, projectId: string, segments: Segment[]) {
  const voices = buildVoiceRegistry(db, projectId);
  const tracks = new Map<string, { text: string; voice: string; path: string }>();
  for (const segment of segments) {
    const text = (segment.prompt?.narration ?? segment.sourceText).trim();
    if (!text) continue;
    const lead = segment.characterNames.find(name => voices.has(name));
    const voice = (lead && voices.get(lead)) || process.env.TTS_VOICE || 'zh-CN-YunyangNeural';
    // node-edge-tts 将音色直接拼入 SSML 属性。
    if (!/^[\w.-]{1,128}$/.test(voice)) throw new Error(`分镜 ${segment.order} 的配音音色无效`);
    const fingerprint = createHash('sha256').update(JSON.stringify([voice, text])).digest('hex').slice(0, 20);
    const filename = `${segment.id}_v${segment.currentVersion}_${fingerprint}.mp3`;
    tracks.set(segment.id, { text, voice, path: resolve(STORAGE_DIR, 'audio', projectId, filename) });
  }
  return tracks;
}

/** TTS 在 API 请求内执行；异常退出时没有 worker 接管，下一次查询/请求释放中断的任务。 */
export function expireStaleTts(db: DatabaseSync, projectId: string) {
  const now = Date.now();
  const cutoff = new Date(now - 5 * 60_000).toISOString();
  return db.prepare(
    `UPDATE video_jobs SET status = 'failed', error = '配音中断，请重新生成配音', updated_at = ?
     WHERE project_id = ? AND kind = 'tts' AND status IN ('queued','running') AND updated_at < ?`,
  ).run(new Date(now).toISOString(), projectId, cutoff).changes;
}

/** 不用语音长度覆盖已审核的镜头时长，也不单独拼接一条会在静默段漂移的音轨。 */
export async function generateTTS(db: DatabaseSync, projectId: string): Promise<void> {
  const project = getProject(db, projectId);
  if (!project) throw new Error(`项目不存在: ${projectId}`);
  if (['composing', 'delivering', 'done'].includes(project.status)) {
    throw new Error('合成中或已交付的项目无法修改配音');
  }
  const segments = listSegmentsByProject(db, projectId);
  if (!segments.length) throw new Error('没有分镜可生成配音');

  const tracks = narrationTracks(db, projectId, segments);
  expireStaleTts(db, projectId);
  const job = createJob(db, { projectId, kind: 'tts', provider: 'edge-tts' });
  try {
    updateJob(db, job.id, { status: 'running' });
    mkdirSync(resolve(STORAGE_DIR, 'audio', projectId), { recursive: true });
    const heartbeat = db.prepare("UPDATE video_jobs SET updated_at=? WHERE id=? AND status='running'");
    for (const { path, text, voice } of tracks.values()) {
      if (!heartbeat.run(new Date().toISOString(), job.id).changes) throw new Error('配音任务已过期');
      if (existsSync(path)) {
        try {
          await getAudioDuration(path);
          continue;
        } catch {
          // 仅在用户明确请求配音时重新生成损坏的缓存。
        }
      }
      const partial = `${path}.${job.id}.tmp.mp3`;
      try {
        await generateAudio(text, partial, voice);
        await getAudioDuration(partial);
        renameSync(partial, path);
      } finally {
        rmSync(partial, { force: true });
      }
    }
    updateJob(db, job.id, { status: 'succeeded' });
  } catch (err) {
    updateJob(db, job.id, { status: 'failed', error: err instanceof Error ? err.message : String(err) });
    throw err;
  }
}
