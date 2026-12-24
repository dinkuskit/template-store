import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { encryptPluginSetting, resolvePluginEncryptionKeys } from "emdash";
import { afterEach, describe, expect, it } from "vitest";

import { decideKeyAction, DeployStop, keyIds, readLocalKey, withSecretsFile, workerKeyState } from "../../starter/scripts/lib/deploy-key.mjs";
import { testKey } from "./helpers/deploy-store.js";

const ONE = testKey(1);
const TWO = testKey(2);
const [KID_ONE] = keyIds(ONE);
const [KID_TWO] = keyIds(TWO);
// As Wrangler 4.145.0 prints it; deploy-wrangler.test.ts reads the same words from the real one.
const NOT_FOUND = "\u001b[31m✘ [ERROR]\u001b[0m \u001b[1mWorker \"camp-shop\" not found.\u001b[0m\n\n  \n  If this is a new Worker, run `wrangler deploy` first to create it.\n  Otherwise, check that the Worker name is correct and you're logged into the right account.\n";
const stopOf = (run: () => unknown) => {
  try { run(); } catch (error) { return error as Error; }
  throw new Error("expected a stop");
};

describe("key ids", () => {
  it("are EmDash's own, for one key and for a rotation list", async () => {
    for (const value of [ONE, TWO, testKey(255), `${ONE}, ${TWO},`, `${ONE},${ONE}`]) {
      const emdash = await resolvePluginEncryptionKeys({ EMDASH_ENCRYPTION_KEY: value });
      expect(keyIds(value)).toEqual(emdash!.map(({ kid }) => kid));
    }
    // The id EmDash writes on an encrypted setting is the one compared.
    const saved = await encryptPluginSetting("r_3brsc2on3bu673rn", "apiKey", "synthetic", await resolvePluginEncryptionKeys({ EMDASH_ENCRYPTION_KEY: ONE }));
    expect(saved.kid).toBe(KID_ONE);
    // The hash is of the decoded bytes, not of the text.
    expect(KID_ONE).toBe(createHash("sha256").update(Buffer.alloc(32, 1)).digest("hex").slice(0, 8));
  });

  it("refuse what EmDash refuses, without repeating the value", async () => {
    const nonCanonical = `${ONE.slice(0, -1)}F`;
    for (const value of ["not-a-key", ONE.slice(0, -1), `${ONE}x`, nonCanonical, `${ONE},broken`]) {
      await expect(resolvePluginEncryptionKeys({ EMDASH_ENCRYPTION_KEY: value })).rejects.toThrow();
      const { message } = stopOf(() => keyIds(value));
      expect(message).toContain("not a valid EmDash key");
      for (const part of value.split(",")) expect(message).not.toContain(part);
    }
  });
});

describe("the Worker's key state", () => {
  const read = (status: number, stdout = "", stderr = "") => workerKeyState({ status, stdout, stderr }, "camp-shop");

  it("reads present, absent and a missing Worker", () => {
    expect(read(0, JSON.stringify([{ name: "OTHER", type: "secret_text" }, { name: "EMDASH_ENCRYPTION_KEY", type: "secret_text" }]))).toBe("present");
    expect(read(0, "[]")).toBe("absent");
    expect(read(0, JSON.stringify([{ name: "EMDASH_ENCRYPTION_KEY_OLD", type: "secret_text" }]))).toBe("absent");
    expect(read(1, "", NOT_FOUND)).toBe("no-worker");
  });

  it("reads everything else as unclear", () => {
    expect(read(0, "")).toBe("unclear");
    expect(read(0, "{}")).toBe("unclear");
    expect(read(0, JSON.stringify([{ type: "secret_text" }]))).toBe("unclear");
    expect(read(1, "[]")).toBe("unclear");
    expect(read(1, "", "Authentication error [code: 10000]")).toBe("unclear");
    expect(read(1, "", "fetch failed")).toBe("unclear");
    expect(read(1, "", "Worker not found.")).toBe("unclear");
    expect(read(1, "", NOT_FOUND.replace("camp-shop", "another-shop"))).toBe("unclear");
  });
});

