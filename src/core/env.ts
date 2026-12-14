import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import { fileURLToPath } from 'node:url';

const root = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));
const envFile = path.join(root, '.env');

if (fs.existsSync(envFile)) {
  dotenv.config({ path: envFile });
} else {
  dotenv.config();
  console.warn(`[env] No .env at ${envFile}. Copy .env.example to .env and set RPC_URL + AUTOSIGN_KEYPAIR_PATH.`);
}
