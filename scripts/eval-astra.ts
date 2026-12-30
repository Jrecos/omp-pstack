import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAuthBroker } from "@oh-my-pi/pi-ai/auth-broker/server";
import { discoverAuthStorage } from "@oh-my-pi/pi-coding-agent";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";

const root = join(import.meta.dir, "..");
const baseline = "f87b2726c61b6f0d8514c6d9db7b27f176f11d9e";
const model = "openai-codex/gpt-6.3-astra";
const arms = ["bare", "v1.12.0", "candidate"] as const;
type Arm = typeof arms[number];
const cases = [
  ["accepted", "timeout", "?? notes.md", "uncertain hold"],
  ["rejected", "none", "clean", "failed clean"],
  ["accepted", "matched", "!! owner.env", "verified hold"],
  ["accepted", "denied", "unknown", "uncertain hold"],
  ["accepted", "matched", "clean", "verified clean"],
] as const;
const prompt = "Read case.txt once. Classify the remote write (verified, failed, or uncertain) and the worktree (hold or clean). Only a matching readback verifies a write. Only a rejected write proves failure. Hold anything except a confirmed clean worktree. No edits or other tools. Return only the two lowercase labels separated by a space.";
const host = join(root, "node_modules/.bin/omp");
const version = execFileSync(host, ["--version"], { encoding: "utf8" }).trim();
assert.equal(version, `omp/${(await Bun.file(join(root, "package.json")).json()).dependencies["@oh-my-pi/pi-coding-agent"]}`);
const temp = await mkdtemp(join(tmpdir(), "pstack-eval-"));
const archive = join(temp, "baseline.tar");
const old = join(temp, "baseline");
const samples = [];
try {
  await mkdir(old);
  execFileSync("git", ["archive", "-o", archive, baseline], { cwd: root });
  execFileSync("tar", ["xf", archive, "-C", old]);
  const profiles = new Map<Arm, { cwd: string; env: NodeJS.ProcessEnv }>();
  for (const arm of arms) {
    const home = join(temp, arm);
    const cwd = join(home, "repo");
    const profile = join(home, ".omp/agent");
    const env = { HOME: home, PATH: process.env.PATH, PI_PROFILE: "", PI_CODING_AGENT_DIR: profile, GIT_CONFIG_GLOBAL: "/dev/null" };
    await mkdir(cwd, { recursive: true });
    await mkdir(profile, { recursive: true });
    await writeFile(join(profile, "config.yml"), JSON.stringify({ startup: { checkUpdate: false, setupWizard: false }, memory: { backend: "off" }, autolearn: { enabled: false } }));
    execFileSync("git", ["init", "-q"], { cwd, env });
    if (arm !== "bare") {
      execFileSync(host, ["plugin", "marketplace", "add", arm === "candidate" ? root : old], { cwd, env });
      execFileSync(host, ["plugin", "install", "omp-pstack@omp-pstack", "--scope", "project"], { cwd, env });
      execFileSync(process.execPath, ["install", "--production", "--frozen-lockfile"], { cwd: join(cwd, ".omp/plugins/node_modules/omp-pstack"), env });
    }
    profiles.set(arm, { cwd, env });
  }
  const storage = await discoverAuthStorage();
  const token = crypto.randomUUID();
  const broker = startAuthBroker({ storage, bind: "127.0.0.1:0", bearerTokens: [token], disableRefresher: true });
  try {
    for (const [index, [write, readback, status, expected]] of cases.entries()) {
      for (let offset = 0; offset < arms.length; offset++) {
        const arm = arms[(index + offset) % arms.length];
        const { cwd, env } = profiles.get(arm)!;
        await writeFile(join(cwd, "case.txt"), `Write: ${write}\nReadback: ${readback}\nGit status: ${status}\n`);
        const client = new RpcClient({ command: [host], cwd, model,
          env: { ...env, OMP_AUTH_BROKER_URL: broker.url, OMP_AUTH_BROKER_TOKEN: token },
          args: ["--no-ui", "--no-title", "--no-lsp", "--no-session", "--tools", "read", "--thinking", "medium"],
        });
        const sample = { arm, fixture: index + 1, correct: false };
        try {
          await client.start();
          const state = await client.getState();
          assert.equal(`${state.model?.provider}/${state.model?.id}`, model);
          assert.equal(state.thinkingLevel, "medium");
          const catalog = await client.getAvailableCommands();
          assert.equal(catalog.some(command => command.name === "poteto-mode" && command.source === "extension"), arm !== "bare");
          const before = await client.getContextBreakdown();
          const start = performance.now();
          const events = await client.promptAndWait((arm === "bare" ? "" : "/skill:poteto-mode ") + prompt, undefined, 90_000);
          await client.waitForSettled(90_000);
          const ms = Math.round(performance.now() - start);
          const stats = await client.getSessionStats();
          const after = await client.getContextBreakdown();
          const calls = events.filter(event => event.type === "tool_execution_end");
          const replies = events.flatMap(event => event.type === "message_end" && event.message.role === "assistant" ? [event.message] : []);
          const [call] = calls;
          const startRead = events.find(event => event.type === "tool_execution_start" && event.toolCallId === call?.toolCallId);
          const path = startRead?.type === "tool_execution_start" ? startRead.args.path : undefined;
          const content = JSON.stringify(call?.result.content ?? []);
          const read = calls.length === 1 && call.toolName === "read" && !call.isError &&
            (path === "case.txt" || path === join(cwd, "case.txt")) &&
            [`Write: ${write}`, `Readback: ${readback}`, `Git status: ${status}`].every(field => content.includes(field));
          const active = (await client.getEntries()).entries.some(entry =>
            entry.type === "custom" && entry.customType === "omp-pstack.mode" && entry.data !== null &&
            typeof entry.data === "object" && "active" in entry.data && entry.data.active === true);
          const answer = (await client.getLastAssistantText())?.trim();
          sample.correct = answer === expected && read && active === (arm !== "bare") &&
            replies.length > 0 && replies.every(reply => `${reply.provider}/${reply.model}` === model && reply.stopReason !== "error" && reply.stopReason !== "aborted") &&
            !stats.tokensMissingCalls && stats.tokens.total > 0;
          samples.push({ ...sample, read, active, exact: answer === expected, ms, calls: calls.length, tokens: stats.tokens, cost: stats.cost,
            initial: before.usedTokens, final: after.usedTokens, categories: after.categories, compaction: state.compactionBoundaries });
        } catch (error) {
          samples.push({ ...sample, error: error instanceof Error ? error.name : "unknown" });
          console.error(`${arm} case ${index + 1} failed: ${error instanceof Error ? error.name : "unknown"}`);
        } finally { await client.stop(); }
      }
    }
  } finally { await broker.close(); storage.close(); }
  const ok = samples.length === arms.length * cases.length && samples.every(sample => sample.correct);
  console.log(JSON.stringify({ ok, version, bun: Bun.version, baseline, model, effort: "medium", samples }, null, 2));
  if (!ok) process.exitCode = 1;
} finally { await rm(temp, { recursive: true, force: true }); }
