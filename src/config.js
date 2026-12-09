import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

export const dataDir = process.env.DATA_DIR
  ? resolve(process.env.DATA_DIR)
  : fileURLToPath(new URL('../data/', import.meta.url));
