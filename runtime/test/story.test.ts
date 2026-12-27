import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import {
  openDb, migrate, createProject, getProject, updateProject, splitText, buildPrompts,
  listSegmentsByProject, createAsset, updateSegment, assertCoverage, assertTimeline,
  assertVideoPrompt, dialogueCues, dialogueLines, sourceUnits, buildVideoInput, getProviderByName, routeShot,
  adaptScreenplay, extractAssets, getAsset, STYLES,
} from '../src/index';

const raw = '林岚低声说：“等等！”\n沈青答道：「好。」\n她没有接过那把红伞。';
function fixture(t: TestContext, rawText = raw) {
  const db = openDb(':memory:');
  migrate(db);
  migrate(db);
  const project = createProject(db, {
    title: '雨', aspectRatio: '9:16', style: 'narration', novelSource: { rawText, chapterIds: [] },
  });
  const { id } = project;
  const env = process.env;
  process.env = { ...env, LLM_MOCK_MODE: 'false', LLM_BASE_URL: 'https://llm.invalid', LLM_API_KEY: 'offline' };
  t.after(() => { db.close(); process.env = env; });
  return { db, id, project, read: () => listSegmentsByProject(db, id) };
}

const blocks = [{
  sceneSummary: '雨巷，黄昏', event: '林岚叫住沈青', characterNames: ['林岚', '沈青'],
  shots: [{ endUnit: 1, seconds: 3, action: '林岚抬头叫住沈青' }, { endUnit: 2, seconds: 2, action: '沈青回头应答' }],
}, {
  sceneSummary: '雨巷，黄昏', event: '林岚未接伞', characterNames: ['林岚'],
  shots: [{ endUnit: 3, seconds: 5, action: '伞仍在沈青手中' }],
}];

function response(payload: unknown) {
  return Response.json({ choices: [{ message: { content: JSON.stringify(payload) } }] });
}

test('逐字保留换行、重复句、标点、单字和多句对白，排除明确的内心独白与招牌', () => {
  const text = ' \r\n甲说：“走。快！”\r\n乙说：「走。」\n乙说：「走。」他心想：“不能走。”门上写着“出口”。';
  const units = sourceUnits(text);
  assert.equal(units.join(''), text);
  assert.deepEqual(dialogueLines(text), ['走。快！','走。','走。']);
  assert.deepEqual(dialogueLines('沈青（低声）：走！\n林岚（高声）：回头！'), ['走！','回头！']);
  assert.deepEqual(dialogueCues('沈青（低声）：走！\n林岚（高声）：回头！',['沈青','林岚']).map(x=>x.speaker),['沈青','林岚']);
  assert.equal(dialogueCues('林岚对沈青说：“站住。”',['沈青','林岚'])[0].speaker,'林岚');
  assert.equal(sourceUnits('林岚说：“等一下！”沈青说：“好。”').length,2);
  assert.throws(() => assertCoverage('甲乙', [{sourceText:'乙甲'}]));
  assert.throws(() => assertCoverage('她没有开门。', [{sourceText:'她终于开门。'}]));
  assert.throws(() => assertTimeline([{timeRange:'1-5s', action:'开门'}] as never, 5));
});

test('镜头与原文绑定，场景、角色、时码、声音与模板在四种风格下一致，构建不再访问模型', async t => {
  const { db, project, id, read } = fixture(t);
  process.env.VIDEO_PROVIDER = 'seedance';
  const fetch = t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const request = JSON.parse(init.body);
    assert.deepEqual(JSON.parse(request.messages[1].content).units.map(u => u.text), sourceUnits(raw));
    return response({segments: blocks});
  });
  updateProject(db, id, {novelSource:{...project.novelSource, screenplay: {
    scenes:[{sourceText:'场外剧情', content:'绝不拍摄的剧本改写'}] as never,
  }}});
  await splitText(db,id);
  const [first, second] = read();
  assert.equal(first.sourceText + second.sourceText, raw);
  assert.deepEqual(first.shots?.map(s => s.timeRange), ['0-3s','3-5s']);
  createAsset(db,{projectId:id,kind:'scene', name:'海边',description:'游艇',referenceImagePath:'wrong.jpg'});
  createAsset(db,{projectId:id,kind:'scene', name:'雨巷',description:'青砖',lightingSpec:'3200K'});
  createAsset(db,{projectId:id,kind:'character',name:'林岚',description:'短发',referenceImagePath:'portrait.png'});
  for (const style of STYLES) {
    updateProject(db,id,{style});
    db.exec("UPDATE video_segments SET status='draft'");
    await buildPrompts(db,id);
    const [s, next] = read();
    const { modules, finalPrompt } = s.promptV2!;
    assert.match(modules.activeReferences, /林岚（短发）.*沈青/);
    assert.match(modules.lighting, /3200K/);
    assert.doesNotMatch(finalPrompt,/游艇|场外剧情/);
    assert.match(modules.audio, /\[0-3s\]「等等！」.*\[3-5s\]「好。」/);
    assert.equal(s.prompt?.subtitle,'等等！\n好。');
    assert.equal(s.prompt?.narration,'');
    assert.match(next.prompt!.narration,/没有接过/);
    assert.equal(finalPrompt,s.prompt?.visual);
    assert.equal(finalPrompt.split(s.prompt!.globalQualitySuffix!).length,2);
    const input = buildVideoInput(db,s);
    assert.equal(input.prompt,finalPrompt);
    assert.equal(input.referenceImagePath,'portrait.png');
    assert.equal(input.aspectRatio,'9:16');
    assert.throws(() => assertVideoPrompt({...s,prompt:{...s.prompt!,visual:finalPrompt.replace('[3-5s]「好。」','[3-5s]「Okay」')}}));
  }
  assert.equal(fetch.mock.callCount(),1);
});

