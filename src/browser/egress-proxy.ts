import {
  createServer,
  request as httpRequest,
  type ClientRequest,
  type IncomingMessage,
  type RequestOptions,
  type Server,
  type ServerResponse,
} from "node:http";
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
 * Validates targets at connect time (blocking SSRF redirects and DNS rebinding) while
 * preserving native Chromium URL updates, redirect handling, and origin cookie isolation.
 */
export class EgressGuardProxy {
  private readonly server: Server;
  private readonly upstreamProxy?: PlaywrightProxySettings;
  private readonly allowedTestOrigins?: ReadonlySet<string>;
  private readonly activeSockets = new Set<Socket>();
  private readonly activeRequests = new Set<ClientRequest>();
  private closed = false;
  private port = 0;

  constructor(opts: EgressGuardProxyOptions = {}) {
    if (opts.upstreamProxy) this.upstreamProxy = opts.upstreamProxy;
    if (opts.allowedTestOrigins) this.allowedTestOrigins = opts.allowedTestOrigins;
    this.server = createServer((req, res) => void this.handleHttp(req, res));
    this.server.on("connection", (socket) => this.trackSocket(socket));
    this.server.on("connect", (req, clientSocket, head) => void this.handleConnect(req, clientSocket as Socket, head));
  }

  async start(): Promise<string> {
    this.closed = false;
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", () => resolve()));
    this.port = (this.server.address() as AddressInfo).port;
    return this.proxyUrl;
  }

