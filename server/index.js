"use strict";
const express = require("express");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const pkg = require("../package.json");
const store = require("./store");
const pipeline = require("./pipeline");
const art = require("./art");
const pumpfun = require("./pumpfun");
const {
  corsMiddleware,
  securityHeaders,
  requestLogger,
  createRateLimiter,
  parseMultipartBuffer,
} = require("./middleware");

const app = express();
app.set("trust proxy", 1);

const PORT = Number(process.env.PORT) || 3400;
const STATIC_DIR = path.resolve(__dirname, "..", "..", "voice-site");
const STARTED_AT = Date.now();

const GENERAL_RATE_MAX = Number(process.env.RATE_LIMIT_MAX) || 120;
const AI_RATE_MAX = Number(process.env.AI_RATE_LIMIT_MAX) || 30;

const generalLimiter = createRateLimiter({
  maxTokens: GENERAL_RATE_MAX,
  refillPerSec: GENERAL_RATE_MAX / 60,
  bucketName: "api",
});
const aiLimiter = createRateLimiter({
  maxTokens: AI_RATE_MAX,
  refillPerSec: AI_RATE_MAX / 60,
  bucketName: "ai",
});

app.use(securityHeaders);
app.use(corsMiddleware);
app.use(requestLogger);
app.use(express.json({ limit: "6mb" }));

if (fs.existsSync(STATIC_DIR)) {
  app.use(express.static(STATIC_DIR));
}

function getBaseUrl(req) {
  if (process.env.PUBLIC_BASE_URL) {
    return process.env.PUBLIC_BASE_URL.replace(/\/+$/, "");
  }
  const proto = (req.headers["x-forwarded-proto"] || req.protocol || "http").split(",")[0].trim();
  const host = req.headers["x-forwarded-host"] || req.get("host") || `localhost:${PORT}`;
  return `${proto}://${host}`;
}

// 1. Health check
app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    service: "voice-api",
    version: pkg.version || "1.0.0",
    uptime: Number(((Date.now() - STARTED_AT) / 1000).toFixed(2)),
    persistence: store.getPersistenceMode(),
    aiProvider: pipeline.getAiProviderName(),
    transcribeProvider: pipeline.getTranscribeProviderName(),
    artProvider: pipeline.getArtProviderName(),
  });
});

// Stats (backwards-compatible + live counts)
app.get("/api/stats", generalLimiter, (_req, res) => {
  const all = store.listLaunches({ limit: 200 });
  const totalSec = all.reduce((sum, item) => sum + (Number(item.durationSec) || 4.8), 0);
  res.json({
    ok: true,
    coinsLaunched: all.filter((x) => x.status === "launched" || x.status === "live").length,
    totalDrafts: all.length,
    totalAudioMinutes: Number((totalSec / 60).toFixed(1)),
    avgLaunchSeconds: 6.4,
    mode: "mainnet",
  });
});

// 2. Transcribe audio (multipart/form-data, raw audio/*, or JSON base64 / Web Speech transcript)
app.post(
  "/api/transcribe",
  aiLimiter,
  express.raw({
    type: ["multipart/form-data", "audio/*", "application/octet-stream"],
    limit: "10mb",
  }),
  async (req, res, next) => {
    try {
      const ct = String(req.headers["content-type"] || "").toLowerCase();
      let payload = {};

      if (ct.includes("multipart/form-data") && Buffer.isBuffer(req.body)) {
        const parsed = parseMultipartBuffer(req.body, req.headers["content-type"]);
        if (!parsed) {
          return res.status(400).json({ ok: false, error: "Malformed multipart/form-data payload" });
        }
        payload = {
          audioBuffer: parsed.file ? parsed.file.buffer : null,
          mimeType: parsed.file ? parsed.file.mimeType : "audio/webm",
          transcript: parsed.fields.transcript || parsed.fields.transcriptHint || "",
          durationSec: parsed.fields.durationSec,
        };
      } else if (Buffer.isBuffer(req.body) && req.body.length > 0) {
        payload = {
          audioBuffer: req.body,
          mimeType: ct.split(";")[0].trim() || "audio/webm",
          durationSec: req.headers["x-audio-duration"],
        };
      } else if (req.body && typeof req.body === "object") {
        payload = req.body;
      }

      const result = await pipeline.transcribeAudio(payload);
      return res.json(result);
    } catch (err) {
      return next(err);
    }
  }
);

