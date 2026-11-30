// Development helper for visual work: serves PSO Studio for a workspace on a fixed port until killed, and prints its signed-in URL.
//   node packages/cli/test/_studio-serve.ts <workspace> [port]
import { startStudio } from "../src/studio.ts";
const [root, port] = process.argv.slice(2);
const studio = await startStudio({ root: root!, port: Number(port ?? 4810), testing: true });
console.log(`STUDIO ${studio.url}`);
process.on("SIGINT", () => { void studio.close().then(() => process.exit(0)); });
