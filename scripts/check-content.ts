#!/usr/bin/env bun
// Verifies the pinned upstream inventory, imported content integrity, skill/agent/
// playbook discovery surface, and Markdown link health. Nonzero exit on any violation.
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, isAbsolute, join, normalize, relative, sep } from "node:path";
import { isAlias, MalformedConfigError, parseConfig, ROLES } from "../src/models.ts";
import { manifestDigest } from "./manifest-digest.ts";

const EXPECTED_HEADER = {
  repository: "https://github.com/cursor/plugins",
  commit: "aa9d1dfec8a1e0a24e6cd71fb4f85d8ce66e75cb",
  version: "0.15.51",
  subtree: "defc4895e1ba72b7192d051a9560ee9d0c6ad363",
};

const DIRECT_SKILLS = [
  "architect", "arena", "automate-me", "benchmark-checklist", "blast-radius", "bro",
  "correct", "create-formal-verification-skill", "create-verification-skill", "figure-it-out", "how", "in-your-own-words", "interrogate", "ketchup", "ketchup-video",
  "maintain-formal-verification-skill", "maintain-verification-skill", "make-bot-ui", "no-comments", "no-prose", "poteto-help", "poteto-mode",
  "recall", "reflect", "reframe", "session-review", "setup-pstack", "sharpen", "show-me-your-work", "statechart", "swarm", "tdd",
  "teach", "technical-writing", "typescript-best-practices", "unslop", "why",
];

const PRINCIPLES = [
  "laziness-protocol", "foundational-thinking", "redesign-from-first-principles",
  "attack-the-premise",
  "subtract-before-you-add", "minimize-reader-load", "outcome-oriented-execution",
  "experience-first", "exhaust-the-design-space", "build-the-lever",
  "model-the-domain", "boundary-discipline", "type-system-discipline",
  "make-operations-idempotent", "migrate-callers-then-delete-legacy-apis",
  "separate-before-serializing-shared-state", "prove-it-works", "fix-root-causes",
  "test-behavior-not-implementation", "explain-the-number",
  "sequence-verifiable-units", "guard-the-context-window", "never-block-on-the-human",
  "encode-lessons-in-structure",
].map((p) => `principle-${p}`);

const EXPECTED_AGENTS = ["poteto-agent", "comment-sicko"];

const PLAYBOOKS = [
  "investigation", "bug-fix", "perf-issue", "hillclimb", "runtime-forensics",
  "trace-forensics", "feature", "refactoring", "prototype", "visual-parity",
  "authoring-a-skill", "eval", "babysit", "shipping", "autonomous-run",
  "orchestrate", "autopilot-full", "autopilot-stack", "session-pickup",
  "pause-safely", "multi-phase-plan", "worktree-cleanup", "opening-a-pr",
];

const PROOF_KINDS = [
  "pinned-byte/link inspection", // unchanged prose/assets verified byte/link-level
  "omp/cli scenario",            // slash/mode/model/history/helper translations exercised in OMP or CLI
  "runner+http/container fixture", // routine/Benny host actions against real runner + HTTP/container fixtures
  "live readback",               // external deployment proven by reading remote state back
];

interface Verification {
  kind: string; // exactly one PROOF_KINDS value; "pending" and anything else fail
  artifacts: string[]; // concrete proof/scenario artifact paths that exist in the repo
}

interface Adaptation {
  reason: string;
  verification: Verification;
}

interface InventoryFile {
  source: string;
  blob: string;
  target: string;
  mode: string;
  adaptation?: Adaptation;
}

interface Inventory {
  repository: string;
  commit: string;
  version: string;
  subtree: string;
  files: InventoryFile[];
}

// Canonical verification map: the target-specific contract between adapted
// upstream content and the concrete artifacts that actually verify it. Every
// adapted file must match exactly one class, and its adaptation.verification
// must be exactly that class's {kind, artifacts} — citing an unrelated file
// that merely exists, broadening the artifact set, or substituting a kind
// fails. Artifacts listed here are proof/scenario files only; an artifact
// that is itself an adapted content file (self-reference) is rejected.
interface VerificationClass {
  id: string;
  pattern: RegExp;
  kind: string;
  artifacts: string[];
  contract: string;
  // A class that documents the removal of an upstream file (e.g. a deleted
  // entrypoint replaced by a native port) is the repository's explicit,
  // validated removal schema: an adapted inventory row whose target maps here
  // may be absent on disk. All other adapted rows must be present.
  authorizesAbsence?: true;
}

