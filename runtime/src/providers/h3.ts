import { readFile, realpath, stat } from 'node:fs/promises';
import { relative, resolve, sep } from 'node:path';
import { STORAGE_DIR } from '../storage';
import type { SubmitJobInput } from './index';
import { referenceUrl } from './input';

export const H3_RESOLUTIONS = ['480p', '768P', '1080p', '2K'];

export function h3Resolution(value = process.env.MINIMAX_RESOLUTION || '768P') {
  const resolution = H3_RESOLUTIONS.find(r => r.toLowerCase() === value.trim().toLowerCase());
  if (!resolution) throw new Error('MINIMAX_RESOLUTION 应为 480p、768P、1080p 或 2K');
  return resolution;
}

export function checkH3Duration(seconds: number, resolution = h3Resolution()) {
  if (!Number.isInteger(seconds) || seconds < 4 || seconds > 30) throw new Error('H3 片长应为 4 至 30 整秒');
  if (seconds > 15 && resolution === '2K') throw new Error('H3 的 2K 视频上限为 15 秒，请重新拆分');
  if (seconds > 15 && process.env.MINIMAX_ALLOW_LONG !== 'true') {
    throw new Error('H3 超过 15 秒会整段加倍计费，请重新拆分或明确启用 MINIMAX_ALLOW_LONG');
  }
}

const MiB = 1024 * 1024;
async function imageSource(path: string, remaining: number) {
  if (/^https?:\/\//i.test(path)) return new URL(path).href;
  const web = process.env.PIVIDEO_WEB_URL;
  if (web && !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])([:/]|$)/i.test(web)) return referenceUrl(path);

  // 本机部署时仅内联工作室生成的图像，无需对外开放文件服务。
  const disk = resolve(STORAGE_DIR, path.replace(/^storage[\\/]/, ''));
  const key = relative(STORAGE_DIR, disk).split(sep).join('/');
  const match = /^(?:images|videos)\/[\w-]+\/[\w-]+\.(jpe?g|png|webp)$/i.exec(key);
  if (!match) throw new Error('参考图路径无效，请重新选择');
  const [root, actual] = await Promise.all([realpath(STORAGE_DIR), realpath(disk)]).catch(() => {
    throw new Error('参考图或上一镜尾帧不存在，请先重新生成素材');
  });
  if (actual !== resolve(root, key)) throw new Error('参考图必须是工作室内的原始文件');
  const info = await stat(actual);
  if (!info.isFile() || !info.size || info.size > 30 * MiB || Math.ceil(info.size / 3) * 4 + 32 > remaining) {
    throw new Error('参考图为空或超过上传限制，请压缩参考图或配置公网媒体地址');
  }
  const mime = match[1].toLowerCase().replace(/^jpg$/, 'jpeg');
  return `data:image/${mime};base64,${await readFile(actual, 'base64')}`;
}

export async function h3Body(job: SubmitJobInput, model: string, resolution: string) {
  checkH3Duration(job.estimatedSeconds, resolution);
  const refs = job.referencePaths ?? (job.referenceImagePath ? [job.referenceImagePath] : []);
  if (refs.length + Number(!!job.firstFramePath) > 9) throw new Error('H3 含首帧最多 9 张图片');
  if (!job.prompt.trim() || !['9:16','16:9'].includes(job.aspectRatio)) throw new Error('请核对提示词和画幅');
  const content: Array<{ type: 'image_url'; image_url: { url: string }; role: 'reference_image' | 'first_frame' }
    | { type: 'text'; text: string }> = [];
  let remaining = 64 * MiB - 4096 - Buffer.byteLength(JSON.stringify(job.prompt));
  async function add(path: string, role: 'reference_image' | 'first_frame') {
    const url = await imageSource(path, remaining);
    remaining -= Buffer.byteLength(url);
    content.push({ type: 'image_url', role, image_url: { url } });
  }
  // 图片编号按 content 中图片出现顺序。尾帧晚于规划才可用，放在最后，不能改变人物编号。
  for (const path of refs) await add(path, 'reference_image');
  if (job.firstFramePath) await add(job.firstFramePath, 'first_frame');
  content.push({ type: 'text', text: job.prompt });
  return { model, content, resolution, duration: job.estimatedSeconds, ratio: job.aspectRatio,
    fast_mode: false, generate_audio: true, context_ir_enabled: false };
}
