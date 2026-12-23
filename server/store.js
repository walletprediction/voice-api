"use strict";
const fs = require("fs");
const path = require("path");

const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, "..", "data"));
const UPLOADS_DIR = path.join(DATA_DIR, "uploads");
const ASSETS_DIR = path.join(DATA_DIR, "assets");
const DB_PATH = path.join(DATA_DIR, "voice.db");
const JSON_LAUNCHES_PATH = path.join(DATA_DIR, "launches.json");
const JSON_METADATA_PATH = path.join(DATA_DIR, "metadata.json");

const SEED_LAUNCHES = [
  {
    id: "vc_92c18a",
    name: "Koi Vend",
    ticker: "KOIV",
    handle: "@koivendfun",
    bio: "Glass vending machine stocked with porcelain koi that dispense Solana luck charms at 3am.",
    launchPost: "Just spoke $KOIV into existence on sayvoice.fun — porcelain koi vending machine on Solana. Tap in.",
    transcript: "Make a coin called Koi Vend, ticker KOIV. A porcelain koi fish inside a glowing glass vending machine on Solana.",
    visualPrompt: "Flat 2-color vector geometric koi silhouette inside a minimal vending frame",
    themeAccent: "#F23D22",
    pfpUrl: null,
    bannerUrl: null,
    metadataUrl: null,
    metadataJson: null,
    walletPubkey: null,
    mintAddress: null,
    txSignature: null,
    durationSec: 5.2,
    buildSec: 6.2,
    creator: "7vQ2…4kLp",
    status: "draft",
    audioSha256: "sha256:4f81d2c9a0e3b7128c4590f1a2d9e41b",
    createdAt: new Date(Date.now() - 12 * 60 * 1000).toISOString(),
    updatedAt: new Date(Date.now() - 12 * 60 * 1000).toISOString(),
  },
  {
    id: "vc_81e04f",
    name: "Night Bus",
    ticker: "NBUS",
    handle: "@nightbusfun",
    bio: "Last-route city bus for late-night Solana builders riding straight through to sunrise.",
    launchPost: "Board the $NBUS — spoken live on sayvoice.fun. Last route out, zero brakes.",
    transcript: "Launch Night Bus, ticker NBUS. The 3am city bus for late-night Solana traders.",
    visualPrompt: "Flat 2-color vector night bus front silhouette with glowing amber headlights",
    themeAccent: "#F59E0B",
    pfpUrl: null,
    bannerUrl: null,
    metadataUrl: null,
    metadataJson: null,
    walletPubkey: null,
    mintAddress: null,
    txSignature: null,
    durationSec: 4.9,
    buildSec: 6.7,
    creator: "3mN9…8xRt",
    status: "draft",
    audioSha256: "sha256:8a2c51f0b7e914d3c6a028b1f4d3e902",
    createdAt: new Date(Date.now() - 34 * 60 * 1000).toISOString(),
    updatedAt: new Date(Date.now() - 34 * 60 * 1000).toISOString(),
  },
  {
    id: "vc_74a91d",
    name: "Static",
    ticker: "STAT",
    handle: "@staticfun",
    bio: "Pure late-night CRT channel snow turned into a Solana community signal.",
    launchPost: "Tuned into $STAT via sayvoice.fun. Pure channel-zero signal on Solana.",
    transcript: "Static, ticker STAT. Pure late-night CRT TV static turned into a Solana coin.",
    visualPrompt: "Flat 2-color vector minimalist CRT wave bars and signal glyph",
    themeAccent: "#18181B",
    pfpUrl: null,
    bannerUrl: null,
    metadataUrl: null,
    metadataJson: null,
    walletPubkey: null,
    mintAddress: null,
    txSignature: null,
    durationSec: 4.1,
    buildSec: 5.9,
    creator: "9pK1…2wVz",
    status: "draft",
    audioSha256: "sha256:1b4d8e9f0c2a3b4d5e6f7a8b9c0d1e2f",
    createdAt: new Date(Date.now() - 65 * 60 * 1000).toISOString(),
    updatedAt: new Date(Date.now() - 65 * 60 * 1000).toISOString(),
  },
];

