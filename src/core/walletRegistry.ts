import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import bs58 from 'bs58';
import { Keypair } from '@solana/web3.js';
import { DATA_DIR, resolveKeypairPath } from './paths.js';

export interface WalletEntry {
  id: string;
  label: string;
  address: string;
  source: 'default' | 'imported';
  active: boolean;
}

const WALLET_DIR = path.join(DATA_DIR, 'wallets');
const ACTIVE_FILE = path.join(DATA_DIR, 'wallet-active.json');
const KEY_BYTES = 64;

export function ensureWalletDir(): void {
  fs.mkdirSync(WALLET_DIR, { recursive: true });
}

/** Accepts a base58 secret key or a 64-number JSON array. */
export function secretToBytes(text: string): Uint8Array | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (
        Array.isArray(parsed) &&
        parsed.length === KEY_BYTES &&
        parsed.every((n) => Number.isInteger(n) && Number(n) >= 0 && Number(n) <= 255)
      ) {
        return Uint8Array.from(parsed as number[]);
      }
    } catch {
      return null;
    }
    return null;
  }
  try {
    const raw = bs58.decode(trimmed);
    return raw.length === KEY_BYTES ? Uint8Array.from(raw) : null;
  } catch {
    return null;
  }
}

export function addressFromFile(file: string): string | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    if (!Array.isArray(parsed) || parsed.length !== KEY_BYTES) return null;
    return Keypair.fromSecretKey(Uint8Array.from(parsed as number[])).publicKey.toBase58();
  } catch {
    return null;
  }
}

/** Active keypair path: the file chosen in the GUI, else .env, else the default. */
export function activePath(): string {
  try {
    if (fs.existsSync(ACTIVE_FILE)) {
      const json = JSON.parse(fs.readFileSync(ACTIVE_FILE, 'utf8')) as { path?: string };
      if (json.path && fs.existsSync(json.path)) return json.path;
    }
  } catch {
    /* fall back to the configured path */
  }
  return resolveKeypairPath();
}

export function setActivePath(file: string): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(ACTIVE_FILE, JSON.stringify({ path: path.resolve(file), at: Date.now() }, null, 2));
}

/** Writes an imported key under data/wallets and returns its entry. */
export function importWallet(label: string, secret: string): WalletEntry {
  const bytes = secretToBytes(secret);
  if (!bytes) throw new Error('Key must be a base58 string or a 64-number JSON array');
  const keypair = Keypair.fromSecretKey(bytes);
  const clean = label.replace(/[^a-zA-Z0-9 _-]/g, '').trim().slice(0, 32) || 'wallet';
  ensureWalletDir();
  const file = path.join(
    WALLET_DIR,
    `${clean.replace(/\s+/g, '-').toLowerCase()}-${crypto.randomBytes(3).toString('hex')}.json`,
  );
  fs.writeFileSync(file, JSON.stringify(Array.from(keypair.secretKey)), { mode: 0o600 });
  bytes.fill(0);
  return {
    id: file,
    label: clean,
    address: keypair.publicKey.toBase58(),
    source: 'imported',
    active: false,
  };
}

export function listWallets(active: string): WalletEntry[] {
  const entries: WalletEntry[] = [];
  const seen = new Set<string>();
  const activeAbs = path.resolve(active);

  const push = (file: string, label: string, source: WalletEntry['source']): void => {
    const full = path.resolve(file);
    if (seen.has(full) || !fs.existsSync(full)) return;
    const address = addressFromFile(full);
    if (!address) return;
    seen.add(full);
    entries.push({ id: full, label, address, source, active: full === activeAbs });
  };

  const primary = resolveKeypairPath();
  push(primary, 'Default hot wallet', 'default');
  push(path.join(path.dirname(primary), 'bot-id.previous.json'), 'Previous wallet', 'default');

  ensureWalletDir();
  for (const name of fs.readdirSync(WALLET_DIR)) {
    if (!name.endsWith('.json')) continue;
    const label = name.replace(/\.json$/, '').replace(/-[0-9a-f]{6}$/, '').replace(/-/g, ' ');
    push(path.join(WALLET_DIR, name), label, 'imported');
  }
  return entries;
}
