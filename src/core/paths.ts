import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Project root resolved from this file: <root>/src/core/paths.ts -> <root> */
export const ROOT_DIR = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));

export const CONFIG_PATH = path.join(ROOT_DIR, 'config', 'operator.json');
export const DATA_DIR = path.join(ROOT_DIR, 'data');
export const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
export const DB_PATH = path.join(DATA_DIR, 'grok_trading_floor.db');
export const CSV_DIR = DATA_DIR;

/**
 * Resolve the signing keypair path.
 * Priority: AUTOSIGN_KEYPAIR_PATH env -> <root>/.solana/bot-id.json
 * -> D:\grok trader\.solana\bot-id.json (the operator's stated project root).
 */
export function resolveKeypairPath(): string {
  const fromEnv = process.env.AUTOSIGN_KEYPAIR_PATH?.trim();
  if (fromEnv) {
    if (fromEnv.startsWith('~')) {
      return path.join(process.env.USERPROFILE ?? process.env.HOME ?? ROOT_DIR, fromEnv.slice(1));
    }
    return path.isAbsolute(fromEnv) ? fromEnv : path.resolve(ROOT_DIR, fromEnv);
  }
  const local = path.join(ROOT_DIR, '.solana', 'bot-id.json');
  if (fs.existsSync(local)) return local;
  const parent = path.resolve(ROOT_DIR, '..', '.solana', 'bot-id.json');
  if (fs.existsSync(parent)) return parent;
  return local;
}