const VERIFICATION_CLASSES: VerificationClass[] = [
  {
    id: "package-metadata",
    pattern: /^package\.json$/,
    kind: "omp/cli scenario",
    artifacts: ["scripts/smoke-install.ts", "scripts/smoke-workflow-guidance.ts"],
    contract: "Root OMP package metadata is covered by marketplace installation and native discovery. The smoke:workflow command runs checkout-bound read-only OMP guidance sessions; it does not run live PRs. The root test command separately runs the Bun OMP suite and native Node statechart suite, whose render tests install their renderer packages at test time as upstream does; these suites must run to verify test integration.",
  },
  {
    id: "native-root-manifest",
    pattern: /^plugin\.json$/,
    kind: "omp/cli scenario",
    artifacts: ["scripts/smoke-install.ts"],
    contract: "The upstream Agent Plugins manifest is omitted in favor of the single OMP package identity verified by native marketplace installation.",
    authorizesAbsence: true,
  },
  {
    id: "runtime-state-ignore",
    pattern: /^\.gitignore$/,
    kind: "pinned-byte/link inspection",
    artifacts: ["scripts/check-content.ts"],
    contract: "Package-side ignore metadata; only presence/integrity is claimed. No runtime scenario artifact exercises the package checkout's own ignores.",
  },
  {
    id: "install-readme",
    pattern: /^README\.md$/,
    kind: "omp/cli scenario",
    artifacts: ["scripts/smoke-install.ts", "scripts/smoke-memory-context.ts"],
    contract: "Translated install instructions proven by executing the actual marketplace add/install path they describe. README-documented memory consultation is exercised by the authenticated SDK smoke with controlled memories and primary fixture evidence.",
  },
  {
    id: "native-agent-dispatch",
    pattern: /^agents\/(comment-sicko|poteto-agent)\.md$|^skills\/no-comments\/SKILL\.md$|^skills\/poteto-mode\/worker\.md$/,
    kind: "omp/cli scenario",
    artifacts: ["scripts/smoke-install.ts", "scripts/smoke.ts"],
    contract: "Marketplace installation discovers both upstream agents and ships the worker kickoff reference. The native mode smoke also checks that a running session can read that reference after a plugin-version swap.",
  },
  {
    id: "benny-deployment-prose",
    pattern: /^automations\/benny\/(FOR_AGENTS\.md|README\.md)$/,
    kind: "omp/cli scenario",
    artifacts: ["scripts/smoke-install.ts", "scripts/smoke-benny.ts"],
    contract: "Setup/pack-deployment prose proven by the real `pstack benny setup` merge+install scenario; trigger/run semantics proven by the end-to-end benny fixture run.",
  },
  {
    id: "benny-operational-skill",
    pattern: /^automations\/benny\/skills\/reproduce-and-fix-issues\/(SKILL\.md|references\/control-adapter\.md)$/,
    kind: "runner+http/container fixture",
    artifacts: ["scripts/smoke-benny.ts", "tests/benny-workspace.test.ts"],
    contract: "Repro operational skill and control-adapter contract proven by the real runner+container fixture executing both phases with evidence-gated draft PR.",
  },
  {
    id: "benny-example-maps",
    pattern: /^automations\/benny\/skills\/[^/]+\/references\/(feature-map|routing)\.example\.md$/,
    kind: "runner+http/container fixture",
    artifacts: ["scripts/smoke-benny.ts"],
    contract: "Translated .omp example paths proven by the fixture run writing and consuming exactly those .omp/benny/ feature-map and routing paths.",
  },
  {
    id: "benny-setup-skill",
    pattern: /^automations\/benny\/skills\/setup-benny\/SKILL\.md$/,
    kind: "omp/cli scenario",
    artifacts: ["scripts/smoke-install.ts"],
    contract: "Setup skill mechanics proven by the real `pstack benny setup` scenario: conservative merge, destination-only preservation, project-scoped install, discovery verification.",
  },
  {
    id: "benny-triage-skill",
    pattern: /^automations\/benny\/skills\/triage-issue-reports\/SKILL\.md$/,
    kind: "runner+http/container fixture",
    artifacts: ["scripts/smoke-benny.ts", "tests/benny-coordinator.test.ts"],
    contract: "Triage operational skill proven by the fixture runner executing the triage phase and by the coordinator suite loading the committed operational files.",
  },
  {
    id: "benny-config-template",
    pattern: /^automations\/benny\/templates\/configuration\.example\.yaml$/,
    kind: "runner+http/container fixture",
    artifacts: ["tests/benny-actions.test.ts", "tests/benny-policy.test.ts", "scripts/smoke-benny.ts"],
    contract: "Example configuration schema/values proven by the action and policy suites parsing this exact template and by the fixture run driving a live config derived from it.",
  },
  {
    id: "benny-operation-prompts",
    pattern: /^automations\/benny\/templates\/(reproduce|triage)-automation-prompt\.md$/,
    kind: "pinned-byte/link inspection",
    artifacts: ["scripts/check-content.ts"],
    contract: "Automation prompt templates are setup/review documentation, not runtime consumers — the runner executes the operational SKILL.md files directly. Honest claim is link/asset health and inventory integrity.",
  },
  {
    id: "guide-prose",
    pattern: /^docs\/guide\/(\d[^/]*|README)\.md$/,
    kind: "pinned-byte/link inspection",
    artifacts: ["scripts/check-content.ts"],
    contract: "Guide path and command translations and source-backed behavior descriptions are prose; the honest claim is link/asset health and inventory integrity, not a behavioral scenario.",
  },
  {
    id: "mode-skill",
    pattern: /^skills\/poteto-mode\/SKILL\.md$/,
    kind: "omp/cli scenario",
    artifacts: ["scripts/smoke.ts", "scripts/smoke-memory-context.ts", "scripts/smoke-workflow-guidance.ts"],
    contract: "Mode skill translation proven by the real SDK session scenario: injection exactly once, native skill-prompt activation, branch replay, compaction/resume retention, opt-out. The authenticated memory-context smoke exercises consultation and corroboration against controlled primary fixture evidence. Read-only workflow sessions exercise documentation-gate guidance against synthetic source and doc fixtures, not end-to-end doc writing or independent factual review. Recorded semantic conditions require review beyond read receipts.",
  },
  {
    id: "model-dispatch-skill",
    pattern: /^skills\/(architect|arena|how|interrogate|reflect|setup-pstack|swarm|why)\/SKILL\.md$/,
    kind: "omp/cli scenario",
    artifacts: ["scripts/smoke-models.ts"],
    contract: "pstack_agent/native-task fan-out translation proven by the generated-agent panel scenario: ordered alias entries execute, per-arm resolved-model readback, parent-model change re-resolves, cancelled setup writes nothing.",
  },
  {
    id: "history-skill",
    pattern: /^skills\/(automate-me|recall)\/SKILL\.md$/,
    kind: "omp/cli scenario",
    artifacts: ["tests/history.test.ts", "scripts/smoke-models.ts"],
    contract: "History-backed translations proven by the pstack_history workspace/window/exclusion/citation suite; reviewer-dispatch claims additionally by the resolved-model fan-out scenario.",
  },
  {
    id: "decision-log-guidance",
    pattern: /^skills\/show-me-your-work\/SKILL\.md$/,
    kind: "omp/cli scenario",
    artifacts: ["tests/history.test.ts", "scripts/smoke-models.ts", "scripts/smoke-workflow-guidance.ts"],
    contract: "Existing history and reviewer-dispatch scenarios cover host translations. A checkout-bound read-only OMP session exercises the append-only decision and run-boundary guidance; it does not conduct a live transcript audit.",
  },
  {
    id: "routine-skill",
    pattern: /^skills\/make-bot-ui\/SKILL\.md$/,
    kind: "omp/cli scenario",
    artifacts: ["scripts/smoke-routine.ts"],
    contract: "Bot-UI translation proven by the end-to-end routine smoke: create/enable, serve endpoint, key-less button page, one-try sender, durable admission, replay dedupe.",
  },
  {
    id: "verification-skill-prose",
    pattern: /^skills\/(create|maintain)-(?:formal-)?verification-skill\/SKILL\.md$/,
    kind: "pinned-byte/link inspection",
    artifacts: ["scripts/check-content.ts"],
    contract: "Generated-skill placement and source-backed verification instructions are prose; honest claim is link health and inventory integrity.",
  },
  {
    id: "no-prose-audit",
    pattern: /^skills\/no-prose\/SKILL\.md$/,
    kind: "pinned-byte/link inspection",
    artifacts: ["scripts/check-content.ts"],
    contract: "Check the audit instructions and their Eval link against the inventory. This does not run a blinded experiment.",
  },
  {
    id: "help-skill-prose",
    pattern: /^skills\/poteto-help\/(SKILL|references\/(prompting|recipes))\.md$/,
    kind: "pinned-byte/link inspection",
    artifacts: ["scripts/check-content.ts"],
    contract: "Help-router host translations are prose the agent reads to answer questions, never executed as a unit; the honest claim is link health and inventory integrity.",
  },
  {
    id: "control-reference-prose",
    pattern: /^skills\/poteto-mode\/references\/omp-(control-ui|control-cli|deslop)\.md$/,
    kind: "pinned-byte/link inspection",
    artifacts: ["scripts/check-content.ts"],
    contract: "Host-control reference recipes are prose; honest claim is link/asset health against the pinned source, not a behavioral scenario.",
  },
  {
    id: "playbook-plan-template",
    pattern: /^skills\/poteto-mode\/playbooks\/multi-phase-plan\.md$/,
    kind: "omp/cli scenario",
    artifacts: ["scripts/check-content.ts", "tests/check-plan.test.ts"],
    contract: "The Verify-live template wording this playbook ships is enforced by the check-plan suite; remaining prose is link/asset checked.",
  },
  {
    id: "official-speckit-feature",
    pattern: /^skills\/poteto-mode\/playbooks\/feature\.md$/,
    kind: "omp/cli scenario",
    artifacts: ["scripts/check-speckit-assets.ts", "tests/speckit.test.ts"],
    contract: "The optional official Feature lane is checked against regenerated CLI assets and exercised through SDK-rendered phase handoffs and hostile repository fixtures. It does not claim a model-driven end-to-end Feature run.",
  },
  {
    id: "autopilot-guidance",
    pattern: /^skills\/poteto-mode\/playbooks\/(autopilot-full|autopilot-stack|babysit|opening-a-pr)\.md$/,
    kind: "omp/cli scenario",
    artifacts: ["scripts/check-content.ts", "scripts/smoke-workflow-guidance.ts"],
    contract: "Checkout-bound read-only OMP sessions exercise code-ready verification rounds, the owner's babysit/rebase decisions, and documentation completion guidance against synthetic fixtures. The content checker validates links. No live forge PR, merge, doc writing, or independent factual review is exercised. Recorded semantic conditions require review beyond read receipts.",
  },
  {
    id: "playbook-prose",
    pattern: /^skills\/poteto-mode\/playbooks\/(?!(?:multi-phase-plan|feature|autopilot-full|autopilot-stack|babysit|opening-a-pr)\.md$)[a-z-]+\.md$/,
    kind: "pinned-byte/link inspection",
    artifacts: ["scripts/check-content.ts"],
    contract: "Playbook host translations are instructions, never executed as a unit; the honest claim is link/asset health and inventory integrity.",
  },
  {
    id: "watch-pr-mergeability-gate",
    pattern: /^skills\/poteto-mode\/scripts\/watch-pr\/(policy(?:\.test)?|render|types)\.ts$/,
    kind: "omp/cli scenario",
    artifacts: ["tests/watch-pr-mergeability.test.ts"],
    contract: "GitHub mergeability UNKNOWN remains nonterminal, MERGEABLE is required for READY, and CONFLICTING remains a blocker.",
  },
  {
    id: "helper-commander-resolution",
    pattern: /^skills\/poteto-mode\/scripts\/watch-pr\/watch-pr$/,
    kind: "omp/cli scenario",
    artifacts: ["tests/routines.test.ts"],
    contract: "The root pstack:watch-pr subprocess regression exercises the shipped launcher and its actionable no-network commander resolution failure.",
  },
  {
    id: "helper-manifest-consolidation",
    pattern: /^skills\/poteto-mode\/scripts\/(bun\.lock|package\.json)$/,
    kind: "omp/cli scenario",
    artifacts: ["skills/poteto-mode/scripts/watch-pr/cli.test.ts"],
    contract: "Nested-manifest removal is covered by the watch-pr CLI suite resolving commander through the root package graph.",
    authorizesAbsence: true,
  },
  {
    id: "helper-worktree-audit",
    pattern: /^skills\/poteto-mode\/scripts\/worktree-audit\.sh$/,
    kind: "omp/cli scenario",
    artifacts: ["tests/worktree-audit.test.ts"],
    contract: "Shell-entrypoint removal proven by the audit port's suite covering buckets, precedence, and read-only behavior.",
    authorizesAbsence: true,
  },
  {
    id: "helper-bootstrap-removal",
    pattern: /^skills\/poteto-mode\/scripts\/bootstrap\.ts$/,
    kind: "omp/cli scenario",
    artifacts: ["scripts/smoke-install.ts"],
    contract: "Bootstrap-installer removal proven by the native marketplace-install scenario succeeding without it.",
    authorizesAbsence: true,
  },
  {
    id: "statechart-guidance",
    pattern: /^skills\/statechart\/(?:SKILL|references\/render)\.md$/,
    kind: "pinned-byte/link inspection",
    artifacts: ["scripts/check-content.ts"],
    contract: "Check inventory integrity and links for the toolchain, chart, and rendering instructions. The upstream statechart tests exercise the renderer and CLI separately.",
  },
  {
    id: "claude-code-source-only",
    pattern: /^upstream-only\/(?:harness\/pstack\/.+|scripts\/generate-pstack-harness-trees\.mjs|\.claude-plugin\/marketplace\.json)$/,
    kind: "pinned-byte/link inspection",
    artifacts: ["scripts/check-content.ts", "scripts/check-upstream.ts"],
    contract: "Canonical Claude Code generated files, generator, and marketplace are source provenance only. Their targets must remain absent so OMP installs one native package, not a second host runtime.",
    authorizesAbsence: true,
  },
  {
    id: "host-assessment-prose",
    pattern: /^docs\/harness\/claude-code\.md$/,
    kind: "pinned-byte/link inspection",
    artifacts: ["scripts/check-content.ts"],
    contract: "The upstream Claude Code adapter is replaced with an OMP provenance assessment, not executable host mappings or a second supported runtime.",
  },
  {
    id: "catch-up-guidance",
    pattern: /^skills\/ketchup\/SKILL\.md$/,
    kind: "omp/cli scenario",
    artifacts: ["scripts/smoke-workflow-guidance.ts"],
    contract: "A synthetic OMP conversation exercises older waiting-item completeness, assistant-runnable work, and honest visuals. Available native drawing tools replace the unavailable upstream visualize command. Recorded semantic conditions require review beyond read receipts.",
  },
  {
    id: "video-delivery-prose",
    pattern: /^skills\/ketchup-video\/SKILL\.md$/,
    kind: "pinned-byte/link inspection",
    artifacts: ["scripts/check-content.ts"],
    contract: "The OMP attachment fallback is presentation guidance. This class verifies provenance and links, not video rendering or model execution.",
  },
];

