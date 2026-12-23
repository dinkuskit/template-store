import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";

/** What a browser returns for a new passkey (WebAuthn, attestation "none", ES256), so a test can finish EmDash's setup. */
export function newPasskey({ challenge, rpId, origin }: { challenge: string; rpId: string; origin: string }) {
  const { x, y } = generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ format: "jwk" });
  const id = randomBytes(16);
  const counter = Buffer.alloc(4);
  const noAuthenticator = Buffer.alloc(16);
  const idLength = Buffer.from([0, id.length]);
  // CBOR: {1: 2 (EC2), 3: -7 (ES256), -1: 1 (P-256), -2: x, -3: y}
  const publicKey = Buffer.concat([Buffer.from("a5010203262001215820", "hex"), Buffer.from(x!, "base64url"), Buffer.from("225820", "hex"), Buffer.from(y!, "base64url")]);
  // 0x45: user present, user verified, credential attached.
  const authData = Buffer.concat([createHash("sha256").update(rpId).digest(), Buffer.from([0x45]), counter, noAuthenticator, idLength, id, publicKey]);
  // CBOR: {"fmt": "none", "attStmt": {}, "authData": bytes}
  const attestationObject = Buffer.concat([Buffer.from("a363666d74646e6f6e656761747453746d74a068617574684461746158", "hex"), Buffer.from([authData.length]), authData]);
  return {
    id: id.toString("base64url"), rawId: id.toString("base64url"), type: "public-key" as const,
    response: {
      clientDataJSON: Buffer.from(JSON.stringify({ type: "webauthn.create", challenge, origin, crossOrigin: false })).toString("base64url"),
      attestationObject: attestationObject.toString("base64url"),
    },
  };
}
