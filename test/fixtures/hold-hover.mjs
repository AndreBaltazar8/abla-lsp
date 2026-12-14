// Forward the real compiler protocol. The test releases the first completed hover
// only after the server has processed the next edit, independent of CPU timing.
import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

const [compiler, root, ...options] = process.argv.slice(2);
const child = spawn(compiler, ["analyze", "--stdio", ...options], { stdio: ["pipe", "pipe", "inherit"] });
const hovers = new Set();
const flag = name => path.join(root, name);
createInterface({ input: process.stdin }).on("line", line => {
  const request = JSON.parse(line);
  if (request.method === "query/hover") hovers.add(request.id);
  child.stdin.write(line + "\n");
}).on("close", () => child.stdin.end());
process.once("SIGTERM", () => child.kill());

let held;
for await (const line of createInterface({ input: child.stdout })) {
  const reply = JSON.parse(line);
  if (hovers.delete(reply.id) && reply.result) {
    if (!held) {
      held = reply.result;
      writeFileSync(flag("held"), "");
      const deadline = Date.now() + 15_000;
      while (!existsSync(flag("release"))) {
        if (Date.now() > deadline) {
          child.kill();
          throw new Error("test did not release held hover");
        }
        await delay(10);
      }
    } else if (existsSync(flag("plant"))) {
      // Model a stale cache that serves the old result under the current revision.
      reply.result = { ...held, revision: reply.result.revision };
    }
  }
  process.stdout.write(JSON.stringify(reply) + "\n");
}
