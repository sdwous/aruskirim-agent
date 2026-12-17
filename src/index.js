import * as Sentry from "@sentry/cloudflare";

const MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const FALLBACK_MODEL = "@cf/nousresearch/hermes-2-pro-mistral-7b";
const AGENT_NAME = "ArusKirim Shipping Agent";
const hits = new Map();

const TOOLS = [
  { name: "geocode_place", description: "Resolve an Indonesian place or port name to latitude/longitude.", parameters: { type: "object", properties: { name: { type: "string", description: "Place name, e.g. Surabaya" } }, required: ["name"] } },
  { name: "get_weather", description: "Get forecast weather for coordinates (rain, wind, gusts, temperature).", parameters: { type: "object", properties: { latitude: { type: "number" }, longitude: { type: "number" }, label: { type: "string" } }, required: ["latitude", "longitude", "label"] } },
  { name: "get_marine", description: "Get marine forecast (wave height) for coastal coordinates.", parameters: { type: "object", properties: { latitude: { type: "number" }, longitude: { type: "number" }, label: { type: "string" } }, required: ["latitude", "longitude", "label"] } },
  { name: "get_recent_quakes", description: "Get recent M5+ earthquakes from BMKG near coordinates, including tsunami potential.", parameters: { type: "object", properties: { latitude: { type: "number" }, longitude: { type: "number" } }, required: ["latitude", "longitude"] } },
];

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}
function clean(s, n = 80) { return String(s || "").trim().slice(0, n); }
function round(n, d = 1) { const x = Number(n); return Number.isFinite(x) ? Math.round(x * 10 ** d) / 10 ** d : null; }
function haversineKm(a, b, c, d) {
  const R = 6371, p = Math.PI / 180;
  const h = Math.sin(((c - a) * p) / 2) ** 2 + Math.cos(a * p) * Math.cos(c * p) * Math.sin(((d - b) * p) / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(h)));
}
async function fetchJson(url) {
  const r = await fetch(url, { headers: { "user-agent": "ArusKirim-Agent/1.0 (Sentry Agent Tracing Challenge demo)" } });
  if (!r.ok) throw new Error("upstream " + r.status + " " + new URL(url).hostname);
  return r.json();
}

async function toolGeocode(args) {
  const name = clean(args.name, 60);
  const u = "https://geocoding-api.open-meteo.com/v1/search?name=" + encodeURIComponent(name) + "&count=5&language=en&format=json&countryCode=ID";
  const data = await fetchJson(u);
  const hit = (data.results || [])[0];
  if (!hit) return { model: { error: "place_not_found", name }, ui: { title: "Geocode: " + name, body: "Not found in Indonesia." } };
  const out = { name: hit.name, admin1: hit.admin1 || null, latitude: hit.latitude, longitude: hit.longitude, timezone: hit.timezone || null };
  return { model: out, ui: { title: "📍 " + out.name, body: (out.admin1 || "Indonesia") + " · " + out.latitude + ", " + out.longitude } };
}

function summarizeWeather(data) {
  const h = data.hourly || {};
  const times = h.time || [];
  const buckets = [];
  for (let i = 0; i < Math.min(times.length, 48); i += 6) {
    const sl = (arr) => (arr || []).slice(i, i + 6).filter((v) => v != null);
    const rainP = sl(h.precipitation_probability), rain = sl(h.precipitation), wind = sl(h.wind_speed_10m), gust = sl(h.wind_gusts_10m), temp = sl(h.temperature_2m);
    buckets.push({
      from: times[i], hours: 6,
      max_rain_probability_pct: rainP.length ? Math.max(...rainP) : null,
      rain_mm: round(rain.reduce((a, b) => a + b, 0), 1),
      max_wind_kmh: wind.length ? round(Math.max(...wind)) : null,
      max_gust_kmh: gust.length ? round(Math.max(...gust)) : null,
      temp_c: temp.length ? [round(Math.min(...temp)), round(Math.max(...temp))] : null,
    });
  }
  return buckets;
}
async function toolWeather(args, mode) {
  const lat = Number(args.latitude), lon = Number(args.longitude), label = clean(args.label, 40);
  const days = mode === "naive" ? 7 : 3;
  const u = "https://api.open-meteo.com/v1/forecast?latitude=" + lat + "&longitude=" + lon +
    "&hourly=temperature_2m,relative_humidity_2m,precipitation_probability,precipitation,weather_code,wind_speed_10m,wind_direction_10m,wind_gusts_10m,pressure_msl,cloud_cover&forecast_days=" + days + "&timezone=Asia%2FJakarta";
  const data = await fetchJson(u);
  const buckets = summarizeWeather(data);
  const worst = buckets.reduce((a, b) => ((b.max_gust_kmh || 0) > (a.max_gust_kmh || 0) ? b : a), buckets[0] || {});
  const ui = { title: "🌦️ Weather · " + label, body: "Next 48h in 6h buckets. Worst gust " + (worst.max_gust_kmh ?? "?") + " km/h from " + (worst.from || "") + ". Max rain chance " + Math.max(...buckets.map((b) => b.max_rain_probability_pct || 0)) + "%." };
  if (mode === "naive") return { model: { label, source: "Open-Meteo raw hourly forecast", latitude: data.latitude, longitude: data.longitude, hourly_units: data.hourly_units, hourly: data.hourly }, ui };
  return { model: { label, source: "Open-Meteo, summarized server-side into 6h buckets", buckets_48h: buckets }, ui };
}