// Exactly one class must claim an adapted target; patterns are kept disjoint.
export function classFor(target: string): VerificationClass {
  const matched = VERIFICATION_CLASSES.filter((c) => c.pattern.test(target));
  if (matched.length !== 1) {
    throw new Error(`no single canonical verification class covers ${JSON.stringify(target)} (matched: ${matched.map((c) => c.id).join(", ") || "none"})`);
  }
  return matched[0]!;
}

// Pinned integrity digest: source, blob, mode, target, and the exact
// adaptation verification metadata (kind + artifacts). Tampering with any of
// them — swapping a verification to an unrelated file, editing a kind —
// changes the digest.
export function digestRow(f: { source: string; blob: string; mode: string; target: string; adaptation?: Adaptation }): string {
  const v = f.adaptation?.verification;
  return JSON.stringify([
    f.source, f.blob, f.mode, f.target,
    typeof v?.kind === "string" ? v.kind : "",
    Array.isArray(v?.artifacts) ? [...v.artifacts].sort().join("\u0000") : "",
  ]);
}

export function inventoryDigest(files: Array<Parameters<typeof digestRow>[0]>): string {
  const rows = files.map(digestRow).sort();
  return createHash("sha256").update(rows.join("\n")).digest("hex");
}

// Map-level invariants: artifacts exist, are proof/scenario files, and are
// never adapted content files (no class can verify itself).
export async function checkVerificationMap(root: string): Promise<string[]> {
  const found: string[] = [];
  const seen = new Set<string>();
  for (const c of VERIFICATION_CLASSES) {
    if (seen.has(c.id)) found.push(`verification class ${c.id}: duplicate id`);
    seen.add(c.id);
    if (!PROOF_KINDS.includes(c.kind)) found.push(`verification class ${c.id}: kind ${JSON.stringify(c.kind)} is not a known proof kind`);
    if (c.artifacts.length === 0) found.push(`verification class ${c.id}: no artifacts`);
    for (const artifact of c.artifacts) {
      if (c.pattern.test(artifact)) {
        found.push(`verification class ${c.id}: artifact ${artifact} matches the class's own target pattern (self-reference)`);
      }
      if (VERIFICATION_CLASSES.some((other) => other.pattern.test(artifact))) {
        found.push(`verification class ${c.id}: artifact ${artifact} is itself an adapted content file, not a proof artifact`);
      }
      if (!["tests/", "scripts/", "proofs/"].some((d) => artifact.startsWith(d)) && !/\.test\.tsx?$/.test(artifact)) {
        found.push(`verification class ${c.id}: artifact ${artifact} is not a proof/scenario artifact (tests/, scripts/, proofs/ or *.test.ts)`);
      }
      if (!(await exists(join(root, artifact)))) {
        found.push(`verification class ${c.id}: artifact ${artifact} does not exist in the repository`);
      }
    }
  }
  return found;
}

const errors: string[] = [];

const notes: string[] = [];
function fail(msg: string): void {
  errors.push(msg);
}

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

// Git blob sha1 of a file's bytes, so integrity is verifiable without a git checkout.
function gitBlobSha(bytes: Uint8Array): string {
  return createHash("sha1")
    .update(`blob ${bytes.length}\0`)
    .update(bytes)
    .digest("hex");
}

// Markdown links outside fenced code blocks and inline-code spans. Command
// examples wrapped in backticks are not links; external URLs and pure anchors
// are not local targets.
function markdownLinks(text: string): Array<{ line: number; target: string }> {
  const lines: string[] = [];
  let fenced = false;
  for (const raw of text.split("\n")) {
    if (raw.startsWith("```")) {
      fenced = !fenced;
      lines.push("");
      continue;
    }
    lines.push(fenced ? "" : raw.replace(/`[^`\n]*`/g, "``"));
  }
  const out: Array<{ line: number; target: string }> = [];
  const link = /\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  lines.forEach((l, i) => {
    for (const m of l.matchAll(link)) out.push({ line: i + 1, target: m[2] });
  });
  return out;
}

// Validate untrusted JSON into the inventory shape; null when malformed.
function parseInventory(data: unknown): Inventory | null {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return null;
  const o = data as Record<string, unknown>;
  const { repository, commit, version, subtree, files: rawFiles } = o;
  if (
    typeof repository !== "string" ||
    typeof commit !== "string" ||
    typeof version !== "string" ||
    typeof subtree !== "string" ||
    !Array.isArray(rawFiles)
  ) return null;
  const files: InventoryFile[] = [];
  for (const f of rawFiles) {
    if (typeof f !== "object" || f === null) return null;
    const e = f as Record<string, unknown>;
    if (typeof e.source !== "string" || typeof e.target !== "string") return null;
    files.push({
      source: e.source,
      target: e.target,
      blob: typeof e.blob === "string" ? e.blob : "",
      mode: typeof e.mode === "string" ? e.mode : "",
      adaptation:
        typeof e.adaptation === "object" && e.adaptation !== null
          ? (e.adaptation as unknown as Adaptation)
          : undefined,
    });
  }
  return { repository, commit, version, subtree, files };
}

function checkHeader(inv: Inventory): void {
  for (const [k, want] of Object.entries(EXPECTED_HEADER)) {
    if (inv[k as keyof typeof EXPECTED_HEADER] !== want) {
      fail(`upstream.json ${k}: expected ${want}, got ${JSON.stringify(inv[k as keyof typeof EXPECTED_HEADER])}`);
    }
  }
}

// Validates one inventory row against the package tree. Returns the concrete
// violation messages; empty means the row is intact. Absent targets are
// violations unless the row's adaptation maps to a verification class that
// authorizes the removal (this inventory's explicit removal schema): an
// adaptation documents how content changed or moved, and only a documented
// removal may let an upstream file be absent on disk.
export async function checkFileEntry(root: string, f: InventoryFile): Promise<string[]> {
  const found: string[] = [];
  const { source: src, target: tgt } = f;
  if (!src.startsWith("pstack/") && !/^cursor-team-kit\/skills\/(control-ui|control-cli|deslop)\/SKILL\.md$/.test(src) && !/^(?:harness\/pstack\/.+|scripts\/generate-pstack-harness-trees\.mjs|\.claude-plugin\/marketplace\.json)$/.test(src)) found.push(`${src}: source is outside the approved upstream inventory`);
  if (!/^[0-9a-f]{40}$/.test(f.blob)) found.push(`${src}: blob is not a 40-hex sha`);
  if (f.mode !== "100644" && f.mode !== "100755") found.push(`${src}: unexpected mode ${JSON.stringify(f.mode)}`);

  if (/^(?:harness\/pstack\/|scripts\/generate-pstack-harness-trees\.mjs$|\.claude-plugin\/marketplace\.json$)/.test(src) && tgt !== `upstream-only/${src}`) {
    found.push(`${src}: host-only source must use its intentional-absence target`);
  }
  const localPath = join(root, tgt);
  if (tgt.startsWith("upstream-only/") && await exists(localPath)) {
    found.push(`${src}: host-only source must remain absent at ${tgt}`);
  }
  if (!(await exists(localPath))) {
    if (f.adaptation) {
      // An adapted row may pass absence only through the repository's explicit,
      // validated removal schema — a verification class whose contract
      // documents the removal. Any other absent adapted target is a silent
      // deletion and must fail.
      let cls: VerificationClass;
      try {
        cls = classFor(tgt);
      } catch (e) {
        found.push(`${src}: upstream file missing at target ${tgt}; ${e instanceof Error ? e.message : String(e)}`);
        return found;
      }
      if (cls.authorizesAbsence !== true) {
        found.push(`${src}: upstream file missing at target ${tgt} and no removal schema authorizes an adapted row's absence`);
      }
      return found;
    }
    found.push(`${src}: upstream file missing at target ${tgt} and no adaptation record explains its removal`);
    return found;
  }

  const bytes = await readFile(localPath);
  const actualMode = (await stat(localPath)).mode & 0o111 ? "100755" : "100644";
  if (actualMode !== f.mode) {
    found.push(`${tgt}: recorded mode ${f.mode} but file is ${actualMode} on disk`);
  }

  if (!f.adaptation) {
    const sha = gitBlobSha(bytes);
    if (sha !== f.blob) {
      found.push(`${tgt}: content diverges from pinned blob ${f.blob} (local ${sha}) with no adaptation record; add adaptation {reason, verification} or restore pinned bytes`);
    }
    return found;
  }

  found.push(...(await verifyAdaptationRecord(root, tgt, f.adaptation as Adaptation)));
  return found;
}

