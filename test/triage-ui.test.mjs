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

test("stale requests cannot replace the current loading state or result", async () => {
  const oldBody = deferred();
  const readingOldBody = deferred();
  const oldNetwork = deferred();
  const latest = deferred();
  const replies = [
    Promise.resolve({
      status: 200,
      json() {
        readingOldBody.resolve();
        return oldBody.promise;
      },
    }),
    oldNetwork.promise,
    latest.promise,
  ];

  const elements = new Map(["form", "#message", "#status", "#result", "#topic", "#draft"].map(
    (selector) => [selector, { textContent: "", hidden: false }],
  ));
  let submit;
  elements.get("form").addEventListener = (type, listener) => {
    assert.equal(type, "submit");
    submit = listener;
  };
  const message = elements.get("#message");
  message.addEventListener = () => {};

  const [, script] = html.match(/<script type="module">([\s\S]+?)<\/script>/);
  runInNewContext(script, {
    document: { querySelector: (selector) => elements.get(selector) },
    fetch: () => replies.shift(),
  });

  function send(text) {
    message.value = text;
    return submit({ preventDefault() {} });
  }

  const oldSuccess = send("Когда будет доставка?");
  await readingOldBody.promise;
  const oldFailure = send("Помогите с аккаунтом.");
  const current = send("Какая стоимость?");

  oldNetwork.reject(new Error("Network unavailable"));
  await oldFailure;
  assert.equal(elements.get("#status").textContent, "Разбираем заявку…");
  assert.equal(elements.get("#result").hidden, true);

  latest.resolve({
    status: 200,
    json: async () => ({ status: "ready", topic: "pricing", draft: "Черновик о стоимости." }),
  });
  await current;

  oldBody.resolve({ status: "ready", topic: "delivery", draft: "Устаревший черновик." });
  await oldSuccess;

  assert.equal(elements.get("#status").textContent, "Заявка разобрана.");
  assert.equal(elements.get("#result").hidden, false);
  assert.equal(elements.get("#topic").textContent, "Стоимость");
  assert.equal(elements.get("#draft").textContent, "Черновик о стоимости.");
  assert.equal(message.value, "Какая стоимость?");
});