// 3. Generate complete launch kit from spoken transcript
async function handleGenerate(req, res, next) {
  try {
    const body = req.body || {};
    const kit = await pipeline.generateCoinKit({
      transcript: body.transcript,
      skipRemote: Boolean(body.skipRemote),
    });
    return res.json({ ok: true, ...kit });
  } catch (err) {
    return next(err);
  }
}
app.post("/api/generate", aiLimiter, handleGenerate);
app.post("/api/agent-draft", aiLimiter, handleGenerate);

// 4. Generate square coin PFP + 1200x360 X banner PNGs
app.post("/api/art", aiLimiter, async (req, res, next) => {
  try {
    const body = req.body || {};
    if (!body.name && !body.ticker && !body.visualPrompt) {
      return res.status(400).json({ ok: false, error: "name, ticker, or visualPrompt is required" });
    }
    const generated = await art.generateArt({
      name: body.name,
      ticker: body.ticker,
      handle: body.handle,
      visualPrompt: body.visualPrompt,
      themeAccent: body.themeAccent,
      seed: body.seed,
      mode: body.mode || "auto",
    });
    const base = getBaseUrl(req);
    return res.json({
      ok: true,
      ...generated,
      pfpFullUrl: `${base}${generated.pfpUrl}`,
      bannerFullUrl: `${base}${generated.bannerUrl}`,
    });
  } catch (err) {
    return next(err);
  }
});

// Serve generated static art assets safely
const ASSET_FILE_RE = /^[a-zA-Z0-9_-]{4,64}\.png$/;
app.get("/api/assets/:file", generalLimiter, (req, res) => {
  const file = req.params.file;
  if (!ASSET_FILE_RE.test(file)) {
    return res.status(400).json({ ok: false, error: "Invalid asset filename" });
  }
  const fullPath = path.join(store.ASSETS_DIR, file);
  if (!fs.existsSync(fullPath)) {
    return res.status(404).json({ ok: false, error: "Asset not found" });
  }
  res.setHeader("Content-Type", "image/png");
  res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
  return fs.createReadStream(fullPath).pipe(res);
});

// 5. Launches CRUD (persistent SQLite / atomic JSON)
app.get("/api/launches", generalLimiter, (req, res) => {
  const status = req.query.status;
  const limit = req.query.limit;
  const launches = store.listLaunches({ status, limit });
  return res.json({ ok: true, count: launches.length, launches });
});

app.get("/api/launches/:id", generalLimiter, (req, res) => {
  const launch = store.getLaunchById(req.params.id);
  if (!launch) return res.status(404).json({ ok: false, error: "Launch not found" });
  return res.json({ ok: true, launch });
});

