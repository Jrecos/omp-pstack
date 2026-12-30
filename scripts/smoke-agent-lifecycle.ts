import type { AgentSession as Session } from "@oh-my-pi/pi-coding-agent";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (import.meta.main) {
  const home = mkdtempSync(join(tmpdir(), "pstack-lifecycle-"));
  try {
    const cwd = join(home, "project");
    mkdirSync(cwd);
    // Isolate paths and credentials before the SDK caches its process-wide defaults.
    const child = spawnSync(process.execPath, ["--no-env-file", "-e", `await (await import(${JSON.stringify(import.meta.path)})).probe()`], {
      cwd, stdio: "inherit", timeout: 30_000, killSignal: "SIGKILL",
      env: { PATH: process.env.PATH, HOME: home, TMPDIR: home, PI_CODING_AGENT_DIR: join(home, ".omp", "agent"),
        PI_AI_CODEX_CLIENT_VERSION: "0.172.0", GIT_CONFIG_NOSYSTEM: "1", CI: "1" },
    });
    if (child.error) throw child.error;
    assert.equal(child.status, 0, `Lifecycle probe failed (${child.signal ?? child.status})`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

export async function probe() {
  const cwd = process.cwd();
  const agentDir = process.env.PI_CODING_AGENT_DIR!;
  assert.equal(cwd, join(process.env.HOME!, "project"));
  let attempts = 0;
  const reject = () => {
    attempts++;
    throw new Error("Lifecycle smoke forbids network, credentials and model dispatch");
  };
  globalThis.fetch = Object.assign(async () => reject(), { preconnect: reject });
  const { AgentRegistry, AuthStorage, createAgentSession, ModelRegistry, SessionManager, Settings } = await import("@oh-my-pi/pi-coding-agent");
  const { AgentLifecycleManager } = await import("@oh-my-pi/pi-coding-agent/registry/agent-lifecycle");
  const { cfgTaskMaxIdleAgents } = await import("@oh-my-pi/pi-coding-agent/task/settings");
  const { lookup } = await import("@oh-my-pi/pi-coding-agent/config/registry");
  assert.equal(lookup("wait.watchdog"), undefined);
  assert.equal(lookup("wait.idleTimeout")?.default, "ladder");
  const settings = Settings.isolated({ "task.maxIdleAgents": 1, "memory.backend": "off", "autolearn.enabled": false,
    "startup.checkUpdate": false, "startup.setupWizard": false });
  const maxIdleAgents = cfgTaskMaxIdleAgents.get(settings);
  assert.equal(maxIdleAgents, 1);
  const agentRegistry = new AgentRegistry();
  const lifecycle = new AgentLifecycleManager(agentRegistry);
  const authStorage = await AuthStorage.create(":memory:");
  const modelRegistry = new ModelRegistry(authStorage, join(agentDir, "models.yml"), { ignoreLocalModelConfig: true, fetch });
  // Without explicit catalog metadata the SDK probes local model providers on cold start.
  const model = modelRegistry.getAll().find(item => item.provider === "openai-codex" && item.id === "gpt-6.3-astra");
  assert(model, "Missing bundled Astra metadata");
  const skillDir = join(cwd, ".omp", "skills", "lifecycle");
  const ruleDir = join(cwd, ".omp", "rules");
  mkdirSync(skillDir, { recursive: true });
  mkdirSync(ruleDir, { recursive: true });
  function revision(version: number) {
    writeFileSync(join(skillDir, "SKILL.md"), `---\nname: lifecycle\ndescription: lifecycle-skill-${version}\n---\nProbe\n`);
    writeFileSync(join(ruleDir, "lifecycle.md"), `---\nalwaysApply: true\n---\nlifecycle-rule-${version}\n`);
  }
  function check(session: Session, version: number) {
    assert.equal(session.skills.find(skill => skill.name === "lifecycle")?.description, `lifecycle-skill-${version}`);
    assert(session.systemPrompt.join("\n").includes(`lifecycle-rule-${version}`), `Missing rule ${version}`);
  }
  async function open(agentId: string, parent?: Session) {
    const sessionManager = SessionManager.create(cwd, join(agentDir, "sessions", agentId));
    const { session } = await createAgentSession({
      cwd, agentDir, agentRegistry, agentId, authStorage, modelRegistry, model, settings, sessionManager,
      ...(parent && { parentAgentId: "Main", parentTaskPrefix: agentId, taskDepth: 1, ...await parent.inheritableContext(),
        inheritContext: context => context }),
      extensions: [], disableExtensionDiscovery: true, preloadedCustomToolPaths: [], toolNames: [],
      enableMCP: false, enableLsp: false, enableIrc: false, skipPythonPreflight: true, cacheWarming: "off",
      autoTitle: false, hasUI: false, deferInteractiveStartupWork: true, getApiKey: reject, onFirstChatDispatch: reject,
    });
    if (parent) {
      sessionManager.appendCustomEntry("lifecycle-probe", agentId);
      await sessionManager.ensureOnDisk();
      await sessionManager.flush();
      assert(agentRegistry.setStatus(agentId, "idle", session));
      lifecycle.adopt(agentId, { idleTtlMs: 0, maxIdleAgents }, session);
    }
    return session;
  }
  let main: Session | undefined;
  try {
    revision(1);
    main = await open("Main");
    const first = await open("First", main);
    assert.equal(agentRegistry.get("First")?.status, "idle");
    check(first, 1);
    revision(2);
    await main.reloadContext();
    check(main, 2);
    check(first, 1);
    assert.deepEqual(await main.reloadSubagents(), { reloaded: 1, changed: 1, failed: [] });
    check(first, 2);
    const parked = Promise.withResolvers<void>();
    const unsubscribe = agentRegistry.onChange(({ ref }) => {
      if (ref.id === "First" && ref.status === "parked") parked.resolve();
    });
    const second = await open("Second", main);
    await parked.promise;
    unsubscribe();
    assert.equal(agentRegistry.get("First")?.session, null);
    const transcript = agentRegistry.get("First")?.sessionFile;
    assert(transcript && (await Bun.file(transcript).text()).includes("lifecycle-probe"), "Missing parked transcript");
    assert.equal(agentRegistry.get("Second")?.status, "idle");
    assert.equal(agentRegistry.get("Second")?.session, second);
    revision(3);
    await main.reloadContext();
    const tree = await main.reloadSubagents();
    assert.deepEqual(tree, { reloaded: 1, changed: 1, failed: [] });
    check(second, 3);
    assert.equal(agentRegistry.get("First")?.status, "parked");
    assert.equal(attempts, 0, "Unexpected network, credential or model access");
    console.log(JSON.stringify({ maxIdleAgents, parked: "First", refreshed: "Second", tree, waitIdleTimeout: "ladder", watchdog: false, attempts }));
  } finally {
    await lifecycle.dispose();
    await main?.dispose();
    authStorage.close();
  }
}
