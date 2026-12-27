/**
 * pnpm --filter @pivideo/worker exec tsx test/composer-benchmark.ts [转场秒数] [plain|voice|scale|cached-tts]
 * 固定 5 × 2 秒 H.264，计入探测、封面和落盘。voice 使用本地合成音频，scale 需要升至 1080p。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';

const storage = mkdtempSync(resolve(tmpdir(), 'pivideo-ffmpeg-'));
process.env.PIVIDEO_STORAGE_DIR = storage;
process.env.FADE_DURATION = process.argv[2] ?? '0';
const scenario = process.argv[3] ?? 'plain';
assert.ok(['plain', 'voice', 'scale', 'cached-tts'].includes(scenario));
const size = scenario === 'scale' ? '1280x720' : '1920x1080';
process.env.SUBTITLE_BURN = 'off';
delete process.env.BGM_PATH;
const { createProject, createSegment, createJob, updateJob, generateTTS, narrationTracks, listSegmentsByProject,
  openDb, migrate, STORAGE_DIR } = await import('@pivideo/runtime');
const { composeVideo } = await import('../src/composer');
assert.equal(STORAGE_DIR, storage);

const db = openDb(':memory:');
try {
  migrate(db);
  const project = createProject(db, {
    title: 'benchmark', novelSource: { chapterIds: [] }, style: 'narration', aspectRatio: '16:9',
  });
  const src = resolve(storage, 'src.mp4');
  execFileSync('ffmpeg', [
    '-loglevel', 'error', '-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=30:duration=2`,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', src,
  ]);
  for (let i = 1; i <= 5; i++) {
    const seg = createSegment(db, {
      projectId: project.id, order: i, sourceText: 'test', sceneSummary: 'test',
      emotion: '', characterNames: [], estimatedSeconds: 2,
    });
    const dir = resolve(storage, 'videos', seg.id);
    mkdirSync(dir, { recursive: true });
    copyFileSync(src, resolve(dir, 'v1.mp4'));
  }
  db.exec("UPDATE video_segments SET status='approved'");
  if (scenario === 'voice' || scenario === 'cached-tts') {
    const tracks = narrationTracks(db, project.id, listSegmentsByProject(db, project.id));
    let frequency = 500;
    for (const track of tracks.values()) {
      mkdirSync(dirname(track.path), { recursive: true });
      frequency += 100;
      execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', `sine=frequency=${frequency}:duration=1.5`, track.path]);
    }
    const job = createJob(db, { projectId: project.id, kind: 'tts', provider: 'test' });
    updateJob(db, job.id, { status: 'succeeded' });
  }
  if (scenario === 'cached-tts') {
    // 此项仅测同一进程内对现有配音的再次请求，绝不调用外部 TTS，也不计入合成耗时。
    const require = createRequire(import.meta.url);
    const { EdgeTTS } = createRequire(require.resolve('@pivideo/runtime'))('node-edge-tts');
    EdgeTTS.prototype.ttsPromise = () => { throw new Error('只允许使用预置音频'); };
    await generateTTS(db, project.id);
  }
  const ms = [];
  for (let i = 0; i < 3; i++) {
    db.exec("UPDATE video_projects SET status='reviewing'");
    const start = performance.now();
    const result = scenario === 'cached-tts' ? await generateTTS(db, project.id) : await composeVideo(db, project.id);
    ms.push(Math.round(performance.now() - start));
    if (result) assert.equal(result.duration, 10);
  }
  console.log({ scenario, fade: process.env.FADE_DURATION, ms, medianMs: [...ms].sort((a, b) => a - b)[1] });
} finally {
  db.close();
  rmSync(storage, { recursive: true, force: true });
}
