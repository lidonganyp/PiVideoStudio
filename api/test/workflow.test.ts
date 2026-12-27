import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

// 真实 HTTP、两个独立 Node 进程、隔离 SQLite 和本地 FFmpeg。永远不读取现有项目数据。
test('小说到成片，重复提交、过期审核、字幕、ZIP、断点读取和数据库隔离', { timeout: 60_000 }, async t => {
  const storage = mkdtempSync(resolve(tmpdir(), 'pivideo-flow-'));
  const children: ChildProcess[] = [];
  t.after(async () => {
    await Promise.all(children.map(async child => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child,'exit');
      child.kill();
      await exited;
    }));
    rmSync(storage,{recursive:true,force:true});
  });
  function start(pkg: string) {
    const child = spawn(process.execPath, ['--import','tsx','src/index.ts'], {
      cwd: fileURLToPath(new URL(`../../${pkg}/`,import.meta.url)), windowsHide:true,
      env: { ...process.env, PORT:'0', PIVIDEO_HOST:'127.0.0.1', PIVIDEO_STORAGE_DIR:storage,
        PIVIDEO_DB_PATH:resolve(storage,'db.sqlite'), LLM_MOCK_MODE:'true', VIDEO_PROVIDER:'mock',
        IMAGE_PROVIDER:'mock', SUBTITLE_BURN:'off', FADE_DURATION:'0', BGM_PATH:'', QC_VISION_LLM:'false' },
    });
    children.push(child);
    child.stderr.on('data',data=>process.stderr.write(data));
    return child;
  }
  const api = start('api');
  const base = await new Promise<string>((accept,reject) => {
    api.once('exit',()=> reject(new Error('API 启动失败')));
    api.stdout.on('data',chunk => {
      const match = String(chunk).match(/http:\/\/127\.0\.0\.1:\d+/);
      if (match) accept(match[0]);
    });
  });
  async function post(path:string, data?:unknown, expected=200) {
    const response = await fetch(base+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data)});
    const result = await response.json();
    assert.equal(response.status,expected,JSON.stringify(result));
    return result;
  }
  const text = '她开口：“别走！”';
  const p = await post('/api/projects',{title:'离线测试',rawText:text},201);
  const path = '/api/projects/'+p.id;
  const [summary] = await (await fetch(base+'/api/projects?summary=1')).json();
  assert.equal(summary.novelSource,undefined);
  await post(path+'/analyze-story');
  await post(path+'/adapt-screenplay');
  const [seg] = (await post(path+'/split')).segments;
  assert.equal(seg.sourceText,text);
  await post(path+'/build-prompts');
  await post(path+'/compose',undefined,400);
  await post(path+'/generate-sample');
  await post(path+'/generate-sample',undefined,409);
  start('worker');
  async function waitJob(kind:string) {
    for (let i=0;i<150;i++) {
      const jobs = await (await fetch(base+path+'/jobs')).json();
      const job = jobs.find((j:{kind:string})=>j.kind===kind);
      assert.notEqual(job?.status,'failed',job?.error);
      if (job?.status==='succeeded') return job;
      await delay(150);
    }
    assert.fail('任务执行超时 '+kind);
  }
  const job = await waitJob('t2v');
  assert.deepEqual(await (await fetch(base+path+'/segments?summary=1')).json(),
    [{ id:seg.id, status:'succeeded', currentVersion:1 }]);
  assert.deepEqual(await (await fetch(base+path+'/jobs?latest=1')).json(),[job]);
  assert.equal(job.resultPath,`/files/videos/${seg.id}/v1.mp4`);
  const approval = '/api/segments/'+seg.id+'/approve';
  await post(approval,{expectedVersion:2},409);
  await post(approval,{expectedVersion:1});
  const archive = await fetch(base+path+'/export',{method:'POST'});
  assert.equal(archive.status,200);
  assert.ok(Buffer.from(await archive.arrayBuffer()).includes(Buffer.from('segment-001.mp4')));
  await post(path+'/compose');
  await waitJob('compose');
  const final = await (await fetch(base+path)).json();
  assert.equal(final.status,'done');
  const partial = await fetch(base+final.finalVideoUrl,{headers:{Range:'bytes=0-15'}});
  assert.equal(partial.status,206);
  assert.equal((await partial.arrayBuffer()).byteLength,16);
  assert.equal((await fetch(base+'/files/db.sqlite')).status,404);
  const srt = readFileSync(resolve(storage,'output',p.id,'subtitles.srt'),'utf8');
  assert.match(srt,/别走！/);
  assert.equal(await (await fetch(base+final.subtitleUrl)).text(),srt);
  const info = JSON.parse(execFileSync('ffprobe',['-v','error','-show_entries','stream=width,height,codec_type','-of','json',
    resolve(storage,'output',p.id,'final.mp4')],{encoding:'utf8'}));
  assert.ok(info.streams.some((v:{width:number;height:number})=>v.width===1080 && v.height===1920));
});
