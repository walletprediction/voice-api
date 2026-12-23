"use strict";
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { Resvg } = require("@resvg/resvg-js");
const store = require("./store");

// Curated high-contrast 2-3 color flat-vector palettes (PLAYBOOK compliant)
const PALETTES = [
  { bg: "#F23D22", fg: "#FFFFFF", accent: "#111111" }, // Voice vermilion
  { bg: "#0E2A2F", fg: "#F4F1E6", accent: "#FFB020" }, // Deep teal + cream + amber
  { bg: "#101A33", fg: "#F2F5FF", accent: "#7CF0C8" }, // Indigo + mint
  { bg: "#F3EFE6", fg: "#123823", accent: "#E8502C" }, // Warm paper + forest + coral
  { bg: "#4F2EE8", fg: "#F7F4FF", accent: "#C8FF3D" }, // Electric violet + lime
  { bg: "#111113", fg: "#FAFAFA", accent: "#F23D22" }, // Pure ink + vermilion
  { bg: "#D9FA87", fg: "#1B2618", accent: "#0F1710" }, // Acid lime + deep moss
  { bg: "#190715", fg: "#F8F1E9", accent: "#D936B0" }, // Plum ink + magenta
];

// 45-second rate-limit & cache guard for Pollinations image endpoint
const POLLINATIONS_COOLDOWN_MS = 45_000;
let lastPollinationsCallAt = 0;
const artCache = new Map();

function hashInt(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h >>> 0);
}

function escapeXml(s) {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function pickPalette(seedNum, themeAccent) {
  if (themeAccent && /^#[0-9a-fA-F]{6}$/.test(themeAccent)) {
    const matched = PALETTES.find((p) => p.bg.toLowerCase() === themeAccent.toLowerCase() || p.accent.toLowerCase() === themeAccent.toLowerCase());
    if (matched) return matched;
  }
  return PALETTES[seedNum % PALETTES.length];
}

// 5 crisp, mathematically exact flat-vector mark archetypes (100% circle-crop safe, >=17% padding)
function buildMarkSvg(archetype, { fg, accent }, seedNum, ticker) {
  const letters = (ticker || "V").replace(/[^A-Z0-9]/g, "").slice(0, 2) || "V";

  switch (archetype % 5) {
    case 0: {
      // Twin-peak audio waveform / signal bars (Voice family)
      const heights = [120, 240, 170, 270, 110].map((h, i) => {
        const delta = ((seedNum >> (i * 2)) % 3 - 1) * 18;
        return Math.max(84, Math.min(280, h + delta));
      });
      const barW = 36;
      const gap = 22;
      const totalW = heights.length * barW + (heights.length - 1) * gap;
      const startX = (512 - totalW) / 2;
      return heights
        .map((h, i) => {
          const x = startX + i * (barW + gap);
          const y = (512 - h) / 2;
          const fill = i === 3 ? accent : fg;
          return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW}" height="${h}" rx="${barW / 2}" fill="${fill}" />`;
        })
        .join("");
    }
    case 1: {
      // Bold flat geometric mascot/creature head (chunky vector silhouette, zero slop)
      return `
        <rect x="136" y="148" width="240" height="216" rx="48" fill="${fg}" />
        <polygon points="156,162 184,96 226,154" fill="${fg}" />
        <polygon points="356,162 328,96 286,154" fill="${fg}" />
        <rect x="184" y="216" width="38" height="38" rx="10" fill="${accent}" />
        <rect x="290" y="216" width="38" height="38" rx="10" fill="${accent}" />
        <rect x="218" y="286" width="76" height="22" rx="11" fill="${accent}" />
      `;
    }
    case 2: {
      // Stepped ascending pixel-block glyph (PLAYBOOK archetype 3)
      const blocks = [
        [146, 306, 68, 68, fg],
        [222, 238, 68, 136, fg],
        [298, 170, 68, 204, fg],
        [298, 114, 68, 44, accent],
      ];
      return blocks
        .map(([x, y, w, h, c]) => `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="12" fill="${c}" />`)
        .join("");
    }
    case 3: {
      // Minimal orbital glyph + accent spark (PLAYBOOK archetype 2)
      return `
        <circle cx="256" cy="256" r="126" fill="none" stroke="${fg}" stroke-width="34" />
        <line x1="164" y1="348" x2="348" y2="164" stroke="${fg}" stroke-width="34" stroke-linecap="round" />
        <circle cx="336" cy="176" r="30" fill="${accent}" />
      `;
    }
    default: {
      // Geometric monolith monogram with accent corner notch (PLAYBOOK archetype 1)
      return `
        <rect x="136" y="136" width="240" height="240" rx="54" fill="none" stroke="${fg}" stroke-width="30" />
        <circle cx="348" cy="164" r="24" fill="${accent}" />
        <text x="256" y="294" text-anchor="middle" font-family="DejaVu Sans, Arial, sans-serif" font-weight="900" font-size="136" letter-spacing="-6" fill="${fg}">${escapeXml(letters)}</text>
      `;
    }
  }
}