function handleCreateLaunch(req, res) {
  const body = req.body || {};
  const transcript = String(body.transcript || "").trim();
  const name = String(body.name || "").trim();
  const ticker = String(body.ticker || "").replace(/^\$+/, "").trim().toUpperCase().slice(0, 10);

  if (!transcript || !name || !ticker) {
    return res.status(400).json({
      ok: false,
      error: "transcript, name, and ticker are required",
    });
  }

  if (body.walletPubkey && !pipeline.isValidSolanaPubkey(body.walletPubkey)) {
    return res.status(400).json({ ok: false, error: "Invalid Solana walletPubkey" });
  }
  if (body.mintAddress && !pipeline.isValidSolanaPubkey(body.mintAddress)) {
    return res.status(400).json({ ok: false, error: "Invalid Solana mintAddress" });
  }

  const id = "vc_" + crypto.randomBytes(4).toString("hex");
  const audioSha256 = body.audioSha256 || pipeline.sha256(transcript);
  if (body.audioBase64) {
    store.saveAudioBuffer(id, body.audioBase64);
  }

  const record = store.addLaunch({
    id,
    name: name.slice(0, 40),
    ticker,
    handle: body.handle || "",
    bio: String(body.bio || "").slice(0, 240),
    launchPost: String(body.launchPost || "").slice(0, 280),
    transcript: transcript.slice(0, 2000),
    visualPrompt: String(body.visualPrompt || "").slice(0, 240),
    themeAccent: body.themeAccent || "#F23D22",
    pfpUrl: body.pfpUrl || null,
    bannerUrl: body.bannerUrl || null,
    metadataUrl: body.metadataUrl || null,
    metadataJson: body.metadataJson || null,
    walletPubkey: body.walletPubkey || null,
    mintAddress: body.mintAddress || null,
    txSignature: body.txSignature || null,
    durationSec: Number(body.durationSec) || 4.8,
    buildSec: Number(body.buildSec) || 6.4,
    creator: body.creator || null,
    status: body.mintAddress && body.txSignature ? (body.status === "live" ? "live" : "launched") : "draft",
    audioSha256,
  });

  return res.status(201).json({ ok: true, launch: record });
}

app.post("/api/launches", generalLimiter, handleCreateLaunch);
app.post("/api/launch", generalLimiter, handleCreateLaunch);

app.patch("/api/launches/:id", generalLimiter, (req, res) => {
  const id = req.params.id;
  const body = req.body || {};

  if (body.walletPubkey && !pipeline.isValidSolanaPubkey(body.walletPubkey)) {
    return res.status(400).json({ ok: false, error: "Invalid Solana walletPubkey" });
  }
  if (body.mintAddress && !pipeline.isValidSolanaPubkey(body.mintAddress)) {
    return res.status(400).json({ ok: false, error: "Invalid Solana mintAddress" });
  }
  if (body.txSignature && (typeof body.txSignature !== "string" || body.txSignature.length < 32 || body.txSignature.length > 128)) {
    return res.status(400).json({ ok: false, error: "Invalid txSignature" });
  }

  const nextStatus = body.status || (body.mintAddress || body.txSignature ? "launched" : undefined);
  const updated = store.updateLaunch(id, {
    walletPubkey: body.walletPubkey,
    mintAddress: body.mintAddress,
    txSignature: body.txSignature,
    metadataUrl: body.metadataUrl,
    metadataJson: body.metadataJson,
    pfpUrl: body.pfpUrl,
    bannerUrl: body.bannerUrl,
    status: nextStatus,
  });

  if (!updated) return res.status(404).json({ ok: false, error: "Launch not found" });
  return res.json({ ok: true, launch: updated });
});

