"use strict";

const DEFAULT_ORIGINS = [
  "https://sayvoice.fun",
  "https://www.sayvoice.fun",
];

function isOriginAllowed(origin) {
  if (!origin) return true;
  if (DEFAULT_ORIGINS.includes(origin)) return true;
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) return true;
  if (/^https:\/\/[a-z0-9-]+\.onrender\.com$/i.test(origin)) return true;
  const extra = (process.env.CORS_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (extra.includes(origin) || extra.includes("*")) return true;
  return false;
}

function corsMiddleware(req, res, next) {
  const origin = req.headers.origin;
  if (origin && isOriginAllowed(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,PATCH,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type,Authorization,X-Request-Id");
    res.setHeader("Access-Control-Max-Age", "86400");
  }
  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }
  next();
}

function securityHeaders(_req, res, next) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  next();
}

function requestLogger(req, res, next) {
  const start = Date.now();
  res.on("finish", () => {
    if (process.env.NODE_ENV === "test" && process.env.LOG_TESTS !== "1") return;
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      method: req.method,
      path: req.originalUrl || req.url,
      status: res.statusCode,
      ms: Date.now() - start,
      ip: getClientIp(req),
    });
    console.log(line);
  });
  next();
}

function getClientIp(req) {
  const fwd = req.headers["x-forwarded-for"];
  if (typeof fwd === "string" && fwd.trim()) {
    return fwd.split(",")[0].trim();
  }
  return req.socket?.remoteAddress || "unknown";
}

function createRateLimiter({ maxTokens = 60, refillPerSec = 1, bucketName = "api" } = {}) {
  const buckets = new Map();

  // Periodic cleanup to avoid unbounded memory growth
  const timer = setInterval(() => {
    const cutoff = Date.now() - 10 * 60 * 1000;
    for (const [key, b] of buckets.entries()) {
      if (b.lastRefill < cutoff) buckets.delete(key);
    }
  }, 5 * 60 * 1000);
  if (timer.unref) timer.unref();

  return function rateLimit(req, res, next) {
    const ip = getClientIp(req);
    const now = Date.now();
    let bucket = buckets.get(ip);
    if (!bucket) {
      bucket = { tokens: maxTokens, lastRefill: now };
      buckets.set(ip, bucket);
    } else {
      const elapsedSec = (now - bucket.lastRefill) / 1000;
      bucket.tokens = Math.min(maxTokens, bucket.tokens + elapsedSec * refillPerSec);
      bucket.lastRefill = now;
    }

    if (bucket.tokens < 1) {
      const retryAfter = Math.max(1, Math.ceil((1 - bucket.tokens) / refillPerSec));
      res.setHeader("Retry-After", String(retryAfter));
      return res.status(429).json({
        ok: false,
        error: `Rate limit exceeded for ${bucketName}. Retry in ${retryAfter}s.`,
        retryAfterSec: retryAfter,
      });
    }

    bucket.tokens -= 1;
    next();
  };
}

// Lightweight multipart/form-data parser for single audio file + text fields
function parseMultipartBuffer(buf, contentType) {
  const match = /boundary=([^;\s]+)/i.exec(contentType || "");
  if (!match) return null;
  const boundary = match[1].replace(/^"|"$/g, "");
  const sep = Buffer.from(`--${boundary}`);
  const fields = {};
  let file = null;

  let pos = buf.indexOf(sep);
  while (pos !== -1) {
    const nextPos = buf.indexOf(sep, pos + sep.length);
    if (nextPos === -1) break;
    const part = buf.subarray(pos + sep.length, nextPos);
    const headerEnd = part.indexOf(Buffer.from("\r\n\r\n"));
    if (headerEnd !== -1) {
      const headerStr = part.subarray(0, headerEnd).toString("utf8");
      // Strip trailing \r\n before next boundary
      let body = part.subarray(headerEnd + 4);
      if (body.length >= 2 && body[body.length - 2] === 13 && body[body.length - 1] === 10) {
        body = body.subarray(0, body.length - 2);
      }
      const nameMatch = /name="([^"]+)"/i.exec(headerStr);
      const fileMatch = /filename="([^"]*)"/i.exec(headerStr);
      const ctMatch = /content-type:\s*([^\r\n]+)/i.exec(headerStr);
      if (nameMatch) {
        const fieldName = nameMatch[1];
        if (fileMatch) {
          file = {
            fieldName,
            filename: fileMatch[1] || "audio.webm",
            mimeType: ctMatch ? ctMatch[1].trim().toLowerCase() : "audio/webm",
            buffer: Buffer.from(body),
          };
        } else {
          fields[fieldName] = body.toString("utf8").trim();
        }
      }
    }
    pos = nextPos;
  }

  return { fields, file };
}

module.exports = {
  isOriginAllowed,
  corsMiddleware,
  securityHeaders,
  requestLogger,
  createRateLimiter,
  parseMultipartBuffer,
};