let db = null;
let persistenceMode = "json-atomic";

function ensureDirs() {
  for (const dir of [DATA_DIR, UPLOADS_DIR, ASSETS_DIR]) {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  }
}

function atomicWriteJson(filePath, data) {
  ensureDirs();
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmp, filePath);
}

function initStore() {
  ensureDirs();
  if (db) return;

  try {
    const sqlite = require("node:sqlite");
    if (sqlite && typeof sqlite.DatabaseSync === "function") {
      db = new sqlite.DatabaseSync(DB_PATH);
      db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        CREATE TABLE IF NOT EXISTS launches (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          ticker TEXT NOT NULL,
          handle TEXT,
          bio TEXT,
          launchPost TEXT,
          transcript TEXT NOT NULL,
          visualPrompt TEXT,
          themeAccent TEXT,
          pfpUrl TEXT,
          bannerUrl TEXT,
          metadataUrl TEXT,
          metadataJson TEXT,
          walletPubkey TEXT,
          mintAddress TEXT,
          txSignature TEXT,
          durationSec REAL DEFAULT 4.8,
          buildSec REAL DEFAULT 6.4,
          creator TEXT,
          status TEXT NOT NULL DEFAULT 'draft',
          audioSha256 TEXT,
          createdAt TEXT NOT NULL,
          updatedAt TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS metadata (
          id TEXT PRIMARY KEY,
          launchId TEXT,
          payload TEXT NOT NULL,
          createdAt TEXT NOT NULL
        );
      `);

      const countRow = db.prepare("SELECT COUNT(*) as cnt FROM launches").get();
      if (!countRow || countRow.cnt === 0) {
        for (const item of SEED_LAUNCHES) {
          insertLaunchSqlite(item);
        }
      }
      persistenceMode = "sqlite";
      return;
    }
  } catch (err) {
    db = null;
    persistenceMode = "json-atomic";
  }

  if (!fs.existsSync(JSON_LAUNCHES_PATH)) {
    atomicWriteJson(JSON_LAUNCHES_PATH, SEED_LAUNCHES);
  }
  if (!fs.existsSync(JSON_METADATA_PATH)) {
    atomicWriteJson(JSON_METADATA_PATH, {});
  }
}

function rowToLaunch(row) {
  if (!row) return null;
  let parsedMeta = null;
  if (row.metadataJson) {
    try { parsedMeta = JSON.parse(row.metadataJson); } catch { parsedMeta = null; }
  }
  return {
    id: row.id,
    name: row.name,
    ticker: row.ticker,
    handle: row.handle || "",
    bio: row.bio || "",
    launchPost: row.launchPost || "",
    transcript: row.transcript,
    visualPrompt: row.visualPrompt || "",
    themeAccent: row.themeAccent || "#F23D22",
    pfpUrl: row.pfpUrl || null,
    bannerUrl: row.bannerUrl || null,
    metadataUrl: row.metadataUrl || null,
    metadataJson: parsedMeta,
    walletPubkey: row.walletPubkey || null,
    creatorWallet: row.walletPubkey || null,
    mintAddress: row.mintAddress || null,
    txSignature: row.txSignature || null,
    pumpfunUrl: row.mintAddress ? `https://pump.fun/coin/${row.mintAddress}` : null,
    solscanUrl: row.txSignature ? `https://solscan.io/tx/${row.txSignature}` : null,
    durationSec: Number(row.durationSec) || 4.8,
    buildSec: Number(row.buildSec) || 6.4,
    creator: row.creator || null,
    status: row.status || "draft",
    audioSha256: row.audioSha256 || null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function insertLaunchSqlite(item) {
  const stmt = db.prepare(`
    INSERT INTO launches (
      id, name, ticker, handle, bio, launchPost, transcript, visualPrompt,
      themeAccent, pfpUrl, bannerUrl, metadataUrl, metadataJson,
      walletPubkey, mintAddress, txSignature, durationSec, buildSec,
      creator, status, audioSha256, createdAt, updatedAt
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?
    )
  `);
  stmt.run(
    item.id,
    item.name,
    item.ticker,
    item.handle || "",
    item.bio || "",
    item.launchPost || "",
    item.transcript,
    item.visualPrompt || "",
    item.themeAccent || "#F23D22",
    item.pfpUrl || null,
    item.bannerUrl || null,
    item.metadataUrl || null,
    item.metadataJson ? JSON.stringify(item.metadataJson) : null,
    item.walletPubkey || null,
    item.mintAddress || null,
    item.txSignature || null,
    Number(item.durationSec) || 4.8,
    Number(item.buildSec) || 6.4,
    item.creator || null,
    item.status || "draft",
    item.audioSha256 || null,
    item.createdAt,
    item.updatedAt || item.createdAt
  );
}

function listLaunches({ status, limit = 50 } = {}) {
  initStore();
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
  if (db) {
    let rows;
    if (status === "draft" || status === "launched" || status === "live") {
      rows = db
        .prepare("SELECT * FROM launches WHERE status = ? ORDER BY createdAt DESC LIMIT ?")
        .all(status, safeLimit);
    } else {
      rows = db
        .prepare("SELECT * FROM launches ORDER BY createdAt DESC LIMIT ?")
        .all(safeLimit);
    }
    return rows.map(rowToLaunch);
  }

  let all = [];
  try {
    all = JSON.parse(fs.readFileSync(JSON_LAUNCHES_PATH, "utf8"));
  } catch {
    all = SEED_LAUNCHES.slice();
  }
  if (status === "draft" || status === "launched" || status === "live") {
    all = all.filter((x) => x.status === status);
  }
  return all.slice(0, safeLimit);
}

function getLaunchById(id) {
  initStore();
  if (db) {
    const row = db.prepare("SELECT * FROM launches WHERE id = ?").get(id);
    return rowToLaunch(row);
  }
  return listLaunches({ limit: 200 }).find((x) => x.id === id) || null;
}

function addLaunch(record) {
  initStore();
  const now = new Date().toISOString();
  const normalized = {
    id: record.id,
    name: record.name,
    ticker: record.ticker,
    handle: record.handle || "",
    bio: record.bio || "",
    launchPost: record.launchPost || "",
    transcript: record.transcript,
    visualPrompt: record.visualPrompt || "",
    themeAccent: record.themeAccent || "#F23D22",
    pfpUrl: record.pfpUrl || null,
    bannerUrl: record.bannerUrl || null,
    metadataUrl: record.metadataUrl || null,
    metadataJson: record.metadataJson || null,
    walletPubkey: record.walletPubkey || null,
    mintAddress: record.mintAddress || null,
    txSignature: record.txSignature || null,
    durationSec: Number(record.durationSec) || 4.8,
    buildSec: Number(record.buildSec) || 6.4,
    creator: record.creator || (record.walletPubkey ? `${record.walletPubkey.slice(0, 4)}…${record.walletPubkey.slice(-4)}` : null),
    status: record.status === "live" || record.status === "launched" ? record.status : "draft",
    audioSha256: record.audioSha256 || null,
    createdAt: record.createdAt || now,
    updatedAt: now,
  };

  if (db) {
    insertLaunchSqlite(normalized);
    return normalized;
  }

  const all = listLaunches({ limit: 200 });
  all.unshift(normalized);
  atomicWriteJson(JSON_LAUNCHES_PATH, all);
  return normalized;
}

function updateLaunch(id, patch) {
  initStore();
  const existing = getLaunchById(id);
  if (!existing) return null;

  const updated = {
    ...existing,
    walletPubkey: patch.walletPubkey !== undefined ? patch.walletPubkey : existing.walletPubkey,
    mintAddress: patch.mintAddress !== undefined ? patch.mintAddress : existing.mintAddress,
    txSignature: patch.txSignature !== undefined ? patch.txSignature : existing.txSignature,
    metadataUrl: patch.metadataUrl !== undefined ? patch.metadataUrl : existing.metadataUrl,
    metadataJson: patch.metadataJson !== undefined ? patch.metadataJson : existing.metadataJson,
    pfpUrl: patch.pfpUrl !== undefined ? patch.pfpUrl : existing.pfpUrl,
    bannerUrl: patch.bannerUrl !== undefined ? patch.bannerUrl : existing.bannerUrl,
    status: patch.status === "live" || patch.status === "launched" || patch.status === "draft" ? patch.status : existing.status,
    updatedAt: new Date().toISOString(),
  };
  if (patch.walletPubkey) {
    updated.creator = `${patch.walletPubkey.slice(0, 4)}…${patch.walletPubkey.slice(-4)}`;
  }

  if (db) {
    db.prepare(`
      UPDATE launches SET
        walletPubkey = ?,
        mintAddress = ?,
        txSignature = ?,
        metadataUrl = ?,
        metadataJson = ?,
        pfpUrl = ?,
        bannerUrl = ?,
        creator = ?,
        status = ?,
        updatedAt = ?
      WHERE id = ?
    `).run(
      updated.walletPubkey,
      updated.mintAddress,
      updated.txSignature,
      updated.metadataUrl,
      updated.metadataJson ? JSON.stringify(updated.metadataJson) : null,
      updated.pfpUrl,
      updated.bannerUrl,
      updated.creator,
      updated.status,
      updated.updatedAt,
      id
    );
    return updated;
  }

  const all = listLaunches({ limit: 200 });
  const idx = all.findIndex((x) => x.id === id);
  if (idx !== -1) all[idx] = updated;
  atomicWriteJson(JSON_LAUNCHES_PATH, all);
  return updated;
}

function saveMetadata(id, payload, launchId = null) {
  initStore();
  const createdAt = new Date().toISOString();
  if (db) {
    db.prepare(`
      INSERT OR REPLACE INTO metadata (id, launchId, payload, createdAt)
      VALUES (?, ?, ?, ?)
    `).run(id, launchId, JSON.stringify(payload), createdAt);
    return { id, launchId, payload, createdAt };
  }

  let all = {};
  try {
    all = JSON.parse(fs.readFileSync(JSON_METADATA_PATH, "utf8"));
  } catch {
    all = {};
  }
  all[id] = { id, launchId, payload, createdAt };
  atomicWriteJson(JSON_METADATA_PATH, all);
  return all[id];
}

function getMetadata(id) {
  initStore();
  if (db) {
    const row = db.prepare("SELECT * FROM metadata WHERE id = ?").get(id);
    if (!row) return null;
    return {
      id: row.id,
      launchId: row.launchId,
      payload: JSON.parse(row.payload),
      createdAt: row.createdAt,
    };
  }
  try {
    const all = JSON.parse(fs.readFileSync(JSON_METADATA_PATH, "utf8"));
    return all[id] || null;
  } catch {
    return null;
  }
}

function saveAudioBuffer(id, base64Audio) {
  ensureDirs();
  if (!base64Audio) return null;
  const clean = String(base64Audio).replace(/^data:audio\/[a-zA-Z0-9.+-]+;base64,/, "");
  const buf = Buffer.from(clean, "base64");
  const outPath = path.join(UPLOADS_DIR, `${id}.webm`);
  fs.writeFileSync(outPath, buf);
  return outPath;
}

function getPersistenceMode() {
  initStore();
  return persistenceMode;
}

function closeStore() {
  if (db) {
    try { db.close(); } catch {}
    db = null;
  }
}

module.exports = {
  DATA_DIR,
  UPLOADS_DIR,
  ASSETS_DIR,
  ensureDirs,
  initStore,
  closeStore,
  getPersistenceMode,
  listLaunches,
  getLaunchById,
  addLaunch,
  updateLaunch,
  saveMetadata,
  getMetadata,
  saveAudioBuffer,
};
