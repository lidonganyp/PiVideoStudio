import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import {
  dialogueLines, shotSeconds, getAudioDuration, getProject, listSegmentsByProject,
  narrationTracks, pruneSegmentVersions, STORAGE_DIR, transitionProjectStatus,
  type Segment,
} from '@pivideo/runtime';

const exec = promisify(execFile);
const FPS = 30;
const SAMPLE_RATE = 48000;
const inputOptions = ['-protocol_whitelist', 'file', '-f', 'mov'];

interface ComposeResult {
  outputPath: string;
  duration: number;
  coverPath: string;
}

interface Clip {
  path: string;
  duration: number;
  videoSeconds: number;
  hasAudio: boolean;
  narration?: string;
  voiceSeconds: number;
  subtitle: string;
  cues?: Array<{ text: string; from: number; to: number }>;
  copySignature?: string;
}

async function ffmpeg(cwd: string, args: string[]) {
  await exec('ffmpeg', ['-nostdin', '-v', 'error', '-xerror', '-y', ...args], {
    cwd, timeout: 30 * 60_000,
  });
}

/** 同时限定解码器数量；一项失败也要等同批任务退出后再清理目录。 */
async function inBatches<T, R>(items: T[], limit: number, work: (item: T, index: number) => Promise<R>) {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += limit) {
    const batch = items.slice(i, i + limit);
    const settled = await Promise.allSettled(batch.map((item, j) => work(item, i + j)));
    for (const result of settled) {
      if (result.status === 'rejected') throw result.reason;
      results.push(result.value);
    }
  }
  return results;
}

/** 用视频流时长而非容器或旁白时长。只对格式和编码参数完全一致的素材免转码。 */
async function probe(path: string, width: number, height: number) {
  const { stdout } = await exec('ffprobe', [
    '-v', 'error', ...inputOptions, '-show_data_hash', 'sha256', '-show_entries',
    'stream=index,codec_type,codec_name,width,height,pix_fmt,sample_aspect_ratio,sample_rate,channels,channel_layout,start_time,duration,time_base,r_frame_rate,avg_frame_rate,extradata_hash:stream_side_data=rotation',
    '-of', 'json', path,
  ], { timeout: 30_000 });
  const { streams } = JSON.parse(stdout) as { streams: Array<Record<string, string | number>> };
  const video = streams.find(s => s.codec_type === 'video');
  const audio = streams.find(s => s.codec_type === 'audio');
  const videoSeconds = Number(video?.duration);
  if (!video || !Number.isFinite(videoSeconds) || videoSeconds <= 0 || !video.width || !video.height) {
    throw new Error('文件缺少有效视频流');
  }
  const compatible = video.codec_name === 'h264' && video.pix_fmt === 'yuv420p'
    && video.width === width && video.height === height && video.sample_aspect_ratio === '1:1'
    && video.avg_frame_rate === '30/1' && video.r_frame_rate === '30/1'
    && (!audio || (audio.codec_name === 'aac' && Number(audio.duration) === videoSeconds))
    && streams.length === (audio ? 2 : 1)
    && streams.every(s => s.extradata_hash && !s.side_data_list && Number(s.start_time) === 0);
  // 保留流顺序、time_base 和 extradata_hash（例如 H.264 的 SPS/PPS），仅忽略片长。
  const copySignature = compatible ? JSON.stringify(streams, (key, value) => key === 'duration' ? undefined : value) : undefined;
  return { videoSeconds, hasAudio: Boolean(audio), copySignature };
}

