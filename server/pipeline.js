"use strict";
const crypto = require("crypto");

const SOLANA_BASE58_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

const THEME_ACCENTS = [
  "#F23D22",
  "#F59E0B",
  "#4F2EE8",
  "#0B8F5F",
  "#D936B0",
  "#0EA5E9",
  "#18181B",
];

function sha256(input) {
  return "sha256:" + crypto.createHash("sha256").update(input || "").digest("hex");
}

function isValidSolanaPubkey(str) {
  return typeof str === "string" && SOLANA_BASE58_RE.test(str.trim());
}

function getAiProviderName() {
  if (process.env.OPENAI_API_KEY) return "openai";
  if (process.env.ANTHROPIC_API_KEY) return "anthropic";
  if (process.env.GROQ_API_KEY) return "groq";
  return "pollinations+deterministic";
}

function getTranscribeProviderName() {
  if (process.env.OPENAI_API_KEY) return "openai-whisper";
  if (process.env.GROQ_API_KEY) return "groq-whisper";
  return "client-webspeech+fallback";
}

function getArtProviderName() {
  return "pollinations+flat-vector";
}

function pickThemeAccent(text) {
  const lower = String(text || "").toLowerCase();
  if (/cheese|gold|amber|bus|taxi|sun|honey|pizza/.test(lower)) return "#F59E0B";
  if (/ramen|fire|hot|red|koi|chili|voice|tape|vinyl/.test(lower)) return "#F23D22";
  if (/frog|mint|leaf|forest|green|matcha|tea/.test(lower)) return "#0B8F5F";
  if (/purple|violet|neon|cyber|arcade|wizard/.test(lower)) return "#4F2EE8";
  if (/ocean|ice|blue|sky|cloud|wave|water/.test(lower)) return "#0EA5E9";
  if (/static|noir|crt|black|mono|shadow|void/.test(lower)) return "#18181B";
  let h = 0;
  for (let i = 0; i < lower.length; i++) h = (h * 31 + lower.charCodeAt(i)) >>> 0;
  return THEME_ACCENTS[h % THEME_ACCENTS.length];
}

function sanitizeHandle(raw, fallbackName) {
  let clean = String(raw || "")
    .trim()
    .replace(/^@+/, "")
    .replace(/[^a-zA-Z0-9_]/g, "")
    .toLowerCase();
  if (!clean || clean.length < 2) {
    clean = String(fallbackName || "voicecoin")
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "")
      .slice(0, 11) + "fun";
  }
  return "@" + clean.slice(0, 15);
}

function sanitizeTicker(raw, fallbackName) {
  let clean = String(raw || "")
    .replace(/^\$+/, "")
    .replace(/[^A-Za-z0-9]/g, "")
    .toUpperCase()
    .slice(0, 8);
  if (!clean || clean.length < 2) {
    clean = String(fallbackName || "VOX")
      .replace(/[^A-Za-z0-9]/g, "")
      .toUpperCase()
      .slice(0, 5) || "VOX";
  }
  return clean;
}

function buildMetadataJson({ name, ticker, handle, bio, imageUrl = "", transcript = "", audioSha256 = "" }) {
  const cleanHandle = sanitizeHandle(handle, name).replace(/^@/, "");
  return {
    name: String(name).slice(0, 32),
    symbol: sanitizeTicker(ticker, name),
    description: String(bio || "").slice(0, 240),
    image: imageUrl || "",
    showName: true,
    createdOn: "https://sayvoice.fun",
    external_url: "https://sayvoice.fun",
    twitter: `https://x.com/${cleanHandle}`,
    attributes: [
      { trait_type: "Origin", value: "Voice Launchpad" },
      { trait_type: "Input Mode", value: "Spoken Audio" },
      ...(audioSha256 ? [{ trait_type: "Audio SHA-256", value: audioSha256 }] : []),
      ...(transcript ? [{ trait_type: "Spoken Pitch", value: String(transcript).slice(0, 140) }] : []),
    ],
  };
}

function extractJsonObject(rawText) {
  if (!rawText || typeof rawText !== "string") return null;
  const trimmed = rawText.trim();
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenceMatch ? fenceMatch[1].trim() : trimmed;
  const firstBrace = candidate.indexOf("{");
  const lastBrace = candidate.lastIndexOf("}");
  if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) return null;
  try {
    return JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
  } catch {
    return null;
  }
}