  get proxyUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const req of this.activeRequests) req.destroy();
    this.activeRequests.clear();
    for (const socket of this.activeSockets) socket.destroy();
    this.activeSockets.clear();
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private trackSocket(socket: Socket): void {
    if (this.closed) {
      socket.destroy();
      return;
    }
    if (this.activeSockets.has(socket)) return;
    this.activeSockets.add(socket);
    socket.once("close", () => this.activeSockets.delete(socket));
  }

  private async handleHttp(clientReq: IncomingMessage, clientRes: ServerResponse): Promise<void> {
    clientReq.on("error", () => {
      if (!clientRes.destroyed) clientRes.destroy();
    });
    let target: URL;
    try {
      target = new URL(clientReq.url ?? "");
      if (target.protocol !== "http:") throw new Error(`Unsupported protocol: ${target.protocol}`);
    } catch {
      clientRes.writeHead(400);
      clientRes.end("Bad proxy request");
      return;
    }

    const targetPort = Number(target.port || 80);
    let verifiedIp: string;
    try {
      verifiedIp = await resolveSafeConnectIp(target.hostname, targetPort, "http:", this.allowedTestOrigins);
    } catch (err: unknown) {
      if (this.closed || clientRes.destroyed) return;
      clientRes.writeHead(403, { "content-type": "text/plain" });
      clientRes.end(`Blocked by Trolley egress guard: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    if (this.closed || clientRes.destroyed) {
      clientRes.destroy();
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
      this.forwardHttp(clientReq, clientRes, {
        hostname: upstreamUrl.hostname,
        port: Number(upstreamUrl.port || 80),
        path: target.toString(),
        method: clientReq.method,
        headers,
      });
      return;
    }

    // Dial verified IP directly while preserving original Host header (blocks DNS rebinding).
    this.forwardHttp(clientReq, clientRes, {
      host: verifiedIp,
      port: targetPort,
      path: `${target.pathname}${target.search}`,
      method: clientReq.method,
      headers: { ...headers, host: target.host },
    });
  }

  private forwardHttp(clientReq: IncomingMessage, clientRes: ServerResponse, reqOpts: RequestOptions): void {
    const upstreamReq = httpRequest(reqOpts, (upRes) => {
      if (this.closed || clientRes.destroyed) {
        upRes.destroy();
        return;
      }
      const abortClient = () => {
        if (!clientRes.destroyed) clientRes.destroy();
      };
      upRes.on("aborted", abortClient);
      upRes.on("error", abortClient);
      upRes.on("close", () => {
        if (!upRes.complete && !clientRes.writableEnded && !clientRes.destroyed) clientRes.destroy();
      });
      clientRes.writeHead(upRes.statusCode ?? 502, upRes.headers);
      upRes.pipe(clientRes);
    });

    this.activeRequests.add(upstreamReq);
    upstreamReq.on("socket", (sock) => this.trackSocket(sock));
    upstreamReq.once("close", () => this.activeRequests.delete(upstreamReq));
    upstreamReq.on("error", () => {
      if (!clientRes.headersSent && !clientRes.destroyed) {
        clientRes.writeHead(502);
        clientRes.end("Upstream connection error");
      } else if (!clientRes.destroyed) {
        clientRes.destroy();
      }
    });

    const abortUpstream = () => {
      if (!upstreamReq.destroyed) upstreamReq.destroy();
    };
    clientReq.on("aborted", abortUpstream);
    clientReq.on("error", abortUpstream);
    clientRes.on("close", () => {
      if (!clientRes.writableFinished) abortUpstream();
    });
    clientReq.pipe(upstreamReq);
  }

  private async handleConnect(req: IncomingMessage, clientSocket: Socket, head: Buffer): Promise<void> {
    // Attach error handler FIRST so an RST during async DNS lookup never becomes an uncaught exception.
    clientSocket.on("error", () => {
      if (!clientSocket.destroyed) clientSocket.destroy();
    });
    this.trackSocket(clientSocket);
    if (this.closed || clientSocket.destroyed) {
      clientSocket.destroy();
      return;
    }

    const authority = req.url ?? "";
    const parsed = parseConnectAuthority(authority);
    if (!parsed) {
      if (!clientSocket.destroyed) clientSocket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      clientSocket.destroy();
      return;
    }

    let verifiedIp: string;
    try {
      verifiedIp = await resolveSafeConnectIp(parsed.host, parsed.port, "https:", this.allowedTestOrigins);
    } catch {
      if (!clientSocket.destroyed) clientSocket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      clientSocket.destroy();
      return;
    }
    if (this.closed || clientSocket.destroyed) {
      clientSocket.destroy();
      return;
    }

    const wirePair = (peer: Socket) => {
      this.trackSocket(peer);
      peer.on("error", () => {
        if (!clientSocket.destroyed) clientSocket.destroy();
      });
      peer.once("close", () => {
        if (!clientSocket.destroyed) clientSocket.destroy();
      });
      clientSocket.once("close", () => {
        if (!peer.destroyed) peer.destroy();
      });
    };

    if (this.upstreamProxy) {
      const upstreamUrl = new URL(this.upstreamProxy.server);
      const authLine =
        this.upstreamProxy.username !== undefined
          ? `Proxy-Authorization: Basic ${Buffer.from(`${this.upstreamProxy.username}:${this.upstreamProxy.password ?? ""}`).toString("base64")}\r\n`
          : "";
      const upstreamSocket = tcpConnect({ host: upstreamUrl.hostname, port: Number(upstreamUrl.port || 80) }, () => {
        if (this.closed || clientSocket.destroyed) {
          upstreamSocket.destroy();
          return;
        }
        upstreamSocket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${authLine}\r\n`);
        if (head.length > 0) upstreamSocket.write(head);
        upstreamSocket.pipe(clientSocket);
        clientSocket.pipe(upstreamSocket);
      });
      wirePair(upstreamSocket);
      return;
    }

    const targetSocket = tcpConnect({ host: verifiedIp, port: parsed.port }, () => {
      if (this.closed || clientSocket.destroyed) {
        targetSocket.destroy();
        return;
      }
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) targetSocket.write(head);
      targetSocket.pipe(clientSocket);
      clientSocket.pipe(targetSocket);
    });
    wirePair(targetSocket);
  }
}

function parseConnectAuthority(authority: string): { host: string; port: number } | undefined {
  if (authority.startsWith("[")) {
    const closeIdx = authority.indexOf("]");
    if (closeIdx === -1) return undefined;
    const port = Number(authority.slice(closeIdx + 2) || "443");
    return Number.isInteger(port) && port > 0 ? { host: authority.slice(0, closeIdx + 1), port } : undefined;
  }
  const idx = authority.lastIndexOf(":");
  if (idx === -1) return undefined;
  const host = authority.slice(0, idx);
  const port = Number(authority.slice(idx + 1));
  return host && Number.isInteger(port) && port > 0 ? { host, port } : undefined;
}