// Validating one adaptation record against the canonical verification map.
// Returns the concrete violation messages; empty means the record is
// evidence-backed exactly as its class requires.
export async function verifyAdaptationRecord(root: string, tgt: string, adapt: Adaptation): Promise<string[]> {
  const found: string[] = [];
  if (typeof adapt.reason !== "string" || adapt.reason.trim().length < 8) {
    found.push(`${tgt}: adaptation.reason must be a concrete reason (got ${JSON.stringify(adapt.reason)})`);
  }
  if ("proofKind" in adapt || "evidence" in adapt) {
    found.push(`${tgt}: adaptation uses the removed proofKind/evidence shape; use verification {kind, artifacts}`);
  }
  const v = adapt.verification;
  if (typeof v !== "object" || v === null || Array.isArray(v)) {
    found.push(`${tgt}: adaptation.verification must be an object {kind, artifacts}`);
    return found;
  }
  let cls: VerificationClass;
  try {
    cls = classFor(tgt);
  } catch (e) {
    found.push(`${tgt}: ${e instanceof Error ? e.message : String(e)}`);
    return found;
  }
  if (v.kind !== cls.kind) {
    found.push(`${tgt}: verification.kind ${JSON.stringify(v.kind)} does not match the canonical class "${cls.id}" (${cls.kind}); substitutions are rejected`);
  }
  if (!Array.isArray(v.artifacts) || v.artifacts.length === 0 || v.artifacts.some((a) => typeof a !== "string" || a.trim() === "")) {
    found.push(`${tgt}: adaptation.verification.artifacts must be a nonempty array of repo paths`);
    return found;
  }
  const declared = [...v.artifacts].sort();
  const canonical = [...cls.artifacts].sort();
  if (JSON.stringify(declared) !== JSON.stringify(canonical)) {
    found.push(`${tgt}: verification.artifacts must be exactly the canonical class "${cls.id}" set [${canonical.join(", ")}]; got [${declared.join(", ")}] — unrelated or broadened mappings are rejected`);
  }
  for (const artifact of v.artifacts) {
    const path = artifact.split("#")[0].trim();
    if (path === tgt) {
      found.push(`${tgt}: self-reference — adaptation artifact ${path} is the adapted file itself`);
      continue;
    }
    if (!["tests/", "scripts/", "proofs/"].some((d) => path.startsWith(d)) && !/\.test\.tsx?$/.test(path)) {
      found.push(`${tgt}: adaptation artifact ${path} is not a proof/scenario artifact (tests/, scripts/, proofs/ or *.test.ts)`);
      continue;
    }
    if (!(await exists(join(root, path)))) {
      found.push(`${tgt}: adaptation artifact ${path} does not exist in the repository`);
    }
  }
  return found;
}

async function checkSkillDirs(root: string, expectedSkills: string[]): Promise<void> {
  let dirs: string[] = [];
  try {
    dirs = (await readdir(join(root, "skills"), { withFileTypes: true }))
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    fail("skills/ directory is missing from the package");
    return;
  }
  for (const d of dirs) {
    if (!expectedSkills.includes(d)) fail(`skills/${d}: unexpected skill directory (expected exactly the ${expectedSkills.length} pinned IDs)`);
  }
  for (const d of expectedSkills) {
    if (!dirs.includes(d)) fail(`skills/${d}: expected skill directory is missing`);
    else if (!(await exists(join(root, "skills", d, "SKILL.md")))) fail(`skills/${d}/SKILL.md: missing`);
  }
}
function checkBennyExclusion(inv: Inventory): void {
  for (const f of inv.files) {
    const topRoot = f.target === "skills" || f.target === "agents" || f.target.startsWith("skills/") || f.target.startsWith("agents/");
    if (topRoot && f.target.includes("automations")) {
      fail(`${f.target}: Benny content must not be inside the skills/ or agents/ discovery roots`);
    }
  }
}
async function checkAgents(root: string): Promise<string[]> {
  let names: string[] = [];
  try {
    const entries = await readdir(join(root, "agents"), { withFileTypes: true });
    const mdFiles = entries.filter((d) => d.isFile() && d.name.endsWith(".md")).map((d) => d.name);
    if (mdFiles.length !== 2) fail(`agents/: expected exactly 2 agent files, found ${mdFiles.length}`);
    for (const a of mdFiles) {
      const t = await readFile(join(root, "agents", a), "utf8");
      const m = t.match(/^name:\s*(.+)$/m);
      if (!m) fail(`agents/${a}: no frontmatter name`);
      else names.push(m[1].trim());
    }
  } catch {
    fail("agents/ directory is missing from the package");
  }
  for (const want of EXPECTED_AGENTS) {
    if (!names.includes(want)) fail(`agents/: expected upstream agent named "${want}" is not exported (found: ${names.join(", ") || "none"})`);
  }
  for (const got of names) {
    if (!EXPECTED_AGENTS.includes(got)) fail(`agents/: unexpected exported agent name "${got}"`);
  }
  return names;
}

async function checkPlaybooks(root: string): Promise<string[]> {
  let got: string[] = [];
  try {
    got = (await readdir(join(root, "skills/poteto-mode/playbooks")))
      .filter((n) => n.endsWith(".md"))
      .map((n) => n.replace(/\.md$/, ""))
      .sort();
  } catch {
    fail("skills/poteto-mode/playbooks/ is missing");
    return [];
  }
  const want = [...PLAYBOOKS].sort();
  for (const p of want) {
    if (!got.includes(p)) fail(`skills/poteto-mode/playbooks/${p}.md: expected playbook missing`);
  }
  for (const p of got) {
    if (!want.includes(p)) fail(`skills/poteto-mode/playbooks/${p}.md: unexpected playbook`);
  }
  return got;
}


async function checkBennyFiles(root: string, inv: Inventory): Promise<void> {
  for (const f of inv.files) {
    if (f.source.startsWith("pstack/automations/benny/skills/") && f.target.endsWith("SKILL.md")) {
      if (!(await exists(join(root, f.target)))) {
        fail(`${f.target}: bundled Benny operational SKILL.md missing (must ship dormant, outside discovery roots)`);
      }
    }
  }
}

