import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { after, test } from 'node:test';
import type { Segment } from '@pivideo/runtime';

const storage = mkdtempSync(resolve(tmpdir(), "pivideo compose'"));
process.env.PIVIDEO_STORAGE_DIR = storage;
delete process.env.BGM_PATH;
delete process.env.TTS_VOICE;
delete process.env.SUBTITLE_STYLE;
process.env.SUBTITLE_BURN = 'off';
process.env.FADE_DURATION = '0';

const {
  STORAGE_DIR, openDb, migrate, createProject, createSegment, updateSegment, getProject, getSegment,
  generateTTS, narrationTracks, insertSegmentVersion, pruneSegmentVersions, updateJob, createJob,
} = await import('@pivideo/runtime');
const { composeVideo } = await import('../src/composer');
assert.equal(STORAGE_DIR, storage);

const db = openDb(':memory:');
migrate(db);
after(() => {
  db.close();
  rmSync(storage, { recursive: true, force: true });
});

function setup(count: number) {
  const p = createProject(db, {
    title: '测试', novelSource: { chapterIds: [] }, style: 'narration', aspectRatio: '16:9',
  });
  db.prepare("UPDATE video_projects SET status='reviewing' WHERE id=?").run(p.id);
  // 故意倒序入库，验证按故事顺序而非入库顺序拼接。
  const segments: Segment[] = [];
  for (let n = count; n >= 1; n--) {
    const segment = createSegment(db, {
      order: n, projectId: p.id, characterNames: [], estimatedSeconds: 15,
      sceneSummary: '', sourceText: '原文', emotion: '',
    });
    segments.unshift(updateSegment(db, segment.id, {
      prompt: {
        visual: '', camera: '', narration: n === 2 ? '雨落下了' : '',
        subtitle: n === 1 ? '“回家吧。”' : n === 2 ? '下雨了' : '',
      },
    })!);
  }
  db.prepare("UPDATE video_segments SET status='approved' WHERE project_id=?").run(p.id);
  return { id: p.id, segments, output: resolve(storage, 'output', p.id) };
}

function ffmpeg(...args: string[]) {
  return execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-y', ...args], { timeout: 20_000 });
}