async function inspectClip(seg: Segment, width: number, height: number, narration?: string): Promise<Clip> {
  const path = resolve(STORAGE_DIR, 'videos', seg.id, `v${seg.currentVersion}.mp4`);
  try {
    if (!existsSync(path)) throw new Error('当前版本视频文件不存在');
    if (narration && !existsSync(narration)) throw new Error('配音缺失或内容、音色已变更，请重新生成配音');
    const info = await probe(path, width, height);
    const voiceSeconds = narration ? await getAudioDuration(narration) : 0;
    const duration = Math.ceil(Math.max(info.videoSeconds, voiceSeconds) * FPS - 0.0001) / FPS;
    const subtitle = seg.prompt?.subtitle?.trim() || seg.prompt?.narration?.trim() || '';
    // 对白只落在对应镜头内，按实际片长缩放。旧版或手工字幕保留整段分配。
    const cues = seg.shots?.flatMap(s => {
      const range = shotSeconds(s.timeRange);
      const text = dialogueLines(s.sourceText ?? '').join('\n');
      if (!range || !text || range.start < 0 || range.end <= range.start || range.end > seg.estimatedSeconds) return [];
      return [{ text, from: range.start / seg.estimatedSeconds, to: range.end / seg.estimatedSeconds }];
    });
    const useCues = !narration && cues?.length && cues.map(c => c.text).join('\n') === subtitle;
    return { ...info, path, narration, voiceSeconds, duration, subtitle, cues: useCues ? cues : undefined };
  } catch (err) {
    throw new Error(`分镜 ${seg.order}：${err instanceof Error ? err.message : String(err)}`);
  }
}

function srtTime(seconds: number) {
  return new Date(Math.round(seconds * 1000)).toISOString().slice(11, 23).replace('.', ',');
}

/** 静默镜头也占用时间，后续字幕不会跑到前一个镜头。 */
function subtitles(clips: Clip[]) {
  let start = 0;
  let number = 0;
  let srt = '';
  for (const clip of clips) {
    const seconds = clip.voiceSeconds || clip.duration;
    for (const cue of clip.cues ?? [{ text: clip.subtitle, from: 0, to: 1 }]) {
      const text = cue.text.replace(/\s+/g, ' ');
      const parts = text.match(/.{1,22}(?:[，。？！；、…]|$)|.{1,22}/gu) ?? [];
      const time = (pos: number) => start + seconds * (cue.from + (cue.to - cue.from) * pos / text.length);
      let pos = 0;
      for (const part of parts) {
        const from = time(pos);
        pos += part.length;
        srt += `${++number}\n${srtTime(from)} --> ${srtTime(time(pos))}\n${part}\n\n`;
      }
    }
    start += clip.duration;
  }
  return srt;
}

interface RenderOptions {
  width: number;
  height: number;
  fade: number;
  burn: boolean;
  copyVideo: boolean;
  bgm?: string;
}

function videoFilter(dir: string, clip: Clip, i: number, options: RenderOptions) {
  const { width, height, burn } = options;
  const { duration } = clip;
  const fade = Math.min(options.fade, duration / 4);
  // 长旁白按镜头放慢画面，短旁白保留后面的画面和原声，禁止 -shortest 截断全片。
  const filters = [
    `setpts=(PTS-STARTPTS)*${duration / clip.videoSeconds}`,
    `fps=${FPS}`, `tpad=stop_mode=clone:stop_duration=${duration}`, `trim=end_frame=${Math.round(duration * FPS)}`,
    `scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2`,
    `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`, 'setsar=1', 'format=yuv420p',
  ];
  if (fade) filters.push(`fade=t=in:d=${fade}`, `fade=t=out:st=${duration - fade}:d=${fade}`);
  if (burn && clip.subtitle) {
    // 仅给滤镜传内部文件名，避免 Windows 盘符、空格和引号被滤镜语法解释。
    writeFileSync(resolve(dir, `${i}.srt`), subtitles([clip]));
    const style = process.env.SUBTITLE_STYLE ?? 'FontSize=24,Outline=2,Shadow=1';
    filters.push(`subtitles=${i}.srt:force_style='${style}'`);
  }
  return filters.join(',');
}

function concatInput(dir: string, paths: string[]) {
  // 仅相对于本次合成目录寻址，无需把带特殊字符的存储根目录写入清单。
  const list = paths.map(path => `file '${relative(dir, path).split(sep).join('/')}'`).join('\n');
  writeFileSync(resolve(dir, 'clips.txt'), list + '\n');
  return ['-protocol_whitelist', 'file', '-f', 'concat', '-safe', '0', '-i', 'clips.txt'];
}

function mixBackground(inputs: string[], filters: string[], index: number, audio: string, path: string) {
  inputs.push('-protocol_whitelist', 'file', '-stream_loop', '-1', '-i', resolve(path));
  filters.push(`[${index}:a:0]volume=0.2[bg];${audio}[bg]amix=inputs=2:duration=first:normalize=0[mix]`);
  return '[mix]';
}

