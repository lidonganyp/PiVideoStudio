import type { AssetCard, Segment, ShotPlan } from '../types';
import { dialogueCues, shotSeconds } from '../splitter/source';
import { isFirstFrameChainEnabled } from '../first-frame';
import { isMockImage } from '../providers/input';

function language(line: string) {
  if (/[\u3040-\u30ff]/u.test(line)) return '[Japanese] ';
  if (/[\uac00-\ud7af]/u.test(line)) return '[Korean] ';
  if (/\p{Script=Han}/u.test(line)) return '[Chinese] ';
  // 未知语种保留原话，避免把非英语的拉丁文字强制读成英语。
  return '';
}

function stageDirection(text: string, lines: string[], source: string) {
  // 台词只出现于 <d> 内。保留原文明确要求拍到的招牌和物件文字。
  const cleaned = text.replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"/gu,
    quote => source.includes(quote) && !lines.includes(quote.slice(1, -1).trim()) ? quote : '');
  return cleaned.replace(/(?:^|\n)[\p{Script=Han}]{1,8}[（(][^）)\n]{1,12}[）)][:：][^\n]*/gu, '')
    .replace(/[：:，,。\s]+$/u, '');
}

function actionFor(shot: ShotPlan, source: string, lines: string[]) {
  const action = stageDirection(shot.action, lines, source);
  const evidence = stageDirection(source, lines, source);
  // “没有接过红伞”与“红伞留在沈青手里”可以共存。直接把“接过”写成正向动作时保留原句。
  const negation = /(?:并未|并不|没有|没能|未曾|未能|不曾|拒绝|不肯|未|没|不)([\p{Script=Han}]{1,2})/u;
  const denied = negation.exec(evidence);
  if (!action) return evidence;
  if (denied && !negation.test(action)) return action.includes(denied[1]) ? evidence : evidence + '。' + action;
  return action;
}

function clock(seconds: number) {
  return '00:' + seconds.toFixed(3).padStart(6, '0');
}

export function h3Timeline(seg: Segment) {
  const voices = new Map<string, number>();
  const cast = [...seg.characterNames].sort((a, b) => b.length - a.length);
  return seg.shots!.map((shot, i) => {
    const { start, end } = shotSeconds(shot.timeRange)!;
    const source = shot.sourceText ?? (i === 0 ? seg.sourceText : '');
    const lines = dialogueCues(source, cast);
    const speech = lines.map(({ line, speaker, delivery }, n) => {
      const planned = shot.speakers?.[n];
      const name = planned === undefined ? speaker : cast.includes(planned) ? planned : '';
      const key = name || `#${i}-${n}`;
      if (!voices.has(key)) voices.set(key, voices.size + 1);
      return `${name || '发言者'} (S${voices.get(key)}) ${delivery ?? ''}说 <d>${language(line)}${line}</d>`;
    });
    const lens = [shot.shotType, shot.cameraMovement, shot.fov].filter(Boolean).join('，');
    const action = actionFor(shot, source, lines.map(c => c.line));
    return `[Shot ${i + 1}] ${clock(start)}–${clock(end)} ${lens}。${action ? action + '。' : ''}${speech.join(' ')}`;
  });
}

export function bindImages(people: (AssetCard | undefined)[], scene: AssetCard | undefined) {
  const paths: string[] = [];
  const instructions: string[] = [];
  // 为可能在执行时才就绪的上一镜尾帧留一个名额。
  for (const asset of [...people, scene]) {
    const path = asset?.referenceImagePath;
    if (!asset || !path || isMockImage(path) || paths.includes(path)) continue;
    const max = isFirstFrameChainEnabled() ? 8 : 9;
    if (paths.length === max) throw new Error(`本段参考图超过 ${max} 张，请按出场人物拆分分镜`);
    paths.push(path);
    instructions.push(asset.kind === 'character'
      ? `图片${paths.length}只参考${asset.name}的面容、发型与服装`
      : `图片${paths.length}只参考${asset.name}的空间布局与材质`);
  }
  return { paths, instructions: instructions.length ? instructions.join('，') + '。\n\n' : '' };
}
