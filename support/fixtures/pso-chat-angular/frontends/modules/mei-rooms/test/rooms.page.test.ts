import "@pso/testing/dom";
import "@angular/compiler";
import { test } from "node:test";
import { assertContains, assertEquals } from "@pso/testing";
import { FakeBackend, mountMeiForTest, textOf, waitFor } from "@pso/testing/frontend";
import mod from "../src/module.ts";

// PSO Testing: Arrange (the orchestrator's answers on a fake backend), Act (the microfrontend mounted the way any shell mounts it,
// through the lifecycle contract), Assert (what a person sees). No network, no browser, no running orchestrator.
const rooms = { items: [{ id: "general", name: "General", topic: "Everything" }, { id: "help", name: "Help", topic: "Questions" }] };
const at = { mountPath: "/rooms", path: "/rooms", scopes: ["chat:read"] };

test("the home page lists the rooms the orchestrator returns", async () => {
  const backend = new FakeBackend().on("GET", "/api/chat/rooms", 200, rooms);
  const mei = await mountMeiForTest(mod, { ...at, backend });
  try {
    const names = await waitFor(() => { const li = [...mei.element.querySelectorAll("li .font-medium")].map(textOf); return li.length === 2 && li; });
    assertEquals(names, ["# General", "# Help"]);
    backend.assertRequested("GET", "/api/chat/rooms");
  } finally { await mei.unmount(); }
});

test("opening a room asks the host to navigate to the conversation microfrontend", async () => {
  const mei = await mountMeiForTest(mod, { ...at, backend: new FakeBackend().on("GET", "/api/chat/rooms", 200, rooms) });
  try {
    const link = await waitFor(() => mei.element.querySelector<HTMLAnchorElement>('a[href="/conversation/help"]'));
    link.click();
    assertEquals(mei.test.navigations.map((n) => n.to), ["/conversation/help"]);
  } finally { await mei.unmount(); }
});

test("a 403 problem from the orchestrator is shown as not allowed", async () => {
  const backend = new FakeBackend().problem("GET", "/api/chat/rooms", 403, { title: "Forbidden", code: "PSO_FORBIDDEN" });
  const mei = await mountMeiForTest(mod, { ...at, backend });
  try {
    const alert = await waitFor(() => mei.element.querySelector('[role="alert"]'));
    assertContains(textOf(alert), "You are not allowed to see the rooms.");
  } finally { await mei.unmount(); }
});

test("unmounting removes the microfrontend and leaves no subscription behind", async () => {
  const mei = await mountMeiForTest(mod, { ...at, backend: new FakeBackend().on("GET", "/api/chat/rooms", 200, { items: [] }) });
  await waitFor(() => textOf(mei.element).includes("No rooms yet."));
  await mei.unmount();
  assertEquals(document.querySelectorAll("[data-pso-test-host]").length, 0);
  mei.test.channels.assertNoSubscriptions();
});
