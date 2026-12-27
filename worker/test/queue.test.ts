import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { QueryResult, VideoProvider } from '@pivideo/runtime';

const dir = mkdtempSync(resolve(tmpdir(), 'pivideo-queue-'));
process.env.PIVIDEO_STORAGE_DIR = dir;
process.env.ENABLE_FIRST_FRAME_CHAIN = 'false';
after(() => rmSync(dir, { recursive: true, force: true }));

const {
  openDb, migrate, createProject, createSegment, updateSegment, createJob, getJob,
  getSegment, getProject, updateJob, transitionProjectStatus, transitionSegmentStatus,
  claimVideoJobs, claimComposeJob, recoverStaleJobs, releaseJob, renewLease,
  DEFAULT_CONFIG, failVideoJob, selectNextBatch, getFirstFrameRef, createWorkerPoller, listJobsByProject,
} = await import('@pivideo/runtime');

function fixture(path = ':memory:') {
  const db = openDb(path);
  migrate(db);
  return db;
}

function project(db: DatabaseSync) {
  const p = createProject(db, {
    title: '测试', novelSource: { chapterIds: [], rawText: '风起。' },
    aspectRatio: '16:9', style: 'narration',
  });
  transitionProjectStatus(db, p.id, 'segment_generating');
  return p.id;
}

function enqueue(db: DatabaseSync, projectId: string, order = 1, priority = 0, provider = 'mock') {
  const { id: segmentId } = createSegment(db, {
    projectId, order, sourceText: '风起。', sceneSummary: '长街', characterNames: [],
    emotion: '平静', event: '风起。', estimatedSeconds: 5,
  });
  updateSegment(db, segmentId, { prompt: {
    camera: '固定', visual: '长街上吹起微风。', narration: '风起。', subtitle: '风起。',
  } });
  transitionSegmentStatus(db, segmentId, 'prompt_ready');
  transitionSegmentStatus(db, segmentId, 'queued');
  return createJob(db, { projectId, segmentId, kind: 't2v', provider, priority, providerModel: 'unit-test' });
}

function expire(db: DatabaseSync, id: string) {
  db.prepare('UPDATE video_jobs SET lease_until = 0 WHERE id = ?').run(id);
}

test('进度查询合并 t2v/i2v，按入队顺序取最新，保留非视频任务和原历史接口', t => {
  const db = fixture();
  t.after(() => db.close());
  const p = project(db);
  enqueue(db, project(db));
  const first = enqueue(db, p), second = enqueue(db, p, 2), orphan = enqueue(db, p, 3);
  updateJob(db, first.id, { status: 'failed' });
  const latest = createJob(db, { projectId: p, segmentId: first.segmentId, kind: 'i2v', provider: 'mock' });
  const image = createJob(db, { projectId: p, segmentId: second.segmentId, kind: 't2i', provider: 'mock' });
  const tts = createJob(db, { projectId: p, kind: 'tts', provider: 'edge-tts' });
  updateJob(db, tts.id, { status: 'succeeded' });
  const compose = createJob(db, { projectId: p, kind: 'compose', provider: 'ffmpeg' });
  db.prepare('DELETE FROM video_segments WHERE id = ?').run(orphan.segmentId!);
  // 模拟系统时钟回拨。取最新按 rowid，返回列表仍按 created_at、rowid 稳定排序。
  db.prepare("UPDATE video_jobs SET created_at = '2000' WHERE id = ?").run(latest.id);
  assert.deepEqual(listJobsByProject(db, p, true).map(row => row.id),
    [latest.id, second.id, image.id, tts.id, compose.id]);
  assert.equal(listJobsByProject(db, p).length, 7);
});

test('空闲轮询不抢写锁，跨进程写入、槽位和到期时间可单独唤醒调度', t => {
  const path = resolve(dir, 'idle.db');
  const db = fixture(path), other = fixture(path);
  t.after(() => { db.close(); other.close(); });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  db.exec('PRAGMA busy_timeout = 10');
  const poll = createWorkerPoller(db);
  other.exec('BEGIN IMMEDIATE');
  assert.deepEqual(poll(1, true), []);
  assert.deepEqual(poll(1, true), []);
  other.exec('COMMIT');
  const job = enqueue(other, project(other));
  const [task] = poll(1, true);
  assert.equal(task.job.id, job.id);
  releaseJob(db, task, () => updateJob(db, job.id, { providerJobId: 'accepted' }), 1000);
  assert.deepEqual(poll(1, true), []);
  now += 1000;
  const [due] = poll(1, true);
  assert.equal(due.job.providerJobId, 'accepted');
  failVideoJob(db, due, '失败');
  const next = enqueue(db, project(db));
  assert.deepEqual(poll(0, true), []);
  assert.equal(poll(1, true)[0].job.id, next.id);
  assert.deepEqual(poll(1, true), []);
  now += 100_000;
  assert.deepEqual(poll(1, true), []);
  assert.equal(getJob(db, next.id)?.status, 'failed');
});

