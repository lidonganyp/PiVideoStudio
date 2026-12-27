/**
 * 同一组已有分镜，测量构建提示词、逐镜查找上一镜尾帧的时间。
 * 旧版兼容的 fetch 替身只模拟往返等待，不访问网络，不计模型推理耗时。
 */
import { performance } from 'node:perf_hooks';
import { openDb, migrate, createProject, createSegment, buildPrompts, getFirstFrameRef,
  listSegmentsByProject } from '../runtime/src/index';

const count = Number(process.argv[2] ?? 200);
const delay = Number(process.argv[3] ?? 0);
const rounds = Number(process.argv[4] ?? 5);
Object.assign(process.env, {
  LLM_MOCK_MODE: 'false', LLM_BASE_URL: 'https://example.invalid', LLM_API_KEY: 'test',
  ENABLE_FIRST_FRAME_CHAIN: 'true',
});
let calls = 0;
globalThis.fetch = async () => {
  calls++;
  if (delay) await new Promise(resolve => setTimeout(resolve, delay));
  const content = JSON.stringify({
    modules: { sceneContext: '庭院', actionTimeline: '0-5s 林岚抬头望月。', audio: 'Wind.' },
    narration: '林岚抬头望月。', negative: 'noise',
  });
  return Response.json({ choices: [{ message: { content } }] });
};
const log = console.log;
console.log = () => {};
const times = [];
for (let i = 0; i < rounds; i++) {
  const db = openDb(':memory:');
  migrate(db);
  const sourceText = '林岚抬头望月。';
  const p = createProject(db, { title: '基准', style: 'narration', aspectRatio: '9:16',
    novelSource: { chapterIds: [], rawText: sourceText.repeat(count) } });
  for (let n = 1; n <= count; n++) {
    createSegment(db, { projectId: p.id, order: n, sourceText, sceneSummary: '庭院',
      event: '望月', characterNames: ['林岚'], emotion: '平静', estimatedSeconds: 5,
      shots: [{ shotNo: 1, timeRange: '0-5s', shotType: '中景', cameraMovement: '固定', action: sourceText }] });
  }
  calls = 0;
  const start = performance.now();
  await buildPrompts(db, p.id);
  const prompts = performance.now() - start;
  const segments = listSegmentsByProject(db, p.id);
  if (i === 0) {
    const sizes = db.prepare(`SELECT sum(length(CAST(prompt_bundle AS BLOB)) +
      coalesce(length(CAST(prompt_v2 AS BLOB)),0)) AS storedBytes FROM video_segments`).get();
    log({ ...sizes, promptChars: segments[0].prompt?.visual.length,
      responseBytes: Buffer.byteLength(JSON.stringify(segments)) });
  }
  db.exec("UPDATE video_segments SET status = 'approved'");
  const t = performance.now();
  for (const seg of segments) getFirstFrameRef(db, seg);
  times.push({ prompts: +prompts.toFixed(2), frames: +(performance.now() - t).toFixed(2) });
  db.close();
}
function median(key: 'prompts' | 'frames') {
  return times.map(t => t[key]).sort((a,b) => a-b)[Math.floor(rounds / 2)];
}
log({ count, delay, calls, times, promptMs: median('prompts'), frameLookupMs: median('frames') });
