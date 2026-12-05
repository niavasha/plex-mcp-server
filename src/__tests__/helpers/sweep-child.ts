// A process that sweeps the temp directory, for export-sweeper-processes.test.ts. It
// prints "ready" and waits for "go" on stdin, so that several of them start together.
// With SWEEP_LOOP=1 it sweeps again and again until it reads "stop". Its clock runs
// SWEEP_CLOCK_SHIFT_MS ahead. Anything it logs as an error goes to stderr, which the
// test expects to stay empty.
import { createInterface } from "node:readline";
import { sweepExpiredExports } from "../../plex/export-store.js";

const shiftMs = Number(process.env.SWEEP_CLOCK_SHIFT_MS ?? 0);
const loop = process.env.SWEEP_LOOP === "1";

let go!: () => void;
const started = new Promise<void>((resolve) => (go = resolve));
let stopped = false;
createInterface({ input: process.stdin })
  .on("line", (line) => {
    if (line === "go") go();
    if (line === "stop") stopped = true;
  })
  // The parent is gone or closed our stdin: stop instead of sweeping or waiting forever.
  .on("close", () => {
    go();
    stopped = true;
  });

console.log("ready");
await started;
do {
  await sweepExpiredExports({ now: () => Date.now() + shiftMs });
  if (loop) await new Promise((resolve) => setTimeout(resolve, 1));
} while (loop && !stopped);
process.exit(0);
