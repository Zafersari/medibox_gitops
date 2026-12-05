import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";

/**
 * Minimal HTTP server for firmware artifacts during development.
 * In production the artifacts come from GitHub Releases (M7); the device only
 * needs a URL, so nothing else changes.
 */
export async function startArtifactServer(opts: {
  dir: string;
  port?: number;
  log?: (line: string) => void;
}): Promise<{ url: string; server: Server; close: () => Promise<void> }> {
  const server = createServer(async (req, res) => {
    const name = path.basename(decodeURIComponent((req.url ?? "/").split("?")[0]!));
    if (req.method !== "GET" || !name.endsWith(".bin")) {
      res.writeHead(404).end();
      return;
    }
    try {
      const data = await readFile(path.join(opts.dir, name));
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": data.length }).end(data);
      opts.log?.(`200 GET /${name} (${data.length} bytes)`);
    } catch {
      res.writeHead(404).end();
      opts.log?.(`404 GET /${name}`);
    }
  });
  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://localhost:${port}`,
    server,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
