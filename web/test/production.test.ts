import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createRenderer, ref } from 'vue';
import { api, type Job, type Segment } from '../src/api';
import { fileUrl, jobsChanged, latestVideoJobs, mergeSegmentStatus, PAGE_SIZE, parseTimeRange, segmentPage, videoUrl } from '../src/production';
import { useProduction } from '../src/useProduction';

const segment = { id: 'a', status: 'succeeded', currentVersion: 2 } as Segment;
const job: Job = {
  id: 'j2', segmentId: 'a', projectId: 'p', status: 'succeeded', provider: 'mock',
  kind: 'i2v', createdAt: '2026-01-02', updatedAt: '2026-01-02', retryCount: 0,
  resultPath: 'D:\\custom-media\\videos\\a\\v2.mp4',
};

test('旧项目、Windows 和自定义存储目录映射到媒体路由', () => {
  assert.equal(fileUrl('storage/images/a/1.jpg'), '/files/images/a/1.jpg');
  assert.equal(fileUrl('/data/abc/output/p/final.mp4'), '/files/output/p/final.mp4');
  assert.equal(fileUrl('/files/output/p/final.mp4'), '/files/output/p/final.mp4');
  assert.equal(fileUrl('https://example.invalid/i.jpg'), 'https://example.invalid/i.jpg');
  assert.equal(fileUrl('file:///tmp/db'), '');
  assert.equal(fileUrl('/files/../secret'), '');
});

test('重做中的旧片、错误版本、不同分镜与非视频任务不能用于审核', () => {
  const old = { ...job, id: 'j1', createdAt: '2026-01-01', resultPath: 'storage/videos/a/v1.mp4', kind: 't2v' };
  const jobs = latestVideoJobs([job, old, { ...job, id: 'audio', kind: 'tts' }]);
  assert.equal(videoUrl(segment, jobs.get('a')), '/files/videos/a/v2.mp4?v=j2');
  assert.equal(videoUrl(segment, old), '');
  assert.equal(videoUrl(segment, { ...job, segmentId: 'b' }), '');
  assert.equal(videoUrl({ ...segment, status: 'queued' }, job), '');
  for (const status of ['running', 'queued', 'failed']) {
    const updated = latestVideoJobs([job, { ...job, status, id: 'j3' }]);
    assert.equal(videoUrl(segment, updated.get('a')), '');
  }
});

test('镜头支持不同时间码和小数秒，时间范围错误时不抛出', () => {
  assert.deepEqual(parseTimeRange('0-3s'), { start: 0, end: 3 });
  assert.deepEqual(parseTimeRange('3.5s ~ 12s'), { start: 3.5, end: 12 });
  assert.deepEqual(parseTimeRange(''), { start: 0, end: 0 });
});

test('审核和重做都指定眼前的版本，冲突时保留服务端中文提示', async t => {
  const requests: Array<[string, Record<string, unknown>]> = [];
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    requests.push([path, JSON.parse(String(init.body))]);
    return Response.json({ error: '分镜版本已更新' }, { status: 409 });
  });
  await assert.rejects(api.approveSegment(segment), /分镜版本已更新/);
  await assert.rejects(api.regenerateSegment(segment, { draft: true }), /分镜版本已更新/);
  assert.deepEqual(requests, [
    ['/api/segments/a/approve', { expectedVersion: 2 }],
    ['/api/segments/a/regenerate', { draft: true, expectedVersion: 2 }],
  ]);
});

test('编辑分镜保留逐句说话人顺序，兼容旧镜头，不重复发送原文和计时数据', async t => {
  let payload: unknown;
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    assert.equal(path, '/api/segments/a/plan');
    payload = JSON.parse(String(init.body));
    return Response.json({ ok: true, segment });
  });
  const shot = { shotNo: 1, timeRange: '0-5s', action: '林岚抬头', cameraMovement: '固定', shotType: '中景', sourceText: '原文。' };
  const speakers = ['林岚', '', '已移除', '陈墨'];
  await api.updatePlan('a', {
    characterNames: ['林岚', '陈墨'], sceneSummary: '夜晚', event: '望月',
    shots: [shot, { ...shot, speakers: [] }, { ...shot, speakers }],
  });
  assert.deepEqual(payload, {
    characterNames: ['林岚', '陈墨'], sceneSummary: '夜晚', event: '望月',
    shots: [{ action: '林岚抬头' }, { action: '林岚抬头' }, { action: '林岚抬头', speakers: ['林岚', '', '', '陈墨'] }],
  });
  assert.equal(speakers[2], '已移除');
});

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

