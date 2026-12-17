# 🚢 ArusKirim — Inter-island Shipping Agent

ArusKirim helps Indonesian inter-island sellers decide: **ship today, ship with care, or hold?**

**Live demo:** https://aruskirim-agent.asuukowe14.workers.dev

## How it works

- **Model:** Cloudflare Workers AI `@cf/meta/llama-3.3-70b-instruct-fp8-fast` (Hermes 7B fallback), native tool calling in a hand-written agent loop.
- **Tools (live data, no API keys):**
  - `geocode_place` — Open-Meteo Geocoding (Indonesia)
  - `get_weather` — Open-Meteo forecast (rain, wind, gusts)
  - `get_marine` — Open-Meteo Marine (wave height)
  - `get_recent_quakes` — BMKG open data, latest M5+ earthquakes + tsunami potential
- **Tracing:** `@sentry/cloudflare` with `Sentry.withSentry`, automatic Workers AI `gen_ai.chat` spans, manual `gen_ai.invoke_agent` and `gen_ai.execute_tool` spans, conversation IDs, and `agent.mode` tags.

## v1 naive vs v2 optimized

The demo can replay both versions:

- **v1 naive:** verbose prompt, raw 7-day hourly tool payloads, full BMKG list, no dedupe, full history resent.
- **v2 optimized:** planned tool sequence, server-side 6-hour bucket summaries, nearest-quake filtering, tool-call dedupe/cache, 6-step budget, summary-only follow-ups.

Sentry traces compare model steps, tool calls, token usage, latency, and repeated calls between the two.

## Run it yourself

```bash
npm install
npx wrangler secret put SENTRY_DSN
npm run deploy
```

Requires a Cloudflare account with Workers AI and a Sentry project (the free Developer plan is enough). Set `SENTRY_DSN` as a secret — never commit it.

> Decision support only — not an official maritime warning. Always confirm with BMKG and your carrier.

Built for the [Sentry Agent Tracing Challenge](https://dev.to/challenges/sentry-2026-12-02) on DEV.
