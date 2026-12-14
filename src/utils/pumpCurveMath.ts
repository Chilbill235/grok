import { PublicKey } from '@solana/web3.js';

/* ------------------------------------------------------- canonical addrs */

export const PUMP_PROGRAM_ID = new PublicKey('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P');
export const PUMPSWAP_PROGRAM_ID = new PublicKey('pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA');
export const TOKEN_PROGRAM_ID_STR = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const TOKEN_2022_PROGRAM_ID_STR = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
export const WSOL_MINT = 'So11111111111111111111111111111111111111112';
export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const WSOL_DECIMALS = 9;

/** Pump.fun fees: 100 bps on the SOL leg of a curve trade. */
export const PUMP_FEE_BPS = 100n;
/** Real SOL reserve that completes the curve (85 SOL). */
export const GRADUATION_REAL_SOL_LAMPORTS = 85_000_000_000n;
/** Every Pump.fun mint has a 1B supply. */
export const PUMP_TOTAL_SUPPLY = 1_000_000_000;

export interface BondingCurveState {
  virtualTokenReserves: bigint;
  virtualSolReserves: bigint;
  realTokenReserves: bigint;
  realSolReserves: bigint;
  tokenTotalSupply: bigint;
  complete: boolean;
}

/** seeds = ["bonding-curve", mint] under the Pump.fun program. */
export function deriveBondingCurvePda(mint: PublicKey | string): PublicKey {
  const mintKey = typeof mint === 'string' ? new PublicKey(mint) : mint;
  return PublicKey.findProgramAddressSync(
    [Buffer.from('bonding-curve'), mintKey.toBuffer()],
    PUMP_PROGRAM_ID,
  )[0];
}

/** Bonding curve account: 8-byte discriminator, five u64 fields, then a bool. */
export function decodeBondingCurve(data: Buffer | Uint8Array): BondingCurveState {
  const buf = Buffer.from(data);
  if (buf.length < 49) throw new Error(`bonding curve data too short: ${buf.length}`);
  return {
    virtualTokenReserves: buf.readBigUInt64LE(8),
    virtualSolReserves: buf.readBigUInt64LE(16),
    realTokenReserves: buf.readBigUInt64LE(24),
    realSolReserves: buf.readBigUInt64LE(32),
    tokenTotalSupply: buf.readBigUInt64LE(40),
    complete: buf.readUInt8(48) !== 0,
  };
}

export function spotPriceSol(curve: BondingCurveState): number {
  const vTok = Number(curve.virtualTokenReserves);
  const vSol = Number(curve.virtualSolReserves);
  if (vTok <= 0) return 0;
  return vSol / 1e9 / (vTok / 1e6);
}

export function spotPriceUsd(curve: BondingCurveState, solUsd: number): number {
  return spotPriceSol(curve) * solUsd;
}

export function marketCapUsd(priceUsd: number): number {
  return priceUsd * PUMP_TOTAL_SUPPLY;
}

export function graduationPct(curve: BondingCurveState): number {
  const pct = (Number(curve.realSolReserves) / Number(GRADUATION_REAL_SOL_LAMPORTS)) * 100;
  return Math.max(0, Math.min(100, pct));
}

export interface CurveQuote {
  tokensOut: bigint;
  solOutLamports: bigint;
  feeLamports: bigint;
  priceImpactBps: number;
}

/** Exact constant-product BUY quote with the 1% SOL fee. */
export function quoteBuy(curve: BondingCurveState, solInLamports: bigint): CurveQuote {
  const fee = (solInLamports * PUMP_FEE_BPS) / 10_000n;
  const netSol = solInLamports - fee;
  const vSol = curve.virtualSolReserves;
  const vTok = curve.virtualTokenReserves;
  if (netSol <= 0n) return { tokensOut: 0n, solOutLamports: 0n, feeLamports: fee, priceImpactBps: 0 };
  let tokensOut = (netSol * vTok) / (vSol + netSol);
  if (tokensOut > curve.realTokenReserves) tokensOut = curve.realTokenReserves;
  const before = (Number(vSol) / 1e9) / (Number(vTok) / 1e6);
  const after = (Number(vSol + netSol) / 1e9) / (Number(vTok - tokensOut) / 1e6);
  const impact = before > 0 ? ((after - before) / before) * 10_000 : 0;
  return { tokensOut, solOutLamports: netSol, feeLamports: fee, priceImpactBps: Math.round(impact) };
}

/** Exact constant-product SELL quote with the 1% SOL fee. */
export function quoteSell(curve: BondingCurveState, tokensInRaw: bigint, decimals = 6): CurveQuote {
  const vSol = curve.virtualSolReserves;
  const vTok = curve.virtualTokenReserves;
  if (tokensInRaw <= 0n || vTok <= 0n) {
    return { tokensOut: 0n, solOutLamports: 0n, feeLamports: 0n, priceImpactBps: 0 };
  }
  const gross = (tokensInRaw * vSol) / (vTok + tokensInRaw);
  const fee = (gross * PUMP_FEE_BPS) / 10_000n;
  const net = gross - fee;
  const before = (Number(vSol) / 1e9) / (Number(vTok) / 1e6);
  const after = (Number(vSol - gross) / 1e9) / (Number(vTok + tokensInRaw) / 1e6);
  const impact = before > 0 ? ((before - after) / before) * 10_000 : 0;
  void decimals;
  return { tokensOut: 0n, solOutLamports: net, feeLamports: fee, priceImpactBps: Math.round(impact) };
}

/** Token UI amount for a SOL budget, using the live curve. */
export function tokensForSol(curve: BondingCurveState, solInLamports: bigint, decimals = 6): number {
  const quote = quoteBuy(curve, solInLamports);
  return Number(quote.tokensOut) / 10 ** decimals;
}

export function lamportsFromSol(sol: number): number {
  return Math.max(0, Math.round(sol * 1e9));
}
