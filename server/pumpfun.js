"use strict";
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const store = require("./store");
const pipeline = require("./pipeline");

const PUMPPORTAL_TRADE_LOCAL_URL =
  process.env.PUMPPORTAL_TRADE_LOCAL_URL || "https://pumpportal.fun/api/trade-local";
const PINATA_UPLOAD_URL = "https://uploads.pinata.cloud/v3/files";

const DEFAULT_RPC_URLS = [
  "https://api.mainnet-beta.solana.com",
  "https://solana-rpc.publicnode.com",
];

const ALLOWED_RPC_METHODS = new Set([
  "getBalance",
  "getLatestBlockhash",
  "sendTransaction",
  "simulateTransaction",
  "getSignatureStatuses",
  "getAccountInfo",
]);

const BASE58_SIG_RE = /^[1-9A-HJ-NP-Za-km-z]{64,96}$/;

function isValidSolanaSignature(sig) {
  return typeof sig === "string" && BASE58_SIG_RE.test(sig.trim());
}

function getRpcUrls() {
  const urls = [];
  if (process.env.SOLANA_RPC_URL && process.env.SOLANA_RPC_URL.trim()) {
    urls.push(process.env.SOLANA_RPC_URL.trim());
  }
  for (const u of DEFAULT_RPC_URLS) {
    if (!urls.includes(u)) urls.push(u);
  }
  return urls;
}

function sanitizeOptionalUrl(value) {
  if (!value) return "";
  const s = String(value).trim();
  if (!s) return "";
  if (/^https?:\/\//i.test(s) || /^ipfs:\/\//i.test(s)) {
    return s.slice(0, 240);
  }
  return "";
}

// Launch gate: real mainnet Pump.fun launches are only allowed when VOICE_LAUNCH_MODE=live.
// Anything else (unset, "preview", typos) fails closed to preview.
function getLaunchMode() {
  const raw = String(process.env.VOICE_LAUNCH_MODE || "preview").trim().toLowerCase();
  return raw === "live" ? "live" : "preview";
}

function areLaunchesEnabled() {
  return getLaunchMode() === "live";
}

function getStatus() {
  const launchesEnabled = areLaunchesEnabled();
  return {
    ok: true,
    provider: "pumpportal-local",
    tradeLocalUrl: PUMPPORTAL_TRADE_LOCAL_URL,
    ipfsMode: process.env.PINATA_JWT ? "pinata-ipfs" : "voice-hosted-https",
    rpcConfigured: Boolean(process.env.SOLANA_RPC_URL),
    network: "mainnet-beta",
    platformFeeSol: 0,
    launchMode: getLaunchMode(),
    launchesEnabled,
    note: launchesEnabled
      ? "Zero platform fee. Standard Solana network fee, account rent, and optional dev buy apply."
      : "Preview mode: real Pump.fun launches open when $VOICE goes live. Zero platform fee.",
  };
}

function parseDataUrlImage(dataUrl) {
  const match = /^data:(image\/(?:png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=\r\n]+)$/i.exec(
    String(dataUrl || "").trim()
  );
  if (!match) return null;
  const mimeType = match[1].toLowerCase() === "image/jpg" ? "image/jpeg" : match[1].toLowerCase();
  const ext = mimeType === "image/png" ? "png" : mimeType === "image/webp" ? "webp" : "jpg";
  const buffer = Buffer.from(match[2].replace(/\s+/g, ""), "base64");
  if (!buffer.length || buffer.length > 3 * 1024 * 1024) return null;
  return { mimeType, ext, buffer };
}