test('首帧等待期间跳过重复扫描，本地任务结束后重新计算可运行分镜', t => {
  const db = fixture();
  process.env.ENABLE_FIRST_FRAME_CHAIN = 'true';
  t.after(() => { process.env.ENABLE_FIRST_FRAME_CHAIN = 'false'; db.close(); });
  const p = project(db), first = enqueue(db, p), second = enqueue(db, p, 2);
  const compose = createJob(db, { projectId: project(db), kind: 'compose', provider: 'ffmpeg' });
  const poll = createWorkerPoller(db);
  const tasks = poll(2, true);
  assert.deepEqual(tasks.map(task => task.job.id), [compose.id, first.id]);
  assert.deepEqual(poll(1, false), []);
  assert.deepEqual(poll(1, false), []);
  failVideoJob(db, tasks[1], '失败');
  assert.equal(poll(1, false)[0].job.id, second.id);
});

test('按项目公平出队，优先人工重做，合成与 TTS 不消耗视频并发', () => {
  const db = fixture();
  const a = project(db), b = project(db);
  const j1 = enqueue(db, a), j2 = enqueue(db, a, 2), j3 = enqueue(db, b), j4 = enqueue(db, a, 3, 2);
  createJob(db, { projectId: a, kind: 'compose', provider: 'ffmpeg' });
  const tts = createJob(db, { projectId: b, kind: 'tts', provider: 'edge-tts' });
  assert.throws(() => createJob(db, { projectId: a, kind: 'tts', provider: 'edge-tts' }));
  assert.throws(() => createJob(db, { projectId: b, kind: 'compose', provider: 'ffmpeg' }));
  updateJob(db, tts.id, { status: 'running' });
  const config = { ...DEFAULT_CONFIG, maxProviderConcurrency: 4, maxConcurrencyPerProject: 2 };
  assert.deepEqual(selectNextBatch(db, config).map(j => j.jobId), [j4.id, j3.id, j1.id]);
  const jobs = claimVideoJobs(db, 4, config);
  assert.equal(claimVideoJobs(db, 4, config).length, 0);
  failVideoJob(db, jobs[0], '失败');
  assert.equal(getProject(db, a)?.status, 'segment_generating');
  assert.equal(claimVideoJobs(db, 4, config)[0].job.id, j2.id);
  assert.equal(getJob(db, tts.id)?.status, 'running');
  db.close();
});

test('两个连接不会重复提交；无任务号的中断提交等待人工核对，过期结果不能发布', () => {
  const path = resolve(dir, 'race.db');
  const db = fixture(path), other = fixture(path);
  const p = project(db), job = enqueue(db, p);
  assert.throws(() => createJob(other, { projectId: p, kind: 'i2v', provider: 'mock', segmentId: job.segmentId }));
  const task = claimVideoJobs(db, 1)[0];
  assert.equal(renewLease(db, task), true);
  assert.equal(claimVideoJobs(other, 1).length, 0);
  assert.equal(recoverStaleJobs(other).recovered, 0);
  expire(db, job.id);
  assert.equal(recoverStaleJobs(other).recovered, 1);
  assert.equal(getJob(db, job.id)?.status, 'failed');
  assert.equal(getProject(db, p)?.status, 'reviewing');
  assert.equal(getSegment(db, job.segmentId!)?.status, 'failed');
  assert.equal(releaseJob(db, task, () => assert.fail('已过期的任务写回结果')), false);
  assert.equal(renewLease(db, task), false);

  const compose = { projectId: p, provider: 'ffmpeg', kind: 'compose' as const };
  const local = createJob(db, compose);
  assert.throws(() => createJob(other, compose));
  assert.equal(claimComposeJob(other)?.job.id, local.id);
  assert.equal(claimComposeJob(db), undefined);
  expire(db, local.id);
  recoverStaleJobs(other);
  assert.equal(claimComposeJob(db)?.job.id, local.id);
  db.close();
  other.close();
});

function stub(query: VideoProvider['query'], submit?: VideoProvider['submit']): VideoProvider {
  return {
    name: 'seedance', capability: { maxDuration: 30, supportedResolutions: [],
      supportsFirstFrame: true, supportsAudio: true, maxConcurrency: 4 },
    submit: submit ?? (async () => assert.fail('已受理的任务不应再次提交')),
    query,
  };
}

