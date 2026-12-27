import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { after } from 'node:test';

const root = mkdtempSync(resolve(tmpdir(), 'pivideo-h3-'));
process.env.PIVIDEO_STORAGE_DIR = root;
after(() => rmSync(root, {recursive:true, force:true}));
const {
  openDb, migrate, createProject, createAsset, splitText, buildPrompts, getSegment, listSegmentsByProject,
  assertVideoPrompt, buildVideoInput, MiniMaxProvider, MiniMaxImageProvider, checkH3Duration, referencePrompt,
  callLLMAsJSON,
} = await import('../src/index');

function setup(t: TestContext) {
  const env = process.env;
  process.env = { ...env, LLM_MOCK_MODE:'false', VIDEO_PROVIDER:'minimax', MINIMAX_MODEL:'MiniMax-H3',
    MINIMAX_API_KEY:'offline', MINIMAX_BASE_URL:'https://provider.invalid/', MINIMAX_RESOLUTION:'1080P',
    LLM_BASE_URL:'https://llm.invalid', LLM_API_KEY:'offline', ENABLE_FIRST_FRAME_CHAIN:'true',
    MINIMAX_ALLOW_LONG:'false', PIVIDEO_WEB_URL:'http://localhost:5173' };
  const db = openDb(':memory:');
  migrate(db);
  t.after(() => { db.close(); process.env = env; });
  return db;
}

const block = {
  sceneSummary:'雨巷，清晨', characterNames:['林岚','沈青'], event:'林岚叫住沈青',
  shots:[
    { endUnit:1, seconds:2, action:'林岚在巷口叫住沈青', speakers:['沈青'] },
    { endUnit:2, seconds:3, action:'沈青应声停步', speakers:['沈青'] },
    { endUnit:3, seconds:3, action:'她接过红伞' },
  ],
};
const rawText = '林岚低声说：“等等！”\n他回答：“怎么了？”\n林岚没有接过红伞。';

test('H3 逐镜只说一次原话，原文署名优先，代词可归人，否定动作不反转，图片与首帧共用', async t => {
  const db = setup(t);
  const {id} = createProject(db, {title:'雨',style:'narration',aspectRatio:'9:16',novelSource:{chapterIds:[],rawText}});
  const fetch = t.mock.method(globalThis, 'fetch', async (url, init) => {
    const body = JSON.parse(init.body);
    if (String(url).startsWith('https://llm.invalid')) {
      assert.match(body.messages[0].content,/15 秒/);
      return Response.json({choices:[{message:{content:JSON.stringify({segments:[block]})}}]});
    }
    assert.equal(url,'https://provider.invalid/v2/video_generation');
    assert.equal(body.resolution,'1080p');
    assert.equal(body.generate_audio,true);
    assert.equal(body.context_ir_enabled,false);
    assert.equal(body.fast_mode,false);
    assert.equal(body.duration,8);
    assert.equal(init.headers['Idempotency-Key'],'bill-once');
    assert.deepEqual(body.content.map(item=>item.role),['reference_image','reference_image','reference_image','first_frame',undefined]);
    assert.match(body.content[0].image_url.url,/lin\.jpg/);
    assert.match(body.content[1].image_url.url,/shen\.jpg/);
    assert.match(body.content[2].image_url.url,/alley\.png/);
    assert.equal(body.content[3].image_url.url,'data:image/png;base64,cG5n');
    assert.equal(body.content[4].text,visual);
    return Response.json({task_id:'123'});
  });
  await splitText(db,id);
  for (const [name,file,kind] of [['沈青','shen.jpg','character'],['林岚','lin.jpg','character'],
      ['雨巷','alley.png','scene'],['码头','other.jpg','scene']] as const) {
    createAsset(db,{projectId:id,kind,name,description:name,referenceImagePath:'https://cdn.invalid/'+file});
  }
  await buildPrompts(db,id);
  const [s]=listSegmentsByProject(db,id);
  const visual = s.prompt!.visual;
  assert.equal(getSegment(db,s.id)?.promptV2?.finalPrompt, visual);
  assert.match(visual,/图片1只参考林岚.*图片2只参考沈青.*图片3只参考雨巷/);
  assert.match(visual,/林岚 \(S1\) 低声说 <d>\[Chinese\] 等等！<\/d>/);
  assert.match(visual,/沈青 \(S2\) 说 <d>\[Chinese\] 怎么了？<\/d>/);
  assert.equal(visual.split('等等！').length,2);
  assert.match(visual,/林岚没有接过红伞/);
  assert.doesNotMatch(visual,/她接过红伞|码头|NEGATIVE|4K/);
  assert.match(visual,/overall_soundscape: .*\n\nnon_diegetic_music: N\/A$/);
  for (const v of [visual.replace('等等！','等会！'),visual+'<d>新增</d>',visual.replace('[Shot 2]','')]) {
    assert.throws(()=>assertVideoPrompt({...s,prompt:{...s.prompt!,visual:v}}));
  }
  const input = buildVideoInput(db,s,{id:'bill-once',provider:'minimax',providerModel:'MiniMax-H3'});
  const dir = resolve(root,'videos','last');
  mkdirSync(dir,{recursive:true});
  const firstFramePath = resolve(dir,'last.png');
  writeFileSync(firstFramePath,'png');
  assert.deepEqual(await new MiniMaxProvider().submit({...input,firstFramePath}),{providerJobId:'123'});
  assert.equal(fetch.mock.callCount(),2);
});

