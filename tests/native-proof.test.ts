import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkNativeFixtureProofs } from "../scripts/check-content.ts";
import { manifestDigest } from "../scripts/manifest-digest.ts";
import { createReleaseFixture } from "./fixtures/release-fixture.ts";

type Name = "capabilities" | "models";
const temporary: string[] = [];
afterEach(async () => {
  await Promise.all(temporary.splice(0).map(path => rm(path, { recursive: true, force: true })));
});
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

const runtimeInputs = ["src/extension.ts", "src/models.ts", "src/mode.ts", "src/history.ts", "src/install.ts", "src/speckit.ts", "skills/setup-pstack/SKILL.md"];
const capabilities = await Bun.file(join(import.meta.dir, "../proofs/native-capabilities.json")).json();
const models = await Bun.file(join(import.meta.dir, "../proofs/native-models.json")).json();
const pin = capabilities.expectedVersion;
const sdkInputs = [
  ...["pi-coding-agent", "pi-agent-core", "pi-ai", "pi-catalog", "pi-tui", "pi-utils", "pi-natives"].map(pkg => `sdk/${pkg}/package.json`),
  "sdk/pi-coding-agent/src/sdk.ts",
];

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "native-proof-"));
  temporary.push(directory);
  const root = join(directory, "repo");
  const sources: Record<string, string> = {
    "package.json": JSON.stringify({ version: "1.7.0", dependencies: { "@oh-my-pi/pi-coding-agent": pin }, scripts: { test: "bun test" }, metadata: { version: "nested" } }, null, 2),
    "bun.lock": "fixture dependency lock\n",
    "scripts/smoke-native-capabilities.ts": "export const capabilities = true;\n",
    "scripts/smoke-models.ts": "export const models = true;\n",
    "scripts/manifest-digest.ts": "export const digest = true;\n",
    ...Object.fromEntries(runtimeInputs.map(path => [path, `fixture for ${path}\n`])),
    ...Object.fromEntries(sdkInputs.map(path => [path.replace(/^sdk\//, "node_modules/@oh-my-pi/"),
      path.endsWith("/package.json") ? JSON.stringify({ name: `@oh-my-pi/${path.split("/")[1]}`, version: pin }) : `fixture for ${path}\n`])),
  };
  for (const [path, contents] of Object.entries(sources)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), contents);
  }
  const sdkPath = "sdk/pi-coding-agent/src/sdk.ts";
  const sdkHash = hash(sources["node_modules/@oh-my-pi/pi-coding-agent/src/sdk.ts"]!);
  const proofs: Record<Name, Record<string, unknown>> = {
    capabilities: {
      ...structuredClone(capabilities),
      producerInputs: Object.fromEntries([
        ...["package.json", "bun.lock", "scripts/manifest-digest.ts", "scripts/smoke-native-capabilities.ts"].map(path => [path, path === "package.json" ? manifestDigest(sources[path]!) : hash(sources[path]!)]),
        ...sdkInputs.map(path => [path, hash(sources[path.replace(/^sdk\//, "node_modules/@oh-my-pi/")]!)]),
      ]),
    },
    models: {
      modelCoverage: "distinct-models",
      ...structuredClone(models),
      producerInputs: ["package.json", "bun.lock", "scripts/manifest-digest.ts", "scripts/smoke-models.ts", ...runtimeInputs]
        .map(path => ({ path, sha256: path === "package.json" ? manifestDigest(sources[path]!) : hash(sources[path]!) })),
    },
  };
  proofs.capabilities.producerDigest = hash(Object.entries(proofs.capabilities.producerInputs as Record<string, string>)
    .sort(([a], [b]) => a.localeCompare(b)).map(([path, digest]) => `${path}\0${digest}\n`).join(""));
  await mkdir(join(root, "proofs"));
  const save = async (name: Name) => writeFile(join(root, `proofs/native-${name}.json`), JSON.stringify(proofs[name]));
  await save("capabilities");
  await save("models");
  const outside = join(directory, "private.ts");
  await writeFile(outside, sources["node_modules/@oh-my-pi/pi-coding-agent/src/sdk.ts"]!);
  return { root, proofs, save, outside, sdkPath, sdkHash, sources };
}

describe("native fixture execution evidence", () => {
  test.each(["capabilities", "models"] as const)("%s rejects a fresh but unobserved success", async name => {
    const fx = await fixture();
    expect(await checkNativeFixtureProofs(fx.root)).toEqual([]);
    const { ok, fixtureOnly, expectedVersion, sdkVersion, producerInputs, producerDigest } = fx.proofs[name];
    fx.proofs[name] = { ok, fixtureOnly, expectedVersion, sdkVersion, producerInputs, producerDigest };
    await fx.save(name);
    expect(await checkNativeFixtureProofs(fx.root)).toContainEqual(expect.stringContaining(`${name}.json: [evidence]`));
  });

  test("capabilities reject contradictory observations even with passing summaries", async () => {
    const fx = await fixture();
    expect(await checkNativeFixtureProofs(fx.root)).toEqual([]);
    const baseline = fx.proofs.capabilities;
    for (const mutate of [
      p => p.host.actualVersion = "0.0.0",
      p => p.host.versionCommand.code = 1,
      p => p.host.versionCommand.stdout = "omp/0.0.0",
      p => p.producerDigest = "0".repeat(64),
      p => p.proposals[0].subcapabilities[1].status = "deferred",
      p => p.sdkPackages["pi-ai"].version = "0.0.0",
      p => p.requestGuards.credentialRequests++,
      p => p.privacy.realHistoriesRead = true,
      p => p.cleanupErrors.push("failed"),
      p => p.checks = {},
      p => p.proposals = [],
      p => p.proposals[0] = null,
      p => p.proposals[1].subcapabilities[0].checks = { fourSessionBoundGates: true },
      p => p.proposals[1].subcapabilities[0].raw.rows.pop(),
      p => p.proposals[1].subcapabilities[0].raw.rows[0].schema.properties.tasks.items.properties.model = {},
      p => p.proposals[2].subcapabilities[0].raw.rows[0].schemaSha256 = "f".repeat(64),
      p => p.proposals[2].subcapabilities[0].raw = {},
      p => p.proposals[3].subcapabilities[0].errors.push("failed"),
      p => p.proposals[4].subcapabilities[0].raw.accepted = false,
      p => p.proposals[5].status = "passed",
      p => p.proposals[5].subcapabilities[0].status = "passed",
      p => p.proposals[6].subcapabilities[0].raw.refusals[0].code = 0,
      p => p.proposals[7].subcapabilities[0].checks.divergenceForks = false,
      p => p.proposals[8].subcapabilities[0].raw.diffMismatch = null,
      p => p.proposals[9].subcapabilities[0].raw.samples = [],
      p => p.proposals[9].subcapabilities[0].raw.unstage.isError = true,
      p => p.proposals[9].subcapabilities[0].raw.unstage.details.exitCode = 1,
      p => p.proposals[9].subcapabilities[0].raw.samples[0].result.isError = true,
      p => p.proposals[9].subcapabilities[0].raw.samples[0].result.details.exitCode = 1,
      p => p.proposals[9].subcapabilities[0].raw.samples[0].result.details.trace.status = 1,
      p => p.proposals[9].subcapabilities[0].raw.samples[6].result.content[0].text = "unrelated failure",
      p => {
        for (const sample of p.proposals[9].subcapabilities[0].raw.samples) {
          if (sample.command === "git restore tracked.txt") sample.command = sample.result.details.trace.script = "git status";
        }
      },
    ] as ((p: typeof capabilities) => unknown)[]) {
      const proof = fx.proofs.capabilities = structuredClone(baseline);
      mutate(proof);
      await fx.save("capabilities");
      expect(await checkNativeFixtureProofs(fx.root), String(mutate)).toContainEqual(expect.stringContaining("capabilities.json: [evidence]"));
    }
  });

  test.each([true, false])("both rounds must follow the declared parent identities (same model %s)", async same => {
    const fx = await fixture();
    const proof: typeof models = fx.proofs.models;
    const { first } = proof.models;
    proof.models.second = same ? first : { ...first, id: `${first.id}-second` };
    const parent = `${first.provider}/${first.id}`;
    const second = `${first.provider}/${proof.models.second.id}`;
    proof.modelCoverage = same ? "same-model" : "distinct-models";
    proof.limits = same ? ["Same-model replay only. Parent model switching was not exercised."] : ["Authenticated fixture only."];
    proof.recommendedRule = proof.recommendedRule.replace(/^pool: .+$/m, `pool: ${same ? parent : `${parent}, ${second}`}, inherit-parent, auto`);
    proof.nativeBatches[0][2].resolvedModel = second;
    for (const result of [...proof.nativeBatches[2], ...proof.nativeBatches[3]]) result.resolvedModel = second;
    await fx.save("models");
    expect(await checkNativeFixtureProofs(fx.root)).toEqual([]);
    if (same) proof.limits = ["Authenticated fixture only."];
    else proof.nativeBatches[3][0].resolvedModel = parent;
    await fx.save("models");
    expect(await checkNativeFixtureProofs(fx.root)).toContainEqual(expect.stringContaining("models.json: [evidence]"));
  });

  test("models require both literal rounds and actual patch effects", async () => {
    const fx = await fixture();
    expect(await checkNativeFixtureProofs(fx.root)).toEqual([]);
    const baseline = fx.proofs.models;
    for (const mutate of [
      p => p.cancellationUnchanged = false,
      p => p.modelCoverage = "unknown",
      p => p.models.first = null,
      p => p.recommendedRule = p.recommendedRule.match(/^pool: .+$/m)[0],
      p => p.recommendedRule = p.recommendedRule.replace(/^bug-fix: .+$/m, ""),
      p => p.recommendedRule = p.recommendedRule.replace(/^pool: .+$/m, "$&, other/model"),
      p => p.recommendedRule = p.recommendedRule.replace(/^(pool: .+), auto$/m, "$1"),
      p => p.recommendedRule = p.recommendedRule.replace(/^bug-fix: .+$/m, "bug-fix: other/model:high"),
      p => p.recommendedRule = p.recommendedRule.replace(/:high/g, ":medium"),
      p => p.recommendedRule = p.recommendedRule.replace(/^([^#:\n]+): .*:high.*$/gm, "$1: auto"),
      p => p.nativeBatches = [],
      p => p.nativeBatches[0][0] = null,
      p => p.nativeBatches[0][1].exitCode = 1,
      p => p.nativeBatches[0][1].error = "failed",
      p => p.nativeBatches[0][2].resolvedModel = "other/model:high",
      p => p.nativeBatches[1][0].output += "\n",
      p => p.nativeBatches[2].pop(),
      p => p.nativeBatches[3][0].resolvedModel += ":fake",
      p => p.nativeBatches[4][0].exitCode = "0",
      p => p.nativeBatches[5][0].agent = "different",
      p => p.isolationCases = [],
      p => p.isolationCases[0].parentTools.push("write"),
      p => p.isolationCases[0].parentTools.push("bash"),
      p => p.isolationCases[0].parentTools.splice(p.isolationCases[0].parentTools.indexOf("wait"), 1),
      p => p.isolationCases[0].independentlyApplied = false,
      p => p.isolationCases[0].parentMarkerPresent = true,
      p => p.isolationCases[0].retainedPatch.bytes = 0,
      p => p.isolationCases[0].retainedPatch.sha256 = "not-a-digest",
      p => p.isolationCases[0].parentModel.api = "not-the-parent-api",
      p => p.isolationCases[0].elapsedMs = -1,
      p => p.isolationCases[0].result.exitCode = 1,
      p => p.isolationCases[1].result.hasRootChanges = false,
      p => p.isolationCases[1].verifiedBytes = p.isolationCases[1].expectedBytes = "wrong",
      p => p.isolationCases[1].schema.modelOverridePresent = true,
      p => p.isolationCases[1].settings["task.isolation.apply"] = false,
    ] as ((p: typeof models) => unknown)[]) {
      const proof = fx.proofs.models = structuredClone(baseline);
      mutate(proof);
      await fx.save("models");
      expect(await checkNativeFixtureProofs(fx.root), String(mutate)).toContainEqual(expect.stringContaining("models.json: [evidence]"));
    }
  });
});

describe("native fixture listed-input freshness", () => {
  test("two actual releases and an idempotent retry keep native proofs fresh in fresh release trees", async () => {
    const fx = await fixture();
    const release = createReleaseFixture({ files: {
      ...fx.sources,
      ...Object.fromEntries(Object.entries(fx.proofs).map(([name, proof]) => [`proofs/native-${name}.json`, JSON.stringify(proof)])),
    } });
    try {
      release.pushAnnotatedTag("v1.7.0", JSON.stringify({
        schema: "omp-pstack.release/1", version: "1.7.0", tag: "v1.7.0", bump: "minor",
        pr: { number: 7, title: "feat: previous release", mergeCommitSha: release.tagCommit("main") },
        notes: "previous release\n", createdAt: "2026-10-01T00:00:00.000Z",
      }));
      for (const [number, title, version] of [[8, "fix: version-stable proofs", "1.7.1"], [9, "feat: next release", "1.8.0"]] as const) {
        release.mergePullRequest({ number, title });
        const run = release.run({ PR_NUMBER: String(number) });
        expect({ status: run.status, stderr: run.stderr }).toEqual({ status: 0, stderr: "" });
        expect(release.packageVersionAt(`v${version}`)).toBe(version);
        expect(await checkNativeFixtureProofs(release.treeAt(`v${version}`))).toEqual([]);
      }
      const commit = release.tagCommit("v1.8.0");
      expect(release.run({ PR_NUMBER: "9" }).status).toBe(0);
      expect(release.tags()).toEqual(["v1.7.0", "v1.7.1", "v1.8.0"]);
      expect(release.tagCommit("v1.8.0")).toBe(commit);
      expect(await checkNativeFixtureProofs(release.treeAt("main"))).toEqual([]);
    } finally { release.cleanup(); }
  });

  test.each(["dependencies", "scripts", "metadata"] as const)("version changes stay fresh but a real %s change fails", async field => {
    const fx = await fixture();
    const manifest = JSON.parse(fx.sources["package.json"]!);
    for (const version of ["1.7.0", "1.7.1", "1.8.0"]) {
      await writeFile(join(fx.root, "package.json"), JSON.stringify({ ...manifest, version }, null, 2));
      expect(await checkNativeFixtureProofs(fx.root)).toEqual([]);
    }
    manifest[field][field === "metadata" ? "version" : field === "scripts" ? "test" : "@oh-my-pi/pi-coding-agent"] = "changed";
    await writeFile(join(fx.root, "package.json"), JSON.stringify(manifest));
    const errors = await checkNativeFixtureProofs(fx.root);
    for (const name of ["capabilities", "models"]) {
      expect(errors.some(error => error.includes(`native-${name}.json`) && error.includes("[hash]") && error.includes("package.json"))).toBe(true);
    }
  });

  test("changing the shared digest source invalidates both proofs", async () => {
    const fx = await fixture();
    expect(await checkNativeFixtureProofs(fx.root)).toEqual([]);
    await writeFile(join(fx.root, "scripts/manifest-digest.ts"), "changed digest\n");
    const errors = await checkNativeFixtureProofs(fx.root);
    for (const name of ["capabilities", "models"]) {
      expect(errors.some(error => error.includes(`native-${name}.json`) && error.includes("[hash]"))).toBe(true);
    }
  });

  test.each(["null", "[]", "42", "\"manifest\"", "{broken"])("rejects malformed manifest %s at the boundary", async contents => {
    const fx = await fixture();
    expect(await checkNativeFixtureProofs(fx.root)).toEqual([]);
    await writeFile(join(fx.root, "package.json"), contents);
    expect(() => manifestDigest(contents)).toThrow();
    const errors = await checkNativeFixtureProofs(fx.root);
    for (const name of ["capabilities", "models"]) {
      expect(errors.some(error => error.includes(`native-${name}.json`) && error.includes("[input]") && error.includes("package.json"))).toBe(true);
    }
  });

  test("current inputs pass without a host binary, credentials, or a full SDK tree, then a changed SDK input fails", async () => {
    const fx = await fixture();
    expect(await checkNativeFixtureProofs(fx.root)).toEqual([]);
    await writeFile(join(fx.root, "node_modules/@oh-my-pi/pi-coding-agent/src/sdk.ts"), "changed SDK source\n");
    const errors = await checkNativeFixtureProofs(fx.root);
    expect(errors.some(error => error.includes("native-capabilities.json") && error.includes("[hash]"))).toBe(true);
    expect(errors.some(error => error.includes("native-models.json"))).toBe(false);
  });

  test.each(["capabilities", "models"] as const)("%s binds the lock and its own producer", async name => {
    const fx = await fixture();
    expect(await checkNativeFixtureProofs(fx.root)).toEqual([]);
    const producer = name === "models" ? "scripts/smoke-models.ts" : "scripts/smoke-native-capabilities.ts";
    await writeFile(join(fx.root, producer), "changed producer\n");
    expect((await checkNativeFixtureProofs(fx.root)).some(error => error.includes(`native-${name}.json`) && error.includes("[hash]"))).toBe(true);
    await writeFile(join(fx.root, "bun.lock"), "changed lock\n");
    const errors = await checkNativeFixtureProofs(fx.root);
    for (const proof of ["capabilities", "models"]) {
      expect(errors.some(error => error.includes(`native-${proof}.json`) && error.includes("bun.lock") && error.includes("[hash]"))).toBe(true);
    }
  });

  test.each(runtimeInputs)("models binds %s", async path => {
    const fx = await fixture();
    expect(await checkNativeFixtureProofs(fx.root)).toEqual([]);
    await writeFile(join(fx.root, path), "changed plugin source\n");
    expect((await checkNativeFixtureProofs(fx.root)).some(error => error.includes("native-models.json") && error.includes("[hash]"))).toBe(true);
  });

  test("missing required entries and duplicate array entries fail before hashing", async () => {
    const fx = await fixture();
    expect(await checkNativeFixtureProofs(fx.root)).toEqual([]);
    delete (fx.proofs.capabilities.producerInputs as Record<string, string>)["bun.lock"];
    const inputs = fx.proofs.models.producerInputs as { path: string; sha256: string }[];
    inputs.push({ ...inputs[0]! });
    await fx.save("capabilities");
    await fx.save("models");
    const errors = await checkNativeFixtureProofs(fx.root);
    for (const name of ["capabilities", "models"]) {
      expect(errors.some(error => error.includes(`native-${name}.json`) && error.includes("[inputs]"))).toBe(true);
    }
    expect(errors.some(error => error.includes("[hash]"))).toBe(false);
  });

  test.each(["capabilities", "models"] as const)("%s rejects malformed SHA256", async name => {
    const fx = await fixture();
    expect(await checkNativeFixtureProofs(fx.root)).toEqual([]);
    if (name === "capabilities") (fx.proofs[name].producerInputs as Record<string, string>)["bun.lock"] = "not-a-sha";
    else (fx.proofs[name].producerInputs as { path: string; sha256: string }[])[0]!.sha256 = "not-a-sha";
    await fx.save(name);
    expect((await checkNativeFixtureProofs(fx.root)).some(error => error.includes(`native-${name}.json`) && error.includes("[inputs]"))).toBe(true);
  });

  test.each(["/tmp/private.ts", "../private.ts", "sdk/pi-coding-agent/../../private.ts", "sdk/pi-coding-agent//src/sdk.ts", "sdk/pi-coding-agent/src/../sdk.ts", "sdk/pi-coding-agent/src\\sdk.ts", "sdk/unexpected/src/sdk.ts", "sdk/pi-coding-agent/auth.json", "src/private.ts"])("rejects an unsafe or outside-source label %s", async path => {
    const fx = await fixture();
    expect(await checkNativeFixtureProofs(fx.root)).toEqual([]);
    (fx.proofs.capabilities.producerInputs as Record<string, string>)[path] = fx.sdkHash;
    (fx.proofs.models.producerInputs as { path: string; sha256: string }[]).push({ path, sha256: fx.sdkHash });
    await fx.save("capabilities");
    await fx.save("models");
    const errors = await checkNativeFixtureProofs(fx.root);
    for (const name of ["capabilities", "models"]) {
      expect(errors.some(error => error.includes(`native-${name}.json`) && error.includes("[path]"))).toBe(true);
    }
    expect(errors.some(error => error.includes("[hash]") || error.includes("[input]"))).toBe(false);
  });

  test("allowed SDK labels cannot read a symlink outside the package", async () => {
    const fx = await fixture();
    expect(await checkNativeFixtureProofs(fx.root)).toEqual([]);
    const source = join(fx.root, "node_modules/@oh-my-pi/pi-coding-agent/src/sdk.ts");
    await rm(source);
    await symlink(fx.outside, source);
    const errors = await checkNativeFixtureProofs(fx.root);
    expect(errors.some(error => error.includes("[path]"))).toBe(true);
    expect(errors.some(error => error.includes("[hash]") || error.includes("[input]"))).toBe(false);
  });

  test("a listed source missing on disk fails", async () => {
    const fx = await fixture();
    expect(await checkNativeFixtureProofs(fx.root)).toEqual([]);
    await rm(join(fx.root, "src/mode.ts"));
    expect((await checkNativeFixtureProofs(fx.root)).some(error => error.includes("native-models.json") && error.includes("[input]"))).toBe(true);
  });

  test("local required inputs cannot read a symlink outside the repository", async () => {
    const fx = await fixture();
    expect(await checkNativeFixtureProofs(fx.root)).toEqual([]);
    const source = join(fx.root, "src/mode.ts");
    await rm(source);
    await symlink(fx.outside, source);
    const errors = await checkNativeFixtureProofs(fx.root);
    expect(errors.some(error => error.includes("native-models.json") && error.includes("[path]"))).toBe(true);
    expect(errors.some(error => error.includes("[hash]") || error.includes("[input]"))).toBe(false);
  });

  test("a current package hash does not allow a non-exact SDK pin", async () => {
    const fx = await fixture();
    expect(await checkNativeFixtureProofs(fx.root)).toEqual([]);
    const contents = JSON.stringify({ dependencies: { "@oh-my-pi/pi-coding-agent": "^18.10.2" } });
    await writeFile(join(fx.root, "package.json"), contents);
    (fx.proofs.capabilities.producerInputs as Record<string, string>)["package.json"] = manifestDigest(contents);
    const inputs = fx.proofs.models.producerInputs as { path: string; sha256: string }[];
    inputs.find(input => input.path === "package.json")!.sha256 = manifestDigest(contents);
    await fx.save("capabilities");
    await fx.save("models");
    const errors = await checkNativeFixtureProofs(fx.root);
    for (const name of ["capabilities", "models"]) {
      expect(errors.some(error => error.includes(`native-${name}.json`) && error.includes("[version]"))).toBe(true);
    }
    expect(errors.some(error => error.includes("[hash]"))).toBe(false);
  });

  test.each(["capabilities", "models"] as const)("%s rejects non-success, non-fixture, wrong-version, and wrong-format reports", async name => {
    const fx = await fixture();
    expect(await checkNativeFixtureProofs(fx.root)).toEqual([]);
    for (const field of ["ok", "fixtureOnly"]) {
      fx.proofs[name][field] = false;
      await fx.save(name);
      expect((await checkNativeFixtureProofs(fx.root)).some(error => error.includes(`native-${name}.json`) && error.includes("[status]"))).toBe(true);
      fx.proofs[name][field] = true;
    }
    const version = name === "models" ? "sdkVersion" : "expectedVersion";
    fx.proofs[name][version] = "18.10.1";
    await fx.save(name);
    expect((await checkNativeFixtureProofs(fx.root)).some(error => error.includes(`native-${name}.json`) && error.includes("[version]"))).toBe(true);
    fx.proofs[name][version] = pin;
    fx.proofs[name].producerInputs = name === "models" ? {} : [];
    await fx.save(name);
    expect((await checkNativeFixtureProofs(fx.root)).some(error => error.includes(`native-${name}.json`) && error.includes("[inputs]"))).toBe(true);
    for (const contents of ["null", "[]", "{broken"]) {
      await writeFile(join(fx.root, `proofs/native-${name}.json`), contents);
      expect((await checkNativeFixtureProofs(fx.root)).some(error => error.includes(`native-${name}.json`) && error.includes("[shape]"))).toBe(true);
    }
    await rm(join(fx.root, `proofs/native-${name}.json`));
    expect((await checkNativeFixtureProofs(fx.root)).some(error => error.includes(`native-${name}.json`) && error.includes("[shape]"))).toBe(true);
  });
});
