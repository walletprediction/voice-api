# Voice API ($VOICE · sayvoice.fun)

Production Node.js / Express backend for **Voice** — the talk-only Solana coin launchpad. Say an idea out loud, watch your coin and X kit build live, review, and launch.

## Endpoints

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/health` | Service health, uptime, persistence mode (`sqlite` / `json-atomic`), active AI/STT/Art providers |
| `GET` | `/api/stats` | Live draft & launched coin stats |
| `POST` | `/api/transcribe` | Accepts multipart audio (`webm`/`wav`/`mp4`/`ogg`), raw `audio/*`, base64 JSON, or Web Speech API client transcript |
| `POST` | `/api/generate` | Generates full coin + X launch kit (`name`, `ticker`, `handle`, `bio`, `launchPost`, `visualPrompt`, `metadataJson`, `themeAccent`) |
| `POST` | `/api/art` | Renders square `512×512` PFP PNG + `1200×360` X banner PNG (served at `/api/assets/:file`) |
| `GET` | `/api/launches` | Lists persisted coin launches (optional `?status=draft|launched&limit=50`) |
| `POST` | `/api/launches` | Persists a new coin kit (draft or launched) |
| `GET` | `/api/launches/:id` | Fetches a single launch record |
| `PATCH` | `/api/launches/:id` | Attaches `mintAddress` (CA), `txSignature`, `walletPubkey`, and updates status to `launched` |
| `POST` | `/api/launch/prepare` | Validates Solana base58 wallet pubkey, pins real Metaplex JSON at `/api/metadata/:id.json`, returns unsigned client-signing launch plan |
| `GET` | `/api/metadata/:id.json` | Serves immutable Metaplex-standard token metadata JSON |
| `POST/GET` | `/api/coins/:id/audio` | Uploads and Range-streams recorded voice notes |

## Local Development & Tests

```bash
npm install
npm start
# Run full end-to-end automated test suite (includes persistence across restart)
npm test
```

## Deploy to Render

This repo includes `render.yaml` (Render Blueprint). Connect the repository on Render, apply the Blueprint, and optionally add `OPENAI_API_KEY` / `GROQ_API_KEY` / `ANTHROPIC_API_KEY` in the dashboard (all optional — works out of the box keyless).
