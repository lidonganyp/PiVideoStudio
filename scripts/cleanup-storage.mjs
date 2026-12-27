#!/usr/bin/env node
import { lstatSync, readFileSync, readdirSync, realpathSync, rmdirSync, unlinkSync } from 'node:fs';
import { join, parse, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));
const args = process.argv.slice(2);
if (args.length > 1 || (args.length && !['--dry-run', '--apply'].includes(args[0]))) {
  console.error('用法 node scripts/cleanup-storage.mjs [--dry-run | --apply]');
  process.exit(1);
}
const apply = args[0] === '--apply';
const cutoff = Date.now() - 24 * 60 * 60 * 1000;

function storagePath() {
  let configured = process.env.PIVIDEO_STORAGE_DIR;
  if (configured === undefined) {
    try {
      configured = parseEnv(readFileSync(join(root, '.env'), 'utf8')).PIVIDEO_STORAGE_DIR;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  const path = resolve(root, configured || 'storage');
  if (path === parse(path).root) throw new Error('拒绝在文件系统根目录执行清理');
  return path;
}

// 文件名与 worker 下载、配音、合成时生成的临时文件一一对应。未知类型一律保留。
const uuid = '[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}';
const owner = new RegExp('^' + uuid + '$');
const download = new RegExp('^\\.' + uuid + '\\.([1-9][0-9]{12})\\.mp4(?:\\.png)?$');
const audio = new RegExp('^' + uuid + '_v[1-9][0-9]*_[a-f0-9]{20}\\.mp3\\.' + uuid + '\\.tmp\\.mp3$');
const composeDir = /^\.compose-[a-zA-Z0-9]{6}$/;
const intermediate = /^(?:clips\.txt|[0-7]\.srt|group-[0-9]+\.mov)$/;

const storage = storagePath();
let count = 0;
let bytes = 0;

// lstat 不跟随符号链接和 Windows 目录联接。每次操作前也核对实际路径，避免借父目录越界。
function inspect(path) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info || info.isSymbolicLink() || relative(path, realpathSync(path))) return;
  return info;
}

function entries(path) {
  return inspect(path)?.isDirectory() ? readdirSync(path) : [];
}

function oldFile(path) {
  const info = inspect(path);
  return info?.isFile() && info.nlink === 1 && info.mtimeMs < cutoff ? info : undefined;
}

function cleanupFile(path) {
  const info = oldFile(path);
  if (!info) return;
  if (apply) unlinkSync(path);
  console.log(apply ? '已删除' : '可清理', relative(storage, path));
  count++;
  bytes += info.size;
}

function cleanupComposition(dir) {
  const names = entries(dir);
  // 新文件表示可能仍在渲染。出现未知文件、成片、封面或链接时也保留整个目录。
  if (!names.length || !names.every(name => intermediate.test(name) && oldFile(join(dir, name)))) return;
  for (const name of names) cleanupFile(join(dir, name));
  if (apply && inspect(dir)?.isDirectory() && !readdirSync(dir).length) rmdirSync(dir);
}

console.log(apply ? '清理超过 24 小时的临时文件' : '仅预览，添加 --apply 才会删除', storage);
if (inspect(storage)?.isDirectory()) {
  for (const kind of ['videos', 'audio', 'output']) {
    const base = join(storage, kind);
    for (const id of entries(base)) {
      if (!owner.test(id)) continue;
      const dir = join(base, id);
      for (const name of entries(dir)) {
        const path = join(dir, name);
        if (kind === 'videos') {
          const lease = download.exec(name)?.[1];
          if (lease && Number(lease) < cutoff) cleanupFile(path);
        } else if (kind === 'audio') {
          if (audio.test(name)) cleanupFile(path);
        } else if (composeDir.test(name)) {
          cleanupComposition(path);
        }
      }
    }
  }
}
console.log(count, '个文件，', bytes, '字节');