async function uploadToPinata(buffer, filename, mimeType) {
  const jwt = process.env.PINATA_JWT;
  if (!jwt) return null;

  const fd = new FormData();
  fd.append("network", "public");
  fd.append("file", new Blob([buffer], { type: mimeType }), filename);

  const resp = await fetch(PINATA_UPLOAD_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${jwt}` },
    body: fd,
    signal: AbortSignal.timeout(15000),
  });
  if (!resp.ok) {
    const errText = await resp.text().catch(() => resp.statusText);
    throw new Error(`Pinata upload failed (${resp.status}): ${errText.slice(0, 160)}`);
  }
  const data = await resp.json();
  const cid = data?.data?.cid || data?.IpfsHash;
  if (!cid) throw new Error("Pinata response missing CID");
  return `https://ipfs.io/ipfs/${cid}`;
}

async function pinTokenMetadata({
  name,
  symbol,
  description,
  twitter,
  telegram,
  website,
  imageDataUrl,
  imageUrl,
  launchId,
  baseUrl,
}) {
  const cleanName = String(name || "").trim().slice(0, 32);
  const cleanSymbol = String(symbol || "").replace(/^\$+/, "").trim().toUpperCase().slice(0, 10);
  const cleanDescription = String(description || "").trim().slice(0, 500);

  if (!cleanName || !cleanSymbol) {
    const err = new Error("name and symbol are required");
    err.status = 400;
    throw err;
  }

  const metaId = "pf_" + crypto.randomBytes(6).toString("hex");
  let finalImageUrl = sanitizeOptionalUrl(imageUrl);
  let imageBuf = null;
  let imageMime = "image/png";
  let imageExt = "png";

  if (imageDataUrl) {
    const parsed = parseDataUrlImage(imageDataUrl);
    if (!parsed) {
      const err = new Error("Invalid imageDataUrl (must be PNG/JPEG/WEBP base64 data URL under 3MB)");
      err.status = 400;
      throw err;
    }
    imageBuf = parsed.buffer;
    imageMime = parsed.mimeType;
    imageExt = parsed.ext;
    store.ensureDirs();
    const assetFile = `${metaId}.${imageExt}`;
    fs.writeFileSync(path.join(store.ASSETS_DIR, assetFile), imageBuf);
    finalImageUrl = `${baseUrl}/api/assets/${assetFile}`;
  } else if (imageUrl && String(imageUrl).startsWith("/")) {
    finalImageUrl = `${baseUrl}${imageUrl}`;
  }

  if (!finalImageUrl) {
    const err = new Error("imageDataUrl or imageUrl is required");
    err.status = 400;
    throw err;
  }

  let storage = "voice-hosted-https";
  if (process.env.PINATA_JWT && imageBuf) {
    try {
      const ipfsImg = await uploadToPinata(imageBuf, `${metaId}.${imageExt}`, imageMime);
      if (ipfsImg) {
        finalImageUrl = ipfsImg;
        storage = "pinata-ipfs";
      }
    } catch (_) {
      // Fall back cleanly to voice-hosted HTTPS image URL
    }
  }

  const metadataJson = {
    name: cleanName,
    symbol: cleanSymbol,
    description: cleanDescription || `${cleanName} ($${cleanSymbol}) — spoken into existence on Voice.`,
    image: finalImageUrl,
    showName: true,
    createdOn: "https://pump.fun",
  };
  const cleanTwitter = sanitizeOptionalUrl(twitter);
  const cleanTelegram = sanitizeOptionalUrl(telegram);
  const cleanWebsite = sanitizeOptionalUrl(website);
  if (cleanTwitter) metadataJson.twitter = cleanTwitter;
  if (cleanTelegram) metadataJson.telegram = cleanTelegram;
  if (cleanWebsite) metadataJson.website = cleanWebsite;

  store.saveMetadata(metaId, metadataJson, launchId || null);
  let metadataUri = `${baseUrl}/api/metadata/${metaId}.json`;

  if (process.env.PINATA_JWT) {
    try {
      const metaBuf = Buffer.from(JSON.stringify(metadataJson), "utf8");
      const ipfsMeta = await uploadToPinata(metaBuf, `${metaId}.json`, "application/json");
      if (ipfsMeta) {
        metadataUri = ipfsMeta;
        storage = "pinata-ipfs";
      }
    } catch (_) {
      // Fall back cleanly to voice-hosted HTTPS metadata URI
    }
  }

  if (launchId) {
    store.updateLaunch(launchId, {
      metadataUrl: metadataUri,
      metadataJson,
      pfpUrl: finalImageUrl,
    });
  }

  return {
    ok: true,
    metadataId: metaId,
    metadataUri,
    imageUrl: finalImageUrl,
    metadata: metadataJson,
    storage,
  };
}

async function buildCreateTransaction({
  publicKey,
  mint,
  name,
  symbol,
  uri,
  amount = 0,
  slippage = 10,
  priorityFee = 0.0005,
  pool = "pump",
}) {
  const cleanPublicKey = String(publicKey || "").trim();
  const cleanMint = String(mint || "").trim();
  const cleanName = String(name || "").trim().slice(0, 32);
  const cleanSymbol = String(symbol || "").replace(/^\$+/, "").trim().toUpperCase().slice(0, 10);
  const cleanUri = sanitizeOptionalUrl(uri);

  if (!pipeline.isValidSolanaPubkey(cleanPublicKey)) {
    const err = new Error("Valid base58 Solana publicKey is required");
    err.status = 400;
    throw err;
  }
  if (!pipeline.isValidSolanaPubkey(cleanMint)) {
    const err = new Error("Valid base58 Solana mint public key is required");
    err.status = 400;
    throw err;
  }
  if (!cleanName || !cleanSymbol) {
    const err = new Error("name and symbol are required");
    err.status = 400;
    throw err;
  }
  if (!cleanUri) {
    const err = new Error("Valid https:// or ipfs:// metadata uri is required");
    err.status = 400;
    throw err;
  }

  const numericAmount = Number(amount);
  const safeAmount = Number.isFinite(numericAmount) ? Math.max(0, Math.min(85, numericAmount)) : 0;
  const numericSlippage = Number(slippage);
  const safeSlippage = Number.isFinite(numericSlippage) ? Math.max(1, Math.min(50, numericSlippage)) : 10;
  const numericPriority = Number(priorityFee);
  const safePriority = Number.isFinite(numericPriority)
    ? Math.max(0, Math.min(0.05, numericPriority))
    : 0.0005;

  const payload = {
    publicKey: cleanPublicKey,
    action: "create",
    tokenMetadata: {
      name: cleanName,
      symbol: cleanSymbol,
      uri: cleanUri,
    },
    mint: cleanMint,
    denominatedInSol: "true",
    amount: safeAmount,
    slippage: safeSlippage,
    priorityFee: safePriority,
    pool: pool === "pump" ? "pump" : "pump",
  };

  const resp = await fetch(PUMPPORTAL_TRADE_LOCAL_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000),
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => resp.statusText);
    const err = new Error(`PumpPortal create-tx failed (${resp.status}): ${errText.slice(0, 240)}`);
    err.status = resp.status >= 400 && resp.status < 500 ? 400 : 502;
    throw err;
  }

  const rawBytes = Buffer.from(await resp.arrayBuffer());
  if (!rawBytes.length) {
    const err = new Error("PumpPortal returned an empty transaction");
    err.status = 502;
    throw err;
  }

  return {
    ok: true,
    provider: "pumpportal-local",
    transactionBase64: rawBytes.toString("base64"),
    bytes: rawBytes.length,
    publicKey: cleanPublicKey,
    mint: cleanMint,
    amount: safeAmount,
    slippage: safeSlippage,
    priorityFee: safePriority,
    pool: "pump",
    pumpfunUrl: `https://pump.fun/coin/${cleanMint}`,
  };
}

