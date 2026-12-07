import assert from "node:assert/strict";
import { once } from "node:events";
import { after, before, describe, test } from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { classify } from "../mock-ai.mjs";
import { createTriageServer } from "../server.mjs";

const readyDraft = "Спасибо за обращение. Уточним детали заявки.";
const manualReview = { status: "manual_review", topic: null, draft: null };
let timeoutError;

const server = createTriageServer(async (text, options) => {
  try {
    return await classify(text, options);
  } catch (error) {
    if (text === "[timeout]") timeoutError = error;
    throw error;
  }
});

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
}

function close(server) {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
    server.closeIdleConnections();
  });
}

async function postBody(body, target = server) {
  const response = await fetch(`http://127.0.0.1:${target.address().port}/api/triage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
    signal: AbortSignal.timeout(5_000),
  });
  return { status: response.status, body: await response.json() };
}

describe("triage API with the original mock", () => {
  before(() => listen(server));
  after(() => close(server));

  for (const [topic, text] of [
    ["delivery", "Когда будет доставка?"],
    ["pricing", "Какая стоимость услуги?"],
    ["other", "Нужна помощь с аккаунтом."],
  ]) {
    test(`returns a ready draft for ${topic}`, async () => {
      assert.deepEqual(await postBody(JSON.stringify({ text })), {
        status: 200,
        body: { status: "ready", topic, draft: readyDraft },
      });
    });
  }

  for (const [scenario, body] of [
    ["empty text", '{"text":""}'],
    ["whitespace-only text", JSON.stringify({ text: " \t\n " })],
    ["missing text", "{}"],
    ["non-string text", '{"text":42}'],
    ["malformed JSON", '{"text":'],
    ["null payload", "null"],
  ]) {
    test(`rejects ${scenario}`, async () => {
      assert.deepEqual(await postBody(body), { status: 400, body: { status: "invalid_input" } });
    });
  }

  for (const marker of ["[error]", "[bad-json]", "[bad-topic]", "[empty-draft]"]) {
    test(`returns manual review for ${marker}`, async () => {
      assert.deepEqual(await postBody(JSON.stringify({ text: marker })), {
        status: 200,
        body: manualReview,
      });
    });
  }

  test("aborts the mock delay and returns manual review for [timeout]", async () => {
    assert.deepEqual(await postBody('{"text":"[timeout]"}'), { status: 200, body: manualReview });
    assert.equal(timeoutError?.name, "AbortError");
  });
});

test("returns manual review while a classifier that ignores abort is still pending", async (t) => {
  let rejectClassification;
  const pending = new Promise((_, reject) => {
    rejectClassification = reject;
  });
  const customServer = createTriageServer(() => pending);
  await listen(customServer);
  t.after(() => close(customServer));

  assert.deepEqual(await postBody('{"text":"pending"}', customServer), {
    status: 200,
    body: manualReview,
  });

  rejectClassification(new Error("Late classifier failure"));
  await setImmediate();
});

test("returns manual review before a valid classifier response scheduled at 450 ms", async (t) => {
  const output = JSON.stringify({ topic: "other", draft: readyDraft });
  const customServer = createTriageServer(() => delay(450, output));
  await listen(customServer);
  t.after(() => close(customServer));

  assert.deepEqual(await postBody('{"text":"slow but valid"}', customServer), {
    status: 200,
    body: manualReview,
  });
});

test("validates the model object and only returns documented fields", async (t) => {
  const responses = new Map([
    ["null response", "null"],
    ["array response", "[]"],
    ["non-string draft", '{"topic":"other","draft":42}'],
    ["extra fields", '{"topic":"other","draft":"  Draft  ","status":"overwritten","extra":true}'],
  ]);
  const customServer = createTriageServer((text) => responses.get(text));
  await listen(customServer);
  t.after(() => close(customServer));

  for (const text of ["null response", "array response", "non-string draft"]) {
    assert.deepEqual(await postBody(JSON.stringify({ text }), customServer), {
      status: 200,
      body: manualReview,
    });
  }
  assert.deepEqual(await postBody('{"text":"extra fields"}', customServer), {
    status: 200,
    body: { status: "ready", topic: "other", draft: "Draft" },
  });
});
