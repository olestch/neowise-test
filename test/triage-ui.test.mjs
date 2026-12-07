import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const html = await readFile(new URL("../index.html", import.meta.url), "utf8");

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

function setupForm(replies) {
  const elements = new Map(["form", "#message", "#status", "#result", "#topic", "#draft"].map(
    (selector) => [selector, { textContent: "", hidden: false }],
  ));
  const requests = [];
  let submit;
  elements.get("form").addEventListener = (type, listener) => {
    assert.equal(type, "submit");
    submit = listener;
  };

  const message = elements.get("#message");
  let input;
  message.addEventListener = (type, listener) => {
    assert.equal(type, "input");
    input = listener;
  };
  message.focus = () => { message.focused = true; };

  const [, script] = html.match(/<script type="module">([\s\S]+?)<\/script>/);
  runInNewContext(script, {
    document: { querySelector: (selector) => elements.get(selector) },
    fetch(url) {
      requests.push(url);
      return replies.shift();
    },
  });

  function send(text) {
    message.value = text;
    return submit({ preventDefault() {} });
  }

  function edit(text) {
    message.value = text;
    input();
  }

  return { elements, message, requests, send, edit };
}

function assertClearedResult(elements) {
  assert.equal(elements.get("#result").hidden, true);
  assert.equal(elements.get("#topic").textContent, "");
  assert.equal(elements.get("#draft").textContent, "");
}

function readyReply() {
  return new Response(JSON.stringify({ status: "ready", topic: "pricing", draft: "Черновик о стоимости." }));
}

test("stale requests cannot replace the current loading state or result", async () => {
  const oldBody = deferred();
  const readingOldBody = deferred();
  const oldNetwork = deferred();
  const latest = deferred();
  const { elements, message, send } = setupForm([
    Promise.resolve({
      status: 200,
      json() {
        readingOldBody.resolve();
        return oldBody.promise;
      },
    }),
    oldNetwork.promise,
    latest.promise,
  ]);

  const oldSuccess = send("Когда будет доставка?");
  await readingOldBody.promise;
  const oldFailure = send("Помогите с аккаунтом.");
  const current = send("Какая стоимость?");

  oldNetwork.reject(new Error("Network unavailable"));
  await oldFailure;
  assert.equal(elements.get("#status").textContent, "Разбираем заявку…");
  assert.equal(elements.get("#result").hidden, true);

  latest.resolve(readyReply());
  await current;

  oldBody.resolve({ status: "ready", topic: "delivery", draft: "Устаревший черновик." });
  await oldSuccess;

  assert.equal(elements.get("#status").textContent, "Заявка разобрана.");
  assert.equal(elements.get("#result").hidden, false);
  assert.equal(elements.get("#topic").textContent, "Стоимость");
  assert.equal(elements.get("#draft").textContent, "Черновик о стоимости.");
  assert.equal(message.value, "Какая стоимость?");
});

test("manual review clears the topic and draft of a successful result", async () => {
  const manualReview = new Response(JSON.stringify({ status: "manual_review", topic: null, draft: null }));
  const { elements, message, send } = setupForm([readyReply(), manualReview]);

  await send("Какая стоимость?");
  assert.equal(elements.get("#result").hidden, false);
  assert.equal(elements.get("#topic").textContent, "Стоимость");
  assert.equal(elements.get("#draft").textContent, "Черновик о стоимости.");

  await send("[error]");
  assert.equal(elements.get("#status").textContent, "Заявку нужно разобрать вручную.");
  assertClearedResult(elements);
  assert.equal(message.value, "[error]");
});

test("an empty submission invalidates an earlier pending request without calling the API", async () => {
  const pending = deferred();
  const { elements, message, requests, send } = setupForm([pending.promise]);

  const earlier = send("Какая стоимость?");
  assert.equal(elements.get("#status").textContent, "Разбираем заявку…");
  await send("   ");
  assert.deepEqual(requests, ["/api/triage"]);
  assert.equal(message.focused, true);
  assert.equal(elements.get("#status").textContent, "Введите текст заявки.");

  pending.resolve(readyReply());
  await earlier;
  assert.equal(elements.get("#status").textContent, "Введите текст заявки.");
  assertClearedResult(elements);
});

test("editing the input invalidates a pending request without resubmitting", async () => {
  const pending = deferred();
  const { elements, message, requests, send, edit } = setupForm([pending.promise]);

  const earlier = send("Какая стоимость?");
  assert.equal(elements.get("#status").textContent, "Разбираем заявку…");
  edit("Когда будет доставка?");
  assert.equal(elements.get("#status").textContent, "");
  assert.deepEqual(requests, ["/api/triage"]);

  pending.resolve(readyReply());
  await earlier;
  assert.equal(elements.get("#status").textContent, "");
  assertClearedResult(elements);
  assert.equal(message.value, "Когда будет доставка?");
});

test("malformed API JSON shows an error and preserves the input", async () => {
  const { elements, message, send } = setupForm([new Response('{"status":')]);

  await send("Какая стоимость?");
  assert.equal(elements.get("#status").textContent, "Сервис вернул неожиданный ответ. Попробуйте ещё раз.");
  assertClearedResult(elements);
  assert.equal(message.value, "Какая стоимость?");
});
