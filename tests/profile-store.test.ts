import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { importLocalBrowserProfile, listManagedProfiles } from "../src/index.js";

describe("local browser profile importer", () => {
  it("imports Cookies and Preferences while skipping Chromium singleton lock files", async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "agentium-profile-test-"));
    try {
      const fakeChromeProfile = path.join(tmpRoot, "ChromeSource", "Default");
      const stateDir = path.join(tmpRoot, "state");
      await mkdir(fakeChromeProfile, { recursive: true });
      await writeFile(path.join(fakeChromeProfile, "Cookies"), "mock-sqlite-cookies", "utf8");
      await writeFile(path.join(fakeChromeProfile, "Preferences"), '{"profile":{}}', "utf8");
      await writeFile(path.join(fakeChromeProfile, "SingletonLock"), "12345", "utf8");

      const imported = await importLocalBrowserProfile({
        source: "chrome",
        sourceDir: fakeChromeProfile,
        targetProfileId: "work-chrome",
        stateDir
      });

      assert.ok(imported.copiedEntries.includes("Cookies"));
      assert.ok(imported.copiedEntries.includes("Preferences"));
      assert.ok(!imported.copiedEntries.includes("SingletonLock"));

      const copiedCookies = await readFile(
        path.join(stateDir, "profiles", "work-chrome", "Default", "Cookies"),
        "utf8"
      );
      assert.equal(copiedCookies, "mock-sqlite-cookies");

      const managed = await listManagedProfiles(stateDir);
      assert.equal(managed.length, 1);
      assert.equal(managed[0]?.id, "work-chrome");
      assert.equal(managed[0]?.metadata?.source, "chrome");
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