test('按原任务模型提交，跨进程续查 429，不用默认供应商付费重提', async () => {
  const { processVideoJob } = await import('../src/runner');
  const db = fixture();
  const p = project(db), job = enqueue(db, p, 1, 0, 'seedance');
  let submissions = 0;
  const responses: QueryResult[] = [
    { status: 'failed', error: 'HTTP 429' }, { status: 'running' }, { status: 'failed', error: '拒绝生成' },
  ];
  const provider = (name: string, model?: string) => {
    assert.equal(name, 'seedance');
    assert.equal(model, 'unit-test');
    return stub(async id => {
      assert.equal(id, 'accepted');
      return responses.shift()!;
    }, async input => {
      submissions++;
      assert.equal(input.aspectRatio, '16:9');
      assert.equal(input.segmentId, job.segmentId);
      return { providerJobId: 'accepted' };
    });
  };
  await processVideoJob(db, claimVideoJobs(db, 1)[0], provider);
  assert.equal(getJob(db, job.id)?.providerJobId, 'accepted');
  assert.equal(claimVideoJobs(db, 1).length, 0);
  for (const expected of ['submitted', 'polling', 'failed']) {
    expire(db, job.id);
    assert.equal(recoverStaleJobs(db).recovered, 0);
    await processVideoJob(db, claimVideoJobs(db, 1)[0], provider);
    assert.equal(getSegment(db, job.segmentId!)?.status, expected);
  }
  assert.equal(submissions, 1);
  assert.equal(getProject(db, p)?.status, 'reviewing');
  db.close();
});

test('旧版重复任务不会覆盖新任务，提交超时不会自动付费重发', async t => {
  const { processVideoJob } = await import('../src/runner');
  const db = fixture();
  t.after(() => db.close());
  const p = project(db), older = enqueue(db, p, 1, 0, 'seedance');
  updateJob(db, older.id, { status: 'failed' });
  const latest = createJob(db, { projectId: p, segmentId: older.segmentId, kind: 't2v',
    provider: 'seedance', providerModel: 'unit-test' });
  // 模拟升级前已存在的两个相同分镜任务。
  updateJob(db, older.id, { status: 'running', providerJobId: 'old' });
  let calls = 0;
  const provider = () => stub(async () => assert.fail('不应继续查询旧任务'), async () => {
    calls++;
    throw new Error('timeout');
  });
  await processVideoJob(db, claimVideoJobs(db, 1)[0], provider);
  assert.match(getJob(db, older.id)?.error || '', /较新/);
  assert.equal(getSegment(db, older.segmentId!)?.status, 'queued');
  await processVideoJob(db, claimVideoJobs(db, 1)[0], provider);
  assert.equal(calls, 1);
  assert.match(getJob(db, latest.id)?.error || '', /重复扣费/);
  assert.equal(claimVideoJobs(db, 1).length, 0);
});

test('首帧链等待同场景上一镜，离线测试卡通过质检后才交付', async t => {
  const { processVideoJob } = await import('../src/runner');
  const db = fixture();
  process.env.ENABLE_FIRST_FRAME_CHAIN = 'true';
  t.after(() => { process.env.ENABLE_FIRST_FRAME_CHAIN = 'false'; db.close(); });
  const p = project(db), first = enqueue(db, p), next = enqueue(db, p, 2);
  const third = enqueue(db, p, 3);
  updateSegment(db, third.segmentId!, { sceneSummary: '雪山' });
  assert.deepEqual(selectNextBatch(db).map(job => job.jobId), [first.id, third.id]);
  updateJob(db, first.id, { providerJobId: 'mock-done-1' });
  await processVideoJob(db, claimVideoJobs(db, 1)[0]);
  const finished = getJob(db, first.id)!;
  assert.equal(finished.status, 'succeeded', finished.error);
  assert.ok(existsSync(finished.resultPath!));
  const ref = getFirstFrameRef(db, getSegment(db, next.segmentId!)!);
  assert.ok(ref && existsSync(ref));
  assert.deepEqual(selectNextBatch(db).map(job => job.jobId), [next.id, third.id]);
});

test('供应商返回损坏的文件时拒绝通过，不留下可误取的视频', async t => {
  const { processVideoJob } = await import('../src/runner');
  const db = fixture();
  t.after(() => db.close());
  const job = enqueue(db, project(db), 1, 0, 'seedance');
  updateJob(db, job.id, { providerJobId: 'accepted' });
  t.mock.method(globalThis, 'fetch', async () => new Response('not a video'));
  await processVideoJob(db, claimVideoJobs(db, 1)[0], () => stub(async () => ({
    status: 'succeeded', videoUrl: 'https://example.invalid/movie.mp4',
  })));
  assert.equal(getJob(db, job.id)?.qcResult, 'rejected');
  assert.equal(getSegment(db, job.segmentId!)?.status, 'failed');
  assert.deepEqual(readdirSync(resolve(dir, 'videos', job.segmentId!)), []);
});
