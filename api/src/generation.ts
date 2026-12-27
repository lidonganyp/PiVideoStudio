import type { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  assertCoverage, assertPlan, assertVideoPrompt, checkH3Duration, createJob, getProject, getProviderByName, usesH3,
  dialogueLines, getAsset, getSegment, insertSegmentVersion, isMockImage, listSegmentsByProject, routeShot, STORAGE_DIR, transaction, updateAsset,
  transitionProjectStatus, transitionSegmentStatus, updateSegment, type Segment,
} from '@pivideo/runtime';

export function clipPath(segment: Segment) {
  return resolve(STORAGE_DIR, 'videos', segment.id, `v${segment.currentVersion}.mp4`);
}

/** 图片顺序写入 H3 提示词。选图与相关草稿失效必须一起提交。 */
export function confirmReference(db: DatabaseSync, id: string, path: unknown) {
  return transaction(db, () => {
    const asset = getAsset(db, id);
    if (!asset) return;
    if (getProject(db, asset.projectId)?.status !== 'planning') throw new Error('生成已经开始，参考图已锁定');
    if (typeof path !== 'string' || !asset.candidateImages.includes(path)) throw new Error('请从当前资产的候选图片中选择');
    const updated = updateAsset(db, id, { referenceImagePath: path, candidateImages: [] });
    if (asset.referenceImagePath !== path && (!isMockImage(path) ||
        (asset.referenceImagePath && !isMockImage(asset.referenceImagePath)))) {
      const where = asset.kind === 'character'
        ? 'EXISTS (SELECT 1 FROM json_each(character_names) WHERE value=?)'
        : 'instr(scene_summary, ?) > 0';
      db.prepare(`UPDATE video_segments SET status='draft', prompt_bundle=NULL, prompt_v2=NULL
        WHERE project_id=? AND status='prompt_ready' AND ${where}`).run(asset.projectId, asset.name);
    }
    return updated;
  });
}

function required(value: unknown, max = 500) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new Error(`请填写 1 至 ${max} 个字符`);
  }
  return value.trim();
}

/** 只改视觉安排。时间码、镜头对应的原文和版本由服务端持有。 */
export function editPlan(db: DatabaseSync, id: string, input: Record<string, unknown>) {
  return transaction(db, () => {
    const seg = getSegment(db, id);
    if (!seg || !['draft', 'prompt_ready'].includes(seg.status) ||
      !['planning', 'reviewing','failed'].includes(getProject(db, seg.projectId)?.status ?? '')) {
      throw new Error('仅可修改尚未提交的分镜');
    }
    const shots = input?.shots;
    const names = input?.characterNames ?? seg.characterNames;
    if (!Array.isArray(names) || !Array.isArray(shots) || shots.length !== (seg.shots?.length || 1)) {
      throw new Error('角色或镜头数不正确，请刷新后再修改');
    }
    const characterNames = [...new Set(names.map(n => required(n, 80)))];
    const changed = characterNames.join('、') !== seg.characterNames.join('、');
    function speakersFor(i: number, requested: unknown) {
      const original = seg!.shots?.[i];
      const prior = original?.speakers;
      if (requested === undefined) return prior?.map(name => characterNames.includes(name) ? name : '');
      const count = dialogueLines(original?.sourceText ?? (i ? '' : seg!.sourceText)).length;
      if (!Array.isArray(requested) || requested.length !== count) throw new Error('说话人数与原文对白不符');
      return requested.map((name, n) => {
        if (changed && name === prior?.[n] && !characterNames.includes(name)) return '';
        if (name !== '' && !characterNames.includes(name)) throw new Error('说话人必须是本段出场人物');
        return name;
      });
    }
    const next = updateSegment(db, id, {
      sceneSummary: required(input.sceneSummary ?? seg.sceneSummary),
      event: required(input.event ?? seg.event), characterNames,
      characterState: changed || shots.some((shot, i) => shot?.action !== seg.shots?.[i].action)
        ? '' : seg.characterState, axisLock: changed ? '' : seg.axisLock,
      shots: shots.map((shot, i) => ({
        ...(seg.shots?.[i] ?? { shotNo: 1, timeRange: `0-${seg.estimatedSeconds}s`,
          shotType: '中景', cameraMovement: '固定', sourceText: seg.sourceText }),
        action: required(shot?.action), speakers: speakersFor(i, shot?.speakers),
      })),
      prompt: undefined, promptV2: undefined,
    })!;
    assertPlan(next);
    return transitionSegmentStatus(db, id, 'draft');
  });
}