async function transcribeAudio({ audioBuffer, audioBase64, mimeType = "audio/webm", transcript, transcriptHint, durationSec }) {
  const dur = Math.max(0.5, Math.min(180, Number(durationSec) || 4.5));
  let buf = audioBuffer || null;
  if (!buf && audioBase64) {
    const clean = String(audioBase64).replace(/^data:audio\/[^;]+;base64,/, "");
    buf = Buffer.from(clean, "base64");
  }

  const clientText = String(transcript || transcriptHint || "").trim();
  const audioHash = sha256(buf && buf.length ? buf : clientText || String(Date.now()));

  // 1. OpenAI Whisper if key configured + audio provided
  if (process.env.OPENAI_API_KEY && buf && buf.length > 0) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const ext = mimeType.includes("wav") ? "wav" : mimeType.includes("mp4") ? "mp4" : mimeType.includes("ogg") ? "ogg" : "webm";
      const form = new FormData();
      form.append("file", new Blob([buf], { type: mimeType }), `pitch.${ext}`);
      form.append("model", "whisper-1");

      const resp = await fetch("https://api.openai.com/v1/audio/transcriptions", {
        method: "POST",
        headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
        body: form,
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (resp.ok) {
        const data = await resp.json();
        const text = String(data.text || "").trim();
        if (text) {
          return {
            ok: true,
            provider: "openai-whisper",
            transcript: text,
            durationSec: dur,
            audioSha256: audioHash,
            bytes: buf.length,
          };
        }
      }
    } catch {
      clearTimeout(timer);
    }
  }

  // 2. Groq Whisper if key configured + audio provided
  if (process.env.GROQ_API_KEY && buf && buf.length > 0) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const ext = mimeType.includes("wav") ? "wav" : mimeType.includes("mp4") ? "mp4" : mimeType.includes("ogg") ? "ogg" : "webm";
      const form = new FormData();
      form.append("file", new Blob([buf], { type: mimeType }), `pitch.${ext}`);
      form.append("model", "whisper-large-v3-turbo");

      const resp = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
        method: "POST",
        headers: { Authorization: `Bearer ${process.env.GROQ_API_KEY}` },
        body: form,
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (resp.ok) {
        const data = await resp.json();
        const text = String(data.text || "").trim();
        if (text) {
          return {
            ok: true,
            provider: "groq-whisper",
            transcript: text,
            durationSec: dur,
            audioSha256: audioHash,
            bytes: buf.length,
          };
        }
      }
    } catch {
      clearTimeout(timer);
    }
  }

  // 3. Client-supplied Web Speech API / in-browser Whisper transcript
  if (clientText) {
    return {
      ok: true,
      provider: "client-transcript",
      transcript: clientText.slice(0, 2000),
      durationSec: dur,
      audioSha256: audioHash,
      bytes: buf ? buf.length : 0,
    };
  }

  // 4. Audio uploaded without server STT key and without client transcript -> clean non-crashing response
  if (buf && buf.length > 0) {
    return {
      ok: false,
      provider: "fallback-needs-client-stt",
      needsClientTranscript: true,
      error: "Server STT key not configured; use browser Web Speech API or pass transcript in request.",
      transcript: "",
      durationSec: dur,
      audioSha256: audioHash,
      bytes: buf.length,
    };
  }

  const err = new Error("Provide an audio file (multipart/raw/base64) or a transcript string.");
  err.status = 400;
  throw err;
}