async function toolMarine(args, mode) {
  const lat = Number(args.latitude), lon = Number(args.longitude), label = clean(args.label, 40);
  const days = mode === "naive" ? 7 : 3;
  const u = "https://marine-api.open-meteo.com/v1/marine?latitude=" + lat + "&longitude=" + lon +
    "&hourly=wave_height,wave_direction,wave_period,wind_wave_height,swell_wave_height,swell_wave_period&forecast_days=" + days + "&timezone=Asia%2FJakarta";
  let data;
  try { data = await fetchJson(u); } catch (e) {
    return { model: { label, available: false, note: "No marine grid for these coordinates." }, ui: { title: "🌊 Marine · " + label, body: "No marine grid here (inland coordinates)." } };
  }
  const waves = ((data.hourly || {}).wave_height || []).slice(0, 48).filter((v) => v != null);
  if (!waves.length) return { model: { label, available: false, note: "Marine model returned no wave data for these coordinates." }, ui: { title: "🌊 Marine · " + label, body: "No wave data for these coordinates." } };
  const maxWave = round(Math.max(...waves), 2);
  const ui = { title: "🌊 Marine · " + label, body: "Max wave height next 48h: " + maxWave + " m." };
  if (mode === "naive") return { model: { label, source: "Open-Meteo Marine raw hourly", hourly_units: data.hourly_units, hourly: data.hourly }, ui };
  const h = data.hourly, buckets = [];
  for (let i = 0; i < Math.min((h.time || []).length, 48); i += 6) {
    const w = (h.wave_height || []).slice(i, i + 6).filter((v) => v != null);
    const s = (h.swell_wave_height || []).slice(i, i + 6).filter((v) => v != null);
    buckets.push({ from: h.time[i], max_wave_m: w.length ? round(Math.max(...w), 2) : null, max_swell_m: s.length ? round(Math.max(...s), 2) : null });
  }
  return { model: { label, source: "Open-Meteo Marine, summarized into 6h buckets", max_wave_m_48h: maxWave, buckets_48h: buckets }, ui };
}

async function toolQuakes(args, mode) {
  const lat = Number(args.latitude), lon = Number(args.longitude);
  const data = await fetchJson("https://www.bmkg.go.id/publik/gempa/m5");
  const list = (((data || {}).Infogempa || {}).gempa) || [];
  const parsed = list.map((g) => {
    const parts = String(g.Coordinates || "").split(",").map(Number);
    return { date: g.Tanggal, time: g.Jam, magnitude: g.Magnitude, depth: g.Kedalaman, region: g.Wilayah, tsunami_potential: g.Potensi, felt: g.Dirasakan, latitude: parts[0], longitude: parts[1], distance_km: parts.length === 2 ? haversineKm(lat, lon, parts[0], parts[1]) : null };
  });
  const near = parsed.filter((q) => q.distance_km != null && q.distance_km <= 1000).sort((a, b) => a.distance_km - b.distance_km).slice(0, 3);
  const ui = { title: "🌋 BMKG M5+ quakes", body: near.length ? near.map((q) => "M" + q.magnitude + " · " + q.distance_km + " km · " + q.region + " · " + q.tsunami_potential).join(" | ") : "No M5+ quake within 1,000 km in the latest BMKG list." };
  if (mode === "naive") return { model: { source: "BMKG open data, full latest M5+ list", quakes: parsed }, ui };
  return { model: { source: "BMKG open data, filtered to nearest within 1,000 km", nearest: near }, ui };
}

