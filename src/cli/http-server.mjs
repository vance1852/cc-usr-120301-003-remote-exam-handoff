import http from "node:http";
import { URL } from "node:url";
import { VirtualClock } from "../domain/clock.mjs";
import { DomainError } from "../domain/errors.mjs";
import { newId } from "../domain/ids.mjs";
import { buildHandoverBrief } from "../domain/handoff.mjs";
import { Session } from "../domain/session.mjs";
import { SessionStore } from "../domain/session-store.mjs";
import { COMMANDS, dispatchCommand } from "./commands.mjs";

export function createServer(store = new SessionStore()) {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://127.0.0.1");
      const parts = url.pathname.split("/").filter(Boolean);

      if (req.method === "GET" && parts[0] === "sessions" && parts.length === 1) {
        return json(res, 200, { sessions: store.list() });
      }

      if (req.method === "POST" && parts[0] === "sessions" && parts.length === 1) {
        const body = await readJson(req);
        const sessionId = body.sessionId ?? newId("sess");
        const session = new Session(sessionId, new VirtualClock(body.startMs ?? 0), body.options ?? {});
        store.save(session);
        return json(res, 201, { sessionId, status: session.state.status });
      }

      if (parts[0] === "sessions" && parts[2] === "commands" && req.method === "POST") {
        const body = await readJson(req);
        const { command, args = {} } = body;
        if (!COMMANDS.includes(command)) {
          return json(res, 400, { error: "未知命令", allowed: COMMANDS });
        }
        const session = store.get(parts[1]);
        const result = dispatchCommand(session, command, args);
        if (result === null) return json(res, 400, { error: `命令未实现：${command}` });
        return json(res, 200, { ok: true, command, result: serialize(result) });
      }

      if (parts[0] === "sessions" && parts[2] === "view" && req.method === "GET") {
        return json(res, 200, store.get(parts[1]).getView());
      }
      if (parts[0] === "sessions" && parts[2] === "brief" && req.method === "GET") {
        const session = store.get(parts[1]);
        return json(res, 200, buildHandoverBrief(session));
      }
      if (parts[0] === "sessions" && parts[2] === "audit" && req.method === "GET") {
        return json(res, 200, { events: store.get(parts[1]).auditTrail() });
      }

      return json(res, 404, { error: "未找到路由" });
    } catch (error) {
      if (error instanceof DomainError) {
        return json(res, error.code === "EPOCH_MISMATCH" ? 409 : 422, {
          error: error.message,
          code: error.code,
          details: error.details,
        });
      }
      if (error instanceof SyntaxError) return json(res, 400, { error: "JSON 解析失败" });
      if (error.message?.startsWith("会话不存在")) return json(res, 404, { error: error.message });
      return json(res, 500, { error: error.message });
    }
  });
  return server;
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
      if (data.length > 2_000_000) reject(new Error("请求体过大"));
    });
    req.on("end", () => resolve(data ? JSON.parse(data) : {}));
    req.on("error", reject);
  });
}

function json(res, status, body) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body, null, 2));
}

function serialize(value) {
  if (value === null || value === undefined) return value ?? null;
  return JSON.parse(JSON.stringify(value));
}

const invoked = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (invoked) {
  const port = Number(process.env.PORT ?? 8123);
  createServer().listen(port, "127.0.0.1", () => {
    console.log(`本地问诊服务已启动: http://127.0.0.1:${port}`);
    console.log("路由: POST /sessions | POST /sessions/:id/commands | GET /sessions/:id/{view,brief,audit}");
  });
}