function deterministicGenerateKit(transcript) {
  const clean = String(transcript || "").trim();
  const stop = new Set([
    "a", "an", "the", "of", "for", "with", "on", "in", "at", "to", "my", "your",
    "this", "that", "is", "are", "was", "be", "make", "coin", "token", "launch",
    "called", "named", "about", "like", "just", "literally", "friend", "homie",
    "buddy", "dude", "guy", "boy", "girl", "man", "bro", "ass", "and", "or",
    "but", "doing", "who", "has", "got", "very", "super", "really", "yo", "hey",
    "want", "wanna", "create", "build", "solana", "crypto", "ticker", "dollar",
  ]);

  const tickerMatch =
    clean.match(/ticker\s+([A-Za-z0-9]{2,8})/i) ||
    clean.match(/dollar\s+([A-Za-z0-9]{2,8})/i) ||
    clean.match(/\$([A-Za-z0-9]{2,8})/);

  let name = "";
  const explicitNameMatch =
    clean.match(/(?:called|named|launch|call it)\s+([A-Z]?[a-zA-Z0-9]+(?:\s+[A-Z]?[a-zA-Z0-9]+)?)/i) ||
    clean.match(/(?:my\s+(?:friend|homie|buddy|bro|boy)\s+)([A-Za-z0-9]+)/i);

  if (explicitNameMatch) {
    const rawTokens = explicitNameMatch[1]
      .split(/\s+/)
      .filter((w) => w && !stop.has(w.toLowerCase()));
    if (rawTokens.length) {
      name = rawTokens
        .slice(0, 2)
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
        .join(" ");
    }
  }

  // Extract capitalized proper noun if still empty
  if (!name) {
    const proper = clean.match(/\b[A-Z][a-zA-Z0-9]{2,}\b/g) || [];
    const usable = proper.filter((w) => !stop.has(w.toLowerCase()));
    if (usable.length) {
      name = usable[0];
    }
  }

  if (!name) {
    const words = clean.replace(/[^a-zA-Z0-9\s]/g, " ").split(/\s+/).filter(Boolean);
    const core = words.filter((w) => !stop.has(w.toLowerCase()) && w.length >= 2);
    const picked = (core.length ? core : words).slice(0, 2);
    name = picked.map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(" ") || "Signal";
  }

  const ticker = sanitizeTicker(tickerMatch ? tickerMatch[1] : name.replace(/\s+/g, ""), name);
  const handle = sanitizeHandle("", name);
  const themeAccent = pickThemeAccent(clean);

  // Extract funny/vivid descriptor phrase for bio & post
  const descriptor = clean
    .replace(/^(?:launch|make|create|call it)\s+(?:a\s+coin\s+)?(?:called|named)?\s*/i, "")
    .replace(/^(?:my\s+(?:friend|homie|buddy|bro|boy)\s+)/i, "")
    .replace(/\b(?:ticker|dollar)\s+[A-Za-z0-9]+\.?\s*/gi, "")
    .replace(/\s+/g, " ")
    .trim();

  const shortDesc = descriptor.replace(/[.!?]+$/, "").slice(0, 96);
  const bio = shortDesc.length >= 10
    ? `${name} ($${ticker}) on Solana — ${shortDesc}. Spoken live on sayvoice.fun.`.slice(0, 158)
    : `${name} ($${ticker}) — voice-launched Solana coin spoken straight to chain on sayvoice.fun.`;

  const launchPost = `Just spoke $${ticker} (${name}) into existence on sayvoice.fun — ${shortDesc || "zero typing, pure voice launch on Solana"}. ${handle}`.slice(0, 270);

  const visualPrompt = `Bold flat 2-color geometric vector mascot icon for ${name} ($${ticker}): ${shortDesc || clean.slice(0, 80)}, crisp silhouette, centered, high contrast`;

  const metadataJson = buildMetadataJson({
    name,
    ticker,
    handle,
    bio,
    transcript: clean,
  });

  return {
    name,
    ticker,
    handle,
    bio,
    launchPost,
    visualPrompt,
    themeAccent,
    metadataJson,
    provider: "deterministic",
    transcript: clean,
  };
}

function normalizeLlmKit(parsed, transcript, provider) {
  const fallback = deterministicGenerateKit(transcript);
  if (!parsed || typeof parsed !== "object") return fallback;

  const name = String(parsed.name || fallback.name).trim().slice(0, 32) || fallback.name;
  const ticker = sanitizeTicker(parsed.ticker || parsed.symbol || fallback.ticker, name);
  const handle = sanitizeHandle(parsed.handle || parsed.twitter || fallback.handle, name);
  const bio = String(parsed.bio || parsed.description || fallback.bio).trim().slice(0, 160) || fallback.bio;
  const launchPost = String(parsed.launchPost || parsed.post || fallback.launchPost).trim().slice(0, 280) || fallback.launchPost;
  const visualPrompt = String(parsed.visualPrompt || fallback.visualPrompt).trim().slice(0, 220) || fallback.visualPrompt;
  const rawAccent = String(parsed.themeAccent || "").trim();
  const themeAccent = /^#[0-9a-fA-F]{6}$/.test(rawAccent) ? rawAccent : pickThemeAccent(transcript);

  const metadataJson = buildMetadataJson({
    name,
    ticker,
    handle,
    bio,
    transcript,
  });

  return {
    name,
    ticker,
    handle,
    bio,
    launchPost,
    visualPrompt,
    themeAccent,
    metadataJson,
    provider,
    transcript: String(transcript).trim(),
  };
}

const SYSTEM_PROMPT = `You are the Voice Solana coin launchpad copywriter. Given a spoken coin pitch, return ONLY a compact valid JSON object with keys:
- name (string, punchy 1-2 words, max 24 chars)
- ticker (string, 2-6 uppercase letters, no $)
- handle (string, @handle, lowercase alphanumeric, max 15 chars)
- bio (string, crisp crypto-native X bio, <=140 chars, witty and accurate to the pitch)
- launchPost (string, punchy X launch post mentioning $TICKER and sayvoice.fun, <=240 chars)
- visualPrompt (string, bold flat 2-color vector icon/mascot prompt matching the pitch, <=160 chars)
- themeAccent (string, hex color like #F23D22 or #F59E0B matching the vibe)
Return strictly JSON, no markdown.`;

async function callOpenAiCompatible(url, apiKey, model, transcript) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 11000);
  try {
    const resp = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0.7,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: `Spoken pitch: "${transcript}"` },
        ],
      }),
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!resp.ok) return null;
    const data = await resp.json();
    const text = data.choices?.[0]?.message?.content;
    return extractJsonObject(text);
  } catch {
    clearTimeout(timer);
    return null;
  }
}

