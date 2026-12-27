import type { Readable } from 'node:stream';
import { realpathSync, statSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import type { Response } from 'express';
import { ZipFile } from 'yazl';
import { STORAGE_DIR, type Segment, type VideoProject } from '@pivideo/runtime';
import { clipPath } from './generation';

export function publicMedia(path: string) {
  const key = relative(STORAGE_DIR, path).split(sep).join('/');
  if (!/^(?:output|videos|images|audio)\/[\w-]+\/[\w-]+\.(mp4|png|jpe?g|webp|srt|mp3)$/i.test(key)) return;
  return '/files/' + key;
}

export function allowedMedia(key: string) {
  const path = resolve(STORAGE_DIR, key);
  if (publicMedia(path) !== '/files/' + key) return;
  try {
    if (!realpathSync(path).startsWith(realpathSync(STORAGE_DIR) + sep) || !statSync(path).isFile()) return;
    return path;
  } catch {
    return;
  }
}

/** 已压缩的 MP4 直接流式写入 ZIP，不复制临时目录，不按标题复用压缩包。 */
export function exportClips(project: VideoProject, segments: Segment[], res: Response) {
  const clips = segments.filter(s => s.status === 'approved');
  if (!clips.length) throw new Error('请至少审核通过一段视频再导出');
  const paths = clips.map(s => {
    const key = publicMedia(clipPath(s))?.slice('/files/'.length);
    const path = key && allowedMedia(key);
    if (!path) throw new Error(`第 ${s.order} 段当前版本缺失，已取消导出`);
    return { path, name: `segment-${String(s.order).padStart(3, '0')}.mp4` };
  });
  const zip = new ZipFile();
  const title = project.title.replace(/[^\w\u4e00-\u9fa5-]/g, '_').slice(0, 80);
  res.attachment(`pivideo-${title}-segments.zip`);
  zip.on('error', error => res.destroy(error));
  zip.outputStream.on('error', () => res.destroy()).pipe(res);
  res.once('close', () => (zip.outputStream as Readable).destroy());
  for (const clip of paths) zip.addFile(clip.path, clip.name, { compress: false });
  zip.addBuffer(Buffer.from(paths.map(c => `file '${c.name}'\n`).join('')), 'concat-list.txt');
  zip.addBuffer(Buffer.from('#!/usr/bin/env sh\nset -e\ncd "$(dirname "$0")"\nffmpeg -f concat -safe 1 -i concat-list.txt -c copy final.mp4\n'), 'compose.sh');
  zip.end();
}
