#!/usr/bin/env node
import { Readable, Writable } from "node:stream";
import { ndJsonStream } from "acp-sdk-preview/experimental/v2";
import { serve } from "./server.js";
import { closeOnSignals } from "./lifecycle.js";

const input = Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>;
const output = Writable.toWeb(process.stdout) as unknown as WritableStream<Uint8Array>;
const server = serve(ndJsonStream(output, input), {
  onFailure() {
    process.exitCode = 1;
    process.stderr.write("acp-extension-omp: ACP v2 connection failed\n");
    process.stdin.destroy();
  },
});
closeOnSignals(server.close, process, server.forceKill);
void server.closed
  .finally(() => process.stdin.destroy())
  .catch(() => {
    process.exitCode = 1;
  });