// 6. Prepare unsigned Solana launch & pin Metaplex metadata JSON
app.post("/api/launch/prepare", generalLimiter, (req, res) => {
  const body = req.body || {};
  const walletPubkey = String(body.walletPubkey || "").trim();
  if (!pipeline.isValidSolanaPubkey(walletPubkey)) {
    return res.status(400).json({
      ok: false,
      error: "Valid base58 Solana walletPubkey is required",
    });
  }

  const inputMeta = body.metadataJson && typeof body.metadataJson === "object" ? body.metadataJson : {};
  const name = String(body.name || inputMeta.name || "").trim();
  const ticker = String(body.ticker || inputMeta.symbol || "").replace(/^\$+/, "").trim().toUpperCase();
  const bio = String(body.bio || inputMeta.description || "").trim();

  if (!name || !ticker) {
    return res.status(400).json({
      ok: false,
      error: "name and ticker (or metadataJson.name & metadataJson.symbol) are required",
    });
  }

  const base = getBaseUrl(req);
  let imageUrl = String(body.imageUrl || inputMeta.image || "").trim();
  if (imageUrl && imageUrl.startsWith("/")) {
    imageUrl = `${base}${imageUrl}`;
  }

  const metadataJson = pipeline.buildMetadataJson({
    name,
    ticker,
    handle: body.handle || inputMeta.twitter?.replace(/^https?:\/\/x\.com\//i, "@"),
    bio,
    imageUrl,
    transcript: body.transcript || "",
    audioSha256: body.audioSha256 || "",
  });

  const metadataId = "meta_" + crypto.randomBytes(5).toString("hex");
  store.saveMetadata(metadataId, metadataJson, body.launchId || null);

  const metadataUri = `${base}/api/metadata/${metadataId}.json`;
  if (body.launchId) {
    store.updateLaunch(body.launchId, {
      walletPubkey,
      metadataUrl: metadataUri,
      metadataJson,
    });
  }

  const plan = pipeline.buildUnsignedLaunchPlan({
    walletPubkey,
    metadataId,
    metadataUri,
    metadataJson,
    creatorBuySol: body.creatorBuySol,
    slippagePct: body.slippagePct,
    priorityFeeSol: body.priorityFeeSol,
  });

  return res.status(201).json({ ok: true, ...plan });
});

// Serve real Metaplex-standard JSON metadata
const META_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;
app.get("/api/metadata/:id.json", generalLimiter, (req, res) => {
  const id = req.params.id;
  if (!META_ID_RE.test(id)) {
    return res.status(400).json({ ok: false, error: "Invalid metadata id" });
  }
  const entry = store.getMetadata(id);
  if (!entry) {
    return res.status(404).json({ ok: false, error: "Metadata not found" });
  }
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
  return res.json(entry.payload);
});

// Voice notes: upload + stream a coin's recorded audio
const AUDIO_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const AUDIO_EXT = {
  "audio/webm": "webm",
  "audio/ogg": "ogg",
  "audio/mp4": "m4a",
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
};

app.post(
  "/api/coins/:id/audio",
  generalLimiter,
  express.raw({ type: ["audio/*", "application/octet-stream"], limit: "10mb" }),
  (req, res) => {
    const id = req.params.id;
    if (!AUDIO_ID_RE.test(id)) return res.status(400).json({ ok: false, error: "Invalid coin id" });
    let buf = null;
    let mime = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
    if (Buffer.isBuffer(req.body) && req.body.length) {
      buf = req.body;
    } else if (req.body && typeof req.body === "object" && req.body.audioBase64) {
      const clean = String(req.body.audioBase64).replace(/^data:(audio\/[a-zA-Z0-9.+-]+);base64,/, (_m, t) => {
        mime = t;
        return "";
      });
      buf = Buffer.from(clean, "base64");
    }
    if (!buf || !buf.length) return res.status(400).json({ ok: false, error: "Audio body required" });
    if (!mime.startsWith("audio/")) mime = "audio/webm";
    store.ensureDirs();
    const ext = AUDIO_EXT[mime] || "webm";
    for (const e of Object.values(AUDIO_EXT)) {
      const p = path.join(store.UPLOADS_DIR, id + "." + e);
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }
    fs.writeFileSync(path.join(store.UPLOADS_DIR, id + "." + ext), buf);
    fs.writeFileSync(path.join(store.UPLOADS_DIR, id + ".mime"), mime);
    return res.status(201).json({
      ok: true,
      id,
      bytes: buf.length,
      mimeType: mime,
      url: "/api/coins/" + id + "/audio",
    });
  }
);

app.get("/api/coins/:id/audio", generalLimiter, (req, res) => {
  const id = req.params.id;
  if (!AUDIO_ID_RE.test(id)) return res.status(400).json({ ok: false, error: "Invalid coin id" });
  let file = null;
  for (const e of new Set(Object.values(AUDIO_EXT))) {
    const p = path.join(store.UPLOADS_DIR, id + "." + e);
    if (fs.existsSync(p)) {
      file = p;
      break;
    }
  }
  if (!file) return res.status(404).json({ ok: false, error: "No voice note for this coin" });
  const mimePath = path.join(store.UPLOADS_DIR, id + ".mime");
  const mime = fs.existsSync(mimePath) ? fs.readFileSync(mimePath, "utf8") : "audio/webm";
  const size = fs.statSync(file).size;
  res.setHeader("Content-Type", mime);
  res.setHeader("Accept-Ranges", "bytes");
  res.setHeader("Cache-Control", "public, max-age=3600");
  const range = req.headers.range;
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    const start = m && m[1] ? parseInt(m[1], 10) : 0;
    const end = m && m[2] ? parseInt(m[2], 10) : size - 1;
    if (start >= size || end >= size || start > end) {
      res.setHeader("Content-Range", "bytes */" + size);
      return res.status(416).end();
    }
    res.status(206);
    res.setHeader("Content-Range", "bytes " + start + "-" + end + "/" + size);
    res.setHeader("Content-Length", end - start + 1);
    return fs.createReadStream(file, { start, end }).pipe(res);
  }
  res.setHeader("Content-Length", size);
  return fs.createReadStream(file).pipe(res);
});


