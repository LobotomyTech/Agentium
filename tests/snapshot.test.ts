import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { AccessibilitySnapshotBuilder, type RawAxNode } from "../src/index.js";

describe("accessibility @ref snapshot builder", () => {
  it("prunes layout noise, hoists interactive children, and resolves @refs back to backendDOMNodeId", () => {
    const rawTree: RawAxNode[] = [
      {
        nodeId: "1",
        role: { value: "RootWebArea" },
        name: { value: "Sign in" },
        childIds: ["2", "3"]
      },
      {
        nodeId: "2",
        role: { value: "generic" },
        name: { value: "" },
        childIds: ["4", "5", "6"]
      },
      {
        nodeId: "3",
        ignored: true,
        role: { value: "generic" },
        childIds: ["7"]
      },
      {
        nodeId: "4",
        role: { value: "textbox" },
        name: { value: "Email" },
        value: { value: "agent@lobotomy.tech" },
        backendDOMNodeId: 104,
        properties: [{ name: "focused", value: { value: true } }],
        childIds: []
      },
      {
        nodeId: "5",
        role: { value: "InlineTextBox" },
        name: { value: "decorative" },
        childIds: []
      },
      {
        nodeId: "6",
        role: { value: "button" },
        name: { value: "Continue" },
        backendDOMNodeId: 106,
        childIds: []
      },
      {
        nodeId: "7",
        role: { value: "button" },
        name: { value: "Hidden Modal Action" },
        backendDOMNodeId: 107,
        childIds: []
      }
    ];

    const builder = new AccessibilitySnapshotBuilder();
    const snapshot = builder.build(rawTree);

    assert.equal(snapshot.stats.rawNodeCount, 7);
    assert.equal(snapshot.stats.retainedNodeCount, 4); // RootWebArea, textbox, button, and hoisted button from ignored wrapper

    const text = snapshot.formatText();
    assert.match(text, /@e1 \[textbox "Email"\] value="agent@lobotomy\.tech" \(focused\)/);
    assert.match(text, /@e2 \[button "Continue"\]/);
    assert.ok(!text.includes("InlineTextBox"));

    const emailNode = snapshot.resolveRef("@e1");
    assert.equal(emailNode?.backendDOMNodeId, 104);
    assert.equal(snapshot.resolveRef("e2")?.backendDOMNodeId, 106);
  });
});