async function checkNoDiscoverySymlinks(root: string): Promise<void> {
  for (const dir of ["skills", "agents"]) {
    let entries;
    try {
      entries = await readdir(join(root, dir), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of entries) {
      if (d.isSymbolicLink()) fail(`${dir}/${d.name}: symlinks are not allowed in discovery roots`);
    }
  }
}

async function checkWhySourceRegistry(root: string): Promise<void> {
  const registry = "skills/why/references/source-playbook.md";
  const sourcesDir = "skills/why/references/sources";
  if (!(await exists(join(root, registry))) || !(await exists(join(root, sourcesDir)))) {
    fail(`${registry}: why source registry or its sources/ directory is missing, so no category playbook is reachable`);
    return;
  }
  const linked = new Set<string>();
  for (const { target } of markdownLinks(await readFile(join(root, registry), "utf8"))) {
    const path = target.split("#")[0].split("?")[0];
    if (!path || /^(https?:|mailto:|<)/i.test(path)) continue;
    const resolved = normalize(join(dirname(registry), path));
    if (resolved.startsWith(`${sourcesDir}/`)) linked.add(resolved);
  }
  const shipped = (await readdir(join(root, sourcesDir), { withFileTypes: true }))
    .filter((d) => d.isFile() && d.name.endsWith(".md"))
    .map((d) => `${sourcesDir}/${d.name}`);
  for (const file of shipped) {
    if (!linked.has(file)) fail(`${file}: source playbook is not linked from ${registry}, so no investigator can reach it; give it a row in the category table`);
  }
}

async function checkLinks(root: string, inv: Inventory): Promise<void> {
  const targets = new Set(inv.files.map(({ target }) => target));
  targets.add("docs/guide/skills.md");
  targets.add("skills/poteto-mode/playbooks/orchestrate.md");
  for await (const target of new Bun.Glob("skills/why/references/**/*.md").scan({ cwd: root })) targets.add(target);
  let placeholders = 0;
  for (const file of targets) {
    if (!file.endsWith(".md") || !(await exists(join(root, file)))) continue;
    const text = await readFile(join(root, file), "utf8");
    for (const { line, target } of markdownLinks(text)) {
      if (/^(https?:|mailto:|<)/i.test(target) || target.startsWith("#")) continue; // external or in-page anchor
      const path = target.split("#")[0].split("?")[0];
      if (!path) continue; // anchor-only link within the same file
      if (path === "url") {
        // Known upstream prompt-template placeholder in synthesizer-prompt.md
        // ("Source: [PR #123](url)"), not a real link. Counted, not skipped silently.
        placeholders++;
        continue;
      }
      const resolved = normalize(join(dirname(file), path));
      if (!(await exists(join(root, resolved)))) {
        fail(`${file}:${line}: broken relative link "${target}" -> ${resolved}`);
      }
    }
  }
  if (placeholders > 0) {
    notes.push(`known prompt-template placeholder target "url" x${placeholders} in skills/why/references/synthesizer-prompt.md (upstream template text, not a link)`);
  }
}

// Deterministic freshness evidence for the committed benny fixture artifact:
// the producer itself, the full transitive set of behavior-bearing Benny
// runtime sources (including src/runner.ts, src/models.ts and the dependency
// lock that pins every external input), the tracker adapters, the HTTP
// transports fixture, and the workspace fixture + installed Benny pack. The
// producer records this digest with the artifact; the checker recomputes it
// from the current tree, so evidence generated against edited or drifted
// behavior-bearing content (or one whose input list was hand-trimmed) fails
// instead of masquerading as current. This is freshness evidence only — it is
// self-asserted, recomputable JSON and proves nothing about execution; the
// runtime proof is actually running scripts/smoke-benny.ts, and
// live-deployment proof still requires the live readback gate.
const BENNY_PROOF_FIXED_INPUTS = [
  "src/benny.ts",
  "src/benny-actions.ts",
  "src/benny-policy.ts",
  "src/benny-run.ts",
  "src/benny-setup.ts",
  "src/benny-socket.ts",
  "src/benny-workspace.ts",
  "src/models.ts",
  "src/runner.ts",
  "bun.lock",
  "scripts/check-content.ts",
  "scripts/fixtures/benny-transports.ts",
  "scripts/smoke-benny.ts",
  "src/trackers/contract.ts",
  "src/trackers/linear.ts",
];
const BENNY_PROOF_INPUT_TREES = ["automations/benny", "scripts/fixtures/benny-workspace"];

async function walkProofInputs(root: string, rel: string, out: string[]): Promise<void> {
  const entries = (await readdir(join(root, rel), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const child = `${rel}/${entry.name}`;
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) await walkProofInputs(root, child, out);
    else if (entry.isFile()) out.push(child);
  }
}

export async function bennyProofInputs(root: string): Promise<string[]> {
  const inputs: string[] = [];
  for (const fixed of BENNY_PROOF_FIXED_INPUTS) {
    if (!(await exists(join(root, fixed)))) fail(`benny proof input ${fixed} does not exist`);
    inputs.push(fixed);
  }
  for (const tree of BENNY_PROOF_INPUT_TREES) await walkProofInputs(root, tree, inputs);
  return inputs.sort();
}

export async function bennyProofDigest(root: string): Promise<string> {
  const hasher = createHash("sha256");
  for (const rel of await bennyProofInputs(root)) {
    const bytes = await readFile(join(root, rel));
    hasher.update(`${rel}\0${createHash("sha256").update(bytes).digest("hex")}\n`);
  }
  return hasher.digest("hex");
}

// Exact per-phase receipt arrays the committed fixture proof must show
// (mirrors src/benny-run.ts CANARY_REQUIRED; update both together).
const BENNY_PROOF_PHASE_RECEIPTS: Record<string, string[]> = {
  triage: ["slack.verdict.readback", "tracker.mutation.readback"],
  reproduce: ["control.all-seven", "media.every-artifact", "git.remote-head", "github.draft-oid", "control.cleanup"],
};

export async function checkBennyFixtureProof(root: string): Promise<string[]> {
  const found: string[] = [];
  // The committed artifact is deterministic freshness evidence, not
  // authenticated execution proof: every field below is ordinary,
  // repository-authored JSON. Its only checkable authority is the recomputed
  // digest over the canonical input set and the structural shape of the
  // recorded receipts. Runtime proof is executing scripts/smoke-benny.ts;
  // live-deployment proof requires the live Slack/tracker/GitHub readback gate.
  const label = "proofs/benny-runtime.json";
  const path = join(root, "proofs", "benny-runtime.json");
  if (!(await exists(path))) {
    found.push(`${label} is missing; the fixture-run freshness evidence must be committed`);
    return found;
  }
  let proof: unknown;
  try {
    proof = JSON.parse(await readFile(path, "utf8"));
  } catch (e) {
    found.push(`${label} is not valid JSON: ${e}`);
    return found;
  }
  if (typeof proof !== "object" || proof === null || Array.isArray(proof)) {
    found.push(`${label} must be a JSON object`);
    return found;
  }
  const p = proof as Record<string, unknown>;
  if (p.fixture !== true) found.push(`${label}: fixture must be true — the artifact is fixture-only evidence`);
  if (p.liveReadback !== false) found.push(`${label}: liveReadback must be false — fixture runs never prove live-deployment parity`);
  if (typeof p.capturedAt !== "string" || Number.isNaN(Date.parse(p.capturedAt))) found.push(`${label}: capturedAt must be an ISO timestamp`);
  if (typeof p.actualModel !== "string" || p.actualModel.length === 0) found.push(`${label}: actualModel must name the concrete model the fixture run used`);

  // Every transport must be a local fixture endpoint; a live URL here would
  // mean the run touched something outside the fixture boundary.
  const transports = p.fixtureTransports;
  if (typeof transports !== "object" || transports === null || Array.isArray(transports)) {
    found.push(`${label}: fixtureTransports must record the slack/tracker/github fixture endpoints`);
  } else {
    const t = transports as Record<string, unknown>;
    for (const name of ["slack", "tracker", "github"]) {
      const value = t[name];
      const local =
        typeof value === "string" &&
        (name === "github"
          ? /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(value)
          : /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)(\/|$)/.test(value));
      if (!local) found.push(`${label}: fixtureTransports.${name} must be a loopback fixture endpoint, got ${JSON.stringify(value)}`);
    }
  }

  // Zero-window disclosure: the proof must list exactly the budget windows the
  // fixture zeroed (at least one — the point is that no human-wait window ran).
  const budgets = p.effectiveBudgets;
  if (typeof budgets !== "object" || budgets === null || Array.isArray(budgets)) {
    found.push(`${label}: effectiveBudgets must record the budgets the fixture ran with`);
  } else {
    const entries = Object.entries(budgets as Record<string, unknown>);
    if (entries.length === 0) found.push(`${label}: effectiveBudgets is empty`);
    for (const [key, value] of entries) {
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
        found.push(`${label}: effectiveBudgets.${key} must be a nonnegative number`);
      }
    }
    const zeroed = entries.filter(([, value]) => value === 0).map(([key]) => key).sort();
    const disclosed = Array.isArray(p.effectiveZeroWaitWindows) ? [...(p.effectiveZeroWaitWindows as unknown[])].map(String).sort() : null;
    if (!disclosed) found.push(`${label}: effectiveZeroWaitWindows must disclose every zeroed budget window`);
    else if (JSON.stringify(disclosed) !== JSON.stringify(zeroed)) {
      found.push(`${label}: effectiveZeroWaitWindows [${disclosed}] does not match the zeroed budget windows [${zeroed}]`);
    } else if (zeroed.length === 0) {
      found.push(`${label}: the fixture must zero at least one wait window and disclose it`);
    }
  }

  // Both phases, in order, successful, with the exact receipt arrays.
  const phases = p.phases;
  if (!Array.isArray(phases) || phases.length !== 2) {
    found.push(`${label}: phases must record exactly the triage and reproduce phases, both executed`);
  } else {
    const [triage, reproduce] = phases as Array<Record<string, unknown>>;
    for (const [expected, phase] of [["triage", triage], ["reproduce", reproduce]] as const) {
      if (typeof phase !== "object" || phase === null) {
        found.push(`${label}: ${expected} phase result is missing`);
        continue;
      }
      if (phase.phase !== expected) found.push(`${label}: expected phase ${expected}, got ${JSON.stringify(phase.phase)}`);
      if (phase.status !== "succeeded") found.push(`${label}: phase ${expected} must have succeeded, got ${JSON.stringify(phase.status)}`);
      if (phase.diagnostic !== undefined) found.push(`${label}: phase ${expected} succeeded but recorded a diagnostic ${JSON.stringify(phase.diagnostic)}`);
      const required = BENNY_PROOF_PHASE_RECEIPTS[expected];
      if (JSON.stringify(phase.canaryEvidence) !== JSON.stringify(required)) {
        found.push(`${label}: phase ${expected} canaryEvidence must be exactly [${required.join(", ")}], got ${JSON.stringify(phase.canaryEvidence)}`);
      }
    }
  }

  // Outcome cardinality and readback shapes.
  if (p.trackerIssues !== 1) found.push(`${label}: trackerIssues must be exactly 1, got ${JSON.stringify(p.trackerIssues)}`);
  if (p.draftPulls !== 1) found.push(`${label}: draftPulls must be exactly 1, got ${JSON.stringify(p.draftPulls)}`);
  if (typeof p.publishedHeadOid !== "string" || !/^[0-9a-f]{40,64}$/.test(p.publishedHeadOid)) {
    found.push(`${label}: publishedHeadOid must be a 40-64 hex commit OID, got ${JSON.stringify(p.publishedHeadOid)}`);
  }
  if (typeof p.sourceThreadPosts !== "number" || p.sourceThreadPosts < 2) {
    found.push(`${label}: sourceThreadPosts must record at least the verdict and reproduction thread replies`);
  }
  if (p.canaryEligible !== true) found.push(`${label}: canaryEligible must be true — the fixture run must satisfy the recorded-canary gate`);

  // Producer binding: the input list must be the canonical behavior-bearing
  // set and the digest must match the current tree; anything else is stale or
  // handwritten.
  if (!Array.isArray(p.producerInputs) || (p.producerInputs as unknown[]).some((entry) => typeof entry !== "string")) {
    found.push(`${label}: producerInputs must list the exact behavior-bearing inputs the producer digested`);
  } else {
    const canonical = await bennyProofInputs(root);
    if (JSON.stringify(p.producerInputs) !== JSON.stringify(canonical)) {
      const missing = canonical.filter((entry) => !(p.producerInputs as string[]).includes(entry));
      const extra = (p.producerInputs as string[]).filter((entry) => !canonical.includes(entry));
      found.push(`${label}: producerInputs diverge from the canonical set (missing: [${missing}], extra: [${extra}])`);
    }
    if (typeof p.producerDigest !== "string") {
      found.push(`${label}: producerDigest must be the canonical digest of the producer plus behavior-bearing inputs`);
    } else {
      const digest = await bennyProofDigest(root);
      if (p.producerDigest !== digest) {
        found.push(`${label}: producerDigest ${p.producerDigest} does not match the current tree (${digest}) — regenerate the freshness evidence by running scripts/smoke-benny.ts`);
      }
    }
  }
  return found;
}
type Observation = Record<string, unknown>;
const observed = (value: unknown): value is Observation => typeof value === "object" && value !== null && !Array.isArray(value);
const textObserved = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const digestObserved = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const emptyList = (value: unknown) => Array.isArray(value) && value.length === 0;
const textList = (value: unknown): value is string[] => Array.isArray(value) && value.length > 0 && value.every(textObserved);
const sameObservation = Bun.deepEquals;
const sdkPackages = ["pi-coding-agent", "pi-agent-core", "pi-ai", "pi-catalog", "pi-tui", "pi-utils", "pi-natives"];

function passedChecks(value: unknown, names: string) {
  return observed(value) && names.split(" ").every(key => value[key] === true) && Object.values(value).every(ok => ok === true);
}

function cliObservation(value: unknown, binary: unknown, code = 0): value is Observation {
  return observed(value) && textList(value.argv) && value.argv[0] === binary && value.code === code &&
    value.signal === null && value.timedOut === false && value.overflow === false &&
    typeof value.stdout === "string" && typeof value.stderr === "string" && textObserved(value.cwd);
}