describe("the key decision", () => {
  const without = ["absent", "no-worker"];

  it("present: keeps the Worker's key whatever else is true", () => {
    for (const storedKids of [[], [KID_ONE], [KID_TWO], [null]]) {
      for (const localKey of [null, ONE, TWO, "broken"]) expect(decideKeyAction({ workerKey: "present", storedKids, localKey })).toBe("keep");
    }
  });

  it("absent, nothing encrypted: uploads a valid local key", () => {
    for (const workerKey of without) {
      expect(decideKeyAction({ workerKey, storedKids: [], localKey: ONE })).toBe("upload");
      for (const localKey of [null, "", ", ,"]) expect(stopOf(() => decideKeyAction({ workerKey, storedKids: [], localKey })).message).toContain("emdash secrets generate");
      expect(stopOf(() => decideKeyAction({ workerKey, storedKids: [], localKey: "broken" })).message).toContain("not a valid EmDash key");
    }
  });

  it("absent, everything encrypted with a local key: uploads it", () => {
    for (const workerKey of without) {
      expect(decideKeyAction({ workerKey, storedKids: [KID_ONE], localKey: ONE })).toBe("upload");
      expect(decideKeyAction({ workerKey, storedKids: [KID_ONE, KID_TWO], localKey: `${TWO},${ONE}` })).toBe("upload");
    }
  });

  it("absent, any setting without its key: stops and asks for the recovery key", () => {
    for (const workerKey of without) {
      for (const [storedKids, localKey] of [[[KID_ONE], TWO], [[KID_ONE], null], [[KID_ONE, KID_TWO], ONE]] as const) {
        const stop = stopOf(() => decideKeyAction({ workerKey, storedKids, localKey }));
        expect(stop).toBeInstanceOf(DeployStop);
        expect(stop.message).toContain("Restore your saved recovery key");
        for (const key of [ONE, TWO]) expect(stop.message).not.toContain(key);
      }
    }
  });

  it("anything unclear: stops", () => {
    for (const workerKey of ["unclear", undefined, null, "PRESENT"]) {
      expect(stopOf(() => decideKeyAction({ workerKey, storedKids: [], localKey: ONE })).message).toContain("nothing was deployed");
    }
    for (const storedKids of [undefined, [null], ["not-a-kid"], [KID_ONE, null]]) {
      expect(stopOf(() => decideKeyAction({ workerKey: "absent", storedKids, localKey: ONE })).message).toContain("nothing was deployed");
    }
  });
});

describe("the local key", () => {
  const root = mkdtempSync(join(tmpdir(), "deploy-env-"));
  it("comes from .env only", () => {
    expect(readLocalKey(root)).toBeNull();
    for (const [env, key] of [["OTHER=1\n", null], ["EMDASH_ENCRYPTION_KEY=\n", null], ["EMDASH_ENCRYPTION_KEY=\", ,\"\n", null], [`EMDASH_ENCRYPTION_KEY="${ONE}" # saved\n`, ONE], [`EMDASH_ENCRYPTION_KEY=${ONE},${TWO}\n`, `${ONE},${TWO}`]] as const) {
      writeFileSync(join(root, ".env"), env);
      expect(readLocalKey(root)).toBe(key);
    }
    rmSync(root, { recursive: true });
  });
});

describe("the secrets file", () => {
  const temp = mkdtempSync(join(tmpdir(), "deploy-secrets-"));
  const before = process.env.TMPDIR;
  afterEach(() => { process.env.TMPDIR = before; });

  it("is private, holds only what it was given, and is gone on success and on failure", async () => {
    process.env.TMPDIR = temp;
    for (const fails of [false, true]) {
      let seen = "";
      const use = withSecretsFile({ EMDASH_ENCRYPTION_KEY: ONE }, async (file: string) => {
        seen = file;
        expect(file.startsWith(temp)).toBe(true);
        expect(statSync(file).mode & 0o777).toBe(0o600);
        expect(statSync(dirname(file)).mode & 0o777).toBe(0o700);
        expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ EMDASH_ENCRYPTION_KEY: ONE });
        if (fails) throw new Error("deploy failed");
        return "done";
      });
      if (fails) await expect(use).rejects.toThrow("deploy failed");
      else expect(await use).toBe("done");
      expect(existsSync(seen)).toBe(false);
      expect(readdirSync(temp)).toEqual([]);
    }
  });

  it.each([["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const)("is gone after %s", async (signal, exitCode) => {
    const program = `import { withSecretsFile } from ${JSON.stringify(resolve("starter/scripts/lib/deploy-key.mjs"))};
      await withSecretsFile({ NAME: "synthetic" }, async (file) => { console.log(file); await new Promise((done) => setTimeout(done, 60_000)); });`;
    const child = spawn(process.execPath, ["--input-type=module", "-e", program], { env: { ...process.env, TMPDIR: temp }, stdio: ["ignore", "pipe", "inherit"] });
    const file = await new Promise<string>((done) => child.stdout.once("data", (chunk) => done(String(chunk).trim())));
    expect(existsSync(file)).toBe(true);
    child.kill(signal);
    expect(await new Promise((done) => child.once("exit", done))).toBe(exitCode);
    expect(readdirSync(temp)).toEqual([]);
  });
});