const TOOL_FNS = { geocode_place: (a) => toolGeocode(a), get_weather: toolWeather, get_marine: toolMarine, get_recent_quakes: toolQuakes };

function systemPrompt(mode) {
  const schema = 'Final answer: ONLY a JSON object {"decision":"SHIP|SHIP_WITH_CARE|HOLD","confidence":0-100,"departure_window":"...","reasons":["..."],"packing":["..."],"risks":["..."],"customer_message":"short Indonesian message for the buyer"}. Cite concrete numbers from tool results. This is decision support, not an official maritime warning; tell the seller to confirm with BMKG and the carrier.';
  if (mode === "naive") return "You are ArusKirim, a helpful shipping assistant for Indonesian online sellers who send goods between islands by ferry, cargo ship, truck and courier. Consider weather, rain, wind, waves, earthquakes, tsunami potential, cargo fragility, perishability, packing, departure timing, customer communication and risk. Gather as much data as you possibly can before deciding. If you are unsure about anything, check again. Use the tools whenever they might help, in any order, as often as needed. Think carefully and be thorough. " + schema;
  return "You are ArusKirim, a shipping-decision agent for Indonesian inter-island sellers. Plan: 1) geocode origin and destination, 2) get_weather for both, 3) get_marine for the destination (or midpoint), 4) get_recent_quakes near the route midpoint, 5) decide. Call each tool at most once per place; never repeat a call with the same arguments. You have at most 8 model steps. Do not invent a decide function; the final answer must be plain JSON text. " + schema;
}

function normalizeToolCalls(resp) {
  const raw = resp.tool_calls || resp.toolCalls || [];
  return raw.map((c, i) => {
    const fn = c.function || c;
    let args = fn.arguments ?? c.arguments ?? {};
    if (typeof args === "string") { try { args = JSON.parse(args); } catch { args = {}; } }
    return { id: c.id || "call_" + i, name: fn.name || c.name, arguments: args };
  }).filter((c) => c.name && TOOL_FNS[c.name]);
}
function parseDecision(text) {
  const m = String(text || "").match(/\{[\s\S]*\}/);
  if (m) { try { const p = JSON.parse(m[0]); const d = p.decision ? p : (p.parameters && p.parameters.decision ? p.parameters : (p.arguments && p.arguments.decision ? p.arguments : null)); if (d) return { decision: d.decision, confidence: Number(d.confidence) || 50, departure_window: d.departure_window || "See reasoning", reasons: Array.isArray(d.reasons) ? d.reasons : [], packing: Array.isArray(d.packing) ? d.packing : [], risks: Array.isArray(d.risks) ? d.risks : [], customer_message: d.customer_message || "" }; } catch {} } const dm = String(text || "").match(/SHIP_WITH_CARE|SHIP|HOLD/); if (dm) return { decision: dm[0], confidence: 60, departure_window: "See reasoning", reasons: ["The model returned a non-JSON final answer; see tool evidence below."], packing: [], risks: [], customer_message: "" };
  return { decision: "SHIP_WITH_CARE", confidence: 50, departure_window: "See reasoning", reasons: [String(text || "No final answer.").slice(0, 600)], packing: [], risks: [], customer_message: "" };
}

