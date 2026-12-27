import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
  openDb, migrate, createProject, splitText, buildPrompts, getProject, listJobsByProject,
  listSegmentsByProject, listSegmentVersions, transitionSegmentStatus, transitionProjectStatus,
  updateJob, updateSegment, getSegment, createAsset, updateAsset, estimateProjectCost,
} from '@pivideo/runtime';
import { editPlan, enqueue, confirmReference } from '../src/generation';
import { allowedMedia, publicMedia } from '../src/media';
import { STORAGE_DIR } from '@pivideo/runtime';
import { resolve } from 'node:path';

async function setup(t: TestContext) {
  const env = process.env;
  process.env = { ...env, LLM_MOCK_MODE:'true', VIDEO_PROVIDER:'mock', QUALITY_TIER:'prod' };
  const db = openDb(':memory:');
  t.after(() => { process.env = env; db.close(); });
  migrate(db);
  const {id} = createProject(db,{title:'测试',style:'narration',aspectRatio:'9:16',
    novelSource:{rawText:'她低声说：“慢点。”\n他停了下来。',chapterIds:[]}});
  await splitText(db,id);
  await buildPrompts(db,id);
  const [a,b] = listSegmentsByProject(db,id);
  return {db,id,a,b};
}

test('样片、批量、重做都入队，不因重复点击跳到第二段，不因错误版本误提交', async t=>{
  const {db,id,a,b} = await setup(t);
  const [sample] = enqueue(db,{projectId:id,sample:true});
  assert.equal(sample.provider,'mock');
  assert.equal(sample.status,'queued');
  assert.equal(sample.segmentId,a.id);
  assert.throws(()=>enqueue(db,{projectId:id,sample:true}));
  assert.equal(getSegment(db,b.id)?.status,'prompt_ready');
  transitionSegmentStatus(db,a.id,'submitted');
  transitionSegmentStatus(db,a.id,'succeeded');
  updateJob(db,sample.id,{status:'succeeded'});
  transitionProjectStatus(db,id,'reviewing');
  assert.throws(()=>enqueue(db,{segmentId:a.id,expectedVersion:0}),/版本/);
  assert.throws(()=>enqueue(db,{segmentId:a.id,prompt:{visual:'无对白'}}),/缺少原文对白/);
  assert.equal(getSegment(db,a.id)?.currentVersion,1);
  assert.deepEqual(listSegmentVersions(db,a.id),[]);
  assert.equal(getProject(db,id)?.status,'reviewing');
  const [job]=enqueue(db,{segmentId:a.id,expectedVersion:1,prompt:{visual:a.prompt!.visual+' 稳定运镜'}});
  assert.equal(job.priority,2);
  assert.equal(getSegment(db,a.id)?.currentVersion,2);
  assert.equal(getSegment(db,a.id)?.prompt?.subtitle,'慢点。');
  assert.equal(getSegment(db,a.id)?.promptV2,undefined);
  assert.equal(listSegmentVersions(db,a.id)[0].prompt?.visual,a.prompt?.visual);
  assert.throws(()=>enqueue(db,{segmentId:a.id}));
  assert.equal(listSegmentVersions(db,a.id).length,1);
  assert.deepEqual(enqueue(db,{projectId:id}).map(j=>j.segmentId),[b.id]);
  assert.equal(listJobsByProject(db,id).length,3);
});

test('修改分镜只失效本段，拒绝篡改时间和原文，已入队分镜不可编辑',async t=>{
  const {db,id,a,b}=await setup(t);
  const updated=editPlan(db,a.id,{shots:[{action:'她转头轻声说话',timeRange:'0-88s',sourceText:'她大声喊叫'}],
    characterNames:['青衣人']});
  assert.equal(updated.status,'draft');
  assert.equal(updated.prompt,undefined);
  assert.equal(updated.shots?.[0].sourceText,a.sourceText);
  assert.equal(updated.shots?.[0].timeRange,a.shots?.[0].timeRange);
  assert.deepEqual(getSegment(db,b.id),b);
  assert.throws(()=>enqueue(db,{projectId:id}));
  await buildPrompts(db,id);
  assert.match(getSegment(db,a.id)!.prompt!.visual,/轻声说话/);
  enqueue(db,{projectId:id});
  assert.throws(()=>editPlan(db,a.id,{shots:a.shots}));
  await assert.rejects(splitText(db,id),/不能覆盖/);
});

test('批量第二段非法时整批回滚，模拟分镜不得误投付费模型', async t=>{
  const {db,id,a,b}=await setup(t);
  process.env.VIDEO_PROVIDER='minimax';
  assert.throws(()=>enqueue(db,{projectId:id}),/模拟分镜/);
  process.env.VIDEO_PROVIDER='mock';
  updateSegment(db,b.id,{prompt:undefined});
  assert.throws(()=>enqueue(db,{projectId:id}));
  assert.equal(getProject(db,id)?.status,'planning');
  assert.equal(getSegment(db,a.id)?.status,'prompt_ready');
  assert.deepEqual(listJobsByProject(db,id),[]);
});

test('只映射交付媒体，拒绝库文件、工作文件和越界路径',()=>{
  assert.equal(publicMedia(resolve(STORAGE_DIR,'output/abc/final.mp4')),'/files/output/abc/final.mp4');
  assert.equal(publicMedia(resolve(STORAGE_DIR,'pivideo.db')),undefined);
  assert.equal(publicMedia(resolve(STORAGE_DIR,'videos/abc/.tmp.mp4')),undefined);
  assert.equal(allowedMedia('../outside.mp4'),undefined);
});

test('按句校正说话人后保留原文，选图仅重新编译相关镜头', async t=>{
  const {db,id,a,b} = await setup(t);
  const draft={characterNames:['林岚','沈青'],shots:[{action:'她抬手示意',speakers:['沈青']}]};
  assert.throws(()=>editPlan(db,a.id,{...draft,shots:[{action:'抬手',speakers:['路人']}]}),/出场人物/);
  editPlan(db,a.id,draft);
  await buildPrompts(db,id);
  assert.match(getSegment(db,a.id)!.prompt!.visual,/沈青 \(S1\).*慢点。/);
  const asset=createAsset(db,{projectId:id,kind:'character',name:'沈青',description:'黑衣'});
  const path='storage/images/actor/coat.jpg';
  updateAsset(db,asset.id,{candidateImages:[path]});
  assert.throws(()=>confirmReference(db,asset.id,'arbitrary.jpg'),/候选/);
  confirmReference(db,asset.id,path);
  assert.equal(getSegment(db,a.id)!.status,'draft');
  assert.deepEqual(getSegment(db,b.id),b);
  await buildPrompts(db,id);
  const updated=getSegment(db,a.id)!;
  assert.deepEqual(updated.prompt!.h3References,[path]);
  assert.equal(updated.sourceText,a.sourceText);
});

test('H3 预估无配置不报虚构金额，按长片倍率算成本，不改时长',t=>{
  const env=process.env;
  process.env={...env,MINIMAX_ESTIMATE_CNY_PER_SECOND:''};
  t.after(()=>{process.env=env;});
  const clips=[{estimatedSeconds:15},{estimatedSeconds:16}];
  assert.equal(estimateProjectCost('minimax',clips).unpriced,true);
  process.env.MINIMAX_ESTIMATE_CNY_PER_SECOND='0.1';
  const estimate=estimateProjectCost('minimax',clips);
  assert.equal(estimate.longSegments,1);
  assert.equal(estimate.totalSeconds,31);
  assert.equal(estimate.totalCost,4.7);
});
