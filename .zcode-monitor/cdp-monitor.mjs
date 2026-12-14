// 被动监控 ZCode Preview 的所有 CDP 目标（页面/webview/弹窗）。
// 记录 Network 请求生命周期 + console 错误到 JSONL，供事后分析。
import { appendFileSync } from "node:fs";

const BASE = `http://127.0.0.1:${process.argv[2] ?? "9223"}`;
const OUT = new URL(`./network-log-${process.argv[2] ?? "9223"}.jsonl`, import.meta.url).pathname;
const interesting = (u) =>
  /claim|zcode-plan|billing|marketing|cloud-content|coupon|promo|plan/i.test(u || "");

const log = (obj) => {
  try {
    appendFileSync(OUT, JSON.stringify({ t: new Date().toISOString(), ...obj }) + "\n");
  } catch {}
};

const ver = await (await fetch(`${BASE}/json/version`)).json();
const ws = new WebSocket(ver.webSocketDebuggerUrl);
let id = 0;
const pending = new Map();
const send = (method, params = {}, sessionId) =>
  new Promise((res) => {
    const msg = { id: ++id, method, params };
    if (sessionId) msg.sessionId = sessionId;
    pending.set(msg.id, res);
    ws.send(JSON.stringify(msg));
  });

const bodies = new Map(); // requestId -> {url, sessionId}

ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) {
    pending.get(m.id)(m.result ?? m.error);
    pending.delete(m.id);
    return;
  }
  const { method, params, sessionId } = m;
  switch (method) {
    case "Target.attachedToTarget": {
      const { targetInfo, sessionId: sid } = params;
      log({ ev: "target_attached", targetId: targetInfo.targetId, type: targetInfo.type, url: targetInfo.url, title: targetInfo.title });
      (async () => {
        await send("Network.enable", { maxResourceBufferSize: 1e7, maxTotalBufferSize: 2e7 }, sid);
        await send("Runtime.enable", {}, sid);
        await send("Log.enable", {}, sid);
        await send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sid);
      })();
      break;
    }
    case "Network.requestWillBeSent":
      log({ ev: "req", sid: sessionId, id: params.requestId, method: params.request.method, url: params.request.url, type: params.type, initiator: params.initiator?.type });
      if (interesting(params.request.url)) bodies.set(params.requestId, { url: params.request.url, sid: sessionId });
      break;
    case "Network.responseReceived":
      log({ ev: "res", sid: sessionId, id: params.requestId, status: params.response.status, mime: params.response.mimeType, url: params.response.url, fromCache: params.response.fromDiskCache });
      break;
    case "Network.loadingFailed":
      log({ ev: "fail", sid: sessionId, id: params.requestId, error: params.errorText, blocked: params.blockedReason ?? null, type: params.type, url: bodies.get(params.requestId)?.url });
      break;
    case "Network.loadingFinished": {
      log({ ev: "done", sid: sessionId, id: params.requestId, url: bodies.get(params.requestId)?.url });
      const b = bodies.get(params.requestId);
      if (b) {
        send("Network.getResponseBody", { requestId: params.requestId }, b.sid).then((r) => {
          if (r && r.body) log({ ev: "body", url: b.url, truncated: r.base64Encoded, body: r.body.slice(0, 4000) });
        });
        bodies.delete(params.requestId);
      }
      break;
    }
    case "Runtime.consoleAPICalled":
      if (["error", "warning", "assert"].includes(params.type)) {
        log({ ev: "console", sid: sessionId, type: params.type, text: (params.args || []).map((a) => a.value ?? a.description ?? "").join(" ").slice(0, 1000) });
      }
      break;
    case "Runtime.exceptionThrown":
      log({ ev: "exception", sid: sessionId, text: (params.exceptionDetails?.exception?.description || params.exceptionDetails?.text || "").slice(0, 1000) });
      break;
    case "Log.entryAdded":
      if (["error", "warning"].includes(params.entry.level)) {
        log({ ev: "log", sid: sessionId, level: params.entry.level, source: params.entry.source, url: params.entry.url, text: (params.entry.text || "").slice(0, 800) });
      }
      break;
    case "Target.targetCrashed":
      log({ ev: "target_crashed", sid: sessionId, ...params });
      break;
  }
};

ws.onopen = async () => {
  log({ ev: "monitor_start" });
  await send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
  await send("Target.setDiscoverTargets", { discover: true });
  console.log("monitor attached, logging to", OUT);
};
ws.onerror = (e) => console.error("ws error", e.message || e);
ws.onclose = () => console.error("ws closed");

// 存活心跳，避免被误判挂起
setInterval(() => log({ ev: "heartbeat" }), 60_000);
