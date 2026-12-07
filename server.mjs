import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { classify } from "./mock-ai.mjs";

const html = await readFile(new URL("./index.html", import.meta.url));
const modelTimeoutMs = 300;
const topics = new Set(["delivery", "pricing", "other"]);

function json(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

async function readText(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const body = Buffer.concat(chunks).toString("utf8");

  let payload;
  try {
    payload = JSON.parse(body);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }

  const text = payload?.text;
  return typeof text === "string" && text.trim() ? text : null;
}

function parseModelResult(output) {
  if (typeof output !== "string") return null;

  let result;
  try {
    result = JSON.parse(output);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }

  if (!result || typeof result !== "object" || Array.isArray(result)) return null;

  const { topic, draft } = result;
  if (!topics.has(topic) || typeof draft !== "string" || !draft.trim()) return null;
  return { topic, draft: draft.trim() };
}

async function classifyWithTimeout(classifyText, text) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => {
      resolve(null);
      controller.abort();
    }, modelTimeoutMs);
  });

  try {
    return await Promise.race([classifyText(text, { signal: controller.signal }), timeout]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function handleTriage(request, response, classifyText) {
  const text = await readText(request);
  if (text === null) return json(response, 400, { status: "invalid_input" });

  const result = parseModelResult(await classifyWithTimeout(classifyText, text));
  if (!result) {
    return json(response, 200, { status: "manual_review", topic: null, draft: null });
  }

  return json(response, 200, { status: "ready", topic: result.topic, draft: result.draft });
}

export function createTriageServer(classifyText = classify) {
  return createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end(html);
      return;
    }
    if (request.method !== "POST" || request.url !== "/api/triage") {
      return json(response, 404, { status: "not_found" });
    }
    try {
      await handleTriage(request, response, classifyText);
    } catch (error) {
      console.error("Unexpected triage error", error);
      if (!response.destroyed) json(response, 500, { status: "server_error" });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createTriageServer().listen(Number(process.env.PORT || 3000), "127.0.0.1");
}
