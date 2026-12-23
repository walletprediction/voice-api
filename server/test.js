"use strict";
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const SERVER_ENTRY = path.join(__dirname, "index.js");

function pngDimensions(buf) {
  assert(buf.length > 24, "PNG buffer too small");
  assert.strictEqual(buf[0], 0x89);
  assert.strictEqual(buf[1], 0x50);
  assert.strictEqual(buf[2], 0x4e);
  assert.strictEqual(buf[3], 0x47);
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

function startServer({ port, dataDir, extraEnv = {} }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER_ENTRY], {
      env: {
        ...process.env,
        NODE_ENV: "test",
        PORT: String(port),
        DATA_DIR: dataDir,
        ...extraEnv,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stderr = "";
    child.stderr.on("data", (d) => { stderr += d.toString(); });

    const deadline = Date.now() + 8000;
    const poll = async () => {
      if (child.exitCode !== null) {
        return reject(new Error(`Server exited early (${child.exitCode}): ${stderr}`));
      }
      try {
        const r = await fetch(`http://127.0.0.1:${port}/health`);
        if (r.ok) return resolve(child);
      } catch {}
      if (Date.now() > deadline) {
        child.kill("SIGKILL");
        return reject(new Error(`Server failed to start in time: ${stderr}`));
      }
      setTimeout(poll, 120);
    };
    setTimeout(poll, 120);
  });
}

function stopServer(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null) return resolve();
    child.once("exit", () => resolve());
    child.kill("SIGTERM");
    setTimeout(() => {
      if (child.exitCode === null) child.kill("SIGKILL");
      resolve();
    }, 2000);
  });
}