function revise(db: DatabaseSync, seg: Segment, input: unknown) {
  if (!['succeeded','rejected','failed'].includes(seg.status) || !seg.prompt) {
    throw new Error('仅可重做已生成、退回或失败的片段');
  }
  const revised = input !== undefined;
  const visual = revised ? required((input as { visual?: string })?.visual, 24000) : seg.prompt.visual;
  insertSegmentVersion(db, {
    segmentId: seg.id, version: seg.currentVersion, prompt: seg.prompt,
    videoPath: existsSync(clipPath(seg)) ? clipPath(seg) : undefined,
  });
  if (revised) {
    // 自定义提示词不再对应结构化模块，避免审核台展示已经失效的内容。
    updateSegment(db, seg.id, { prompt: { ...seg.prompt, visual }, promptV2: undefined });
  }
  db.prepare('UPDATE video_segments SET current_version = current_version + 1 WHERE id = ?').run(seg.id);
  if (seg.status === 'succeeded') transitionSegmentStatus(db, seg.id, 'rejected');
  return getSegment(db, seg.id)!;
}

type Request = { projectId: string; sample?: boolean; draft?: boolean } |
  { segmentId: string; expectedVersion?: number; prompt?: unknown; draft?: boolean };

/** 先校验整批，再原子入队。事务中没有网络请求，三种入口共享同一个供应商选择。 */
export function enqueue(db: DatabaseSync, input: Request) {
  return transaction(db, () => {
    const retry = 'segmentId' in input;
    const target = retry ? getSegment(db, input.segmentId) : undefined;
    const projectId = retry ? target?.projectId : input.projectId;
    const project = projectId && getProject(db, projectId);
    if (!projectId || !project) throw new Error('找不到项目或分镜');
    if (!['planning','reviewing','segment_generating','failed'].includes(project.status)) {
      throw new Error('项目正在处理或已完成，请刷新后重试');
    }
    // 样片和重做只需整章的原文映射，不反序列化其余数百段的镜头、提示词和参考图。
    const batch = !retry && !input.sample ? listSegmentsByProject(db, projectId) : undefined;
    const all = batch ?? db.prepare(`SELECT id,status,source_text AS sourceText FROM video_segments
      WHERE project_id=? ORDER BY seq_order`).all(projectId) as Pick<Segment, 'id' | 'status' | 'sourceText'>[];
    assertCoverage(project.novelSource.rawText, all);
    if (retry && input.expectedVersion !== undefined && target?.currentVersion !== input.expectedVersion) {
      throw new Error('分镜版本已更新，请刷新后核对新视频');
    }
    const ready = retry ? [revise(db, target!, input.prompt)]
      : (batch ?? [getSegment(db, all[0].id)!]).filter(s => ['prompt_ready', 'failed'].includes(s.status));
    if (!ready.length) throw new Error('没有可提交的分镜，请先检查生成进度和提示词');
    if (!retry && all.some(s => s.status === 'draft')) throw new Error('请先为未完成的分镜生成提示词');
    if (project.status === 'failed') transitionProjectStatus(db, projectId, 'reviewing');
    transitionProjectStatus(db, projectId, 'segment_generating');
    const checked = new Set<string>();
    return ready.map(seg => {
      assertPlan(seg);
      assertVideoPrompt(seg);
      const { provider, model } = routeShot(input.draft ? 'draft' : seg.shotClass);
      if (provider !== 'mock' && seg.shots?.some(s => s.simulated)) {
        throw new Error('模拟分镜不能用于付费生成。请关闭 LLM_MOCK_MODE 后按原文重新拆分。');
      }
      if (usesH3(provider, model)) checkH3Duration(seg.estimatedSeconds);
      if (!checked.has(model)) {
        getProviderByName(provider, model);
        checked.add(model);
      }
      transitionSegmentStatus(db, seg.id, 'queued');
      return createJob(db, {
        projectId, segmentId: seg.id, kind: 't2v', provider, providerModel: model,
        priority: retry ? 2 : seg.status === 'failed' ? 1 : 0,
      });
    });
  });
}
