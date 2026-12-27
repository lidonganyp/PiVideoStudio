import type { DatabaseSync } from 'node:sqlite';
import { getProject, listAssetsByProject, listSegmentsByProject, transaction, transitionProjectStatus } from '../store';
import { STYLES, type AssetCard, type PromptBundle, type PromptBundleV2, type Segment, type VideoProject } from '../types';
import { assertCoverage, assertPlan, dialogueLines, speechSeconds } from '../splitter/source';
import { assertVideoPrompt, sceneFor } from '../providers/input';
import { h3Preview } from '../providers/router';
import { bindImages, h3Timeline } from './h3';
import { styles } from './styles';
export { referencePrompt } from './styles';

const quality = '人物面容、衣着和道具归属保持连续，画面不叠加字幕或标识。';
const negative = 'subtitles, captions, watermark, duplicated faces, extra limbs';

function prepare(project: VideoProject, assets: AssetCard[]) {
  if (!STYLES.includes(project.style)) throw new Error('不支持的画面风格');
  const cast = new Map<string, AssetCard>();
  const scenes: AssetCard[] = [];
  for (const a of assets) {
    if (a.kind === 'scene') scenes.push(a);
    else if (!cast.has(a.name)) cast.set(a.name, a);
  }
  const profile = project.novelSource.storyProfile;
  const anchors = new Map(profile?.characters.map(c => [c.name, c.visualAnchor]));
  return { cast, scenes, anchors, style: styles[project.style], h3: h3Preview() };
}

function sentences(...parts: (string | undefined)[]) {
  return [...new Set(parts.filter(Boolean).map(p => p!.trim().replace(/。+$/u, '')))].join('。') + '。';
}

/** 只把供应商需要的可拍摄内容发给模型。模块用于本地预览和修订。 */
function render(project: VideoProject, seg: Segment, context: ReturnType<typeof prepare>) {
  assertPlan(seg);
  const { cast, scenes, anchors, style, h3 } = context;
  const shots = seg.shots!;
  const first = shots[0];
  const scene = sceneFor(seg, scenes);
  const people = seg.characterNames.map(name => cast.get(name));
  const appearance = seg.characterNames.map((name, i) => {
    const desc = people[i]?.description || anchors.get(name);
    return desc ? `${name}（${desc}）` : name;
  }).join('、');
  const lines = dialogueLines(seg.sourceText);
  const utterances = shots.every(s => s.sourceText)
    ? shots.flatMap(s => dialogueLines(s.sourceText!).map(line => `[${s.timeRange}]「${line}」`))
    : lines.map(line => `「${line}」`);
  const ambience = scene?.audioSpec || '保留现场底噪，动作声与画面同步';
  const sound = sentences(ambience, lines.length ? '仅发言者按原话同步口型，环境声低于人声' : '无人说话', '无解说');
  const audio = sound + utterances.join(' ');
  const timeline = h3 ? h3Timeline(seg) : shots.map(s => {
    const lens = [s.shotType, s.cameraMovement, s.fov].filter(Boolean).join('，');
    return `${s.timeRange} [${lens}] ${s.action}` + (s.sourceText ? '（事实依据 ' + JSON.stringify(s.sourceText) + '）' : '');
  });
  const modules: PromptBundleV2['modules'] = {
    sceneContext: sentences(project.novelSource.storyProfile?.worldSetting, seg.sceneSummary, seg.emotion),
    activeReferences: appearance || '只拍本场可见主体',
    locationMap: scene?.description || seg.sceneSummary,
    firstFrameBlocking: seg.axisLock || '保持视线与运动方向连贯',
    formatMode: `${project.aspectRatio}，${seg.estimatedSeconds} 秒，${shots.length} 个镜头`,
    optics: first.fov || '对焦动作主体',
    camera: style.camera,
    actionTimeline: timeline.join('\n'),
    physics: seg.characterState || '动作受力自然',
    lighting: scene?.lightingSpec || '光源方向连续',
    audio,
    style: style.look,
  };
  const intro = sentences(style.look, project.aspectRatio === '9:16' ? '竖构图' : '横构图',
    modules.sceneContext, scene?.description, scene?.lightingSpec, appearance, seg.axisLock, style.camera);
  const images = h3 ? bindImages(people, scene) : undefined;
  let finalPrompt: string;
  if (h3) {
    timeline[0] = timeline[0].replace('[Shot 1] ', () => '[Shot 1] ' + intro);
    const ending = seg.characterState && !/[“「『"]/.test(seg.characterState) &&
      !/没有|没能|并未|拒绝|不肯/.test(seg.sourceText) ? '收镜时' + seg.characterState + '。' : '';
    finalPrompt = images!.instructions + [
      'integrated_multimodal_description: ' + timeline.join(' ') + ' ' + ending + quality,
      'overall_soundscape: ' + sound,
      'non_diegetic_music: N/A',
    ].join('\n\n');
  } else {
    finalPrompt = [intro, modules.formatMode, quality,
      'ACTION TIMELINE: ' + modules.actionTimeline, 'AUDIO: ' + audio + '无配乐。',
      'NEGATIVE: ' + negative].join('\n\n');
  }
  const narration = lines.length ? '' : [seg.sourceText.trim(), seg.event]
    .find(text => text && speechSeconds(text) <= seg.estimatedSeconds) || '';
  const prompt: PromptBundle = {
    visual: finalPrompt, h3References: images?.paths, negative: h3 ? undefined : negative,
    narration, subtitle: lines.length ? lines.join('\n') : narration,
    camera: first.shotType + '，' + first.cameraMovement, shotType: first.shotType,
    cameraMovement: first.cameraMovement, continuity: seg.nextSceneHint,
    lipSync: lines.length ? 'speak' : 'none', soundDesign: audio, globalQualitySuffix: quality,
  };
  const promptV2: PromptBundleV2 = { modules, negative: prompt.negative ?? '', finalPrompt };
  assertVideoPrompt({ ...seg, prompt });
  return { prompt, promptV2 };
}

export function compilePrompt(project: VideoProject, seg: Segment, assets: AssetCard[]) {
  return render(project, seg, prepare(project, assets));
}

export async function buildPrompts(db: DatabaseSync, projectId: string): Promise<void> {
  transaction(db, () => {
    const project = getProject(db, projectId);
    if (!project || !['planning','reviewing','failed'].includes(project.status)) {
      throw new Error('项目正在处理或已结束，无法重建提示词');
    }
    const segments = listSegmentsByProject(db, projectId);
    assertCoverage(project.novelSource.rawText, segments);
    const drafts = segments.filter(s => s.status === 'draft');
    if (!drafts.length) return;
    if (project.status === 'failed') transitionProjectStatus(db, projectId, 'planning');
    const context = prepare(project, listAssetsByProject(db, projectId));
    const save = db.prepare(`UPDATE video_segments SET prompt_bundle=?, prompt_v2=?, status='prompt_ready'
      WHERE id=? AND status='draft'`);
    for (const segment of drafts) {
      const { prompt, promptV2 } = render(project, segment, context);
      save.run(JSON.stringify(prompt), JSON.stringify({ modules: promptV2.modules }), segment.id);
    }
  });
}
