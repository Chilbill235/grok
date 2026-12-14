import { VersionedTransaction } from '@solana/web3.js';

const API_KEY = process.env.JUPITER_API_KEY?.trim() ?? '';

function baseUrl(): string {
  return API_KEY ? 'https://api.jup.ag' : 'https://lite-api.jup.ag';
}

function headers(): Record<string, string> {
  const h: Record<string, string> = { accept: 'application/json' };
  if (API_KEY) h['x-api-key'] = API_KEY;
  return h;
}

export interface JupiterQuote {
  inputMint: string;
  outputMint: string;
  inAmount: string;
  outAmount: string;
  otherAmountThreshold: string;
  priceImpactPct: string;
  slippageBps: number;
}

/** Buy or sell quote. Throws on HTTP failure or an empty route. */
export async function getQuote(
  inputMint: string,
  outputMint: string,
  amountRaw: string | number,
  slippageBps: number,
): Promise<JupiterQuote> {
  const params = new URLSearchParams({
    inputMint,
    outputMint,
    amount: String(amountRaw),
    slippageBps: String(Math.round(slippageBps)),
    restrictIntermediateTokens: 'true',
  });
  const res = await fetch(`${baseUrl()}/swap/v1/quote?${params.toString()}`, {
    headers: headers(),
    signal: AbortSignal.timeout(6_000),
  });
  if (!res.ok) throw new Error(`Jupiter quote HTTP ${res.status}`);
  const body = (await res.json()) as Partial<JupiterQuote> & { error?: string };
  if (body.error) throw new Error(`Jupiter quote: ${body.error}`);
  if (!body.outAmount || Number(body.outAmount) <= 0) throw new Error('Jupiter quote returned no route');
  return {
    inputMint: body.inputMint ?? inputMint,
    outputMint: body.outputMint ?? outputMint,
    inAmount: body.inAmount ?? String(amountRaw),
    outAmount: body.outAmount,
    otherAmountThreshold: body.otherAmountThreshold ?? '0',
    priceImpactPct: body.priceImpactPct ?? '0',
    slippageBps: body.slippageBps ?? slippageBps,
  };
}

/** Build the swap transaction, returned unsigned and ready for local signing. */
export async function buildSwapTransaction(
  quote: JupiterQuote,
  userPublicKey: string,
  priorityFeeMicroLamports: number,
): Promise<VersionedTransaction> {
  const res = await fetch(`${baseUrl()}/swap/v1/swap`, {
    method: 'POST',
    headers: { ...headers(), 'content-type': 'application/json' },
    body: JSON.stringify({
      quoteResponse: quote,
      userPublicKey,
      wrapAndUnwrapSol: true,
      dynamicComputeUnitLimit: true,
      prioritizationFeeLamports: Math.max(1, Math.round(priorityFeeMicroLamports / 1000)),
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Jupiter swap HTTP ${res.status}`);
  const body = (await res.json()) as { swapTransaction?: string; error?: string };
  if (!body.swapTransaction) throw new Error(`Jupiter swap: ${body.error ?? 'missing transaction'}`);
  return VersionedTransaction.deserialize(Buffer.from(body.swapTransaction, 'base64'));
}
