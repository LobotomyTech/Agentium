import { describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { chmod, mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  deriveMacOsChromiumKey,
  discoverLocalBrowserProfiles,
  importLocalBrowserProfile,
  listManagedProfiles
} from "../src/index.js";

describe("local browser profile discovery & importer", () => {
  it("discovers Citro Labs/ego lite profiles with extensions and emits actionable EPERM/EACCES warnings", async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "agentium-discover-test-"));
    const lockedRoot = path.join(tmpRoot, "LockedChrome");
    try {
      const egoRoot = path.join(tmpRoot, "Citro Labs", "ego lite");
      const egoP8 = path.join(egoRoot, "Profile 8");
      const extDir = path.join(egoP8, "Extensions", "abcdefghijklmnop", "1.0.0_0");
      await mkdir(extDir, { recursive: true });
      await writeFile(
        path.join(extDir, "manifest.json"),
        JSON.stringify({
          manifest_version: 3,
          name: "Test Ext",
          version: "1.0.0",
          action: { default_popup: "popup.html" }
        }),
        "utf8"
      );

      await mkdir(lockedRoot, { recursive: true });
      await chmod(lockedRoot, 0o000);

      const res = await discoverLocalBrowserProfiles({
        baseDirs: [
          { source: "chrome", root: lockedRoot },
          { source: "ego", root: egoRoot }
        ]
      });

      assert.equal(res.profiles.length, 1);
      assert.equal(res.profiles[0]?.source, "ego");
      assert.equal(res.profiles[0]?.profileName, "Profile 8");
      assert.equal(res.profiles[0]?.extensions.length, 1);
      assert.equal(res.profiles[0]?.extensions[0]?.name, "Test Ext");
      assert.equal(res.profiles[0]?.extensions[0]?.popupPage, "popup.html");

      // Non-root users get EACCES on chmod 000; verify clear macOS Full Disk Access warning is returned.
      if (process.getuid && process.getuid() !== 0) {
        assert.equal(res.warnings.length, 1);
        assert.match(res.warnings[0]?.message ?? "", /Full Disk Access|完全磁盘访问权限/);
      }
    } finally {
      await chmod(lockedRoot, 0o755).catch(() => undefined);
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("imports Cookies, Preferences, Extensions, and decrypted cookie templates while skipping locks", async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "agentium-profile-test-"));
    try {
      const fakeSource = path.join(tmpRoot, "EgoSource", "Profile 8");
      const extDir = path.join(fakeSource, "Extensions", "testext123", "2.0.0_0");
      const stateDir = path.join(tmpRoot, "state");
      await mkdir(extDir, { recursive: true });
      await writeFile(
        path.join(extDir, "manifest.json"),
        JSON.stringify({ manifest_version: 3, name: "Sample Ext", version: "2.0.0" }),
        "utf8"
      );
      await writeFile(path.join(fakeSource, "Preferences"), '{"profile":{}}', "utf8");
      await writeFile(path.join(fakeSource, "SingletonLock"), "12345", "utf8");

      const secret = "test-ego-secret";
      const key = deriveMacOsChromiumKey(secret);
      const iv = Buffer.alloc(16, 0x20);
      const host = ".example.com";
      const payload = Buffer.concat([
        crypto.createHash("sha256").update(host).digest(),
        Buffer.from("cookie_ok", "utf8")
      ]);
      const cipher = crypto.createCipheriv("aes-128-cbc", key, iv);
      const encrypted = Buffer.concat([Buffer.from("v10"), cipher.update(payload), cipher.final()]);

      const db = new DatabaseSync(path.join(fakeSource, "Cookies"));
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
      db.prepare(
        "INSERT INTO cookies (host_key, name, value, path, expires_utc, is_secure, is_httponly, samesite, encrypted_value) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
      ).run(host, "auth", "", "/", 0, 1, 1, 1, encrypted);
      db.close();

      const imported = await importLocalBrowserProfile({
        source: "ego",
        sourceDir: fakeSource,
        targetProfileId: "work-ego",
        stateDir,
        decryptCookies: true,
        safeStoragePassword: secret
      });

      assert.ok(imported.copiedEntries.includes("Cookies"));
      assert.ok(imported.copiedEntries.includes("Preferences"));
      assert.ok(imported.copiedEntries.includes("Extensions"));
      assert.ok(!imported.copiedEntries.includes("SingletonLock"));
      assert.equal(imported.decryptedCookieCount, 1);
      assert.equal(imported.discoveredExtensions.length, 1);
      assert.ok(imported.cookieTemplatePath);

      const cookieStats = await stat(imported.cookieTemplatePath);
      assert.equal(cookieStats.mode & 0o777, 0o600);

      const cookieJson = JSON.parse(await readFile(imported.cookieTemplatePath, "utf8")) as Array<{
        name: string;
        value: string;
      }>;
      assert.equal(cookieJson[0]?.name, "auth");
      assert.equal(cookieJson[0]?.value, "cookie_ok");

      const managed = await listManagedProfiles(stateDir);
      assert.equal(managed.length, 1);
      assert.equal(managed[0]?.id, "work-ego");
      assert.equal(managed[0]?.metadata?.source, "ego");
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