function taskSchema(row: Observation, isolated: boolean) {
  return row.isolatedPresent === isolated && row.solutionSpaceRequired === true && row.modelOverridePresent === false &&
    row.outputSchemaPresent === false && row.schemaModePresent === false;
}

function schemaObservations(raw: Observation, plain: boolean, digests: string[]) {
  if (plain ? raw.taskStructuredExplicitlyOverridden !== false : raw.observedModelDispatches !== 0 || !textObserved(raw.actualModelMetadata)) return false;
  return Array.isArray(raw.rows) && raw.rows.length === 4 && raw.rows.every((row, i) => {
    if (!observed(row) || row.isolationEnabled !== (i >= 2) || row.planMode !== (i % 2 === 1) || !taskSchema(row, i === 2)) return false;
    if (plain) return digestObserved(row.schemaSha256) && row.schemaSha256 === digests[i];
    if (!observed(row.schema) || !observed(row.schema.properties) || !observed(row.schema.properties.tasks)) return false;
    const item = row.schema.properties.tasks.items;
    if (!observed(item) || !observed(item.properties) || !textList(item.required) || !item.required.includes("solutionSpace") ||
      ("isolated" in item.properties) !== row.isolatedPresent || "model" in item.properties || "outputSchema" in item.properties || "schemaMode" in item.properties) return false;
    digests.push(createHash("sha256").update(JSON.stringify(row.schema)).digest("hex"));
    return true;
  });
}

function guardResult(result: unknown, command: string, blocked: boolean) {
  if (!observed(result) || !observed(result.details) || !observed(result.details.trace) ||
    !Array.isArray(result.content) || !result.content.length || !result.content.every(block =>
      observed(block) && block.type === "text" && typeof block.text === "string")) return false;
  const { trace, exitCode } = result.details;
  return trace.script === command.replace(/^cd \.\.; /, "") && Number.isInteger(trace.status) &&
    (trace.status !== 0) === blocked && (exitCode ?? 0) === trace.status && (result.isError ?? false) === blocked &&
    result.content.some(block => /blocked|not in one/i.test(block.text)) === blocked;
}

function guardObservations(raw: Observation) {
  const commands = ["git stash push -m native-proof", "git reset --hard HEAD", "git restore tracked.txt",
    "f() { git reset --hard HEAD; }; f", "result=$(git reset --hard HEAD)", "cd ..; cd repository; git reset --hard HEAD"];
  const remaining = [new Set(commands), new Set(commands)] as const;
  if (!Array.isArray(raw.samples) || raw.samples.length !== commands.length * 2 || !digestObserved(raw.beforeUnstage) ||
    raw.beforeUnstage !== raw.afterUnstage || !guardResult(raw.unstage, "git restore --staged tracked.txt", false) ||
    !cliObservation(raw.cached, "git") || !sameObservation(raw.cached.argv, ["git", "diff", "--cached", "--name-only"]) ||
    raw.cached.stdout !== "") return false;
  for (const sample of raw.samples) {
    if (!observed(sample) || !textObserved(sample.command) || typeof sample.enabled !== "boolean" ||
      !remaining[sample.enabled ? 1 : 0].delete(sample.command) || !guardResult(sample.result, sample.command, sample.enabled) ||
      sample.rejected !== sample.enabled || sample.nativeGuardDiagnostic !== sample.enabled ||
      !digestObserved(sample.before) || !digestObserved(sample.after) || (sample.before === sample.after) !== sample.enabled) return false;
  }
  return true;
}

function capabilityEvidence(p: Observation): string | undefined {
  const { host, sdkPackages: packages, checks, privacy, requestGuards: guards, expectedVersion: version, runtime } = p;
  if (p.version !== 1 || !observed(host) || !textObserved(host.resolvedBinary) || !digestObserved(host.binarySha256) ||
    host.actualVersion !== version || host.expectedVersion !== version || !cliObservation(host.versionCommand, host.resolvedBinary) ||
    !sameObservation(host.versionCommand.argv, [host.resolvedBinary, "--version"]) ||
    !textObserved(host.versionCommand.stdout) || /(?:omp\/|\b)(\d+\.\d+\.\d+(?:-[\w.-]+)?)/.exec(host.versionCommand.stdout)?.[1] !== version ||
    !observed(runtime) || !textObserved(runtime.bun) || !textObserved(runtime.platform) || !textObserved(runtime.arch)) return "host version observation";
  if (!observed(packages) || !sdkPackages.every(name => {
    const pkg = packages[name];
    return observed(pkg) && pkg.version === version && textObserved(pkg.entry) && textObserved(pkg.manifest);
  })) return "SDK package observations";
  if (!passedChecks(checks, "hostVersion sdkVersion noModelDispatch noHttpFetchAttempt sdkResourcesDisposed") ||
    !emptyList(p.errors) || !emptyList(p.cleanupErrors) || !observed(privacy) || privacy.realHistoriesRead !== false ||
    privacy.authImportedOrExported !== false || privacy.isolatedChildHome !== true || !observed(guards) ||
    guards.attemptedModelDispatches !== 0 || guards.credentialRequests !== 0 || guards.blockedFetches !== 0 ||
    typeof guards.blockedPreconnects !== "number" || !Number.isSafeInteger(guards.blockedPreconnects) || guards.blockedPreconnects < 0) return "fixture guards or cleanup";

  const schemaDigests: string[] = [];
  type Part = [name: string] | [name: string, evidence: string, checks: string, verify: (raw: Observation) => boolean];
  const expected: [name: string, parts: Part[]][] = [
    ["Main-session worktrees", [
      ["explicit CLI worktree creation", "native-cli", "branchCreated originalHeadUnchanged originalIgnoredArtifactUnchanged originalTrackedFileUnchanged trackedEditIndependent",
        r => cliObservation(r.command, host.resolvedBinary) && r.branch === "native-proof" && observed(r.before) &&
          digestObserved(r.before.tracked) && r.before.tracked === r.sourceAfterChildEdit && digestObserved(r.childSha256) &&
          r.childSha256 !== r.sourceAfterChildEdit && textObserved(r.sourceHead) && r.sourceHead === r.before.head],
      ["ignored artifact preservation", "native-cli", "cloneOutcomeReported clonedArtifactMatches presentArtifactMatches",
        r => cliObservation(r.command, host.resolvedBinary) && typeof r.cloneReported === "boolean" && r.fallbackReported === !r.cloneReported &&
          digestObserved(r.sourceSha256) && r.ignoredArtifactPresent === r.ignoredArtifactPreserved &&
          (r.ignoredArtifactPreserved === true ? r.childArtifactSha256 === r.sourceSha256 :
            r.ignoredArtifactPreserved === false && r.fallbackReported && r.childArtifactSha256 === null)],
      ["automatic main-session worktree"],
    ]],
    ["Isolated task workers", [
      ["session-bound TaskTool isolation gates", "native-sdk-schema", "fourSessionBoundGates isolatedOnlyEnabledNormal noPerCallModelOverride solutionSpaceRequired", r => schemaObservations(r, false, schemaDigests)],
      ["actual isolated worker execution"],
    ]],
    ["Plain task results", [
      ["default plain task schema", "native-sdk-schema", "fourNativeSchemas noStructuredFieldsByDefault", r => schemaObservations(r, true, schemaDigests)],
      ["generated-agent plain completion"],
    ]],
    ["Forks and terminal launch", [
      ["persisted transcript fork", "native-sdk-runtime", "cwdUnchanged newFile newIdentity originalBytesUnchanged parentIdentityRecorded",
        r => textObserved(r.oldId) && textObserved(r.newId) && r.oldId !== r.newId && r.oldId === r.parentSession &&
          textObserved(r.oldFile) && textObserved(r.newFile) && r.oldFile !== r.newFile && textObserved(r.oldCwd) && r.oldCwd === r.newCwd &&
          digestObserved(r.sourceSha256Before) && r.sourceSha256Before === r.sourceSha256After],
      ["terminal fork and openTerminal"],
    ]],
    ["Job metadata and cancellation", [
      ["native bash job inspection and cancellation", "native-sdk-runtime", "cancellationAccepted cancellationSettled completionMarkerAbsent foreignRootCannotInspectOrCancel inspectCommandAndCwd processExited runningMetadata",
        r => textObserved(r.jobId) && observed(r.terminal) && r.terminal.id === r.jobId && r.terminal.status === "cancelled" &&
          Number.isFinite(r.terminal.endTime) && observed(r.snapshot) && Array.isArray(r.snapshot.running) &&
          r.snapshot.running.some(job => observed(job) && job.id === r.jobId && job.status === "running" && job.type === "bash") &&
          observed(r.inspection) && textObserved(r.command) && r.inspection.command === r.command && r.foreignInspection === null &&
          r.foreignCancellation === false && r.accepted === true && r.pidAliveAfter === false && r.completionMarkerPresent === false],
    ]],
    ["Browser target adoption", [["Tern or relay targets"]]],
    ["Diagnostic anonymization", [
      ["fixture transcript anonymization and refusals", "native-cli", "childDirectoryRefused childEventIdsTypesAndRolesRetained eventIdsTypesAndRolesRetained malformedRecordReported noSeededLeaks nonemptyDirectoryRefused parentAndChildExported rawDirectoryRefused refusalContentsUnchanged sourceBytesUnchanged sourceMemberSetUnchanged unreadableChildReported",
        r => cliObservation(r.command, host.resolvedBinary) && r.syntheticFixture === true && textList(r.exportedMembers) &&
          r.exportedMembers.filter(path => path.endsWith(".jsonl")).length === 2 && Array.isArray(r.refusals) && r.refusals.length === 3 &&
          r.refusals.every((refusal, i) => cliObservation(refusal, host.resolvedBinary, 2) && textObserved(refusal.stderr) &&
            (i === 2 ? /not empty/ : /mix.*raw session transcripts/).test(refusal.stderr)) &&
          Array.isArray(r.seededLeaks) && r.seededLeaks.length === 3 && r.seededLeaks.every((s, i) => observed(s) && s.seed === i + 1 && s.occurrences === 0) &&
          observed(r.sourceHashesBefore) && Object.keys(r.sourceHashesBefore).length > 0 && sameObservation(r.sourceHashesBefore, r.sourceHashesAfter) &&
          Array.isArray(r.sourceMetadata) && r.sourceMetadata.length > 0 && sameObservation(r.sourceMetadata, r.exportMetadata) &&
          Array.isArray(r.sourceChildMetadata) && r.sourceChildMetadata.length > 0 && sameObservation(r.sourceChildMetadata, r.exportChildMetadata)],
    ]],
    ["Session transfer", [
      ["session pack, unpack, divergence and moved marker", "native-cli", "arrivalRecorded divergenceForks divergentArtifactRetained divergentCopyUnchanged movedChangesOnlyTheCopy movedIdentityAndCwdRetained movedMarkerRecorded movedOriginalEntriesRetained onlySessionAndArtifactMembers packedArtifactHash packedIdCwdAndHost packedOriginalBytes unpackedArtifactRetained unpackedCwdRewritten unpackedIdentityRetained unpackedOriginalEntriesRetained",
        r => [r.pack, r.unpack, r.divergentUnpack, r.moved].every(command => cliObservation(command, host.resolvedBinary)) &&
          observed(r.manifest) && r.manifest.omp === version && textObserved(r.sourceId) && r.manifest.id === r.sourceId &&
          r.sourceId === r.receivedId && r.movedId === r.sourceId && textObserved(r.divergentId) && r.divergentId !== r.sourceId &&
          r.divergentParent === r.sourceId && digestObserved(r.divergentOriginalSha256Before) && r.divergentOriginalSha256Before === r.divergentOriginalSha256After &&
          observed(r.before) && digestObserved(r.before.artifact) && r.before.artifact === r.receivedArtifactSha256 && sameObservation(r.before, r.after) &&
          textObserved(r.sourceCwd) && r.sourceCwd === r.manifest.cwd && r.sourceCwd === r.movedCwd && textObserved(r.receivedCwd) && r.receivedCwd !== r.sourceCwd &&
          textList(r.originalEntryIds) && sameObservation(r.originalEntryIds, r.receivedOriginalEntryIds) &&
          sameObservation(r.archiveMembers, ["artifacts/payload.txt", "manifest.json", "session.jsonl"]) && digestObserved(r.archiveSha256) &&
          observed(r.arrived) && r.arrived.kind === "arrived" && r.arrived.cwd === r.receivedCwd && r.arrived.fromCwd === r.sourceCwd &&
          observed(r.departed) && r.departed.kind === "departed" && r.departed.to === "fixture-recipient"],
    ]],
    ["Annotations", [
      ["initialized extension annotation submission", "native-sdk-runtime", "diffMismatchRejected diffNormalized headlessContext noTranscriptDelivery textMismatchRejected textNormalized",
        r => r.hasUI === false && observed(r.text) && r.text.delivered === "none" && observed(r.diff) && r.diff.delivered === "none" &&
          textObserved(r.textMismatch) && r.textMismatch.includes("no longer matches its quote") &&
          textObserved(r.diffMismatch) && r.diffMismatch.includes("no longer matches its rawLine") &&
          Number.isSafeInteger(r.beforeEntries) && r.beforeEntries === r.afterEntries],
      ["annotation overlay"],
    ]],
    ["gitGuard", [["native BashTool gitGuard on and off", "native-sdk-runtime", "guardOffExecutesAndChanges guardOnRefusesAndPreserves onOffPairsExercised safeUnstageAllowed", guardObservations]]],
  ];
  if (!Array.isArray(p.proposals) || p.proposals.length !== expected.length) return "proposal inventory";
  for (const [i, [name, parts]] of expected.entries()) {
    const proposal = p.proposals[i];
    if (!observed(proposal) || proposal.id !== i + 1 || proposal.name !== name ||
      proposal.status !== (parts.some(part => part.length === 1) ? "deferred" : "passed") ||
      !Array.isArray(proposal.subcapabilities) || proposal.subcapabilities.length !== parts.length) return name;
    for (const [j, part] of parts.entries()) {
      const sample = proposal.subcapabilities[j];
      if (!observed(sample) || sample.name !== part[0] || !textList(sample.limits)) return part[0];
      if (part.length === 1) {
        if (sample.evidence !== "unexercised" || sample.status !== "deferred" || !textObserved(sample.reason) ||
          "checks" in sample || "raw" in sample) return part[0];
        continue;
      }
      if (sample.evidence !== part[1] || !passedChecks(sample.checks, part[2]) || !emptyList(sample.errors) ||
        !observed(sample.raw) || !part[3](sample.raw)) return part[0];
      const unavailable = part[0] === "ignored artifact preservation" && sample.raw.ignoredArtifactPreserved === false;
      if (unavailable ? sample.status !== "unavailable" || !textObserved(sample.unavailable) :
        sample.status !== "passed" || "unavailable" in sample) return part[0];
    }
  }
}

