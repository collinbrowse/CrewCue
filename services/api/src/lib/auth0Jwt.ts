import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from "jose";

let jwks: ReturnType<typeof createRemoteJWKSet> | undefined;
let jwksBaseUrl: string | undefined;

export function isAuth0Configured(): boolean {
  return Boolean(process.env.AUTH0_ISSUER?.trim() && process.env.AUTH0_AUDIENCE?.trim());
}

function remoteJwks(): ReturnType<typeof createRemoteJWKSet> {
  const issuer = process.env.AUTH0_ISSUER!.trim();
  const base = issuer.replace(/\/$/, "");
  if (!jwks || jwksBaseUrl !== base) {
    jwksBaseUrl = base;
    jwks = createRemoteJWKSet(new URL(`${base}/.well-known/jwks.json`));
  }
  return jwks;
}

/**
 * Auth0's signing keys could not be read, so the token was never judged. Answered as a 503, which
 * clients retry: they treat a 401 as the end of the session and wipe it, queued pings included.
 */
export class AuthKeysUnavailableError extends Error {
  readonly statusCode = 503;
  readonly code = "auth_keys_unavailable";
  constructor(cause: unknown) {
    super("Sign-in can't be checked right now. Try again.", { cause });
    this.name = "AuthKeysUnavailableError";
  }
}

/** The key lookup, with "this token names no usable key" told apart from "the keys can't be read". */
const signingKey: JWTVerifyGetKey = async (header, token) => {
  try {
    return await remoteJwks()(header, token);
  } catch (err) {
    if (
      err instanceof errors.JWKSNoMatchingKey ||
      err instanceof errors.JWKSMultipleMatchingKeys ||
      err instanceof errors.JOSENotSupported
    ) {
      throw err;
    }
    throw new AuthKeysUnavailableError(err);
  }
};

/**
 * Verifies an Auth0 access token (RS256 + JWKS). `iss` and `aud` must match env configuration.
 * Throws {@link AuthKeysUnavailableError} when the keys can't be read; any other error means the
 * token is not valid.
 */
export async function verifyAuth0AccessToken(token: string): Promise<Record<string, unknown>> {
  const issuer = process.env.AUTH0_ISSUER!.trim();
  const audience = process.env.AUTH0_AUDIENCE!.trim();
  const { payload } = await jwtVerify(token, signingKey, {
    issuer,
    audience,
  });
  return payload as Record<string, unknown>;
}
