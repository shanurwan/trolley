import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect as tcpConnect, type AddressInfo, type Socket } from "node:net";
import type { PlaywrightProxySettings } from "../proxy/router.js";
import { resolveSafeConnectIp } from "./net-guard.js";

export interface EgressGuardProxyOptions {
  /** Optional upstream ISP/Residential proxy to chain to AFTER validating the destination IP. */
  readonly upstreamProxy?: PlaywrightProxySettings;
  /** Narrow allowlist of specific test origins (keeps SSRF blocking active for all other origins/hops). */
  readonly allowedTestOrigins?: ReadonlySet<string>;
}

/**
 * Local TCP/HTTP/CONNECT egress guard proxy for Playwright.
 *
 * Why a local proxy instead of route.fetch() + route.fulfill():
 * 1. Validates EVERY TCP connection & HTTP request at connect time — including multi-hop server 3xx
 *    redirects, subresources, and HTTPS CONNECT tunnels — and dials the verified IP directly (no DNS rebinding).
 * 2. Preserves native Chromium URL updates (so page.url() reflects redirects and scamTrustGuard catches
 *    cross-domain redirects) and native Chromium cookie isolation (never leaking origin cookies cross-site).
 */
export class EgressGuardProxy {
  private readonly server: Server;
  private readonly upstreamProxy?: PlaywrightProxySettings;
  private readonly allowedTestOrigins?: ReadonlySet<string>;
  private port = 0;

  constructor(opts: EgressGuardProxyOptions = {}) {
    if (opts.upstreamProxy) this.upstreamProxy = opts.upstreamProxy;
    if (opts.allowedTestOrigins) this.allowedTestOrigins = opts.allowedTestOrigins;
    this.server = createServer((req, res) => {
      void this.handleHttp(req, res);
    });
    this.server.on("connect", (req, clientSocket, head) => {
      void this.handleConnect(req, clientSocket as Socket, head);
    });
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", () => resolve()));
    this.port = (this.server.address() as AddressInfo).port;
    return this.proxyUrl;
  }

  get proxyUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private async handleHttp(clientReq: IncomingMessage, clientRes: ServerResponse): Promise<void> {
    let target: URL;
    try {
      target = new URL(clientReq.url ?? "");
      if (target.protocol !== "http:") {
        throw new Error(`Unsupported plain HTTP proxy protocol: ${target.protocol}`);
      }
    } catch {
      clientRes.writeHead(400);
      clientRes.end("Bad proxy request");
      return;
    }

    const targetPort = Number(target.port || 80);
    let verifiedIp: string;
    try {
      verifiedIp = await resolveSafeConnectIp(
        target.hostname,
        targetPort,
        "http:",
        this.allowedTestOrigins,
      );
    } catch (err: unknown) {
      clientRes.writeHead(403, { "content-type": "text/plain" });
      clientRes.end(`Blocked by Trolley egress guard: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }

    const headers = { ...clientReq.headers };
    delete headers["proxy-connection"];
    delete headers["proxy-authorization"];

    if (this.upstreamProxy) {
      const upstreamUrl = new URL(this.upstreamProxy.server);
      if (this.upstreamProxy.username !== undefined) {
        const creds = `${this.upstreamProxy.username}:${this.upstreamProxy.password ?? ""}`;
        headers["proxy-authorization"] = `Basic ${Buffer.from(creds).toString("base64")}`;
      }
      const upstreamReq = httpRequest(
        {
          hostname: upstreamUrl.hostname,
          port: Number(upstreamUrl.port || 80),
          path: target.toString(),
          method: clientReq.method,
          headers,
        },
        (upRes) => {
          clientRes.writeHead(upRes.statusCode ?? 502, upRes.headers);
          upRes.pipe(clientRes);
        },
      );
      upstreamReq.on("error", () => {
        if (!clientRes.headersSent) clientRes.writeHead(502);
        clientRes.end("Upstream proxy error");
      });
      clientReq.pipe(upstreamReq);
      return;
    }

    // Dial verified IP directly while preserving original Host header (blocks DNS rebinding).
    const upstreamReq = httpRequest(
      {
        host: verifiedIp,
        port: targetPort,
        path: `${target.pathname}${target.search}`,
        method: clientReq.method,
        headers: { ...headers, host: target.host },
      },
      (upRes) => {
        clientRes.writeHead(upRes.statusCode ?? 502, upRes.headers);
        upRes.pipe(clientRes);
      },
    );
    upstreamReq.on("error", () => {
      if (!clientRes.headersSent) clientRes.writeHead(502);
      clientRes.end("Upstream connection error");
    });
    clientReq.pipe(upstreamReq);
  }

  private async handleConnect(req: IncomingMessage, clientSocket: Socket, head: Buffer): Promise<void> {
    const authority = req.url ?? "";
    const parsed = parseConnectAuthority(authority);
    if (!parsed) {
      clientSocket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      clientSocket.destroy();
      return;
    }

    let verifiedIp: string;
    try {
      verifiedIp = await resolveSafeConnectIp(
        parsed.host,
        parsed.port,
        "https:",
        this.allowedTestOrigins,
      );
    } catch {
      clientSocket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      clientSocket.destroy();
      return;
    }

    if (this.upstreamProxy) {
      const upstreamUrl = new URL(this.upstreamProxy.server);
      const authLine =
        this.upstreamProxy.username !== undefined
          ? `Proxy-Authorization: Basic ${Buffer.from(`${this.upstreamProxy.username}:${this.upstreamProxy.password ?? ""}`).toString("base64")}\r\n`
          : "";
      const upstreamSocket = tcpConnect(
        { host: upstreamUrl.hostname, port: Number(upstreamUrl.port || 80) },
        () => {
          upstreamSocket.write(
            `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${authLine}\r\n`,
          );
          if (head.length > 0) upstreamSocket.write(head);
          upstreamSocket.pipe(clientSocket);
          clientSocket.pipe(upstreamSocket);
        },
      );
      upstreamSocket.on("error", () => clientSocket.destroy());
      clientSocket.on("error", () => upstreamSocket.destroy());
      return;
    }

    const targetSocket = tcpConnect({ host: verifiedIp, port: parsed.port }, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) targetSocket.write(head);
      targetSocket.pipe(clientSocket);
      clientSocket.pipe(targetSocket);
    });
    targetSocket.on("error", () => {
      clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      clientSocket.destroy();
    });
    clientSocket.on("error", () => targetSocket.destroy());
  }
}

function parseConnectAuthority(authority: string): { host: string; port: number } | undefined {
  if (authority.startsWith("[")) {
    const closeIdx = authority.indexOf("]");
    if (closeIdx === -1) return undefined;
    const host = authority.slice(0, closeIdx + 1);
    const port = Number(authority.slice(closeIdx + 2) || "443");
    return Number.isInteger(port) && port > 0 ? { host, port } : undefined;
  }
  const idx = authority.lastIndexOf(":");
  if (idx === -1) return undefined;
  const host = authority.slice(0, idx);
  const port = Number(authority.slice(idx + 1));
  return host && Number.isInteger(port) && port > 0 ? { host, port } : undefined;
}