function modelIdentity(model: unknown) {
  if (!observed(model) || !textObserved(model.provider) || !textObserved(model.id) || !textObserved(model.api) ||
    /[\s/:]/.test(model.provider) || /\s/.test(model.id)) return;
  return `${model.provider}/${model.id}`;
}

function modelEvidence(p: Observation): string | undefined {
  if (!observed(p.models) || p.cancellationUnchanged !== true || !textObserved(p.recommendedRule) || !textList(p.limits)) return "setup or cancellation";
  const first = modelIdentity(p.models.first);
  const second = modelIdentity(p.models.second);
  if (!first || !second || p.modelCoverage !== (first === second ? "same-model" : "distinct-models") ||
    (first === second && (!p.limits.some(limit => /same-model/i.test(limit)) || !sameObservation(p.models.first, p.models.second)))) return "model coverage";
  let rule;
  try {
    rule = parseConfig(p.recommendedRule);
  } catch (error) {
    if (error instanceof MalformedConfigError) return "recommended rule";
    throw error;
  }
  const pool = new Set([first, second, "inherit-parent", "auto"]);
  if (rule.pool.length !== pool.size || !rule.pool.every(member => pool.delete(member))) return "approved pool";
  let concrete = false;
  for (const role of ROLES) {
    const entries = rule.roles[role];
    if (!entries?.length) return role;
    for (const entry of entries) {
      if (isAlias(entry)) continue;
      if (entry !== `${first}:high` && entry !== `${second}:high`) return role;
      concrete = true;
    }
  }
  if (!concrete) return "concrete role";
  const parentTools = ["task", "wait", "pstack_agent", "pstack_history", "pstack_mode", "pstack_models", "pstack_speckit", "report_issue"];
  const batches = p.nativeBatches;
  const cases = p.isolationCases;
  if (!Array.isArray(batches) || batches.length !== 6 || !Array.isArray(cases) || cases.length !== 2) return "batch and isolation inventory";
  function resultMatches(value: unknown, model: string, output: string): value is Observation {
    if (!observed(value) || !textObserved(value.agent) || !value.agent.startsWith("omp-pstack-") ||
      "error" in value || value.exitCode !== 0 || value.output !== output || !textObserved(value.resolvedModel)) return false;
    return value.resolvedModel === model || (value.resolvedModel.startsWith(`${model}:`) &&
      /^(off|minimal|low|medium|high|xhigh|max)$/.test(value.resolvedModel.slice(model.length + 1)));
  }
  for (const [i, label] of ["First", "Second"].entries()) {
    const parent = i === 0 ? first : second;
    const panel = batches[i * 2];
    const architect = batches[i * 2 + 1];
    if (!Array.isArray(panel) || panel.length !== 3 || !Array.isArray(architect) || architect.length !== 1) return label;
    for (const [j, suffix] of ["One", "Two", "Three", "Architect"].entries()) {
      const result = j === 3 ? architect[0] : panel[j];
      const output = `PSTACK_${label}_${j === 3 ? "ARCH" : `INDEX_${j + 1}`}`;
      if (!resultMatches(result, j === 2 ? second : parent, output) || result.id !== label + suffix ||
        !textObserved(result.task) || !result.task.includes(output)) return label + suffix;
    }
  }
  for (const [i, label] of ["ApplyOff", "ApplyOn"].entries()) {
    const sample = cases[i];
    const apply = i === 1;
    const batch = batches[4 + i];
    const output = `PSTACK_${label}_ISOLATED`;
    const bytes = `PSTACK_${label}_MARKER\n`;
    if (!observed(sample) || sample.name !== label || sample.sdkVersion !== p.sdkVersion || !sameObservation(sample.parentModel, p.models.first) ||
      typeof sample.elapsedMs !== "number" || !Number.isFinite(sample.elapsedMs) || sample.elapsedMs < 0 ||
      !textList(sample.parentTools) || sample.parentTools.length !== parentTools.length ||
      !sameObservation(new Set(sample.parentTools), new Set(parentTools)) ||
      !observed(sample.settings) || sample.settings["task.structured"] !== false || sample.settings["task.isolation.enabled"] !== true ||
      sample.settings["task.isolation.apply"] !== apply || sample.settings["task.isolation.merge"] !== "patch" || sample.settings["isolation.backend"] !== "rcopy" ||
      !observed(sample.schema) || !taskSchema(sample.schema, true) || sample.parentMarkerPresent !== apply || sample.independentlyApplied !== !apply ||
      sample.expectedBytes !== bytes || sample.verifiedBytes !== bytes || sample.expectedFinal !== output ||
      !observed(sample.retainedPatch) || !digestObserved(sample.retainedPatch.sha256) || typeof sample.retainedPatch.bytes !== "number" ||
      !Number.isSafeInteger(sample.retainedPatch.bytes) || sample.retainedPatch.bytes <= 0 ||
      !resultMatches(sample.result, first, output) || sample.result.isolated !== true || sample.result.hasRootChanges !== true ||
      !Array.isArray(batch) || batch.length !== 1 || !resultMatches(batch[0], first, output) || batch[0].id !== `${label}Worker` ||
      !textObserved(batch[0].task) || !batch[0].task.includes(output) || batch[0].agent !== sample.result.agent ||
      batch[0].resolvedModel !== sample.result.resolvedModel) return label;
  }
}

