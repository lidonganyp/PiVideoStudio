import type { DatabaseSync } from 'node:sqlite';
import { isAbsolute, relative, sep } from 'node:path';
import type { AssetCard, Segment } from '../types';
import type { SubmitJobInput } from './index';
import { getFirstFrameRef } from '../first-frame';
import { listAssetsByProject } from '../store';
import { STORAGE_DIR } from '../storage';
import { dialogueLines } from '../splitter/source';
import { usesH3 } from './router';

export function sceneFor(segment: Segment, assets: AssetCard[]) {
  const matches = assets.filter(a => a.kind === 'scene' && a.name && segment.sceneSummary.includes(a.name));
  if (matches.length === 1) return matches[0];
  return matches.find(a => a.name === segment.sceneSummary);
}

export function isMockImage(path: string) {
  return path.startsWith('mock:') || path.includes('picsum.photos');
}

function selectReference(segment: Segment, assets: AssetCard[]) {
  const eligible = assets.filter(a => a.referenceImagePath && !isMockImage(a.referenceImagePath));
  let best: AssetCard | undefined;
  let count = -1;
  for (const name of segment.characterNames) {
    const asset = eligible.find(a => a.kind === 'character' && a.name === name);
    if (!asset) continue;
    const mentions = segment.sourceText.split(name).length - 1;
    if (mentions > count) {
      best = asset;
      count = mentions;
    }
  }
  return (best ?? sceneFor(segment, eligible))?.referenceImagePath;
}

export function referenceUrl(path: string): string {
  if (/^https?:\/\//i.test(path)) return new URL(path).href;
  const key = (isAbsolute(path) ? relative(STORAGE_DIR, path) : path.replace(/^storage[\\/]/, ''))
    .split(sep).join('/');
  if (!/^(images|videos)\/[\w-]+\/[\w.-]+\.(?:png|jpe?g|webp)$/i.test(key)) {
    throw new Error('参考图路径无效，请重新选择');
  }
  const base = process.env.PIVIDEO_WEB_URL;
  if (!base || /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])([:/]|$)/i.test(base)) {
    throw new Error('参考图需要视频服务可访问的 PIVIDEO_WEB_URL，请配置后重试');
  }
  return new URL(`files/${key}`, base.replace(/\/?$/, '/')).href;
}

export function assertVideoPrompt(segment: Segment) {
  const visual = segment.prompt?.visual;
  if (typeof visual !== 'string' || !visual.trim() || visual.length > 24000) {
    throw new Error(`第 ${segment.order} 段缺少有效提示词或超过长度限制`);
  }
  const lines = dialogueLines(segment.sourceText);
  if (segment.prompt?.h3References || visual.includes('integrated_multimodal_description:')) {
    const refs = segment.prompt?.h3References ?? [];
    if (refs.some((_, i) => !visual.includes('图片' + (i + 1)))) {
      throw new Error(`第 ${segment.order} 段缺少参考图编号，请保留人物和场景的图片引用`);
    }
    const actual = [...visual.matchAll(/<d>(?:\[(?:Chinese|English|Japanese|Korean)\] )?([\s\S]*?)<\/d>/gu)].map(m => m[1]);
    if (actual.length !== lines.length || actual.some((line, i) => line !== lines[i])) {
      throw new Error(`第 ${segment.order} 段缺少原文对白、增加或改动了台词，请保留每句 <d> 原话`);
    }
    if (segment.shots?.every(s => s.sourceText)) {
      const shots = visual.split(/(?=\[Shot \d+\])/u).filter(part => part.startsWith('[Shot '));
      if (shots.length !== segment.shots.length || segment.shots.some((shot, i) =>
        !shots[i].startsWith(`[Shot ${i + 1}]`) ||
        dialogueLines(shot.sourceText!).length !== shots[i].split('<d>').length - 1)) {
        throw new Error(`第 ${segment.order} 段镜头或对白时序已改变，请核对`);
      }
    }
    return;
  }
  // 原文会在动作时间轴中出现，即使 AUDIO 漏掉一句也不能靠原文通过校验。
  const audio = /(?:^|\n)AUDIO:[ \t]*([\s\S]*?)(?=\r?\n[A-Z][A-Z &]+:|$)/i.exec(visual)?.[1];
  const script = audio ?? (/^ACTION TIMELINE:/im.test(visual) ? '' : visual);
  if (audio?.includes('「') && lines.length) {
    const actual = [...audio.matchAll(/「([^」]+)」/gu)].map(m => m[1]);
    if (actual.length !== lines.length || actual.some((line, i) => line !== lines[i])) {
      throw new Error(`第 ${segment.order} 段提示词缺少原文对白或有改动，请先校对`);
    }
  }
  let offset = 0;
  for (const line of lines) {
    const index = script.indexOf(line, offset);
    if (index < 0) throw new Error(`第 ${segment.order} 段提示词缺少原文对白或顺序错误，请先校对`);
    offset = index + line.length;
  }
}

/** 入队后按同一规则解析样片、整集及单段重做。只取画幅，避免逐段解析整本小说。 */
export function buildVideoInput(db: DatabaseSync, segment: Segment,
  job?: { id: string; provider: string; providerModel?: string }): SubmitJobInput {
  assertVideoPrompt(segment);
  const project = db.prepare('SELECT aspect_ratio FROM video_projects WHERE id=?').get(segment.projectId);
  if (!project) throw new Error('项目不存在');
  const firstFramePath = getFirstFrameRef(db, segment);
  const h3 = usesH3(job?.provider, job?.providerModel);
  const referencePaths = h3 ? segment.prompt!.h3References : undefined;
  const referenceImagePath = referencePaths || firstFramePath || job?.provider === 'mock' ? undefined
    : selectReference(segment, listAssetsByProject(db, segment.projectId));
  return {
    segmentId: segment.id, prompt: segment.prompt!.visual, negative: segment.prompt!.negative,
    aspectRatio: String(project.aspect_ratio), estimatedSeconds: segment.estimatedSeconds,
    firstFramePath, referenceImagePath, referencePaths, requestId: job?.id,
  };
}
