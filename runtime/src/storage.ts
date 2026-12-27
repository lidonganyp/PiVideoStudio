import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT_DIR = fileURLToPath(new URL('../../', import.meta.url));
export const STORAGE_DIR = resolve(ROOT_DIR, process.env.PIVIDEO_STORAGE_DIR || 'storage');