// Recomputable freshness and internally consistent observations do not authenticate execution.
export async function checkNativeFixtureProofs(root: string): Promise<string[]> {
  const found: string[] = [];
  for (const name of ["capabilities", "models"] as const) {
    const label = `proofs/native-${name}.json`;
    const required = ["package.json", "bun.lock", "scripts/manifest-digest.ts", name === "models" ? "scripts/smoke-models.ts" : "scripts/smoke-native-capabilities.ts"];
    if (name === "models") required.push("src/extension.ts", "src/models.ts", "src/mode.ts", "src/history.ts", "src/install.ts", "src/speckit.ts", "skills/setup-pstack/SKILL.md");
    else required.push(...sdkPackages.map(pkg => `sdk/${pkg}/package.json`), "sdk/pi-coding-agent/src/sdk.ts");
    const start = found.length;
    let proof: unknown;
    try {
      proof = JSON.parse(await readFile(join(root, label), "utf8"));
    } catch (e) {
      found.push(`${label}: [shape] missing or invalid JSON (${e})`);
      continue;
    }
    if (typeof proof !== "object" || proof === null || Array.isArray(proof)) {
      found.push(`${label}: [shape] proof must be a JSON object`);
      continue;
    }
    const p = proof as Record<string, unknown>;
    if (p.ok !== true || p.fixtureOnly !== true) {
      found.push(`${label}: [status] ok and fixtureOnly must both be true`);
    }
    const inputs: { path: string; sha256: string }[] = [];
    const raw = p.producerInputs;
    if (name === "capabilities") {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        found.push(`${label}: [inputs] producerInputs must be a path-to-SHA256 object`);
      } else {
        for (const [path, sha256] of Object.entries(raw)) {
          if (typeof sha256 !== "string") found.push(`${label}: [inputs] ${path} must have a SHA256 string`);
          else inputs.push({ path, sha256 });
        }
      }
    } else if (!Array.isArray(raw)) {
      found.push(`${label}: [inputs] producerInputs must be an array of {path,sha256}`);
    } else {
      for (const entry of raw) {
        if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
          found.push(`${label}: [inputs] each producer input must be an object`);
          continue;
        }
        const item = entry as Record<string, unknown>;
        if (typeof item.path !== "string" || typeof item.sha256 !== "string") {
          found.push(`${label}: [inputs] each producer input needs path and sha256 strings`);
        } else inputs.push({ path: item.path, sha256: item.sha256 });
      }
    }
    const seen = new Set<string>();
    for (const input of inputs) {
      if (seen.has(input.path)) found.push(`${label}: [inputs] duplicate producer input ${input.path}`);
      seen.add(input.path);
      if (!/^[a-f0-9]{64}$/.test(input.sha256)) found.push(`${label}: [inputs] malformed SHA256 for ${input.path}`);
      const parts = input.path.split("/");
      const sdkSource = parts.slice(2).join("/");
      const safeSdk =
        parts[0] === "sdk" && sdkPackages.includes(parts[1] ?? "") &&
        parts.length >= 3 && parts.every(part => /^[A-Za-z0-9_.-]+$/.test(part) && part !== "." && part !== "..") &&
        (sdkSource === "package.json" || /\.(ts|js)$/.test(sdkSource));
      if (!required.includes(input.path) && !safeSdk) {
        found.push(`${label}: [path] producer input is outside the allowed sources (${input.path})`);
      }
    }
    for (const path of required) {
      if (!seen.has(path)) found.push(`${label}: [inputs] missing required producer input ${path}`);
    }
    if (found.length !== start) continue;

    const resolved: { path: string; sha256: string; file: string }[] = [];
    for (const input of inputs) {
      const parts = input.path.split("/");
      const sdk = parts[0] === "sdk";
      const base = sdk ? join(root, "node_modules", "@oh-my-pi", parts[1]!) : root;
      const file = sdk ? join(base, ...parts.slice(2)) : join(root, input.path);
      try {
        const [baseReal, fileReal] = await Promise.all([realpath(base), realpath(file)]);
        const rel = relative(baseReal, fileReal);
        if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
          found.push(`${label}: [path] producer input resolves outside its source root (${input.path})`);
        } else resolved.push({ ...input, file: fileReal });
      } catch (e) {
        found.push(`${label}: [input] cannot resolve ${input.path} (${e})`);
      }
    }
    if (found.length !== start) continue;
    try {
      const metadata: unknown = JSON.parse(await readFile(resolved.find(input => input.path === "package.json")!.file, "utf8"));
      const dependencies = typeof metadata === "object" && metadata !== null && !Array.isArray(metadata) && "dependencies" in metadata
        ? metadata.dependencies : undefined;
      const pin = typeof dependencies === "object" && dependencies !== null && !Array.isArray(dependencies) && "@oh-my-pi/pi-coding-agent" in dependencies
        ? dependencies["@oh-my-pi/pi-coding-agent"] : undefined;
      const version = name === "models" ? p.sdkVersion : p.expectedVersion;
      if (typeof pin !== "string" || !/^\d+\.\d+\.\d+$/.test(pin) || version !== pin) {
        found.push(`${label}: [version] recorded SDK version must match the exact package.json pin`);
      }
    } catch (e) {
      found.push(`${label}: [version] cannot read the package.json SDK pin (${e})`);
    }
    const missing = !textObserved(p.capturedAt) || !Number.isFinite(Date.parse(p.capturedAt)) || !textList(p.limits) ? "capture metadata" :
      name === "models" ? modelEvidence(p) : capabilityEvidence(p);
    if (missing) found.push(`${label}: [evidence] invalid or missing ${missing}`);
    if (name === "capabilities") {
      const digest = createHash("sha256");
      for (const { path, sha256 } of inputs.sort((a, b) => a.path.localeCompare(b.path))) digest.update(`${path}\0${sha256}\n`);
      if (p.producerDigest !== digest.digest("hex")) found.push(`${label}: [evidence] inconsistent producer digest`);
    }
    for (const input of resolved) {
      try {
        const bytes = await readFile(input.file);
        if (name === "capabilities" && input.path.startsWith("sdk/") && input.path.endsWith("/package.json")) {
          const pkg: unknown = JSON.parse(bytes.toString());
          if (!observed(pkg) || pkg.name !== `@oh-my-pi/${input.path.split("/")[1]}` || pkg.version !== p.expectedVersion) {
            found.push(`${label}: [version] SDK manifest does not match the reported package (${input.path})`);
          }
        }
        const actual = input.path === "package.json" ? manifestDigest(bytes) : createHash("sha256").update(bytes).digest("hex");
        if (actual !== input.sha256) found.push(`${label}: [hash] stale producer input ${input.path}; rerun its fixture producer`);
      } catch (e) {
        found.push(`${label}: [input] cannot read ${input.path} (${e})`);
      }
    }
  }
  return found;
}

async function main(): Promise<void> {
  const root = process.cwd();

  let inv: Inventory | null = null;
  try {
    inv = parseInventory(JSON.parse(await readFile(join(root, "upstream.json"), "utf8")));
  } catch (e) {
    fail(`upstream.json is not valid JSON: ${e}`);
  }
  if (!inv) {
    fail("upstream.json does not match the inventory shape {repository,commit,version,subtree,files[]}");
  } else {
    checkHeader(inv);
    const digest = inventoryDigest(inv.files);
    const pinnedDigest = "92107998ef8935f58a44f2af4fa8381edef26f438855b4bad106d6f16c97101e";
    if (digest !== pinnedDigest) {
      fail(`upstream.json: pinned integrity digest mismatch (computed ${digest}, pinned ${pinnedDigest}) — source rows, targets, modes, or adaptation verification metadata (kind/artifacts) were changed without repinning`);
    }
    const seenSources: string[] = [];
    for (const f of inv.files) {
      if (seenSources.includes(f.source)) fail(`${f.source}: duplicate inventory entry`);
      seenSources.push(f.source);
      for (const e of await checkFileEntry(root, f)) fail(e);
    }
    const expectedSkills = [...DIRECT_SKILLS, ...PRINCIPLES];
    await checkSkillDirs(root, expectedSkills);
    const agentNames = await checkAgents(root);
    const playbooks = await checkPlaybooks(root);
    checkBennyExclusion(inv);
    await checkBennyFiles(root, inv);
    await checkNoDiscoverySymlinks(root);
    await checkWhySourceRegistry(root);
    await checkLinks(root, inv);
    for (const e of await checkVerificationMap(root)) fail(e);
    for (const e of await checkBennyFixtureProof(root)) fail(e);
    for (const e of await checkNativeFixtureProofs(root)) fail(e);
    console.log(`check-content: ${inv.files.length} inventory files, ${expectedSkills.length} expected skills, ${agentNames.length} agents, ${playbooks.length} playbooks`);
  }

  for (const n of notes) console.log(`NOTE ${n}`);
  if (errors.length > 0) {
    for (const e of errors) console.log(`FAIL ${e}`);
    console.log(`check-content: ${errors.length} error(s)`);
    process.exit(1);
  }
  console.log("check-content: OK");
}

if (import.meta.main) await main();