async function callAnthropic(apiKey, transcript) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 11000);
  try {
    const resp = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: "claude-3-5-haiku-latest",
        max_tokens: 450,
        system: SYSTEM_PROMPT,
        messages: [{ role: "user", content: `Spoken pitch: "${transcript}"` }],
      }),
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!resp.ok) return null;
    const data = await resp.json();
    const text = data.content?.[0]?.text;
    return extractJsonObject(text);
  } catch {
    clearTimeout(timer);
    return null;
  }
}

async function callPollinationsText(transcript) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 9000);
  try {
    const resp = await fetch("https://text.pollinations.ai/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: `Spoken pitch: "${transcript}"` },
        ],
        jsonMode: true,
      }),
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!resp.ok) return null;
    const text = await resp.text();
    return extractJsonObject(text);
  } catch {
    clearTimeout(timer);
    return null;
  }
}

async function generateCoinKit({ transcript, skipRemote = false }) {
  const clean = String(transcript || "").trim();
  if (!clean) {
    const err = new Error("transcript is required");
    err.status = 400;
    throw err;
  }
  if (clean.length > 2000) {
    const err = new Error("transcript exceeds 2000 character limit");
    err.status = 400;
    throw err;
  }

  if (!skipRemote) {
    if (process.env.OPENAI_API_KEY) {
      const parsed = await callOpenAiCompatible(
        "https://api.openai.com/v1/chat/completions",
        process.env.OPENAI_API_KEY,
        process.env.OPENAI_MODEL || "gpt-4o-mini",
        clean
      );
      if (parsed) return normalizeLlmKit(parsed, clean, "openai");
    }

    if (process.env.ANTHROPIC_API_KEY) {
      const parsed = await callAnthropic(process.env.ANTHROPIC_API_KEY, clean);
      if (parsed) return normalizeLlmKit(parsed, clean, "anthropic");
    }

    if (process.env.GROQ_API_KEY) {
      const parsed = await callOpenAiCompatible(
        "https://api.groq.com/openai/v1/chat/completions",
        process.env.GROQ_API_KEY,
        process.env.GROQ_MODEL || "llama-3.3-70b-versatile",
        clean
      );
      if (parsed) return normalizeLlmKit(parsed, clean, "groq");
    }

    const pollParsed = await callPollinationsText(clean);
    if (pollParsed) return normalizeLlmKit(pollParsed, clean, "pollinations");
  }

  return deterministicGenerateKit(clean);
}

function buildUnsignedLaunchPlan({
  walletPubkey,
  metadataId,
  metadataUri,
  metadataJson,
  creatorBuySol = 0,
  slippagePct = 10,
  priorityFeeSol = 0.0005,
}) {
  const buy = Math.max(0, Math.min(50, Number(creatorBuySol) || 0));
  const slip = Math.max(1, Math.min(50, Number(slippagePct) || 10));
  const fee = Math.max(0.00005, Math.min(0.1, Number(priorityFeeSol) || 0.0005));

  return {
    metadataId,
    metadataUri,
    metadataJson,
    transactionPlan: {
      network: "solana-mainnet-beta",
      walletPubkey,
      creatorBuySol: buy,
      slippagePct: slip,
      priorityFeeSol: fee,
      signingFlow: "client-wallet-sign",
      privateKeyTouchedServerSide: false,
      instructions: [
        {
          step: 1,
          action: "generate-mint-keypair",
          description: "Client generates fresh Solana mint Keypair locally.",
        },
        {
          step: 2,
          action: "request-unsigned-tx",
          endpoint: "https://pumpportal.fun/api/trade-local",
          description: "Client submits pumpPortalRequest to receive a serialized VersionedTransaction.",
        },
        {
          step: 3,
          action: "wallet-sign-and-send",
          wallets: ["Phantom", "Solflare"],
          description: "User signs with Phantom or Solflare and broadcasts to Solana RPC, then PATCH /api/launches/:id with mintAddress & txSignature.",
        },
      ],
    },
    pumpPortalRequest: {
      publicKey: walletPubkey,
      action: "create",
      tokenMetadata: {
        name: metadataJson.name,
        symbol: metadataJson.symbol,
        uri: metadataUri,
      },
      denominatedInSol: "true",
      amount: buy,
      slippage: slip,
      priorityFee: fee,
      pool: "pump",
    },
  };
}

module.exports = {
  sha256,
  isValidSolanaPubkey,
  getAiProviderName,
  getTranscribeProviderName,
  getArtProviderName,
  buildMetadataJson,
  transcribeAudio,
  deterministicGenerateKit,
  generateCoinKit,
  buildUnsignedLaunchPlan,
};
