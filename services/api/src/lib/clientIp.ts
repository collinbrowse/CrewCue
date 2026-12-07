import type { FastifyRequest } from "fastify";

/**
 * The caller's address for per-client limits. Deployed behind the platform's HTTP edge, the socket
 * address is the edge's own, the same for every caller. `CLIENT_IP_HEADER` names a header the edge
 * sets on every request and overwrites when a caller sends it (on Railway, `x-real-ip`). Unset,
 * a header that is missing or repeated, or a value with a comma falls back to the socket address.
 */
export function clientIp(request: Pick<FastifyRequest, "headers" | "ip">, env: NodeJS.ProcessEnv = process.env): string {
  const header = env.CLIENT_IP_HEADER?.trim().toLowerCase();
  if (header) {
    const value = request.headers[header];
    const text = typeof value === "string" ? value.trim() : "";
    if (text.length > 0 && text.length <= 64 && !text.includes(",")) return text;
  }
  const ip = typeof request.ip === "string" ? request.ip.trim() : "";
  return ip.length > 0 ? ip : "unknown";
}