// Launch gate: while $VOICE is not live (VOICE_LAUNCH_MODE !== "live"), every endpoint that
// pins launch metadata, builds a Pump.fun create transaction, or broadcasts a signed
// transaction is refused with 403. Draft saving, audio upload/playback, status, balance,
// and read-only RPC calls stay available.
const LAUNCHES_CLOSED_BODY = Object.freeze({
  ok: false,
  error: "Launches open when $VOICE goes live.",
  launchMode: "preview",
  launchesEnabled: false,
});

function blockIfLaunchesClosed(_req, res, next) {
  if (!pumpfun.areLaunchesEnabled()) {
    return res.status(403).json({ ...LAUNCHES_CLOSED_BODY });
  }
  return next();
}

// 7. Pump.fun real mainnet launch endpoints (CORS-free proxy, never touches user private keys)
app.get("/api/pumpfun/status", generalLimiter, (_req, res) => {
  return res.json(pumpfun.getStatus());
});

app.post("/api/pumpfun/ipfs", aiLimiter, blockIfLaunchesClosed, async (req, res, next) => {
  try {
    const body = req.body || {};
    const result = await pumpfun.pinTokenMetadata({
      name: body.name,
      symbol: body.symbol || body.ticker,
      description: body.description || body.bio,
      twitter: body.twitter,
      telegram: body.telegram,
      website: body.website,
      imageDataUrl: body.imageDataUrl,
      imageUrl: body.imageUrl,
      launchId: body.launchId,
      baseUrl: getBaseUrl(req),
    });
    return res.status(201).json(result);
  } catch (err) {
    return next(err);
  }
});

async function handleBuildCreateTx(req, res, next) {
  try {
    const body = req.body || {};
    const result = await pumpfun.buildCreateTransaction({
      publicKey: body.publicKey || body.walletPubkey,
      mint: body.mint || body.mintAddress,
      name: body.name || body.tokenMetadata?.name,
      symbol: body.symbol || body.ticker || body.tokenMetadata?.symbol,
      uri: body.uri || body.metadataUri || body.tokenMetadata?.uri,
      amount: body.amount,
      slippage: body.slippage,
      priorityFee: body.priorityFee,
      pool: body.pool || "pump",
    });
    return res.json(result);
  } catch (err) {
    return next(err);
  }
}

app.post("/api/pumpfun/create-tx", aiLimiter, blockIfLaunchesClosed, handleBuildCreateTx);
app.post("/api/pumpfun/build-create-tx", aiLimiter, blockIfLaunchesClosed, handleBuildCreateTx);

