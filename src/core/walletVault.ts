import fs from 'node:fs';
import { Keypair, PublicKey, VersionedTransaction } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';
import type { RpcManager } from '../utils/rpcManager.js';
import { swarm } from './swarmState.js';

export interface TokenHolding {
  mint: string;
  rawAmount: bigint;
  uiAmount: number;
  decimals: number;
}

/**
 * Holds the only copy of the signing key, in memory, and erases it on death.
 *
 * Rules enforced here:
 *  - the secret is never logged, never serialised, never sent over the network
 *  - every signature path re-checks swarm.signingLocked
 *  - wipe() zeroes the bytes and drops the Keypair reference
 */
export class WalletVault {
  private keypair: Keypair | null = null;
  private secretBuffer: Uint8Array | null = null;

  constructor(private readonly rpc: RpcManager) {}

  loadFromFile(filePath: string): void {
    if (swarm.signingLocked) throw new Error('SIGNING_LOCKED: vault cannot be loaded after termination');
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch {
      throw new Error(`Cannot read keypair at ${filePath}. Expected a Solana CLI JSON keypair file.`);
    }
    if (!Array.isArray(parsed) || parsed.length !== 64 || parsed.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      throw new Error('Keypair file is not a 64-byte JSON array. Refusing to start.');
    }
    const bytes = Uint8Array.from(parsed as number[]);
    // Swap wallets safely: zero the old secret only after the new one is valid.
    this.wipe();
    this.secretBuffer = bytes;
    this.keypair = Keypair.fromSecretKey(bytes);
    // Best effort: drop the parsed JS number array so the key exists once.
    (parsed as number[]).fill(0);
  }

  get isLoaded(): boolean {
    return this.keypair !== null;
  }

  get publicKey(): PublicKey {
    if (!this.keypair) throw new Error('WalletVault: no keypair loaded');
    return this.keypair.publicKey;
  }

  get address(): string {
    return this.publicKey.toBase58();
  }

  shortAddress(): string {
    const a = this.address;
    return `${a.slice(0, 4)}...${a.slice(-4)}`;
  }

  /** Signs in memory only. Throws if the swarm is dead or disarmed for signing. */
  signTransaction(tx: VersionedTransaction): VersionedTransaction {
    if (swarm.signingLocked) throw new Error('SIGNING_LOCKED: signature refused');
    if (!this.keypair) throw new Error('WalletVault: no keypair loaded');
    tx.sign([this.keypair]);
    return tx;
  }

  /** Cryptographic erasure. After this call no signature can be produced. */
  wipe(): void {
    if (this.secretBuffer) {
      this.secretBuffer.fill(0);
      this.secretBuffer = null;
    }
    this.keypair = null;
  }

  async getSolBalance(): Promise<number> {
    const lamports = await this.rpc.getBalance(this.publicKey);
    return lamports / 1_000_000_000;
  }

  async getTokenHoldings(): Promise<Map<string, TokenHolding>> {
    const owner = this.publicKey;
    const holdings = new Map<string, TokenHolding>();
    const programs = [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID];
    for (const programId of programs) {
      const response = await this.rpc.call('getParsedTokenAccountsByOwner', (c) =>
        c.getParsedTokenAccountsByOwner(owner, { programId }, 'confirmed'),
      );
      for (const entry of response.value) {
        const info = entry.account.data.parsed?.info as
          | { mint?: string; tokenAmount?: { amount?: string; uiAmount?: number | null; decimals?: number } }
          | undefined;
        if (!info?.mint || !info.tokenAmount) continue;
        const uiAmount = info.tokenAmount.uiAmount ?? 0;
        if (uiAmount <= 0) continue;
        holdings.set(info.mint, {
          mint: info.mint,
          rawAmount: BigInt(info.tokenAmount.amount ?? '0'),
          uiAmount,
          decimals: info.tokenAmount.decimals ?? 0,
        });
      }
    }
    return holdings;
  }

  async getTokenHolding(mint: string): Promise<TokenHolding | null> {
    const holdings = await this.getTokenHoldings();
    return holdings.get(mint) ?? null;
  }

  /* ------------------------------------------------- external owners ----- */

  /** Balance of any address, for a browser wallet that signs in the browser. */
  async getSolBalanceFor(owner: string): Promise<number> {
    const lamports = await this.rpc.getBalance(new PublicKey(owner));
    return lamports / 1_000_000_000;
  }

  async getTokenHoldingFor(owner: string, mint: string): Promise<TokenHolding | null> {
    const response = await this.rpc.call('getParsedTokenAccountsByOwner', (c) =>
      c.getParsedTokenAccountsByOwner(new PublicKey(owner), { mint: new PublicKey(mint) }, 'confirmed'),
    );
    for (const entry of response.value) {
      const info = entry.account.data.parsed?.info as
        | { tokenAmount?: { amount?: string; uiAmount?: number | null; decimals?: number } }
        | undefined;
      if (!info?.tokenAmount) continue;
      const uiAmount = info.tokenAmount.uiAmount ?? 0;
      if (uiAmount <= 0) continue;
      return {
        mint,
        rawAmount: BigInt(info.tokenAmount.amount ?? '0'),
        uiAmount,
        decimals: info.tokenAmount.decimals ?? 0,
      };
    }
    return null;
  }
}