function fixture(s: Segment, color: string, sound: boolean) {
  const path = resolve(storage, 'videos', s.id, 'v1.mp4');
  mkdirSync(dirname(path), { recursive: true });
  ffmpeg('-f', 'lavfi', '-i', `color=${color}:s=320x180:d=0.6:r=25`,
    ...(sound ? ['-f', 'lavfi', '-i', 'sine=frequency=600:duration=0.6'] : []),
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', path);
}

function amplitude(samples: Buffer, start: number) {
  let total = 0;
  for (let i = 0; i < 800; i++) total += Math.abs(samples.readInt16LE(2 * (Math.round(start * 8000) + i)));
  return total / 800;
}

test('原声对白、短旁白和无声片段按实际画面对齐，短旁白不截掉结尾', async t => {
  const { id, segments, output } = setup(3);
  fixture(segments[0], 'red', true);
  fixture(segments[1], 'blue', false);
  fixture(segments[2], 'green', false);
  const require = createRequire(import.meta.url);
  const { EdgeTTS } = createRequire(require.resolve('@pivideo/runtime'))('node-edge-tts');
  const stub = t.mock.method(EdgeTTS.prototype, 'ttsPromise', async (text: string, path: string) => {
    assert.equal(text, '雨落下了');
    ffmpeg('-f', 'lavfi', '-i', 'sine=frequency=900:duration=0.22', path);
  });
  await generateTTS(db, id);
  await generateTTS(db, id);
  assert.equal(stub.mock.callCount(), 1, '空旁白不合成，重复配音复用缓存');
  assert.equal(getSegment(db, segments[1].id)?.estimatedSeconds, 15);
  const result = await composeVideo(db, id);
  assert.equal(getProject(db, id)?.status, 'done');
  assert.ok(Math.abs(result.duration - 1.8) < 0.04);
  assert.deepEqual(readdirSync(output).sort(), ['cover.jpg', 'final.mp4', 'subtitles.srt']);
  const captions = readFileSync(resolve(output, 'subtitles.srt'), 'utf8');
  assert.match(captions, /00:00:00,000 --> 00:00:00,600\n“回家吧。”/);
  assert.match(captions, /00:00:00,600 --> 00:00:00,8\d{2}\n下雨了/);
  const samples = ffmpeg('-i', result.outputPath, '-ac', '1', '-ar', '8000', '-f', 's16le', '-');
  assert.ok(amplitude(samples, 0.1) > 300, '原声对白保留');
  assert.ok(amplitude(samples, 0.66) > 300, '旁白在第二镜头开始');
  assert.ok(amplitude(samples, 1.3) < 10, '第三镜头补静音');
  const rgb = ffmpeg('-i', result.outputPath, '-vf', 'fps=5/3,scale=1:1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-');
  assert.ok(rgb[0] > 160 && rgb[5] > 160 && rgb[7] > 75, '红蓝绿依次出现');
});

test('跨组混音完整保留所有原始画面，旁白和背景音不漂移', async () => {
  const { id, segments, output } = setup(9);
  const source = resolve(storage, 'source.mp4');
  ffmpeg('-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=30:duration=0.4',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', source);
  for (const seg of segments) {
    const dir = resolve(storage, 'videos', seg.id);
    mkdirSync(dir, { recursive: true });
    copyFileSync(source, resolve(dir, 'v1.mp4'));
  }
  const tts = createJob(db, { projectId: id, kind: 'tts', provider: 'test' });
  updateJob(db, tts.id, { status: 'succeeded' });
  const voice = narrationTracks(db, id, segments).get(segments[1].id)!;
  mkdirSync(dirname(voice.path), { recursive: true });
  ffmpeg('-f', 'lavfi', '-i', 'sine=frequency=900:duration=0.21', voice.path);
  const bg = resolve(storage, 'tone.wav');
  ffmpeg('-f', 'lavfi', '-i', 'sine=frequency=400:duration=0.55', bg);
  process.env.BGM_PATH = bg;
  try {
    const { duration, outputPath } = await composeVideo(db, id);
    assert.equal(duration, 3.6);
    assert.deepEqual(readdirSync(output).sort(), ['cover.jpg', 'final.mp4', 'subtitles.srt']);
    const hashes = (path: string) => ffmpeg('-i', path, '-map', '0:v:0', '-f', 'framehash', '-')
      .toString().trim().split(/\r?\n/).filter(line => !line.startsWith('#')).map(line => line.split(',').at(-1));
    const frames = hashes(source);
    assert.equal(frames.length, 12);
    assert.deepEqual(hashes(outputPath), segments.flatMap(() => frames), '逐帧解码后像素应完全一致');
    const audio = ffmpeg('-i', outputPath, '-ac', '1', '-ar', '8000', '-f', 's16le', '-');
    const background = amplitude(audio, 0.1);
    assert.ok(background > 80 && amplitude(audio, 3.4) > 80, '背景音跨组连续');
    assert.ok(amplitude(audio, 0.46) > background * 2, '旁白位于第二个镜头');
  } finally {
    delete process.env.BGM_PATH;
  }
});

test('配音缓存按实际内容验证，同路径同大小的坏音频可修复，换音色重新生成', async t => {
  const { id, segments } = setup(2);
  const require = createRequire(import.meta.url);
  const { EdgeTTS } = createRequire(require.resolve('@pivideo/runtime'))('node-edge-tts');
  const stub = t.mock.method(EdgeTTS.prototype, 'ttsPromise', async (_text: string, path: string) => {
    ffmpeg('-f', 'lavfi', '-i', 'sine=frequency=880:duration=0.25', path);
  });
  const { path } = narrationTracks(db, id, segments).get(segments[1].id)!;
  await generateTTS(db, id);
  const good = readFileSync(path);
  writeFileSync(path, Buffer.alloc(good.length));
  await generateTTS(db, id);
  assert.deepEqual(readFileSync(path), good);
  assert.equal(stub.mock.callCount(), 2);
  process.env.TTS_VOICE = 'zh-CN-XiaoxiaoNeural';
  try {
    await generateTTS(db, id);
    assert.equal(stub.mock.callCount(), 3);
    assert.notEqual(narrationTracks(db, id, segments).get(segments[1].id)!.path, path);
  } finally {
    delete process.env.TTS_VOICE;
  }
});

test('缺镜、未审核和旧配音都不交付，修复后可重试，长旁白和短视频均能完整导出', async () => {
  const { id, segments, output } = setup(2);
  db.prepare("UPDATE video_segments SET status='succeeded' WHERE id=?").run(segments[1].id);
  await assert.rejects(composeVideo(db, id), /通过审核/);
  db.prepare("UPDATE video_segments SET status='approved' WHERE id=?").run(segments[1].id);
  fixture(segments[0], 'black', true);
  await assert.rejects(composeVideo(db, id), /分镜 2/);
  assert.equal(getProject(db, id)?.status, 'reviewing');
  fixture(segments[1], 'yellow', true);
  const tts = createJob(db, { projectId: id, kind: 'tts', provider: 'test' });
  updateJob(db, tts.id, { status: 'succeeded' });
  const track = narrationTracks(db, id, segments).get(segments[1].id)!;
  mkdirSync(dirname(track.path), { recursive: true });
  ffmpeg('-f', 'lavfi', '-i', 'sine=duration=0.85', track.path);
  process.env.TTS_VOICE = 'zh-CN-XiaoxiaoNeural';
  await assert.rejects(composeVideo(db, id), /重新生成配音/);
  assert.equal(existsSync(resolve(output, 'final.mp4')), false);
  delete process.env.TTS_VOICE;
  process.env.SUBTITLE_BURN = 'on';
  process.env.FADE_DURATION = '0.1';
  try {
    const result = await composeVideo(db, id);
    assert.ok(result.duration >= 1.45 && result.duration < 1.6);
    assert.deepEqual(readdirSync(output).sort(), ['cover.jpg', 'final.mp4']);
  } finally {
    process.env.SUBTITLE_BURN = 'off';
    process.env.FADE_DURATION = '0';
  }
});

test('旧版合成失败项目仍需全镜审核，通过后可直接复用原素材合成', async () => {
  const { id, segments: [s] } = setup(1);
  fixture(s, 'green', true);
  db.prepare("UPDATE video_projects SET status='failed' WHERE id=?").run(id);
  db.prepare("UPDATE video_segments SET status='succeeded' WHERE id=?").run(s.id);
  await assert.rejects(composeVideo(db, id), /通过审核/);
  assert.equal(getProject(db, id)?.status, 'failed');
  db.prepare("UPDATE video_segments SET status='approved' WHERE id=?").run(s.id);
  const result = await composeVideo(db, id);
  assert.equal(getProject(db, id)?.status, 'done');
  assert.ok(existsSync(result.outputPath));
});

test('清理版本时保留回滚后正在使用的版本和最新草稿', () => {
  const { segments: [s] } = setup(1);
  const dir = resolve(storage, 'videos', s.id);
  mkdirSync(dir, { recursive: true });
  for (const version of [1, 2, 3]) {
    insertSegmentVersion(db, { segmentId: s.id, version });
    writeFileSync(resolve(dir, `v${version}.mp4`), 'probe');
  }
  assert.deepEqual(pruneSegmentVersions(db, s.id).pruned, ['v2.mp4']);
  assert.deepEqual(readdirSync(dir).sort(), ['v1.mp4', 'v3.mp4']);
});


test('镜头前半段静默时，原声字幕只在发言镜头内出现', async () => {
  const { id, segments: [s], output } = setup(1);
  fixture(s, 'red', true);
  updateSegment(db, s.id, {
    prompt: { ...s.prompt!, subtitle: '等等！' },
    shots: [
      { shotNo: 1, timeRange: '0-10s', sourceText: '她回头。', action: '回头', shotType: '中景', cameraMovement: '固定' },
      { shotNo: 2, timeRange: '10-15s', sourceText: '她说：“等等！”', action: '开口', shotType: '近景', cameraMovement: '固定' },
    ],
  });
  await composeVideo(db, id);
  assert.match(readFileSync(resolve(output, 'subtitles.srt'), 'utf8'), /00:00:00,400 --> 00:00:00,600\n等等！/);
});
