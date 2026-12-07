#!/usr/bin/env -S bun
import * as fs from "node:fs";
import { WireNotionTransportTwin } from "../../../../packages/core/test/wire-notion-twin.ts";

const urlOutPath = process.argv[2];
const rootPageId = process.argv[3] ?? "4295636c-236e-81e2-b468-ca0aecc3877e";

const twin = new WireNotionTransportTwin();
twin.maxPageSize = 25;
twin.seedRootPage(rootPageId);

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req: Request): Promise<Response> {
    twin.clockMs = Math.max(twin.clockMs, Date.now());
    const headers: Record<string, string> = {};
    req.headers.forEach((v, k) => {
      headers[k] = v;
    });
    const hasBody = req.method !== "GET" && req.method !== "HEAD";
    const bodyText = hasBody ? await req.text() : undefined;
    return twin.fetchImpl(req.url, {
      method: req.method,
      headers,
      ...(bodyText && bodyText.length > 0 ? { body: bodyText } : {}),
    });
  },
});

const baseUrl = `http://127.0.0.1:${server.port}`;
if (urlOutPath) {
  fs.writeFileSync(urlOutPath, `${baseUrl}\n`, "utf8");
}

const shutdown = () => {
  server.stop(true);
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