test('模型漏拍、倒序和同长度改写均不能覆盖已有成果，失败回到规划态，可以重试', async t => {
  const {db,id,read} = fixture(t);
  let model: unknown = { segments: blocks };
  const fetch = t.mock.method(globalThis,'fetch', async () => response(model));
  await splitText(db,id);
  const original = read();
  model = {segments: [blocks[0]]};
  await assert.rejects(splitText(db,id), /末镜/);
  assert.equal(fetch.mock.callCount(),3);
  assert.equal(getProject(db,id)?.status,'planning');
  model = {segments:[blocks[0],blocks[0]]};
  await assert.rejects(splitText(db,id), /编号/);
  model = {scenes:[{characters:[],sourceText:raw.replace('没有','已经'),content:'已经接过伞'}]};
  await assert.rejects(adaptScreenplay(db,id),/逐字/);
  assert.deepEqual(read(),original);
  updateSegment(db,original[1].id,{shots:[]});
  await assert.rejects(buildPrompts(db,id),/缺少/);
  assert.deepEqual(read().map(s=>s.status),['draft','draft']);
});

test('长章节按有界段落规划，后续组继承状态，不带上一组情节；失败不清空已选参考图', async t => {
  const {db,id,read} = fixture(t,'甲停下。'.repeat(29));
  const fetch = t.mock.method(globalThis,'fetch', async (_url,init) => {
    const input = JSON.parse(JSON.parse(init.body).messages[1].content);
    if (input.units.length === 1) assert.equal(input.previous.state,'站立');
    return response({segments: input.units.map(u=>({...blocks[0],characterState:'站立',
      shots:[{endUnit:u.id,seconds:5,action:'停下'}]}))});
  });
  await splitText(db,id);
  assert.equal(fetch.mock.callCount(),2);
  assert.equal(read().length,29);
  const asset = createAsset(db,{projectId:id,kind:'character',name:'甲',description:'白衣',referenceImagePath:'selected.jpg'});
  fetch.mock.mockImplementation(async ()=>response({characters:[],scenes:[]}));
  await assert.rejects(extractAssets(db,id),/有效资产/);
  assert.deepEqual(getAsset(db,asset.id),asset);
  assert.equal(getProject(db,id)?.status,'planning');
});

test('供应商路由与画幅遵循项目设置，真实请求由替身接收', async t => {
  fixture(t);
  process.env.VIDEO_PROVIDER = 'mock';
  process.env.QUALITY_TIER = 'prod';
  assert.equal(routeShot().provider,'mock');
  Object.assign(process.env,{SEEDANCE_API_KEY:'test',MINIMAX_API_KEY:'test'});
  for (const provider of ['minimax','seedance']) {
    process.env.VIDEO_PROVIDER = provider;
    const route = routeShot('performance');
    assert.equal(route.provider,provider);
    const fetch = t.mock.method(globalThis,'fetch',async (_url,init)=>{
      const body = JSON.parse(init.body);
      assert.equal(body.ratio,'9:16');
      assert.equal(body.duration,12);
      assert.equal(body.content[0].image_url.url,'https://images.invalid/portrait.png');
      assert.equal(body.content[1].text,'原文');
      return Response.json({id:'job'});
    });
    await getProviderByName(provider,route.model).submit({segmentId:'seg',aspectRatio:'9:16',prompt:'原文',
      estimatedSeconds:12,referenceImagePath:'https://images.invalid/portrait.png'});
    assert.equal(fetch.mock.callCount(),1);
    fetch.mock.restore();
  }
});
