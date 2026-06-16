import { createHmac, timingSafeEqual } from "node:crypto";

import { z } from "zod";

import { ApiError } from "../http/errors.js";

export type AuthSurface = "operator" | "patient";

export type SessionTokenClaims = {
  userId: string;
  sessionId: string;
  surface: AuthSurface;
  expiresAt: Date;
};

const jwtClaimsSchema = z.object({
  iss: z.literal("3yadti-backend"),
  aud: z.literal("3yadti-api"),
  sub: z.string().uuid(),
  sid: z.string().uuid(),
  surface: z.enum(["operator", "patient"]),
  iat: z.number().int(),
  nbf: z.number().int(),
  exp: z.number().int(),
});

export function signSessionToken(secret: string, claims: SessionTokenClaims) {
  const issuedAtSeconds = Math.floor(Date.now() / 1000);
  const expiresAtSeconds = Math.floor(claims.expiresAt.getTime() / 1000);
  const header = encodeJson({ alg: "HS256", typ: "JWT" });
  const payload = encodeJson({
    iss: "3yadti-backend",
    aud: "3yadti-api",
    sub: claims.userId,
    sid: claims.sessionId,
    surface: claims.surface,
    iat: issuedAtSeconds,
    nbf: issuedAtSeconds,
    exp: expiresAtSeconds,
  });
  const signature = signTokenPart(secret, `${header}.${payload}`);

  return `${header}.${payload}.${signature}`;
}

export function verifySessionToken(secret: string, token: string) {
  const tokenParts = token.split(".");

  if (tokenParts.length !== 3) {
    throw new ApiError(401, "unauthenticated", "Invalid session token");
  }

  const header = tokenParts[0]!;
  const payload = tokenParts[1]!;
  const signature = tokenParts[2]!;
  const expectedSignature = signTokenPart(secret, `${header}.${payload}`);

  if (!sameSignature(signature, expectedSignature)) {
    throw new ApiError(401, "unauthenticated", "Invalid session token");
  }

  const parsedClaims = jwtClaimsSchema.safeParse(decodedJsonPayload(payload));
  const currentSeconds = nowSeconds();

  if (!parsedClaims.success || parsedClaims.data.nbf > currentSeconds || parsedClaims.data.exp <= currentSeconds) {
    throw new ApiError(401, "unauthenticated", "Invalid session token");
  }

  return {
    userId: parsedClaims.data.sub,
    sessionId: parsedClaims.data.sid,
    surface: parsedClaims.data.surface,
    expiresAt: new Date(parsedClaims.data.exp * 1000),
  };
}

export function tokenHash(secret: string, token: string) {
  return createHmac("sha256", secret).update(token).digest("hex");
}

function encodeJson(jsonPayload: Record<string, string | number>) {
  return Buffer.from(JSON.stringify(jsonPayload)).toString("base64url");
}

function signTokenPart(secret: string, signingInput: string) {
  return createHmac("sha256", secret).update(signingInput).digest("base64url");
}

function decodedJsonPayload(payload: string) {
  try {
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new ApiError(401, "unauthenticated", "Invalid session token");
    }

    throw error;
  }
}

function sameSignature(actualSignature: string, expectedSignature: string) {
  const actualBytes = Buffer.from(actualSignature);
  const expectedBytes = Buffer.from(expectedSignature);
  return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes);
}

function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}
