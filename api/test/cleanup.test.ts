import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync,
  utimesSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

// 在临时项目中运行脚本副本，确保不读取实际项目配置或接触用户存储。
function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'pivideo-cleanup-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const script = join(root, 'scripts', 'cleanup-storage.mjs');
  const base = join(root, '临时 storage');
  mkdirSync(dirname(script));
  copyFileSync(new URL('../../scripts/cleanup-storage.mjs', import.meta.url), script);
  writeFileSync(join(root, '.env'), 'PIVIDEO_STORAGE_DIR="临时 storage"\n');

  function run(args: string[] = [], override?: string) {
    const env = { ...process.env };
    delete env.PIVIDEO_STORAGE_DIR;
    if (override) env.PIVIDEO_STORAGE_DIR = override;
    return spawnSync(process.execPath, [script, ...args], {
      cwd: dirname(script), env, encoding: 'utf8', windowsHide: true,
    });
  }
  const project = randomUUID(), segment = randomUUID(), job = randomUUID();
  const old = Date.now() - 48 * 60 * 60 * 1000;
  const download = `.${job}.${old}.mp4`;
  const audio = `${segment}_v1_0123456789abcdef0123.mp3`;
  const temporary = `${audio}.${job}.tmp.mp3`;
  function file(path: string, age = old) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'test');
    utimesSync(path, new Date(age), new Date(age));
    return path;
  }
  return { root, base, project, segment, job, download, audio, temporary, run, file };
}

test('默认只预览，明确 --apply 才清理过期下载、配音和中间文件', t => {
  const { base, project, segment, job, download, audio, temporary, run, file } = setup(t);
  const videos = join(base, 'videos', segment);
  const tracks = join(base, 'audio', project);
  const output = join(base, 'output', project);
  const work = join(output, '.compose-a1b2C3');
  const expired = [
    file(join(videos, download)), file(join(videos, download + '.png')), file(join(tracks, temporary)),
    file(join(work, 'group-0.mov')), file(join(work, 'clips.txt')), file(join(work, '1.srt')),
  ];
  const keep = [
    file(join(videos, 'v1.mp4')), file(join(videos, 'segment-' + segment + '-lastframe.png')),
    file(join(videos, '.' + job + '.' + Date.now() + '.mp4')),
    file(join(videos, '.' + randomUUID() + '.1234567890000.mp4'), Date.now()),
    file(join(videos, temporary)), file(join(tracks, audio)), file(join(tracks, 'draft.tmp.mp3')),
    file(join(output, 'final.mp4')), file(join(output, 'cover.jpg')), file(join(output, 'subtitles.srt')),
    file(join(output, '.compose-abcDEF', 'group-8.mov')), file(join(output, '.compose-abcDEF', 'final.mp4')),
    file(join(output, '.compose-012345', 'group-0.mov')), file(join(output, '.compose-012345', '2.srt'), Date.now()),
    file(join(output, '.compose-abcdef', 'group-0.mov')), file(join(output, '.compose-abcdef', 'notes.txt')),
    file(join(base, 'pivideo.db')), file(join(base, 'images', project, 'candidate_1.jpg')),
    file(join(base, 'videos', 'user-folder', download)), file(join(base, 'anything.mp4')),
  ];
  const preview = run();
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /仅预览/);
  assert.match(preview.stdout, /6 个文件/);
  assert.ok(expired.every(existsSync));
  assert.notEqual(run(['--dry-run','--apply']).status, 0);
  assert.notEqual(run(['--max-size','1']).status, 0);
  assert.ok(expired.every(existsSync));
  const applied = run(['--apply']);
  assert.equal(applied.status, 0, applied.stderr);
  assert.ok(expired.every(path => !existsSync(path)));
  assert.ok(!existsSync(work));
  assert.ok(keep.every(existsSync));
  assert.match(run(['--dry-run']).stdout, /0 个文件/);
});

test('存储路径覆盖生效，不跟随链接、不删除硬链接或真实目标文件', t => {
  const { base, root, segment, download, run, file } = setup(t);
  const original = file(join(base, 'videos', segment, download));
  const storage = join(root, 'override');
  const managed = file(join(storage, 'videos', segment, download));
  const alias = join(storage, 'videos', randomUUID());
  symlinkSync(dirname(original), alias, 'junction');
  const hardLink = file(join(storage, 'videos', randomUUID(), download));
  linkSync(hardLink, join(root, 'retained.mp4'));
  const result = run(['--apply'], 'override');
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!existsSync(managed));
  assert.ok(existsSync(original));
  assert.ok(existsSync(hardLink));
  assert.ok(lstatSync(alias).isSymbolicLink());
  const linkedRoot = join(root, 'link');
  symlinkSync(base, linkedRoot, 'junction');
  assert.equal(run(['--apply'], linkedRoot).status, 0);
  assert.ok(existsSync(original));
});
