import type { AssetCard, StyleTemplate, VideoProject } from '../types';

// 只约束画面语言。时段、光源、服饰和动作从本场提取，不预设剧情。
export const styles: Record<StyleTemplate, { look: string; camera: string }> = {
  narration: { look: '写实叙事电影，自然肤质，细腻胶片质感', camera: '焦点跟随动作主体，保留细微表情' },
  'motion-comic': { look: '二维动态漫画，清晰墨线，分层色块，单幅全屏构图', camera: '前后景视差随镜头变化，轮廓稳定' },
  commentary: { look: '纪实影像，真实材质和自然色彩', camera: '主体和关键物件清楚可辨，运镜克制' },
  xianxia: { look: '东方仙侠电影，水墨层次与真实材质结合', camera: '空间层次清楚，视线和动作方向连贯' },
};

export function referencePrompt(project: VideoProject, asset: AssetCard) {
  if (!asset.description.trim()) throw new Error('缺少外观或场景描述，请先核对资产卡');
  return [
    styles[project.style].look,
    asset.kind === 'character'
      ? '单人角色定妆照，人物面向镜头略侧身，五官和服装清晰，放松站姿，干净中性背景'
      : '无人场景全景，清楚展示空间关系和固定陈设，保留主体活动空间',
    asset.description, asset.kind === 'scene' ? asset.lightingSpec : '',
    '单幅画面，无排版文字、标记或拼图。',
  ].filter(Boolean).join('。');
}
