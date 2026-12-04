import { describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  deriveMacOsChromiumKey,
  decryptChromiumCookieValue,
  injectCookiesViaCdp,
  readDecryptedCookiesFromProfile,
  type CdpClient
} from "../src/index.js";

function encryptSyntheticCookie(
  key: Buffer,
  hostKey: string,
  plaintext: string,
  includeDomainHash: boolean
): Buffer {
  const iv = Buffer.alloc(16, 0x20);
  const payload = includeDomainHash
    ? Buffer.concat([crypto.createHash("sha256").update(hostKey).digest(), Buffer.from(plaintext, "utf8")])
    : Buffer.from(plaintext, "utf8");
  const cipher = crypto.createCipheriv("aes-128-cbc", key, iv);
  return Buffer.concat([Buffer.from("v10", "utf8"), cipher.update(payload), cipher.final()]);
}

describe("macOS Chromium cookie decryption & CDP injection", () => {
  it("decrypts both legacy v10 and Chrome 130+ host-hashed v10 SQLite cookies", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "agentium-cookie-unit-"));
    try {
      const secret = "unit-test-safe-storage-secret";
      const key = deriveMacOsChromiumKey(secret);
      const dbPath = path.join(tmpDir, "Cookies");

      const db = new DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE cookies (
          host_key TEXT NOT NULL,
          name TEXT NOT NULL,
          value TEXT NOT NULL,
          path TEXT NOT NULL,
          expires_utc INTEGER NOT NULL,
          is_secure INTEGER NOT NULL,
          is_httponly INTEGER NOT NULL,
          samesite INTEGER NOT NULL,
          encrypted_value BLOB
        );
      `);

      const insert = db.prepare(
        "INSERT INTO cookies (host_key, name, value, path, expires_utc, is_secure, is_httponly, samesite, encrypted_value) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
      );
      insert.run(
        ".example.com",
        "modern_auth",
        "",
        "/",
        13_500_000_000_000_000,
        1,
        1,
        1,
        encryptSyntheticCookie(key, ".example.com", "val_modern_130", true)
      );
      insert.run(
        "legacy.test",
        "legacy_auth",
        "",
        "/app",
        0,
        0,
        0,
        2,
        encryptSyntheticCookie(key, "legacy.test", "val_legacy", false)
      );
      insert.run("plain.test", "plain_pref", "dark", "/", 0, 0, 0, -1, Buffer.alloc(0));
      db.close();

      assert.equal(
        decryptChromiumCookieValue({
          encryptedValue: encryptSyntheticCookie(key, ".example.com", "ok", true),
          hostKey: ".example.com",
          key
        }),
        "ok"
      );

      const res = await readDecryptedCookiesFromProfile({
        profileDir: tmpDir,
        source: "ego",
        safeStoragePassword: secret
      });

      assert.equal(res.stats.totalRows, 3);
      assert.equal(res.stats.decryptedCount, 3);
      assert.equal(res.stats.skippedCount, 0);

      const modern = res.cookies.find((c) => c.name === "modern_auth");
      assert.equal(modern?.value, "val_modern_130");
      assert.equal(modern?.sameSite, "Lax");
      assert.equal(modern?.secure, true);
      assert.equal(modern?.httpOnly, true);
      assert.ok((modern?.expires ?? 0) > 1_700_000_000);

      const legacy = res.cookies.find((c) => c.name === "legacy_auth");
      assert.equal(legacy?.value, "val_legacy");
      assert.equal(legacy?.sameSite, "Strict");

      const plain = res.cookies.find((c) => c.name === "plain_pref");
      assert.equal(plain?.value, "dark");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("injects cookies via Network.setCookies on sessionId or Storage.setCookies on browserContextId", async () => {
    const calls: Array<{ method: string; params?: Record<string, unknown>; sessionId?: string }> = [];
    const mockCdp: CdpClient = {
      async send<T>(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<T> {
        const entry: { method: string; params?: Record<string, unknown>; sessionId?: string } = {
          method
        };
        if (params !== undefined) entry.params = params;
        if (sessionId !== undefined) entry.sessionId = sessionId;
        calls.push(entry);
        return {} as T;
      }
    };

    const sample = [{ name: "sid", value: "abc", domain: ".example.com", path: "/" }];
    await injectCookiesViaCdp(mockCdp, sample, { sessionId: "sess_1" });
    await injectCookiesViaCdp(mockCdp, sample, { browserContextId: "ctx_1" });

    assert.equal(calls[0]?.method, "Network.setCookies");
    assert.equal(calls[0]?.sessionId, "sess_1");
    assert.equal(calls[1]?.method, "Storage.setCookies");
    assert.equal(calls[1]?.params?.browserContextId, "ctx_1");
  });
});