/** 一组镜头进同一个滤镜图，按帧、采样点分别拼接。无需变更画面时只处理音轨。 */
async function renderGroup(
  dir: string, clips: Clip[], options: RenderOptions, intermediate?: string,
) {
  const { copyVideo, bgm } = options;
  const inputs = copyVideo ? concatInput(dir, clips.map(c => c.path)) : [];
  let next = copyVideo ? 1 : 0;
  const filters: string[] = [];
  for (const [i, clip] of clips.entries()) {
    const source = next;
    if (!copyVideo || clip.hasAudio) {
      inputs.push(...inputOptions, '-threads', '2', '-i', clip.path);
      next++;
    }
    if (!copyVideo) filters.push(`[${source}:v:0]${videoFilter(dir, clip, i, options)}[v${i}]`);

    let sound = clip.hasAudio ? `[${source}:a:0]asetpts=PTS-STARTPTS` : `anullsrc=r=${SAMPLE_RATE}:cl=stereo`;
    if (clip.narration) {
      inputs.push('-protocol_whitelist', 'file', '-f', 'mp3', '-i', clip.narration);
      const voice = `[${next++}:a:0]`;
      sound = clip.hasAudio
        ? `${sound},volume=0.2[orig${i}];[orig${i}]${voice}amix=inputs=2:duration=longest:normalize=0`
        : `${voice}asetpts=PTS-STARTPTS`;
    }
    const samples = Math.round(clip.duration * SAMPLE_RATE);
    filters.push(`${sound},aresample=${SAMPLE_RATE},aformat=channel_layouts=stereo,apad,atrim=end_sample=${samples}[a${i}]`);
  }

  const labels = (type: string) => clips.map((_, i) => `[${type}${i}]`).join('');
  if (!copyVideo) filters.push(`${labels('v')}concat=n=${clips.length}:v=1:a=0[video]`);
  filters.push(`${labels('a')}concat=n=${clips.length}:v=0:a=1[audio]`);
  const audio = bgm && !intermediate ? mixBackground(inputs, filters, next, '[audio]', bgm) : '[audio]';
  const video = copyVideo
    ? ['-map', '0:v:0', '-c:v', 'copy']
    : ['-map', '[video]', '-c:v', 'libx264', '-threads:v', '8', '-preset', 'veryfast', '-crf', '18', '-r', String(FPS)];
  await ffmpeg(dir, [
    ...inputs, '-filter_complex_threads', '2', '-filter_complex', filters.join(';'),
    ...video, '-map', audio, '-ac', '2',
    // 多组拼接时保留 PCM，只在整片输出时编码一次 AAC，避免每组引入一次编码延迟。
    ...(intermediate ? ['-c:a', 'pcm_s16le', intermediate] : ['-c:a', 'aac', '-movflags', '+faststart', 'final.mp4']),
  ]);
}

async function render(dir: string, clips: Clip[], options: RenderOptions) {
  const { copyVideo, bgm } = options;
  const copyAll = copyVideo && !bgm && !clips.some(c => c.narration);
  const paths: string[] = [];
  if (copyAll) {
    paths.push(...clips.map(c => c.path));
  } else {
    // 限制同时打开的解码器、内存和命令行长度；常见短片无需逐镜写中间视频。
    const limit = 8;
    if (clips.length <= limit) return renderGroup(dir, clips, options);
    for (let i = 0; i < clips.length; i += limit) {
      const path = resolve(dir, `group-${i}.mov`);
      await renderGroup(dir, clips.slice(i, i + limit), options, path);
      paths.push(path);
    }
  }
  const inputs = concatInput(dir, paths);
  const filters: string[] = [];
  const audio = bgm ? mixBackground(inputs, filters, 1, '[0:a:0]', bgm) : '0:a:0?';
  await ffmpeg(dir, [
    ...inputs, ...(filters.length ? ['-filter_complex', filters.join(';')] : []),
    '-map', '0:v:0', '-map', audio, '-c:v', 'copy', '-c:a', copyAll ? 'copy' : 'aac',
    '-movflags', '+faststart', 'final.mp4',
  ]);
}

