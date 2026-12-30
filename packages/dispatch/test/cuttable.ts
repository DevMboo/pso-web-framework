import { connect, createServer, type AddressInfo, type Socket } from "node:net";

/** A TCP link to a real broker that a test can cut (connections refused) or freeze (connected, but nothing arrives) and restore. */
export async function cuttable(target: string): Promise<{ url: string; cut(): Promise<void>; freeze(): void; restore(): Promise<void>; close(): Promise<void> }> {
  const to = new URL(target), sockets = new Set<Socket>();
  let frozen = false;
  const server = createServer((client) => {
    const broker = connect(Number(to.port), to.hostname);
    for (const [a, b] of [[client, broker], [broker, client]] as const) {
      sockets.add(a);
      a.on("data", (d) => { if (!b.write(d)) a.pause(); }).on("drain", () => { if (!frozen) b.resume(); }).on("error", () => undefined).on("close", () => { sockets.delete(a); b.destroy(); });
    }
    if (frozen) { client.pause(); broker.pause(); }
  });
  const listen = (port: number) => new Promise<void>((ok, no) => { server.once("error", no); server.listen(port, "127.0.0.1", () => { server.off("error", no); ok(); }); });
  await listen(0);
  const port = (server.address() as AddressInfo).port, url = new URL(target);
  url.hostname = "127.0.0.1"; url.port = String(port);
  const cut = async (): Promise<void> => { const closed = server.listening ? new Promise<void>((ok) => server.close(() => ok())) : undefined; for (const s of sockets) s.destroy(); await closed; };
  return {
    url: url.toString(), cut, close: cut,
    freeze() { frozen = true; for (const s of sockets) s.pause(); },
    async restore() { frozen = false; for (const s of sockets) s.resume(); if (!server.listening) await listen(port); },
  };
}