test('H3 先核验时长、分辨率、内联图片及数量，无效参数不发请求',async t=>{
  setup(t);
  const fetch=t.mock.method(globalThis,'fetch',async()=>{throw new Error('不可访问外部服务')});
  const video=new MiniMaxProvider();
  const input={segmentId:'id',estimatedSeconds:10,prompt:'test',aspectRatio:'16:9'};
  await assert.rejects(video.submit({...input,estimatedSeconds:16}),/加倍/);
  await assert.rejects(video.submit({...input,referencePaths:Array(10).fill('https://cdn.invalid/1.png')}),/9 张/);
  await assert.rejects(video.submit({...input,firstFramePath:'storage/../secret.png'}),/路径/);
  process.env.MINIMAX_ALLOW_LONG='true';
  assert.doesNotThrow(()=>checkH3Duration(16));
  assert.throws(()=>checkH3Duration(16,'2K'),/15 秒/);
  assert.throws(()=>checkH3Duration(6.5),/整秒/);
  process.env.MINIMAX_RESOLUTION='4K';
  assert.throws(()=>new MiniMaxProvider(),/RESOLUTION/);
  assert.equal(fetch.mock.callCount(),0);
});

test('H3-Image 生成真实比例单人定妆照与无人场景，提交走异步 v2 格式', async t=>{
  const db=setup(t);
  const project=createProject(db,{title:'雨',style:'motion-comic',aspectRatio:'9:16',novelSource:{chapterIds:[]}});
  const actor=createAsset(db,{projectId:project.id,kind:'character',name:'林岚',description:'短发'});
  const prompt=referencePrompt(project,actor);
  assert.match(prompt,/二维.*单人.*短发/);
  assert.match(referencePrompt(project,{...actor,kind:'scene',description:'雨巷'}),/无人场景.*雨巷/);
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    assert.equal(url,'https://provider.invalid/v2/image_generation');
    const body=JSON.parse(init.body);
    assert.equal(body.size,'1440x2560');
    assert.equal(body.enhance_prompt,false);
    assert.equal(body.prompt,prompt);
    assert.equal(body.aspect_ratio,undefined);
    assert.match(init.headers['Idempotency-Key'],/^[0-9a-f-]{36}$/);
    return Response.json({task_id:'image1'});
  });
  const image = new MiniMaxImageProvider();
  assert.equal((await image.submit({assetId:actor.id,prompt,aspectRatio:project.aspectRatio})).providerJobId,'image1');
  image.release('image1');
});

test('H3 超出时长时只修正规划一次，JSON 外围标记无需重发',async t=>{
  const db=setup(t);
  const {id}=createProject(db,{title:'雨',style:'xianxia',aspectRatio:'16:9',novelSource:{chapterIds:[],rawText}});
  let count=0;
  t.mock.method(globalThis,'fetch',async (_url,init)=>{
    const input=JSON.parse(init.body);
    count++;
    if (count===2) assert.match(input.messages[0].content,/上次校验失败.*15 秒/);
    const shots=block.shots.map(s=>({...s,seconds:count===1?6:4}));
    const content='```json\n'+JSON.stringify({segments:[{...block,shots}]})+'\n```';
    return Response.json({choices:[{message:{content}}]});
  });
  await splitText(db,id);
  assert.equal(count,2);
  const [s]=listSegmentsByProject(db,id);
  assert.equal(s.estimatedSeconds,12);
  assert.equal(s.sourceText,rawText);
  assert.deepEqual(s.shots?.[0].speakers,['林岚']);
});

test('JSON 解析失败最多重试一次，HTTP 错误不会重复调用模型', async t=>{
  setup(t);
  const bad=t.mock.method(globalThis,'fetch',async()=>Response.json({choices:[{message:{content:'malformed'}}]}));
  const query={system:'仅返回 JSON',user:'原文'};
  await assert.rejects(callLLMAsJSON(query),/重试后/);
  assert.equal(bad.mock.callCount(),2);
  bad.mock.mockImplementation(async()=>new Response(null,{status:429}));
  await assert.rejects(callLLMAsJSON(query),/429/);
  assert.equal(bad.mock.callCount(),3);
});
