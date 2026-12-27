import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { runQC, type Segment } from '@pivideo/runtime';

const dir = mkdtempSync(join(tmpdir(), 'pivideo-vision-test-'));
const file = join(dir, 'clip.mp4');
const segment: Segment = {
  id: 'seg', projectId: 'project', order: 1, status: 'submitted', currentVersion: 1,
  sourceText: '林岚冒雪穿过小巷。', sceneSummary: '雪夜', event: '穿过小巷', characterNames: ['林岚'],
  characterState: '奔跑', emotion: '焦急', nextSceneHint: '这是下一场，禁止外发', estimatedSeconds: 3,
  shots: [{ shotNo: 1, timeRange: '0-3s', shotType: '全景', cameraMovement: '跟拍', action: '跑过积雪' }],
};

before(() => {
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=10:duration=3',
    '-c:v', 'libx264', '-threads', '2', '-preset', 'ultrafast', file]);
});
beforeEach(() => {
  Object.assign(process.env, {
    QC_VISION_LLM: 'true', QC_VISION_MODEL: 'vision-test', LLM_MOCK_MODE: 'false',
    LLM_BASE_URL: 'https://example.invalid/v1/', LLM_API_KEY: 'unused-test-key',
    ENABLE_AUTO_QC: 'false', QC_HUMAN_SAMPLE_RATE: '0',
  });
});
after(() => rmSync(dir, { recursive: true, force: true }));

test('未启用、模拟、缺配置、技术拒绝均不发送原文或图片', async t => {
  const network = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 500 }));
  for (const provider of [undefined, 'mock', 'other']) {
    assert.equal((await runQC(segment, file, provider)).issues.length, 0);
  }
  const dialogue: Segment = { ...segment,
    prompt: { lipSync: 'speak', visual: '', camera: '', subtitle: '', narration: '' } };
  assert.equal((await runQC(dialogue, file, 'minimax')).verdict, 'rejected');
  process.env.QC_VISION_LLM = 'false';
  assert.equal((await runQC(segment, file, 'minimax')).issues.length, 0);
  process.env.QC_VISION_LLM = 'true';
  process.env.LLM_MOCK_MODE = 'yes';
  assert.equal((await runQC(segment, file, 'seedance')).verdict, 'suspect');
  process.env.LLM_MOCK_MODE = 'false';
  delete process.env.QC_VISION_MODEL;
  const report = await runQC(segment, file, 'minimax');
  assert.match(report.issues[0].message, /无法检查/);
  assert.equal(report.verdict, 'suspect');
  assert.equal(network.mock.callCount(), 0);
});

test('一次请求包含本段事实和三张不同的 JPEG，模型只能提示具体矛盾', async t => {
  const response = { verdict: 'rejected', confidence: 1, contradictions: [
    { frame: '中段', expected: '雪夜小巷', observed: '晴朗海滩' },
  ] };
  const network = t.mock.method(globalThis, 'fetch', async () => Response.json({
    choices: [{ message: { content: JSON.stringify(response) } }],
  }));
  const report = await runQC(segment, file, 'minimax');
  assert.equal(network.mock.callCount(), 1, JSON.stringify(report));
  const [url, options] = network.mock.calls[0].arguments as unknown as [URL, RequestInit];
  assert.equal(url.href, 'https://example.invalid/v1/chat/completions');
  assert.equal(options.redirect, 'error');
  assert.ok(options.signal);
  assert.equal(new Headers(options.headers).get('Authorization'), 'Bearer unused-test-key');
  const body = JSON.parse(String(options.body));
  assert.equal(body.model, 'vision-test');
  const [data, ...images] = body.messages[1].content;
  const details = JSON.parse(data.text);
  assert.equal(details.sourceText, segment.sourceText);
  assert.deepEqual(details.characterNames, segment.characterNames);
  assert.equal(details.shots[0].action, '跑过积雪');
  assert.deepEqual(details.sampleSeconds, [0.3, 1.5, 2.7]);
  assert.ok(!data.text.includes(segment.nextSceneHint));
  assert.equal(images.length, 3);
  const urls = images.map((i: { image_url: { url: string } }) => i.image_url.url);
  assert.equal(new Set(urls).size, 3);
  for (const src of urls) assert.ok(src.startsWith('data:image/jpeg;base64,/9j/'));
  assert.equal(report.verdict, 'suspect');
  assert.ok(report.needsHumanReview);
  assert.match(report.issues[0].message, /中段.*雪夜小巷.*晴朗海滩/);
});

test('服务失败只提示人工复核，不重试、不泄露服务响应', async t => {
  const network = t.mock.method(globalThis, 'fetch', async () => new Response('原始错误', { status: 429 }));
  const report = await runQC(segment, file, 'seedance');
  assert.equal(network.mock.callCount(), 1);
  assert.equal(report.verdict, 'suspect');
  assert.match(report.issues[0].message, /无法检查/);
  assert.doesNotMatch(report.issues[0].message, /原始错误|unused-test-key/);
});

test('模型未发现矛盾时，既有技术质检问题和人工复核要求保留', async t => {
  process.env.ENABLE_AUTO_QC = 'true';
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    choices: [{ message: { content: '{"contradictions":[],"verdict":"approved"}' } }],
  }));
  const report = await runQC(segment, file, 'seedance');
  assert.equal(report.verdict, 'suspect');
  assert.ok(report.needsHumanReview);
  assert.deepEqual(report.issues.map(i => i.check), ['resolution']);
});