async function mountProduction(t: TestContext, options?: Parameters<typeof useProduction>[1]) {
  const doc = new EventTarget();
  Object.defineProperty(globalThis, 'document', { configurable: true, value: doc });
  let state: ReturnType<typeof useProduction>;
  const renderer = createRenderer({
    createComment: () => ({}), insert() {}, remove() {}, nextSibling: () => null,
    parentNode: () => null, patchProp() {}, createElement: () => ({}), createText: () => ({}),
    setElementText() {}, setText() {},
  });
  const app = renderer.createApp({ setup() { state = useProduction('p', options); return () => null; } });
  app.mount({});
  t.after(() => {
    app.unmount();
    Reflect.deleteProperty(globalThis, 'document');
  });
  await flush();
  return { state: state!, doc };
}

test('轮询跳过心跳，同一时刻只执行一个动作，任务完成后停止', async t => {
  assert.equal(jobsChanged([job], [{ ...job, updatedAt: '2026-01-03' }]), false);
  assert.equal(jobsChanged([job], [{ ...job, qcResult: 'suspect' }]), true);
  const tasks = [{ ...job, status: 'running' }];
  const jobs = t.mock.method(api, 'getJobs', async () => tasks.map(j => ({ ...j })));
  const getProject = t.mock.method(api, 'getProject', async () => ({ id: 'p' }));
  const getSegments = t.mock.method(api, 'getSegments', async () => [segment]);
  const { state, doc } = await mountProduction(t);
  assert.equal(state.active.value, true);
  await state.refresh(true);
  assert.equal(jobs.mock.callCount(), 2);
  assert.equal(getProject.mock.callCount(), 1);
  assert.equal(getSegments.mock.callCount(), 1);

  const perform = t.mock.fn(async () => flush());
  const action = state.run('generate', perform);
  assert.equal(await state.run('generate', perform), false);
  tasks[0].status = 'succeeded';
  assert.equal(await action, true);
  assert.equal(perform.mock.callCount(), 1);
  assert.equal(getSegments.mock.callCount(), 2);
  assert.equal(state.active.value, false);
  doc.dispatchEvent(new Event('visibilitychange'));
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(jobs.mock.callCount(), 3);
});

test('长篇页只呈现一组分镜，筛选、跳页和最后一段均按真实编号定位', () => {
  const rows = Array.from({ length: 10_000 }, (_, i) => ({ ...segment, id: String(i), order: 2 * i + 1 }));
  assert.equal(segmentPage(rows, '').items.length, PAGE_SIZE);
  assert.equal(segmentPage(rows, String(PAGE_SIZE)).items[0].order, 2 * PAGE_SIZE + 1);
  const last = segmentPage(rows, '9999');
  assert.equal(last.items.at(-1), rows.at(-1));
  assert.equal(last.start + last.items.length, rows.length);
  assert.equal(segmentPage(rows.slice(100, 108), '0').items[0], rows[100]);
});

test('只替换状态变化的对象，分镜重拆、版本切换或资产更改触发完整版同步', () => {
  const previous = [segment, { ...segment, id: 'b' }];
  assert.equal(mergeSegmentStatus(previous, previous), previous);
  const merged = mergeSegmentStatus(previous, [segment, { ...previous[1], status: 'approved' }])!;
  assert.equal(merged[0], previous[0]);
  assert.equal(merged[1].status, 'approved');
  assert.equal(previous[1].status, 'succeeded');
  assert.equal(mergeSegmentStatus(previous, previous.slice().reverse()), undefined);
  assert.equal(mergeSegmentStatus(previous, [{ ...segment, currentVersion: 3 }, previous[1]]), undefined);
  assert.equal(mergeSegmentStatus(previous, [{ ...segment, status: 'draft' }, previous[1]]), undefined);
});

test('活跃轮询用状态摘要，手工修订期间及被拒后保留输入，退出修订时同步新版本', async t => {
  const editing = ref(false);
  const requests: string[] = [];
  let version = 2;
  let queued = true;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    requests.push(url);
    const updated = { ...segment, currentVersion: version };
    if (url.endsWith('/jobs?latest=1')) return Response.json([{ ...job, status: queued ? 'queued' : 'running' }]);
    if (url.endsWith('/segments?summary=1')) return Response.json([{ ...updated, status: 'submitted' }]);
    if (url.endsWith('/segments')) return Response.json([updated]);
    return Response.json({ id: 'p' });
  });
  const { state } = await mountProduction(t, { latestOnly: true, editing });
  queued = false;
  await state.refresh(true);
  assert.equal(state.segments.value[0].status, 'submitted');
  assert.deepEqual(requests.slice(3), ['/api/projects/p/jobs?latest=1', '/api/projects/p/segments?summary=1']);
  editing.value = true;
  version = 3;
  await flush();
  await state.refresh(true);
  await state.run('retry', async () => { throw new Error('版本冲突'); });
  assert.equal(requests.length, 5);
  assert.equal(state.segments.value[0].currentVersion, 2);
  assert.equal(state.error.value, '版本冲突');
  editing.value = false;
  await flush();
  assert.equal(state.segments.value[0].currentVersion, 3);
});
