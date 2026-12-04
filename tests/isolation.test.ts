import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  ContextIsolationManager,
  ProfileTemplateRegistry,
  type CdpClient
} from "../src/index.js";

describe("profile templates & isolated task contexts", () => {
  it("isolates concurrent task contexts from one base template and disposes without mutating siblings", async () => {
    const registry = new ProfileTemplateRegistry();
    registry.register({
      id: "github-bot",
      version: 1,
      createdAt: "2026-12-04T00:00:00.000Z",
      cookies: [
        {
          name: "user_session",
          value: "seeded_token",
          domain: ".github.com",
          path: "/",
          secure: true,
          httpOnly: true
        }
      ]
    });

    let seq = 0;
    const disposedIds: string[] = [];
    const cookieSeeds: Array<{ browserContextId: string; count: number }> = [];

    const mockCdp: CdpClient = {
      async send<T>(method: string, params?: Record<string, unknown>): Promise<T> {
        if (method === "Target.createBrowserContext") {
          seq += 1;
          return { browserContextId: `ctx_${seq}` } as T;
        }
        if (method === "Storage.setCookies") {
          cookieSeeds.push({
            browserContextId: String(params?.browserContextId),
            count: Array.isArray(params?.cookies) ? params.cookies.length : 0
          });
          return {} as T;
        }
        if (method === "Target.disposeBrowserContext") {
          disposedIds.push(String(params?.browserContextId));
          return {} as T;
        }
        return {} as T;
      }
    };

    const manager = new ContextIsolationManager(mockCdp, registry);
    const taskA = await manager.acquireContext({ taskId: "task-a", templateId: "github-bot" });
    const taskB = await manager.acquireContext({ taskId: "task-b", templateId: "github-bot" });

    assert.notEqual(taskA.browserContextId, taskB.browserContextId);
    assert.deepEqual(cookieSeeds, [
      { browserContextId: "ctx_1", count: 1 },
      { browserContextId: "ctx_2", count: 1 }
    ]);

    await manager.releaseContext("task-a");
    assert.deepEqual(disposedIds, ["ctx_1"]);
    assert.equal(manager.getLease("task-a"), undefined);
    assert.equal(manager.getLease("task-b")?.status, "active");
    assert.equal(registry.get("github-bot")?.cookies[0]?.value, "seeded_token");
  });
});
