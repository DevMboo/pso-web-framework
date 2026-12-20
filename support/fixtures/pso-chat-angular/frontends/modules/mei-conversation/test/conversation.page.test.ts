import "@pso/testing/dom";
import "@angular/compiler";
import { test } from "node:test";
import { assertContains, assertEquals } from "@pso/testing";
import { FakeBackend, mountMeiForTest, textOf, waitFor } from "@pso/testing/frontend";
import mod from "../src/module.ts";

// PSO Testing: the orchestrator's answers on a fake backend and the room's channel on fake Channels, the microfrontend mounted the way any
// shell mounts it. No network, no browser, no running orchestrator.
const msg = (id: string, text: string, sentAt: string, author = "ana") => ({ id, roomId: "general", author, text, sentAt });
const history = { items: [msg("m1", "Hello", "2026-12-20T10:00:00.000Z"), msg("m2", "Hi Ana", "2026-12-20T10:01:00.000Z", "bob")] };
const at = { mountPath: "/conversation", path: "/conversation/general" };
const texts = (el: Element) => [...el.querySelectorAll("li[data-message-id] p:last-child")].map(textOf);

test("a room shows its history, then every message that arrives on its channel", async () => {
  const backend = new FakeBackend().on("GET", "/api/chat/rooms/general/messages", 200, history);
  const mei = await mountMeiForTest(mod, { ...at, backend, scopes: ["chat:read", "chat:write"] });
  try {
    await waitFor(() => texts(mei.element).length === 2);
    assertEquals(mei.test.channels.subscribed, ["room.general"]);
    assertEquals(mei.test.channels.emit("room.general", "message.created", msg("m3", "Live!", "2026-12-20T10:02:00.000Z", "bob")), 1);
    await waitFor(() => texts(mei.element).length === 3);
    assertEquals(texts(mei.element), ["Hello", "Hi Ana", "Live!"]);
  } finally { await mei.unmount(); }
});

test("a message sent from here is posted once and shown once, even when the channel echoes it", async () => {
  const sent = msg("m3", "From me", "2026-12-20T10:03:00.000Z", "test-user");
  const backend = new FakeBackend().on("GET", "/api/chat/rooms/general/messages", 200, history).on("POST", "/api/chat/rooms/general/messages", 201, sent);
  const mei = await mountMeiForTest(mod, { ...at, backend, scopes: ["chat:read", "chat:write"] });
  try {
    const input = await waitFor(() => mei.element.querySelector<HTMLInputElement>("#chat-draft"));
    input.value = "  From me  "; input.dispatchEvent(new Event("input"));
    mei.element.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await waitFor(() => texts(mei.element).length === 3);
    backend.assertRequested("POST", "/api/chat/rooms/general/messages");
    mei.test.channels.emit("room.general", "message.created", sent); // the orchestrator publishes it to every subscriber, us included
    await new Promise((r) => setTimeout(r, 20));
    assertEquals(texts(mei.element), ["Hello", "Hi Ana", "From me"]);
    await waitFor(() => input.value === ""); // the composer is cleared once the orchestrator accepted the message
  } finally { await mei.unmount(); }
});

test("without chat:write the room can be read but offers no composer", async () => {
  const backend = new FakeBackend().on("GET", "/api/chat/rooms/general/messages", 200, history);
  const mei = await mountMeiForTest(mod, { ...at, backend, scopes: ["chat:read"] });
  try {
    await waitFor(() => texts(mei.element).length === 2);
    assertEquals(mei.element.querySelector("form"), null);
    assertContains(textOf(mei.element), "sending needs the chat:write permission");
  } finally { await mei.unmount(); }
});

test("a room the orchestrator does not know is shown as not existing", async () => {
  const backend = new FakeBackend().problem("GET", "/api/chat/rooms/nope/messages", 404, { title: "Not found", code: "PSO_HTTP_NOT_FOUND" });
  const mei = await mountMeiForTest(mod, { ...at, path: "/conversation/nope", backend, scopes: ["chat:read"] });
  try {
    const alert = await waitFor(() => mei.element.querySelector('[role="alert"]'));
    assertContains(textOf(alert), "This room does not exist.");
  } finally { await mei.unmount(); }
});

test("changing room moves the subscription, and unmounting leaves none behind", async () => {
  const backend = new FakeBackend()
    .on("GET", "/api/chat/rooms/general/messages", 200, history)
    .on("GET", "/api/chat/rooms/help/messages", 200, { items: [] });
  const mei = await mountMeiForTest(mod, { ...at, backend, scopes: ["chat:read"] });
  await waitFor(() => texts(mei.element).length === 2);
  mei.go("/conversation/help");
  await waitFor(() => textOf(mei.element).includes("No messages yet."));
  assertEquals(mei.test.channels.subscribed, ["room.help"]);
  await mei.unmount();
  assertEquals(document.querySelectorAll("[data-pso-test-host]").length, 0);
  mei.test.channels.assertNoSubscriptions();
});