function buildPfpSvg({ ticker, themeAccent, seedNum }) {
  const pal = pickPalette(seedNum, themeAccent);
  const mark = buildMarkSvg(seedNum, pal, seedNum, ticker);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">
  <rect width="512" height="512" fill="${pal.bg}" />
  ${mark}
</svg>`;
}

// 1200x360 X banner — right-aligned typography + clean geometric mark on left, zero overlap with X avatar safe zone
function buildBannerSvg({ name, ticker, handle, themeAccent, seedNum }) {
  const pal = pickPalette(seedNum, themeAccent);
  const mark = buildMarkSvg(seedNum, pal, seedNum, ticker);
  const safeName = escapeXml(String(name || "Voice Coin").slice(0, 24));
  const safeTicker = escapeXml("$" + String(ticker || "COIN").replace(/^\$/, "").toUpperCase().slice(0, 10));
  const safeHandle = escapeXml(String(handle || "@sayvoice").slice(0, 26));

  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="360" viewBox="0 0 1200 360">
  <rect width="1200" height="360" fill="${pal.bg}" />
  <!-- Subtle architectural grid lines -->
  <line x1="0" y1="60" x2="1200" y2="60" stroke="${pal.fg}" stroke-opacity="0.08" stroke-width="1" />
  <line x1="0" y1="300" x2="1200" y2="300" stroke="${pal.fg}" stroke-opacity="0.08" stroke-width="1" />
  <line x1="420" y1="0" x2="420" y2="360" stroke="${pal.fg}" stroke-opacity="0.08" stroke-width="1" />

  <!-- Right-side mark (avoids bottom-left X avatar overlap completely) -->
  <g transform="translate(880, 40) scale(0.54)">
    ${mark}
  </g>

  <!-- Center-left editorial lockup (safely above X avatar cutout) -->
  <text x="120" y="138" font-family="DejaVu Sans, Arial, sans-serif" font-weight="800" font-size="68" letter-spacing="-2" fill="${pal.fg}">${safeName}</text>
  <rect x="120" y="164" width="168" height="40" rx="20" fill="${pal.accent}" />
  <text x="204" y="191" text-anchor="middle" font-family="DejaVu Sans Mono, monospace" font-weight="700" font-size="20" fill="${pal.bg === '#111113' || pal.accent === '#111111' ? '#FFFFFF' : '#111111'}">${safeTicker}</text>
  <text x="308" y="191" font-family="DejaVu Sans Mono, monospace" font-size="20" fill="${pal.fg}" fill-opacity="0.82">${safeHandle} · sayvoice.fun</text>
</svg>`;
}

function renderSvgToPng(svgString) {
  const resvg = new Resvg(svgString, {
    fitTo: { mode: "original" },
    font: { loadSystemFonts: true },
  });
  return resvg.render().asPng();
}