async function callSolanaRpc(method, params = []) {
  if (!ALLOWED_RPC_METHODS.has(method)) {
    const err = new Error(`RPC method not allowed: ${method}`);
    err.status = 400;
    throw err;
  }

  const urls = getRpcUrls();
  let lastErr = null;

  for (const url of urls) {
    try {
      const resp = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method,
          params: Array.isArray(params) ? params : [],
        }),
        signal: AbortSignal.timeout(12000),
      });
      if (!resp.ok) {
        lastErr = new Error(`Solana RPC HTTP ${resp.status}`);
        continue;
      }
      const data = await resp.json();
      if (data && data.error) {
        // RPC-level errors (e.g. simulation failure / insufficient funds) should be returned directly
        return data;
      }
      return data;
    } catch (e) {
      lastErr = e;
    }
  }

  const err = new Error(`Solana RPC unavailable: ${lastErr?.message || "timeout"}`);
  err.status = 502;
  throw err;
}

async function getSolBalance(pubkey) {
  if (!pipeline.isValidSolanaPubkey(pubkey)) {
    const err = new Error("Invalid Solana pubkey");
    err.status = 400;
    throw err;
  }
  const rpc = await callSolanaRpc("getBalance", [pubkey, { commitment: "confirmed" }]);
  if (rpc.error) {
    const err = new Error(rpc.error.message || "RPC getBalance error");
    err.status = 502;
    throw err;
  }
  const lamports = Number(rpc?.result?.value || 0);
  return {
    ok: true,
    pubkey,
    lamports,
    sol: Number((lamports / 1e9).toFixed(6)),
  };
}

async function sendSignedTransaction(signedTransactionBase64, options = {}) {
  const b64 = String(signedTransactionBase64 || "").trim();
  if (!b64 || b64.length > 16384 || !/^[A-Za-z0-9+/=]+$/.test(b64)) {
    const err = new Error("Valid base64 signedTransactionBase64 is required");
    err.status = 400;
    throw err;
  }
  const rpc = await callSolanaRpc("sendTransaction", [
    b64,
    {
      encoding: "base64",
      skipPreflight: Boolean(options.skipPreflight),
      preflightCommitment: "confirmed",
      maxRetries: Math.min(5, Math.max(0, Number(options.maxRetries ?? 3) || 3)),
    },
  ]);
  if (rpc.error) {
    const msg = rpc.error.message || "Transaction rejected by Solana RPC";
    const err = new Error(msg);
    err.status = 400;
    err.rpcError = rpc.error;
    throw err;
  }
  const signature = rpc.result;
  return {
    ok: true,
    signature,
    solscanUrl: `https://solscan.io/tx/${signature}`,
  };
}

async function getTransactionStatus(signature) {
  if (!isValidSolanaSignature(signature)) {
    const err = new Error("Invalid Solana transaction signature");
    err.status = 400;
    throw err;
  }
  const rpc = await callSolanaRpc("getSignatureStatuses", [
    [signature],
    { searchTransactionHistory: true },
  ]);
  if (rpc.error) {
    const err = new Error(rpc.error.message || "RPC status check failed");
    err.status = 502;
    throw err;
  }
  const st = rpc?.result?.value?.[0] || null;
  const status = st ? st.confirmationStatus || null : null;
  const confirmed = Boolean(st && !st.err && (status === "confirmed" || status === "finalized"));
  const finalized = Boolean(st && !st.err && status === "finalized");
  return {
    ok: true,
    signature,
    found: Boolean(st),
    confirmed,
    finalized,
    confirmationStatus: status,
    err: st ? st.err : null,
  };
}

module.exports = {
  ALLOWED_RPC_METHODS,
  getLaunchMode,
  areLaunchesEnabled,
  isValidSolanaSignature,
  getStatus,
  pinTokenMetadata,
  buildCreateTransaction,
  callSolanaRpc,
  getSolBalance,
  sendSignedTransaction,
  getTransactionStatus,
};