async function runAgent(env, input) {
  const mode = input.mode === "naive" ? "naive" : "optimized";
  const conversationId = clean(input.conversationId, 64) || crypto.randomUUID();
  if (Sentry.setConversationId) Sentry.setConversationId(conversationId);
  Sentry.setTag("agent.mode", mode);
  Sentry.setTag("agent.cargo", clean(input.cargo, 30) || "general");
  const task = input.question
    ? "Follow-up question: " + clean(input.question, 300) + "<br>Route: " + clean(input.origin) + " -> " + clean(input.destination) + ", cargo: " + clean(input.cargo, 60) + ". Previous decision summary: " + clean(input.previousSummary, 500)
    : "Should I ship today? Origin: " + clean(input.origin) + ". Destination: " + clean(input.destination) + ". Cargo: " + clean(input.cargo, 80) + ". Preferred departure: " + clean(input.window, 40) + ".";
  const messages = [{ role: "system", content: systemPrompt(mode) }];
  if (mode === "naive" && Array.isArray(input.history)) {
    for (const h of input.history.slice(-8)) messages.push({ role: h.role === "assistant" ? "assistant" : "user", content: clean(h.content, 2000) });
  }
  messages.push({ role: "user", content: task });
  const started = Date.now();
  const evidence = [], toolLog = [], cache = new Map();
  let usage = { input: 0, output: 0 }, steps = 0, repeats = 0, modelUsed = MODEL, finalText = "";
  const maxSteps = mode === "naive" ? 10 : 10;
  return Sentry.startSpan({ op: "gen_ai.invoke_agent", name: "invoke_agent " + AGENT_NAME, attributes: { "gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": AGENT_NAME, "gen_ai.provider.name": "cloudflare.workers_ai", "gen_ai.request.model": MODEL, "aruskirim.mode": mode, "aruskirim.route": clean(input.origin) + "->" + clean(input.destination), "gen_ai.input.messages": JSON.stringify([{ role: "user", parts: [{ type: "text", content: task }] }]) } }, async (agentSpan) => {
    for (let step = 0; step < maxSteps; step++) {
      steps++;
      let resp;
      try {
        resp = await env.AI.run(modelUsed, { messages, tools: TOOLS, max_tokens: 700, temperature: 0.2 });
      } catch (e) {
        if (modelUsed !== FALLBACK_MODEL) { modelUsed = FALLBACK_MODEL; Sentry.setTag("agent.model_fallback", "true"); step--; steps--; continue; }
        throw e;
      }
      if (resp.usage) { usage.input += resp.usage.prompt_tokens || 0; usage.output += resp.usage.completion_tokens || 0; }
      const rawCalls = resp.tool_calls || resp.toolCalls || []; const decideCall = rawCalls.find((c) => { const n = (c.function && c.function.name) || c.name || ""; return !TOOL_FNS[n]; }); if (decideCall) { const a = (decideCall.function && (decideCall.function.arguments ?? decideCall.function.parameters)) ?? decideCall.arguments ?? decideCall.parameters ?? {}; finalText = typeof a === "string" ? a : JSON.stringify(a); break; } const calls = normalizeToolCalls(resp);
      if (!calls.length) {
        finalText = typeof resp.response === "string" ? resp.response : JSON.stringify(resp.response || "");
        if (step === 0 && !finalText.includes("decision")) {
          messages.push({ role: "assistant", content: finalText });
          messages.push({ role: "user", content: "You must call the tools first (geocode, weather, marine, quakes) before deciding." });
          continue;
        }
        break;
      }
      messages.push({ role: "assistant", content: resp.response || "", tool_calls: calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.arguments) } })) });
      for (const call of calls) {
        const key = call.name + JSON.stringify(call.arguments);
        const cached = mode === "optimized" && cache.has(key);
        if (cache.has(key)) repeats++;
        const t0 = Date.now();
        const result = await Sentry.startSpan({ op: "gen_ai.execute_tool", name: "execute_tool " + call.name, attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.agent.name": AGENT_NAME, "gen_ai.tool.name": call.name, "gen_ai.tool.call.arguments": JSON.stringify(call.arguments), "aruskirim.mode": mode, "aruskirim.cache_hit": cached } }, async (span) => {
          try {
            const out = cached ? cache.get(key) : await TOOL_FNS[call.name](call.arguments, mode);
            if (!cached) cache.set(key, out);
            const modelJson = JSON.stringify(cached ? { cached: true, error: "duplicate_tool_call", note: "You already called this exact tool. Do not call it again. Move to the next planned tool or give the final JSON decision now." } : out.model);
            span.setAttribute("gen_ai.tool.call.result", modelJson.slice(0, 4000));
            span.setAttribute("aruskirim.tool_result_bytes", modelJson.length);
            return { out, modelJson };
          } catch (e) {
            span.setStatus({ code: 2, message: "tool_error" });
            span.setAttribute("error.type", e && e.constructor ? e.constructor.name : "Error");
            const out = { model: { error: "tool_failed", tool: call.name, message: String(e && e.message || e).slice(0, 200) }, ui: { title: "⚠️ " + call.name, body: "Tool failed: " + String(e && e.message || e).slice(0, 160) } };
            return { out, modelJson: JSON.stringify(out.model) };
          }
        });
        toolLog.push({ name: call.name, ms: Date.now() - t0, bytes: result.modelJson.length, cached });
        if (!cached) evidence.push(result.out.ui);
        messages.push({ role: "tool", name: call.name, tool_call_id: call.id, content: result.modelJson });
      }
    }
    const decision = parseDecision(finalText);
    agentSpan.setAttributes({ "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "text", content: JSON.stringify(decision) }] }]), "aruskirim.model_steps": steps, "aruskirim.tool_calls": toolLog.length, "aruskirim.repeated_calls": repeats, "aruskirim.input_tokens": usage.input, "aruskirim.output_tokens": usage.output });
    return { decision, evidence, conversationId, mode, model: modelUsed, metrics: { steps, toolCalls: toolLog.length, repeats, toolLog, inputTokens: usage.input, outputTokens: usage.output, latencyMs: Date.now() - started } };
  });
}

const HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>ArusKirim — Inter-island Shipping Agent</title>
<style>body{font-family:system-ui,sans-serif;background:#062a30;color:#e8f6f3;margin:0}main{max-width:920px;margin:auto;padding:28px 18px 60px}h1{font-size:2.2rem;margin:.2em 0}.sub{color:#a9d8d2} .card{background:#0b3b42;border:1px solid #155e68;border-radius:16px;padding:18px;margin:16px 0}label{display:block;font-size:.85rem;color:#a9d8d2;margin:10px 0 4px}input,select{width:100%;padding:11px;border-radius:10px;border:1px solid #1d7482;background:#072f36;color:#fff;box-sizing:border-box}.row{display:grid;grid-template-columns:1fr 1fr;gap:14px}@media(max-width:640px){.row{grid-template-columns:1fr}}button{background:#ffb703;color:#231900;border:0;padding:12px 20px;border-radius:999px;font-weight:700;cursor:pointer;margin:6px 6px 0 0}button.ghost{background:#0e4a53;color:#dff7f2}.decision{font-size:1.6rem;font-weight:800}.SHIP{color:#7bf1a8}.HOLD{color:#ff8fa3}.SHIP_WITH_CARE{color:#ffd166}.ev{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px}.ev div{background:#072f36;border-radius:12px;padding:12px}small{color:#a9d8d2}pre{white-space:pre-wrap;background:#041e23;padding:12px;border-radius:12px;overflow:auto}</style></head>
<body><main><p>🇮🇩 Sentry Agent Tracing Challenge demo</p><h1>🚢 ArusKirim</h1>
<p class="sub">An AI agent that helps Indonesian inter-island sellers decide: <b>ship today, ship with care, or hold?</b> It calls live tools — Open-Meteo weather &amp; marine forecasts and BMKG earthquake data — and every model + tool call is traced with Sentry Agent Tracing.</p>
<div class="card"><div class="row"><div><label>Origin</label><input id="origin" value="Surabaya"></div><div><label>Destination</label><input id="destination" value="Makassar"></div></div>
<div class="row"><div><label>Cargo</label><select id="cargo"><option>perishable fish in styrofoam boxes</option><option>fragile electronics</option><option>general goods / fashion</option><option>glass bottles of sambal</option></select></div>
<div><label>Preferred departure</label><select id="window"><option>today</option><option>tomorrow morning</option><option>this weekend</option></select></div></div>
<label>Agent version</label><select id="mode"><option value="optimized">v2 optimized — summarized tools, dedupe, step budget</option><option value="naive">v1 naive — raw 7-day tool payloads, no dedupe (replay the bug)</option></select>
<div><button class="ghost" onclick="preset('Surabaya','Makassar',0)">🐟 Surabaya → Makassar</button><button class="ghost" onclick="preset('Jakarta','Pontianak',1)">📱 Jakarta → Pontianak</button><button class="ghost" onclick="preset('Semarang','Banjarmasin',2)">👕 Semarang → Banjarmasin</button></div>
<button id="go" onclick="run()">Ask the agent</button> <small id="status">Loading JS…</small></div>
<div class="card" id="out" hidden></div>
<div class="card"><label>Follow-up (same Sentry conversation)</label><input id="q" placeholder="e.g. What if I delay until tomorrow?">
<button class="ghost" onclick="follow()">Ask follow-up</button></div>
<p><small>Decision support only — not an official maritime warning. Always confirm with BMKG and your carrier. Built on Cloudflare Workers AI + Sentry Agent Tracing. Free demo; please be gentle with the rate limit.</small></p></main>
<script>
let conversationId=null,lastSummary='',chatHistory=[];document.getElementById('status').textContent='Ready';window.onerror=function(m){document.getElementById('status').textContent='JS error: '+m;};
function preset(o,d,c){document.getElementById('origin').value=o;document.getElementById('destination').value=d;document.getElementById('cargo').selectedIndex=c;}
function esc(s){return String(s==null?'':s).replace(/[&<>\"]/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;'}[c];});}
async function call(body){
 var st=document.getElementById('status');st.textContent='Agent is calling tools… (watch Sentry traces appear)';
 document.getElementById('go').disabled=true;
 try{var r=await fetch('/api/agent',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
 var data=await r.json();if(!r.ok)throw new Error(data.error||r.status);render(data);}
 catch(e){st.textContent='Error: '+e.message;}
 document.getElementById('go').disabled=false;}
function base(){return {origin:document.getElementById('origin').value,destination:document.getElementById('destination').value,cargo:document.getElementById('cargo').value,window:document.getElementById('window').value,mode:document.getElementById('mode').value,conversationId:conversationId,history:chatHistory};}
function run(){call(base());}
function follow(){var b=base();b.question=document.getElementById('q').value;b.previousSummary=lastSummary;call(b);}
function render(d){conversationId=d.conversationId;var dec=d.decision||{};
 lastSummary=dec.decision+' ('+dec.confidence+'%) '+(dec.reasons||[]).join('; ');
 chatHistory.push({role:'user',content:'ship decision'},{role:'assistant',content:lastSummary});
 var m=d.metrics||{};
 var html='<div class="decision '+esc(dec.decision)+'">'+esc(dec.decision)+' · '+esc(dec.confidence)+'%</div>'
 +'<p><b>Departure:</b> '+esc(dec.departure_window)+'</p>'
 +'<p><b>Why:</b></p><ul>'+(dec.reasons||[]).map(function(x){return '<li>'+esc(x)+'</li>';}).join('')+'</ul>'
 +'<p><b>Packing:</b> '+esc((dec.packing||[]).join('; '))+'</p>'
 +'<p><b>Risks:</b> '+esc((dec.risks||[]).join('; '))+'</p>'
 +'<p><b>Message for your buyer:</b><br><i>'+esc(dec.customer_message)+'</i></p>'
 +'<h3>Tool evidence</h3><div class="ev">'+(d.evidence||[]).map(function(e){return '<div><b>'+esc(e.title)+'</b><br><small>'+esc(e.body)+'</small></div>';}).join('')+'</div>'
 +'<h3>Trace metrics ('+esc(d.mode)+')</h3><pre>model: '+esc(d.model)+'<br>model steps: '+m.steps+' · tool calls: '+m.toolCalls+' · repeats: '+m.repeats+'<br>tokens in/out: '+m.inputTokens+' / '+m.outputTokens+'<br>latency: '+m.latencyMs+' ms<br>conversation: '+esc(d.conversationId)+'<br>tools: '+(m.toolLog||[]).map(function(t){return t.name+' '+t.bytes+'B '+t.ms+'ms'+(t.cached?' (cached)':'');}).join(', ')+'</pre>';
 var out=document.getElementById('out');out.innerHTML=html;out.hidden=false;
 document.getElementById('status').textContent='Done in '+m.latencyMs+' ms.';}
</script></body></html>`;

export default Sentry.withSentry(
  (env) => ({
    dsn: env.SENTRY_DSN,
    tracesSampleRate: 1.0,
    environment: env.ENVIRONMENT || "production",
    release: "aruskirim@1.0.0",
    dataCollection: { genAI: { inputs: true, outputs: true } },
  }),
  {
    async fetch(request, env) {
      const url = new URL(request.url);
      if (url.pathname === "/api/health") return json({ ok: true, agent: AGENT_NAME, model: MODEL, sentry: Boolean(env.SENTRY_DSN), ai: Boolean(env.AI) });
      if (url.pathname === "/api/agent" && request.method === "POST") {
        const ip = request.headers.get("cf-connecting-ip") || "unknown";
        const now = Date.now();
        const arr = (hits.get(ip) || []).filter((t) => now - t < 3600000);
        if (arr.length >= 30) return json({ error: "Rate limit: max 30 agent runs per hour for this free demo." }, 429);
        arr.push(now); hits.set(ip, arr);
        if (!env.AI) return json({ error: "Workers AI binding (AI) is not configured yet." }, 500);
        let input;
        try { input = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
        if (!clean(input.origin) || !clean(input.destination)) return json({ error: "Origin and destination are required." }, 400);
        try { return json(await runAgent(env, input)); }
        catch (e) { Sentry.captureException(e); return json({ error: "Agent failed: " + String(e && e.message || e).slice(0, 300) }, 500); }
      }
      return new Response(HTML, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    },
  }
);
