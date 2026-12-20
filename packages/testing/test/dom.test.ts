import "../src/dom.ts";
import { test } from "node:test";
import assert from "node:assert/strict";

test("the test document exposes the classes frameworks check with instanceof (Vue's v-model needs Document)", () => {
  for (const name of ["Document", "HTMLDocument", "ShadowRoot", "HTMLInputElement", "HTMLTextAreaElement", "HTMLSelectElement", "SubmitEvent"]) {
    assert.equal(typeof (globalThis as Record<string, unknown>)[name], "function", `${name} is a global`);
  }
  const input = document.createElement("input");
  document.body.appendChild(input);
  // what Vue does before it writes a field's value: is the field focused in its document or shadow root?
  assert.ok(input.getRootNode() instanceof Document);
  input.focus();
  assert.equal((input.getRootNode() as Document).activeElement, input);
  input.remove();
});