export async function composeVideo(db: DatabaseSync, projectId: string): Promise<ComposeResult> {
  const project = getProject(db, projectId);
  if (!project) throw new Error('项目不存在');
  const segments = listSegmentsByProject(db, projectId);
  if (!segments.length || segments.some(s => s.status !== 'approved')) {
    throw new Error('所有分镜通过审核后才能合成');
  }
  const output = resolve(STORAGE_DIR, 'output', projectId);
  const outputPath = resolve(output, 'final.mp4');
  const coverPath = resolve(output, 'cover.jpg');
  const [width, height] = project.aspectRatio === '9:16' ? [1080, 1920] : [1920, 1080];

  // 旧版合成失败会把项目留在 failed。仅在所有分镜仍通过审核时恢复。
  if (project.status === 'failed') transitionProjectStatus(db, projectId, 'reviewing');
  transitionProjectStatus(db, projectId, 'composing');
  let dir: string | undefined;
  try {
    const tts = db.prepare("SELECT status FROM video_jobs WHERE project_id=? AND kind='tts' ORDER BY rowid DESC LIMIT 1").get(projectId);
    if (tts?.status === 'running' || tts?.status === 'queued') throw new Error('配音进行中，请完成后再合成');
    const tracks = tts?.status === 'succeeded' ? narrationTracks(db, projectId, segments) : undefined;
    const clips = await inBatches(segments, 8, s => inspectClip(s, width, height, tracks?.get(s.id)?.path));
    const fade = Number(process.env.FADE_DURATION ?? 0);
    if (!Number.isFinite(fade) || fade < 0) throw new Error('转场时长必须为非负数字');
    const bgm = process.env.BGM_PATH;
    const burn = process.env.SUBTITLE_BURN === 'on';
    const copyVideo = !fade && Boolean(clips[0].copySignature) && clips.every(
      clip => clip.voiceSeconds <= clip.videoSeconds && !(burn && clip.subtitle)
        && clip.copySignature === clips[0].copySignature,
    );
    if (copyVideo) for (const clip of clips) clip.duration = clip.videoSeconds;
    mkdirSync(output, { recursive: true });
    const temp = mkdtempSync(resolve(output, '.compose-'));
    dir = temp;
    await render(temp, clips, { width, height, fade, burn, copyVideo, bgm });

    const expected = clips.reduce((sum, clip) => sum + clip.duration, 0);
    const final = resolve(temp, 'final.mp4');
    const [check, cover] = await Promise.allSettled([
      probe(final, width, height),
      ffmpeg(temp, [
        '-ss', String(Math.min(1, clips[0].duration / 2)), '-i', 'final.mp4',
        '-frames:v', '1', '-q:v', '2', 'cover.jpg',
      ]),
    ]);
    if (check.status === 'rejected') throw check.reason;
    if (cover.status === 'rejected') throw cover.reason;
    const { videoSeconds: duration, hasAudio } = check.value;
    const audioExpected = !copyVideo || bgm || clips.some(c => c.hasAudio || c.narration);
    if (Math.abs(duration - expected) > 2 / FPS || (!hasAudio && audioExpected)) {
      throw new Error(`合成结果音轨缺失或时长异常（预期 ${expected.toFixed(2)} 秒，实际 ${duration.toFixed(2)} 秒）`);
    }
    const current = listSegmentsByProject(db, projectId);
    if (current.length !== segments.length || current.some((s, i) => s.id !== segments[i].id
      || s.currentVersion !== segments[i].currentVersion || s.status !== 'approved')) {
      throw new Error('合成期间分镜已变化，请重新审核');
    }

    const srt = burn ? '' : subtitles(clips);
    const srtPath = resolve(output, 'subtitles.srt');
    if (srt) writeFileSync(srtPath, srt);
    else rmSync(srtPath, { force: true });
    renameSync(resolve(temp, 'cover.jpg'), coverPath);
    renameSync(final, outputPath);
    transitionProjectStatus(db, projectId, 'delivering');
    transitionProjectStatus(db, projectId, 'done');
    for (const seg of segments) pruneSegmentVersions(db, seg.id);
    return { outputPath, duration, coverPath };
  } catch (err) {
    if (getProject(db, projectId)?.status === 'composing') transitionProjectStatus(db, projectId, 'reviewing');
    throw err;
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}
