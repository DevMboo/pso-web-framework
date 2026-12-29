import "@pso/testing/dom";
import "@angular/compiler";
import { test } from "node:test";
import { assertContains, assertEquals } from "@pso/testing";
import { FakeBackend, mountMeiForTest, textOf, waitFor } from "@pso/testing/frontend";
import mod from "../src/module.ts";

// PSO Testing: Arrange (the orchestrator's answers on a fake backend), Act (the microfrontend mounted the way any shell mounts it,
// through the lifecycle contract), Assert (what a person sees). No network, no browser, no running orchestrator.
const items = [{ id: "a-1", name: "First item" }, { id: "a-2", name: "Second item" }];
const at = { mountPath: "/{{domain}}", path: "/{{domain}}" };

test("the home page lists the {{domain}} the orchestrator returns", async () => {
  const backend = new FakeBackend().on("GET", "/api/{{domain}}", 200, items);
  const mei = await mountMeiForTest(mod, { ...at, backend });
  try {
    const names = await waitFor(() => { const li = [...mei.element.querySelectorAll("li")].map(textOf); return li.length === items.length && li; });
    assertEquals(names, ["First item", "Second item"]);
    backend.assertRequested("GET", "/api/{{domain}}");
  } finally { await mei.unmount(); }
});

test("a page of the reference CRUD is listed, and says how many records exist", async () => {
  const backend = new FakeBackend().on("GET", "/api/{{domain}}", 200, { items, page: 0, size: 2, totalItems: 5, totalPages: 3 });
  const mei = await mountMeiForTest(mod, { ...at, backend });
  try {
    await waitFor(() => mei.element.querySelectorAll("li").length === items.length);
    assertContains(textOf(mei.element), "Showing 2 of 5.");
  } finally { await mei.unmount(); }
});

test("a 403 problem from the orchestrator is shown as not allowed", async () => {
  const backend = new FakeBackend().problem("GET", "/api/{{domain}}", 403, { title: "Forbidden", code: "PSO_FORBIDDEN" });
  const mei = await mountMeiForTest(mod, { ...at, backend });
  try {
    const alert = await waitFor(() => mei.element.querySelector('[role="alert"]'));
    assertContains(textOf(alert), "You are not allowed to see this.");
  } finally { await mei.unmount(); }
});

test("unmounting removes the microfrontend and leaves no subscription behind", async () => {
  const mei = await mountMeiForTest(mod, { ...at, backend: new FakeBackend().on("GET", "/api/{{domain}}", 200, []) });
  await waitFor(() => textOf(mei.element).includes("Nothing here yet."));
  await mei.unmount();
  assertEquals(document.querySelectorAll("[data-pso-test-host]").length, 0);
  mei.test.channels.assertNoSubscriptions();
});
