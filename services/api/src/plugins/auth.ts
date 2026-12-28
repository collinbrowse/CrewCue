import fp from "fastify-plugin";
import fastifyJwt from "@fastify/jwt";
import type { FastifyRequest } from "fastify";
import type { IdentityClaims } from "@crewcue/contracts";
import { AuthKeysUnavailableError, isAuth0Configured, verifyAuth0AccessToken } from "../lib/auth0Jwt.js";
import { DEV_JWT_SECRET } from "../lib/authEnv.js";
import { mapJwtPayloadToIdentity } from "../lib/authIdentity.js";
import { readAutomationGuardConfig, validateAutomationAuthPayload } from "../lib/automationAuthGuard.js";

declare module "fastify" {
  interface FastifyRequest {
    identity?: IdentityClaims;
  }
}

function readBearer(request: FastifyRequest): string | undefined {
  const raw = request.headers.authorization;
  if (!raw || typeof raw !== "string") {
    return undefined;
  }
  const match = /^Bearer\s+(\S.*)$/i.exec(raw.trim());
  const token = match?.[1]?.trim();
  return token && token.length > 0 ? token : undefined;
}

export const authPlugin = fp(async (app) => {
  const automationGuard = readAutomationGuardConfig();

  await app.register(fastifyJwt, {
    secret: process.env.JWT_SECRET ?? DEV_JWT_SECRET,
  });

  app.decorateRequest("identity", undefined);

  // Before the body is read, so routes that take large files can refuse a caller first (bodyLimits.ts).
  app.addHook("onRequest", async (request) => {
    if (request.url.startsWith("/health")) {
      return;
    }

    if (isAuth0Configured()) {
      const bearer = readBearer(request);
      if (!bearer) {
        request.identity = undefined;
        return;
      }
      try {
        const payload = await verifyAuth0AccessToken(bearer);
        const guardReason = validateAutomationAuthPayload(payload, automationGuard);
        if (guardReason !== null) {
          request.log.debug({ guardReason }, "automation_auth_guard_rejected");
          request.identity = undefined;
          return;
        }
        request.identity = mapJwtPayloadToIdentity(payload, {
          claimNamespace: process.env.AUTH0_CLAIM_NAMESPACE?.trim(),
        });
      } catch (err) {
        if (err instanceof AuthKeysUnavailableError) {
          throw err;
        }
        request.log.debug({ err }, "auth0_jwt_verify_failed");
        request.identity = undefined;
      }
      return;
    }

    try {
      await request.jwtVerify();
      const decoded = request.user as Record<string, unknown> | undefined;
      request.identity = decoded ? mapJwtPayloadToIdentity(decoded) : undefined;
    } catch {
      request.identity = undefined;
    }
  });
});
