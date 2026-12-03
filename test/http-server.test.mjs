import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "../src/cli/http-server.mjs";

function start() {
  return new Promise((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      resolve({ server, base: `http://127.0.0.1:${port}` });
    });
  });
}

async function call(base, path, body, method = "POST") {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: await response.json() };
}

test("HTTP 端到端：建会话、入会、配对、采集、交接、简报", async () => {
  const { server, base } = await start();
  try {
    const created = await call(base, "/sessions", { sessionId: "http-1", startMs: 10_000 });
    assert.equal(created.status, 201);

    const cmd = (command, args) => call(base, "/sessions/http-1/commands", { command, args });
    assert.equal((await cmd("join", { actorId: "p", role: "patient" })).status, 200);
    assert.equal((await cmd("join", { actorId: "ai", role: "ai_assistant" })).status, 200);
    assert.equal(
      (
        await cmd("pairDevice", {
          deviceId: "ox",
          kind: "pulse_oximeter",
          actorId: "p",
          clock: { pairedAtRef: 10_000, uncertaintyMs: 100 },
        })
      ).status,
      200,
    );

    // 服务端绝不补写 observedAt：缺采集时间返回 422
    const rejected = await cmd("ingest", {
      envelopeId: "e1",
      messageId: "m1",
      deviceId: "ox",
      operation: "device_reading",
      reportedBy: "p",
      payload: { metric: "spo2", value: 95 },
    });
    assert.equal(rejected.status, 422);
    assert.match(rejected.body.error, /observedAt/);

    const ok = await cmd("ingest", {
      envelopeId: "e2",
      messageId: "m2",
      deviceId: "ox",
      operation: "device_reading",
      reportedBy: "p",
      observedAt: 10_500,
      receivedAt: 10_600,
      payload: { metric: "spo2", value: 95 },
    });
    assert.equal(ok.status, 200);

    await cmd("initiateHandoff", { fromActorId: "ai", toActorId: "doc", reason: "转真人" });
    assert.equal((await cmd("acceptHandoff", { actorId: "doc" })).status, 200);

    const brief = await call(base, "/sessions/http-1/brief", null, "GET");
    assert.equal(brief.status, 200);
    assert.equal(brief.body.generatedFor, "doc");
    assert.equal(brief.body.confirmable.length, 1);
    assert.equal(brief.body.confirmable[0].kind, "reading");

    const audit = await call(base, "/sessions/http-1/audit", null, "GET");
    assert.ok(audit.body.events.some((e) => e.type === "handoffAccepted"));
  } finally {
    server.close();
  }
});

test("未知命令与未知会话返回明确错误", async () => {
  const { server, base } = await start();
  try {
    const bad = await call(base, "/sessions/known/commands", { command: "hack", args: {} });
    assert.equal(bad.status, 400);
    const missing = await call(base, "/sessions/nope/view", null, "GET");
    assert.equal(missing.status, 404);
  } finally {
    server.close();
  }
});