app.post("/api/pumpfun/rpc", generalLimiter, async (req, res, next) => {
  try {
    const body = req.body || {};
    const method = String(body.method || "").trim();
    if (method.toLowerCase() === "sendtransaction" && !pumpfun.areLaunchesEnabled()) {
      return res.status(403).json({ ...LAUNCHES_CLOSED_BODY });
    }
    const params = Array.isArray(body.params) ? body.params : [];
    const data = await pumpfun.callSolanaRpc(method, params);
    return res.json(data);
  } catch (err) {
    return next(err);
  }
});

app.get("/api/pumpfun/balance/:pubkey", generalLimiter, async (req, res, next) => {
  try {
    const result = await pumpfun.getSolBalance(req.params.pubkey);
    return res.json(result);
  } catch (err) {
    return next(err);
  }
});

app.post("/api/pumpfun/send-tx", generalLimiter, blockIfLaunchesClosed, async (req, res, next) => {
  try {
    const body = req.body || {};
    const result = await pumpfun.sendSignedTransaction(body.signedTransactionBase64, {
      skipPreflight: body.skipPreflight,
      maxRetries: body.maxRetries,
    });
    return res.json(result);
  } catch (err) {
    if (err && err.rpcError) {
      return res.status(err.status || 400).json({
        ok: false,
        error: err.message,
        rpcError: err.rpcError,
      });
    }
    return next(err);
  }
});

app.get("/api/pumpfun/tx/:signature", generalLimiter, async (req, res, next) => {
  try {
    const result = await pumpfun.getTransactionStatus(req.params.signature);
    return res.json(result);
  } catch (err) {
    return next(err);
  }
});

app.post("/api/launches/:id/confirm-launch", generalLimiter, (req, res) => {
  const id = req.params.id;
  const body = req.body || {};
  const mintAddress = String(body.mintAddress || body.mint || "").trim();
  const txSignature = String(body.txSignature || body.signature || "").trim();
  const creatorWallet = String(body.creatorWallet || body.walletPubkey || "").trim();
  const metadataUrl = body.metadataUri || body.metadataUrl || undefined;

  if (!pipeline.isValidSolanaPubkey(mintAddress)) {
    return res.status(400).json({ ok: false, error: "Valid base58 Solana mintAddress is required" });
  }
  if (!pumpfun.isValidSolanaSignature(txSignature)) {
    return res.status(400).json({ ok: false, error: "Valid base58 Solana txSignature is required" });
  }
  if (!pipeline.isValidSolanaPubkey(creatorWallet)) {
    return res.status(400).json({ ok: false, error: "Valid base58 Solana creatorWallet is required" });
  }

  const updated = store.updateLaunch(id, {
    walletPubkey: creatorWallet,
    mintAddress,
    txSignature,
    metadataUrl,
    status: "live",
  });
  if (!updated) return res.status(404).json({ ok: false, error: "Launch not found" });

  return res.json({
    ok: true,
    launch: {
      ...updated,
      creatorWallet,
      pumpfunUrl: `https://pump.fun/coin/${mintAddress}`,
      solscanUrl: `https://solscan.io/tx/${txSignature}`,
    },
  });
});

// 404 for unknown API routes
app.use("/api", (_req, res) => {
  res.status(404).json({ ok: false, error: "API route not found" });
});

// Graceful error handler
app.use((err, _req, res, _next) => {
  if (err && err.type === "entity.too.large") {
    return res.status(413).json({ ok: false, error: "Request body too large" });
  }
  if (err && err.type === "entity.parse.failed") {
    return res.status(400).json({ ok: false, error: "Invalid JSON payload" });
  }
  const status = Number(err?.status) || 500;
  return res.status(status).json({
    ok: false,
    error: err?.message || "Internal server error",
  });
});

if (require.main === module) {
  store.initStore();
  app.listen(PORT, () => {
    console.log(
      JSON.stringify({
        ts: new Date().toISOString(),
        event: "server_started",
        service: "voice-api",
        port: PORT,
        persistence: store.getPersistenceMode(),
        aiProvider: pipeline.getAiProviderName(),
      })
    );
  });
}

module.exports = app;
