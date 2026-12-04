export interface RawAxProperty {
  name: string;
  value: {
    type?: string;
    value?: unknown;
  };
}

/**
 * Subset of CDP `Accessibility.AXNode` returned by `Accessibility.getFullAXTree`.
 */
export interface RawAxNode {
  nodeId: string;
  ignored?: boolean;
  role?: { value?: string };
  name?: { value?: string };
  value?: { value?: unknown };
  description?: { value?: string };
  backendDOMNodeId?: number;
  frameId?: string;
  childIds?: string[];
  properties?: RawAxProperty[];
}

export interface SnapshotNode {
  ref: string;
  axNodeId: string;
  backendDOMNodeId?: number;
  frameId?: string;
  role: string;
  name: string;
  value?: string;
  states: string[];
  children: SnapshotNode[];
}

export interface SnapshotBuildOptions {
  /** Include non-interactive semantic text/headings (default: true). */
  includeSemanticText?: boolean;
  /** Maximum depth to render (default: 32). */
  maxDepth?: number;
  /** Optional subtree root axNodeId to scope the snapshot. */
  rootAxNodeId?: string;
}

export interface AccessibilitySnapshot {
  nodes: SnapshotNode[];
  refMap: ReadonlyMap<string, SnapshotNode>;
  stats: {
    rawNodeCount: number;
    retainedNodeCount: number;
  };
  formatText(): string;
  resolveRef(ref: string): SnapshotNode | undefined;
}

const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "checkbox",
  "radio",
  "combobox",
  "listbox",
  "option",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "tab",
  "switch",
  "slider",
  "spinbutton",
  "treeitem",
  "Iframe"
]);

const SEMANTIC_TEXT_ROLES = new Set([
  "heading",
  "StaticText",
  "status",
  "alert",
  "dialog",
  "img",
  "table",
  "row",
  "cell",
  "columnheader",
  "navigation",
  "main"
]);

const NOISE_ROLES = new Set(["none", "presentation", "InlineTextBox", "LineBreak"]);

function extractStates(properties?: RawAxProperty[]): string[] {
  if (!properties || properties.length === 0) {
    return [];
  }
  const states: string[] = [];
  for (const prop of properties) {
    if (prop.value?.value === true) {
      if (
        prop.name === "focused" ||
        prop.name === "disabled" ||
        prop.name === "checked" ||
        prop.name === "selected" ||
        prop.name === "expanded" ||
        prop.name === "required"
      ) {
        states.push(prop.name);
      }
    }
  }
  return states;
}

function isRetainedNode(
  role: string,
  name: string,
  value: string | undefined,
  includeSemanticText: boolean
): boolean {
  if (NOISE_ROLES.has(role)) {
    return false;
  }
  if (INTERACTIVE_ROLES.has(role)) {
    return true;
  }
  if (!includeSemanticText) {
    return false;
  }
  if (SEMANTIC_TEXT_ROLES.has(role) && (name.length > 0 || (value !== undefined && value.length > 0))) {
    return true;
  }
  // Keep labelled landmarks/regions/generic only when they carry an explicit accessible name.
  if (role === "RootWebArea" || (role === "generic" && name.length > 0)) {
    return true;
  }
  return false;
}

/**
 * Compiles raw CDP AXTree nodes into a compact `@ref` semantic tree.
 */
export class AccessibilitySnapshotBuilder {
  build(
    rawNodes: readonly RawAxNode[],
    options: SnapshotBuildOptions = {}
  ): AccessibilitySnapshot {
    const includeSemanticText = options.includeSemanticText ?? true;
    const maxDepth = options.maxDepth ?? 32;

    const byId = new Map<string, RawAxNode>();
    const childIdSet = new Set<string>();
    for (const node of rawNodes) {
      byId.set(node.nodeId, node);
      for (const childId of node.childIds ?? []) {
        childIdSet.add(childId);
      }
    }

    const roots = options.rootAxNodeId
      ? rawNodes.filter((n) => n.nodeId === options.rootAxNodeId)
      : rawNodes.filter((n) => !childIdSet.has(n.nodeId));
    const refMap = new Map<string, SnapshotNode>();
    let refSeq = 0;

    const visit = (node: RawAxNode, depth: number): SnapshotNode[] => {
      if (depth > maxDepth) {
        return [];
      }

      const childResults: SnapshotNode[] = [];
      for (const childId of node.childIds ?? []) {
        const child = byId.get(childId);
        if (child) {
          childResults.push(...visit(child, depth + 1));
        }
      }

      if (node.ignored) {
        return childResults;
      }

      const role = node.role?.value ?? "generic";
      const name = (node.name?.value ?? "").trim();
      const rawValue = node.value?.value;
      const value =
        rawValue !== undefined && rawValue !== null && String(rawValue).length > 0
          ? String(rawValue)
          : undefined;

      if (!isRetainedNode(role, name, value, includeSemanticText)) {
        // Hoist meaningful descendants past unlabelled structural containers.
        return childResults;
      }

      refSeq += 1;
      const ref = `@e${refSeq}`;
      const snapshotNode: SnapshotNode = {
        ref,
        axNodeId: node.nodeId,
        role,
        name,
        states: extractStates(node.properties),
        children: childResults
      };
      if (node.backendDOMNodeId !== undefined) {
        snapshotNode.backendDOMNodeId = node.backendDOMNodeId;
      }
      if (node.frameId !== undefined) {
        snapshotNode.frameId = node.frameId;
      }
      if (value !== undefined) {
        snapshotNode.value = value;
      }

      refMap.set(ref, snapshotNode);
      return [snapshotNode];
    };

    const compiledRoots: SnapshotNode[] = [];
    for (const root of roots) {
      compiledRoots.push(...visit(root, 0));
    }

    return {
      nodes: compiledRoots,
      refMap,
      stats: {
        rawNodeCount: rawNodes.length,
        retainedNodeCount: refMap.size
      },
      resolveRef: (ref: string) => {
        const normalized = ref.startsWith("@") ? ref : `@${ref}`;
        return refMap.get(normalized);
      },
      formatText: () => formatSnapshotNodes(compiledRoots)
    };
  }
}

export function formatSnapshotNodes(nodes: readonly SnapshotNode[], indent = 0): string {
  const lines: string[] = [];
  const prefix = "  ".repeat(indent);

  for (const node of nodes) {
    const labelPart = node.name ? ` "${node.name}"` : "";
    const valuePart = node.value !== undefined ? ` value="${node.value}"` : "";
    const statePart = node.states.length > 0 ? ` (${node.states.join(", ")})` : "";
    lines.push(`${prefix}${node.ref} [${node.role}${labelPart}]${valuePart}${statePart}`);
    if (node.children.length > 0) {
      lines.push(formatSnapshotNodes(node.children, indent + 1));
    }
  }

  return lines.join("\n");
}