async function tryPollinationsPfp(visualPrompt, seedNum) {
  const now = Date.now();
  if (now - lastPollinationsCallAt < POLLINATIONS_COOLDOWN_MS) {
    return null;
  }
  lastPollinationsCallAt = now;

  const cleanPrompt = encodeURIComponent(
    `flat 2-color bold geometric vector icon logo, ${String(visualPrompt || "").slice(0, 140)}, centered, no text, solid background`
  );
  const url = `https://image.pollinations.ai/prompt/${cleanPrompt}?width=512&height=560&seed=${seedNum % 99999}&nologo=true`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const resp = await fetch(url, { signal: controller.signal });
    clearTimeout(timer);
    if (!resp.ok) return null;
    const ct = resp.headers.get("content-type") || "";
    if (!ct.includes("image/")) return null;
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length < 2048) return null;
    return buf;
  } catch {
    clearTimeout(timer);
    return null;
  }
}

async function generateArt({ name, ticker, handle, visualPrompt, themeAccent, seed, mode = "auto" }) {
  store.ensureDirs();
  const safeName = String(name || "Voice Coin").trim().slice(0, 40);
  const safeTicker = String(ticker || "COIN").replace(/[^A-Za-z0-9]/g, "").toUpperCase().slice(0, 10) || "COIN";
  const safeHandle = String(handle || `@${safeName.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 14) || "voicecoin"}`);
  const seedNum = Number.isFinite(Number(seed))
    ? Math.abs(Math.floor(Number(seed)))
    : hashInt(`${safeName}:${safeTicker}:${visualPrompt || ""}:${Date.now()}`);

  const cacheKey = `${safeName}|${safeTicker}|${themeAccent || ""}|${seed || ""}|${mode}`;
  if (seed !== undefined && artCache.has(cacheKey)) {
    return { ...artCache.get(cacheKey), cached: true };
  }

  const assetId = "art_" + crypto.randomBytes(5).toString("hex");
  let pfpPng = null;
  let provider = "flat-vector";

  if (mode === "pollinations" && visualPrompt) {
    const remote = await tryPollinationsPfp(visualPrompt, seedNum);
    if (remote) {
      pfpPng = remote;
      provider = "pollinations";
    }
  }

  if (!pfpPng) {
    const pfpSvg = buildPfpSvg({ ticker: safeTicker, themeAccent, seedNum });
    pfpPng = renderSvgToPng(pfpSvg);
    provider = "flat-vector";
  }

  const bannerSvg = buildBannerSvg({
    name: safeName,
    ticker: safeTicker,
    handle: safeHandle,
    themeAccent,
    seedNum,
  });
  const bannerPng = renderSvgToPng(bannerSvg);

  const pfpFile = `${assetId}-pfp.png`;
  const bannerFile = `${assetId}-banner.png`;
  fs.writeFileSync(path.join(store.ASSETS_DIR, pfpFile), pfpPng);
  fs.writeFileSync(path.join(store.ASSETS_DIR, bannerFile), bannerPng);

  const result = {
    id: assetId,
    provider,
    seed: seedNum,
    pfpUrl: `/api/assets/${pfpFile}`,
    bannerUrl: `/api/assets/${bannerFile}`,
    pfpDataUrl: `data:image/png;base64,${pfpPng.toString("base64")}`,
    bannerDataUrl: `data:image/png;base64,${bannerPng.toString("base64")}`,
    pfpBytes: pfpPng.length,
    bannerBytes: bannerPng.length,
    cached: false,
  };

  if (seed !== undefined) {
    if (artCache.size > 100) {
      const firstKey = artCache.keys().next().value;
      artCache.delete(firstKey);
    }
    artCache.set(cacheKey, result);
  }

  return result;
}

module.exports = {
  generateArt,
  buildPfpSvg,
  buildBannerSvg,
  renderSvgToPng,
};