async function runTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "voice-api-test-"));
  const port = 3481;
  const base = `http://127.0.0.1:${port}`;
  let server = null;
  let passed = 0;
  let failed = 0;

  async function test(name, fn) {
    try {
      await fn();
      passed++;
      console.log(`  PASS  ${name}`);
    } catch (err) {
      failed++;
      console.error(`  FAIL  ${name}: ${err.message}`);
    }
  }

  try {
    server = await startServer({ port, dataDir: tmpDir, extraEnv: { VOICE_LAUNCH_MODE: "preview" } });

    await test("GET /health returns service info, persistence, and providers", async () => {
      const r = await fetch(`${base}/health`);
      assert.strictEqual(r.status, 200);
      const j = await r.json();
      assert.strictEqual(j.ok, true);
      assert.strictEqual(j.service, "voice-api");
      assert(["sqlite", "json-atomic"].includes(j.persistence));
      assert(typeof j.uptime === "number");
      assert(typeof j.aiProvider === "string" && j.aiProvider.length > 0);
    });

    await test("CORS allows https://sayvoice.fun and handles OPTIONS preflight", async () => {
      const r = await fetch(`${base}/api/launches`, {
        method: "OPTIONS",
        headers: { Origin: "https://sayvoice.fun" },
      });
      assert.strictEqual(r.status, 204);
      assert.strictEqual(r.headers.get("access-control-allow-origin"), "https://sayvoice.fun");
    });

    await test("POST /api/transcribe accepts client Web Speech transcript", async () => {
      const r = await fetch(`${base}/api/transcribe`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ transcript: "my friend Nexus, the cheese teeth ass boy.", durationSec: 3.4 }),
      });
      assert.strictEqual(r.status, 200);
      const j = await r.json();
      assert.strictEqual(j.ok, true);
      assert.strictEqual(j.transcript, "my friend Nexus, the cheese teeth ass boy.");
      assert(j.audioSha256.startsWith("sha256:"));
    });

    await test("POST /api/transcribe accepts multipart/form-data audio + transcript", async () => {
      const boundary = "----VoiceTestBoundary77";
      const body = [
        `--${boundary}\r\nContent-Disposition: form-data; name="transcript"\r\n\r\nLaunch Cheese Teeth\r\n`,
        `--${boundary}\r\nContent-Disposition: form-data; name="audio"; filename="pitch.webm"\r\nContent-Type: audio/webm\r\n\r\nFAKEWEBMBYTES1234\r\n`,
        `--${boundary}--\r\n`,
      ].join("");
      const r = await fetch(`${base}/api/transcribe`, {
        method: "POST",
        headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
        body,
      });
      assert.strictEqual(r.status, 200);
      const j = await r.json();
      assert.strictEqual(j.ok, true);
      assert.strictEqual(j.transcript, "Launch Cheese Teeth");
      assert(j.bytes > 0);
    });

    await test("POST /api/transcribe handles audio-only gracefully without server STT key", async () => {
      const r = await fetch(`${base}/api/transcribe`, {
        method: "POST",
        headers: { "Content-Type": "audio/webm" },
        body: Buffer.from("RIFF0000WEBMFAKE"),
      });
      assert.strictEqual(r.status, 200);
      const j = await r.json();
      assert(typeof j.audioSha256 === "string");
      assert(j.ok === true || j.needsClientTranscript === true);
    });

    await test("POST /api/transcribe rejects empty payload with 400", async () => {
      const r = await fetch(`${base}/api/transcribe`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.strictEqual(r.status, 400);
    });

    let nexusKit = null;
    await test("POST /api/generate handles Nexus live pitch (Pollinations/LLM or fallback)", async () => {
      const r = await fetch(`${base}/api/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ transcript: "my friend Nexus, the cheese teeth ass boy." }),
      });
      assert.strictEqual(r.status, 200);
      const j = await r.json();
      nexusKit = j;
      assert.strictEqual(j.ok, true);
      assert(j.name && j.name.length >= 2, "missing name");
      assert(j.ticker && /^[A-Z0-9]{2,8}$/.test(j.ticker), "bad ticker: " + j.ticker);
      assert(j.handle && j.handle.startsWith("@"), "bad handle");
      assert(j.bio && j.bio.length >= 15, "bio too short");
      assert(j.launchPost && j.launchPost.length >= 20, "launchPost too short");
      assert(j.visualPrompt && j.visualPrompt.length >= 15, "missing visualPrompt");
      assert(j.metadataJson && j.metadataJson.symbol === j.ticker, "bad metadataJson");
      assert(/^#[0-9a-fA-F]{6}$/.test(j.themeAccent), "bad themeAccent");
      console.log(`        Nexus live kit (${j.provider}): ${j.name} ($${j.ticker}) ${j.handle} | ${j.bio}`);
    });

    await test("POST /api/generate deterministic fallback nails Nexus pitch", async () => {
      const r = await fetch(`${base}/api/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ transcript: "my friend Nexus, the cheese teeth ass boy.", skipRemote: true }),
      });
      assert.strictEqual(r.status, 200);
      const j = await r.json();
      assert.strictEqual(j.provider, "deterministic");
      assert.strictEqual(j.name, "Nexus");
      assert.strictEqual(j.ticker, "NEXUS");
      assert.strictEqual(j.handle, "@nexusfun");
      assert(j.bio.toLowerCase().includes("cheese teeth"));
      assert(j.launchPost.includes("$NEXUS"));
    });

    await test("POST /api/generate rejects empty transcript with 400", async () => {
      const r = await fetch(`${base}/api/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ transcript: "   " }),
      });
      assert.strictEqual(r.status, 400);
    });

    let artResult = null;
    await test("POST /api/art generates real 512x512 PFP PNG & 1200x360 X banner PNG", async () => {
      const r = await fetch(`${base}/api/art`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: nexusKit?.name || "Nexus",
          ticker: nexusKit?.ticker || "NEXUS",
          handle: nexusKit?.handle || "@nexusfun",
          visualPrompt: nexusKit?.visualPrompt || "Cheese teeth mascot",
          themeAccent: nexusKit?.themeAccent || "#F59E0B",
          seed: 42,
        }),
      });
      assert.strictEqual(r.status, 200);
      const j = await r.json();
      artResult = j;
      assert.strictEqual(j.ok, true);
      assert(j.pfpDataUrl.startsWith("data:image/png;base64,"));
      assert(j.bannerDataUrl.startsWith("data:image/png;base64,"));

      const pfpResp = await fetch(`${base}${j.pfpUrl}`);
      assert.strictEqual(pfpResp.status, 200);
      assert.strictEqual(pfpResp.headers.get("content-type"), "image/png");
      const pfpDims = pngDimensions(Buffer.from(await pfpResp.arrayBuffer()));
      assert.deepStrictEqual(pfpDims, { width: 512, height: 512 });

      const banResp = await fetch(`${base}${j.bannerUrl}`);
      assert.strictEqual(banResp.status, 200);
      const banDims = pngDimensions(Buffer.from(await banResp.arrayBuffer()));
      assert.deepStrictEqual(banDims, { width: 1200, height: 360 });
    });

    let createdId = null;
    const validWallet = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
    const validMint = "So11111111111111111111111111111111111111112";
    const fakeTxSig = "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW";

    await test("POST /api/launches + GET /api/launches/:id + PATCH /api/launches/:id", async () => {
      const createResp = await fetch(`${base}/api/launches`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: nexusKit?.name || "Nexus",
          ticker: nexusKit?.ticker || "NEXUS",
          handle: nexusKit?.handle || "@nexusfun",
          bio: nexusKit?.bio || "Cheese teeth legend",
          launchPost: nexusKit?.launchPost || "Spoke $NEXUS live",
          transcript: "my friend Nexus, the cheese teeth ass boy.",
          pfpUrl: artResult?.pfpUrl,
          bannerUrl: artResult?.bannerUrl,
          walletPubkey: validWallet,
        }),
      });
      assert.strictEqual(createResp.status, 201);
      const created = await createResp.json();
      createdId = created.launch.id;
      assert.strictEqual(created.launch.status, "draft");

      const patchResp = await fetch(`${base}/api/launches/${createdId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mintAddress: validMint,
          txSignature: fakeTxSig,
        }),
      });
      assert.strictEqual(patchResp.status, 200);
      const patched = await patchResp.json();
      assert.strictEqual(patched.launch.status, "launched");
      assert.strictEqual(patched.launch.mintAddress, validMint);
      assert.strictEqual(patched.launch.txSignature, fakeTxSig);
    });

    await test("POST /api/launch/prepare rejects invalid Solana pubkey with 400", async () => {
      const r = await fetch(`${base}/api/launch/prepare`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ walletPubkey: "not-a-valid-pubkey", name: "Nexus", ticker: "NEXUS" }),
      });
      assert.strictEqual(r.status, 400);
    });

    let metadataId = null;
    await test("POST /api/launch/prepare pins Metaplex JSON & returns unsigned tx plan", async () => {
      const r = await fetch(`${base}/api/launch/prepare`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          launchId: createdId,
          walletPubkey: validWallet,
          name: nexusKit?.name || "Nexus",
          ticker: nexusKit?.ticker || "NEXUS",
          handle: nexusKit?.handle || "@nexusfun",
          bio: nexusKit?.bio || "Cheese teeth legend",
          imageUrl: artResult?.pfpUrl,
          creatorBuySol: 0.25,
        }),
      });
      assert.strictEqual(r.status, 201);
      const j = await r.json();
      metadataId = j.metadataId;
      assert.strictEqual(j.ok, true);
      assert(j.metadataUri.endsWith(`/api/metadata/${metadataId}.json`));
      assert.strictEqual(j.transactionPlan.privateKeyTouchedServerSide, false);
      assert.strictEqual(j.pumpPortalRequest.action, "create");
      assert.strictEqual(j.pumpPortalRequest.amount, 0.25);

      const metaResp = await fetch(`${base}/api/metadata/${metadataId}.json`);
      assert.strictEqual(metaResp.status, 200);
      const meta = await metaResp.json();
      assert.strictEqual(meta.symbol, nexusKit?.ticker || "NEXUS");
      assert.strictEqual(meta.external_url, "https://sayvoice.fun");
      assert(Array.isArray(meta.attributes) && meta.attributes.length >= 2);
    });

    await test("Persistence survives full server restart (launches + metadata)", async () => {
      await stopServer(server);
      server = await startServer({ port, dataDir: tmpDir, extraEnv: { VOICE_LAUNCH_MODE: "preview" } });

      const r1 = await fetch(`${base}/api/launches/${createdId}`);
      assert.strictEqual(r1.status, 200);
      const j1 = await r1.json();
      assert.strictEqual(j1.launch.id, createdId);
      assert.strictEqual(j1.launch.status, "launched");
      assert.strictEqual(j1.launch.mintAddress, validMint);

      const r2 = await fetch(`${base}/api/metadata/${metadataId}.json`);
      assert.strictEqual(r2.status, 200);
      const j2 = await r2.json();
      assert.strictEqual(j2.external_url, "https://sayvoice.fun");
    });

    await test("POST/GET /api/coins/:id/audio uploads and Range-streams audio", async () => {
      const sample = Buffer.from("0123456789ABCDEF");
      const up = await fetch(`${base}/api/coins/${createdId}/audio`, {
        method: "POST",
        headers: { "Content-Type": "audio/webm" },
        body: sample,
      });
      assert.strictEqual(up.status, 201);

      const dl = await fetch(`${base}/api/coins/${createdId}/audio`, {
        headers: { Range: "bytes=0-3" },
      });
      assert.strictEqual(dl.status, 206);
      const slice = Buffer.from(await dl.arrayBuffer()).toString();
      assert.strictEqual(slice, "0123");
    });

    await test("Unknown /api/* route returns 404 JSON", async () => {
      const r = await fetch(`${base}/api/does-not-exist`);
      assert.strictEqual(r.status, 404);
      const j = await r.json();
      assert.strictEqual(j.ok, false);
    });

    await test("Per-IP token-bucket rate limiter returns 429 + Retry-After", async () => {
      const rlPort = 3482;
      const rlServer = await startServer({
        port: rlPort,
        dataDir: tmpDir,
        extraEnv: { RATE_LIMIT_MAX: "2" },
      });
      try {
        const statuses = [];
        for (let i = 0; i < 4; i++) {
          const r = await fetch(`http://127.0.0.1:${rlPort}/api/stats`);
          statuses.push(r.status);
          if (r.status === 429) {
            assert(r.headers.get("retry-after"), "missing Retry-After header");
          }
        }
        assert(statuses.includes(429), "expected 429 in " + JSON.stringify(statuses));
    
    await test("GET /api/pumpfun/status returns PumpPortal local readiness", async () => {
      const r = await fetch(`${base}/api/pumpfun/status`);
      assert.strictEqual(r.status, 200);
      const j = await r.json();
      assert.strictEqual(j.ok, true);
      assert.strictEqual(j.provider, "pumpportal-local");
      assert.strictEqual(j.network, "mainnet-beta");
      assert.strictEqual(j.platformFeeSol, 0);
      assert.strictEqual(j.launchMode, "preview");
      assert.strictEqual(j.launchesEnabled, false);
      assert(/Preview mode/.test(j.note), "expected preview note, got: " + j.note);
    });

    const closedBodyCheck = (j) => {
      assert.strictEqual(j.ok, false);
      assert.strictEqual(j.error, "Launches open when $VOICE goes live.");
      assert.strictEqual(j.launchMode, "preview");
      assert.strictEqual(j.launchesEnabled, false);
    };
    const postJson = (url, body) =>
      fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

    await test("Preview mode: POST /api/pumpfun/ipfs, create-tx, build-create-tx, send-tx return 403", async () => {
      const tinyPng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
      const txBody = {
        publicKey: validWallet,
        mint: validMint,
        name: "Voice Test Coin",
        symbol: "VTEST",
        uri: "https://voice-api-e407.onrender.com/health",
        amount: 0,
      };
      const calls = [
        ["/api/pumpfun/ipfs", { name: "Voice Test Coin", symbol: "VTEST", imageDataUrl: tinyPng }],
        ["/api/pumpfun/create-tx", txBody],
        ["/api/pumpfun/build-create-tx", txBody],
        ["/api/pumpfun/send-tx", { signedTransactionBase64: Buffer.alloc(200, 1).toString("base64") }],
      ];
      for (const [route, body] of calls) {
        const r = await postJson(base + route, body);
        assert.strictEqual(r.status, 403, route + " expected 403, got " + r.status);
        closedBodyCheck(await r.json());
      }
    });

    await test("Preview mode: RPC sendTransaction returns 403 (any casing), read-only RPC not blocked", async () => {
      for (const method of ["sendTransaction", " SENDTRANSACTION ", "SendTransaction"]) {
        const r = await postJson(base + "/api/pumpfun/rpc", { method, params: ["AAAA"] });
        assert.strictEqual(r.status, 403, method + " expected 403, got " + r.status);
        closedBodyCheck(await r.json());
      }
      const readCalls = [
        ["getLatestBlockhash", []],
        ["getBalance", [validWallet]],
        ["getAccountInfo", [validWallet]],
        ["getSignatureStatuses", [[fakeTxSig]]],
        ["simulateTransaction", [Buffer.alloc(200, 1).toString("base64"), { encoding: "base64" }]],
      ];
      for (const [method, params] of readCalls) {
        const r = await postJson(base + "/api/pumpfun/rpc", { method, params });
        assert.notStrictEqual(r.status, 403, method + " must not be blocked by preview mode");
      }
      const bal = await fetch(base + "/api/pumpfun/balance/" + validWallet);
      assert.notStrictEqual(bal.status, 403, "balance must not be blocked by preview mode");
      assert([200, 502].includes(bal.status), "unexpected balance status " + bal.status);
    });

    await test("Preview mode: draft saving + audio upload/playback still work", async () => {
      const r = await postJson(base + "/api/launches", {
        transcript: "preview mode draft coin",
        name: "Preview Draft",
        ticker: "PDRAFT",
      });
      assert.strictEqual(r.status, 201);
      const j = await r.json();
      assert.strictEqual(j.launch.status, "draft");
      const audio = Buffer.from("RIFFPREVIEWDRAFTAUDIO");
      const up = await fetch(base + "/api/coins/" + j.launch.id + "/audio", {
        method: "POST",
        headers: { "Content-Type": "audio/webm" },
        body: audio,
      });
      assert.strictEqual(up.status, 201, "audio upload status " + up.status);
      const play = await fetch(base + "/api/coins/" + j.launch.id + "/audio", { headers: { Range: "bytes=0-3" } });
      assert.strictEqual(play.status, 206, "audio playback status " + play.status);
      const list = await fetch(base + "/api/launches?limit=30");
      assert.strictEqual(list.status, 200);
    });

    let pfMetaUri = null;
    const livePort = 3483;
    const liveBase = "http://127.0.0.1:" + livePort;
    let liveServer = null;
    try {
    liveServer = await startServer({ port: livePort, dataDir: tmpDir, extraEnv: { VOICE_LAUNCH_MODE: " LIVE " } });

    await test("Live mode: GET /api/pumpfun/status reports launchMode live + launchesEnabled true", async () => {
      const r = await fetch(liveBase + "/api/pumpfun/status");
      assert.strictEqual(r.status, 200);
      const j = await r.json();
      assert.strictEqual(j.launchMode, "live");
      assert.strictEqual(j.launchesEnabled, true);
      assert.strictEqual(j.note, "Zero platform fee. Standard Solana network fee, account rent, and optional dev buy apply.");
    });

    await test("POST /api/pumpfun/ipfs validates inputs and pins image + Metaplex metadata", async () => {
      const bad = await fetch(`${liveBase}/api/pumpfun/ipfs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "OnlyName" }),
      });
      assert.strictEqual(bad.status, 400);

      const tinyPng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
      const r = await fetch(`${liveBase}/api/pumpfun/ipfs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Voice Test Coin",
          symbol: "$VTEST",
          description: "Spoken test coin for Pump.fun metadata pinning.",
          twitter: "https://x.com/voicetestfun",
          website: "https://sayvoice.fun",
          imageDataUrl: tinyPng,
          launchId: createdId,
        }),
      });
      assert.strictEqual(r.status, 201);
      const j = await r.json();
      assert.strictEqual(j.ok, true);
      assert(j.metadataUri.includes("/api/metadata/"));
      assert(j.imageUrl.includes("/api/assets/"));
      pfMetaUri = j.metadataUri;

      const metaR = await fetch(j.metadataUri);
      assert.strictEqual(metaR.status, 200);
      const metaJ = await metaR.json();
      assert.strictEqual(metaJ.symbol, "VTEST");
      assert.strictEqual(metaJ.createdOn, "https://pump.fun");

      const imgR = await fetch(j.imageUrl);
      assert.strictEqual(imgR.status, 200);
      assert.strictEqual(imgR.headers.get("content-type"), "image/png");
    });

    await test("POST /api/pumpfun/create-tx validates inputs and builds real unsigned VersionedTransaction live", async () => {
      const bad = await fetch(`${liveBase}/api/pumpfun/create-tx`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ publicKey: "bad", mint: validMint, name: "Bad", symbol: "BAD", uri: pfMetaUri }),
      });
      assert.strictEqual(bad.status, 400);

      const r = await fetch(`${liveBase}/api/pumpfun/create-tx`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          publicKey: validWallet,
          mint: validMint,
          name: "Voice Test Coin",
          symbol: "VTEST",
          uri: "https://voice-api-e407.onrender.com/health",
          amount: 0,
          slippage: 10,
          priorityFee: 0.0005,
        }),
      });
      assert.strictEqual(r.status, 200);
      const j = await r.json();
      assert.strictEqual(j.ok, true);
      assert.strictEqual(j.provider, "pumpportal-local");
      assert(j.bytes > 200, "expected serialized VersionedTransaction bytes");
      const raw = Buffer.from(j.transactionBase64, "base64");
      assert.strictEqual(raw.length, j.bytes);
      // Solana VersionedTransaction starts with signature count (2 = creator + mint)
      assert.strictEqual(raw[0], 2);
      assert.strictEqual(j.pumpfunUrl, `https://pump.fun/coin/${validMint}`);
      console.log(`        Live PumpPortal unsigned create-tx verified: ${j.bytes} bytes (0 SOL broadcast)`);
    });
    } finally {
      await stopServer(liveServer);
    }

    await test("POST /api/pumpfun/rpc blocks disallowed methods with 400", async () => {
      const r = await fetch(`${base}/api/pumpfun/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ method: "requestAirdrop", params: [validWallet, 1000000000] }),
      });
      assert.strictEqual(r.status, 400);
    });

    await test("POST /api/launches/:id/confirm-launch validates and marks coin live with pump.fun URL", async () => {
      const bad = await fetch(`${base}/api/launches/${createdId}/confirm-launch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mintAddress: "bad", txSignature: "short", creatorWallet: validWallet }),
      });
      assert.strictEqual(bad.status, 400);

      const r = await fetch(`${base}/api/launches/${createdId}/confirm-launch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mintAddress: validMint,
          txSignature: fakeTxSig,
          creatorWallet: validWallet,
          metadataUri: pfMetaUri,
        }),
      });
      assert.strictEqual(r.status, 200);
      const j = await r.json();
      assert.strictEqual(j.ok, true);
      assert.strictEqual(j.launch.status, "live");
      assert.strictEqual(j.launch.pumpfunUrl, `https://pump.fun/coin/${validMint}`);
      assert.strictEqual(j.launch.solscanUrl, `https://solscan.io/tx/${fakeTxSig}`);
    });
  } finally {
        await stopServer(rlServer);
      }
    });
  } finally {
    await stopServer(server);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log(`\n=== VOICE API TEST SUMMARY: ${passed} passed, ${failed} failed ===`);
  if (failed > 0) process.exit(1);
}

runTests().catch((err) => {
  console.error("Fatal test error:", err);
  process.exit(1);
});
