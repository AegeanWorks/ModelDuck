import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import { TuneScheduler, laneFromProfile } from "../src/tune-scheduler.js";

test("the lane reader tolerates a profile saved with a UTF-8 BOM (ADR-139)", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "modelduck-lane-bom-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(dir, "smol.json"),
    `\uFEFF${JSON.stringify({ device: { settings: { gpuBackend: "vulkan" } } })}`,
  );
  assert.equal(await laneFromProfile(dir, { profileId: "smol" }), "gpu", "a BOM silently sent a GPU tune to the CPU lane");
  assert.equal(await laneFromProfile(null, { profileId: "smol" }), "cpu");
  assert.equal(await laneFromProfile(dir, { profileId: "absent" }), "cpu");
});

/** A fake spawner: every child stays running until the test ends it. */
function spawner() {
  const children = [];
  const spawnImpl = (_command, args) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.args = args;
    child.killed = false;
    child.kill = () => {
      child.killed = true;
      setImmediate(() => child.emit("close", null, "SIGTERM"));
      return true;
    };
    child.finish = (code = 0, events = []) => {
      for (const event of events) child.stdout.write(`${JSON.stringify(event)}\n`);
      setImmediate(() => child.emit("close", code, null));
    };
    children.push(child);
    return child;
  };
  return { spawnImpl, children };
}

const value = (args, flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : null);
const tick = () => new Promise((resolve) => setImmediate(resolve));
const settle = async () => {
  for (let index = 0; index < 5; index += 1) await tick();
};
// Fixed sleeps flake under parallel load (16 test shards share the machine):
// poll for the expected state instead of hoping a timer was long enough.
async function waitFor(condition, { timeoutMs = 5000, intervalMs = 10 } = {}) {
  const started = Date.now();
  for (;;) {
    try {
      if (await condition()) return true;
    } catch {
      // The state is not observable yet; keep polling.
    }
    if (Date.now() - started > timeoutMs) return false;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}
const MODELS = [
  { id: "a", fileName: "smol.gguf", profileId: "smol", name: "Smol" },
  { id: "b", fileName: "qwen.gguf", profileId: "qwen", name: "Qwen" },
  { id: "c", fileName: "coder.gguf", profileId: "coder", name: "Coder" },
  { id: "d", fileName: "phi.gguf", profileId: "phi", name: "Phi" },
];
const GPU = new Set(["qwen", "coder", "phi"]);

function scheduler(spawn, { lanes = { cpu: 1, gpu: 2 } } = {}) {
  return new TuneScheduler({
    homeDir: "home",
    modelsDir: "models",
    scriptPath: "tune-run.mjs",
    spawnImpl: spawn.spawnImpl,
    readLanes: async () => lanes,
    readLane: async (model) => (GPU.has(model.profileId) ? "gpu" : "cpu"),
    logger: { warn() {} },
  });
}

async function finishProbes(spawn) {
  for (let index = 0; index < MODELS.length; index += 1) {
    await settle();
    const running = spawn.children.filter((child) => !child.done);
    assert.equal(running.length, 1, "device probes run one at a time");
    assert.equal(value(running[0].args, "--stages"), "device");
    running[0].done = true;
    running[0].finish(0);
  }
  await settle();
}

test("device probes run one at a time, then tunes run in 1 CPU + 2 GPU lanes", async () => {
  const spawn = spawner();
  const runner = scheduler(spawn);
  runner.start({ models: MODELS });
  await finishProbes(spawn);
  const tunes = spawn.children.filter((child) => value(child.args, "--stages") !== "device");
  assert.deepEqual(tunes.map((child) => value(child.args, "--model")).sort(), ["coder.gguf", "qwen.gguf", "smol.gguf"], "Smol on the CPU, two GPU models; Phi waits");
  assert.equal(value(tunes[0].args, "--stages"), "quality,speed,sampling,prompt");
  const job = runner.get();
  assert.equal(job.items.find((item) => item.profileId === "phi").status, "queued");
  assert.equal(job.items.find((item) => item.profileId === "smol").lane, "cpu");

  tunes.find((child) => value(child.args, "--model") === "qwen.gguf").finish(0, [{ type: "complete", phase: "tune" }]);
  await settle();
  assert.ok(spawn.children.some((child) => value(child.args, "--model") === "phi.gguf" && value(child.args, "--stages") !== "device"), "Phi takes the freed GPU lane");
  for (const child of spawn.children.filter((item) => !item.done && value(item.args, "--stages") !== "device")) child.finish(0);
  await settle();
  for (const child of spawn.children.filter((item) => value(item.args, "--model") === "phi.gguf" && value(item.args, "--stages") !== "device")) child.finish(0);
  await settle();
  assert.equal(runner.get().status, "complete");
  assert.deepEqual(runner.get().items.map((item) => `${item.profileId}:${item.status}`), ["smol:done", "qwen:done", "coder:done", "phi:done"]);
});

test("with no GPU lanes, GPU models wait for the CPU lane", async () => {
  const spawn = spawner();
  const runner = scheduler(spawn, { lanes: { cpu: 1, gpu: 0 } });
  runner.start({ models: MODELS });
  await finishProbes(spawn);
  const tunes = spawn.children.filter((child) => value(child.args, "--stages") !== "device");
  assert.equal(tunes.length, 1, "one tune at a time");
});

test("force goes only to a model's first run, so its tune resumes from the fresh probe", async () => {
  const spawn = spawner();
  const runner = scheduler(spawn);
  runner.start({ models: MODELS.slice(0, 1), force: true, tasks: ["code"] });
  await settle();
  assert.ok(spawn.children[0].args.includes("--force"));
  spawn.children[0].done = true;
  spawn.children[0].finish(0);
  await settle();
  assert.equal(spawn.children[1].args.includes("--force"), false);
  assert.equal(value(spawn.children[1].args, "--tasks"), "code");
  assert.equal(value(spawn.children[1].args, "--home"), "home");
});

test("only the chosen stages run; without the device stage there are no probes", async () => {
  const spawn = spawner();
  const runner = scheduler(spawn);
  runner.start({ models: MODELS.slice(0, 2), stages: ["sampling"] });
  await settle();
  assert.deepEqual(spawn.children.map((child) => value(child.args, "--stages")), ["sampling", "sampling"]);
});

test("a model that was already tuned is reported as skipped, and a failure is kept with its reason", async () => {
  const spawn = spawner();
  const runner = scheduler(spawn);
  runner.start({ models: MODELS.slice(0, 2), stages: ["quality"] });
  await settle();
  spawn.children[0].finish(0, [{ type: "complete", phase: "tune", skipped: true }]);
  spawn.children[1].stderr.write("That model is not installed\n");
  spawn.children[1].finish(1);
  await settle();
  const items = runner.get().items;
  assert.equal(items[0].status, "skipped");
  assert.equal(items[1].status, "failed");
  assert.match(items[1].error, /not installed/);
  assert.equal(runner.get().status, "complete");
});

test("cancelling stops every running tune and queues nothing more", async () => {
  const spawn = spawner();
  const runner = scheduler(spawn);
  runner.start({ models: MODELS, stages: ["quality"] });
  await settle();
  const running = spawn.children.length;
  runner.cancel();
  await settle();
  assert.ok(spawn.children.every((child) => child.killed));
  assert.equal(spawn.children.length, running);
  assert.equal(runner.get().status, "cancelled");
});

test("a quick pass saves the first rung and then continues on the full rungs", async () => {
  const spawn = spawner();
  const runner = scheduler(spawn);
  runner.start({ models: MODELS.slice(0, 1), stages: ["quality"], quick: true, guard: true });
  await settle();
  const quick = spawn.children[0];
  assert.ok(quick.args.includes("--quick"));
  assert.ok(quick.args.includes("--guard"));
  quick.finish(0, [{ type: "complete", phase: "tune" }]);
  await settle();
  const full = spawn.children[1];
  assert.ok(full, "the full continuation starts after the quick pass");
  assert.ok(full.args.includes("--continue"));
  assert.equal(full.args.includes("--quick"), false);
  assert.ok(full.args.includes("--guard"));
  full.finish(0);
  await settle();
  assert.equal(runner.get().status, "complete");
});

test("a quick pass only stops after the first rung and keeps its preset provisional", async () => {
  const spawn = spawner();
  const runner = scheduler(spawn);
  runner.start({ models: MODELS.slice(0, 1), stages: ["quality"], quick: true, quickOnly: true });
  await settle();
  const quick = spawn.children[0];
  assert.ok(quick.args.includes("--quick"));
  quick.finish(0, [{ type: "complete", phase: "tune", quick: true }]);
  await settle();
  assert.equal(spawn.children.length, 1, "no full continuation is started");
  const job = runner.get();
  assert.equal(job.status, "complete");
  assert.equal(job.items[0].provisional, true);
  assert.ok(job.items[0].log.some((line) => /full tune was not asked for/.test(line.text ?? line)));
});
test("quick pass only does nothing without a quick pass", async () => {
  const spawn = spawner();
  const runner = scheduler(spawn);
  runner.start({ models: MODELS.slice(0, 1), stages: ["quality"], quickOnly: true });
  await settle();
  assert.equal(spawn.children[0].args.includes("--quick"), false);
  assert.equal(runner.get().quickOnly, false);
  spawn.children[0].finish(0);
  await settle();
});
test("pause holds the queue until resume", async () => {
  const spawn = spawner();
  const runner = scheduler(spawn, { lanes: { cpu: 1, gpu: 0 } });
  runner.start({ models: MODELS.slice(0, 2), stages: ["quality"] });
  await settle();
  assert.equal(spawn.children.length, 1);
  runner.pause();
  assert.equal(runner.get().paused, true);
  spawn.children[0].finish(0);
  await settle();
  assert.equal(spawn.children.length, 1, "no second model starts while paused");
  runner.resume();
  assert.ok(await waitFor(() => spawn.children.length === 2), "resume starts the queued model");
  spawn.children[1].finish(0);
  await settle();
  assert.equal(runner.get().status, "complete");
  assert.equal(runner.get().paused, false);
});

test("the pending queue can be reordered and survives a restart paused", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "modelduck-queue-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));
  const queueFile = path.join(dir, "queue.json");
  const spawn = spawner();
  const make = () => new TuneScheduler({
    homeDir: dir,
    modelsDir: "models",
    queueFile,
    scriptPath: "tune-run.mjs",
    spawnImpl: spawn.spawnImpl,
    readLanes: async () => ({ cpu: 1, gpu: 0 }),
    readLane: async () => "cpu",
    logger: { warn() {} },
  });
  const runner = make();
  runner.start({ models: MODELS.slice(0, 2), stages: ["quality"] });
  assert.ok(await waitFor(() => spawn.children.length >= 1), "the first tune spawns before the reorder");
  await runner.move(MODELS[1].profileId, "up");
  assert.deepEqual(runner.get().order, [MODELS[1].profileId, MODELS[0].profileId]);

  const restored = make();
  const restoredJob = await restored.restore();
  assert.equal(restoredJob.status, "paused");
  assert.equal(restoredJob.paused, true);
  assert.deepEqual(restoredJob.order, [MODELS[1].profileId, MODELS[0].profileId]);
  runner.cancel();
  restored.cancel();
});

test("a guard event can stop the whole queue", async () => {
  const spawn = spawner();
  const runner = scheduler(spawn, { lanes: { cpu: 1, gpu: 0 } });
  runner.start({ models: MODELS.slice(0, 2), stages: ["quality"], guard: true, guardQueue: true });
  await settle();
  const child = spawn.children[0];
  child.stdout.write(`${JSON.stringify({ type: "complete", phase: "tune", guard: { task: "code", rate: 10, baselineRate: 60 } })}\n`);
  child.finish(0);
  await settle();
  assert.equal(runner.get().status, "guarded");
  assert.equal(runner.get().items[0].status, "done");
  assert.equal(runner.get().items[1].status, "cancelled");
});

test("only one scheduled run at a time", () => {
  const spawn = spawner();
  const runner = scheduler(spawn);
  runner.start({ models: MODELS.slice(0, 1) });
  assert.throws(() => runner.start({ models: MODELS.slice(0, 1) }), (error) => error.code === "tune_in_progress");
});

test("starting over a restored paused queue is refused", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "modelduck-queue-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));
  const queueFile = path.join(dir, "queue.json");
  const spawn = spawner();
  const make = () => new TuneScheduler({
    homeDir: dir,
    modelsDir: "models",
    queueFile,
    scriptPath: "tune-run.mjs",
    spawnImpl: spawn.spawnImpl,
    readLanes: async () => ({ cpu: 1, gpu: 0 }),
    readLane: async () => "cpu",
    logger: { warn() {} },
  });
  const first = make();
  first.start({ models: MODELS.slice(0, 1), stages: ["quality"] });
  assert.ok(
    await waitFor(() => {
      try {
        return JSON.parse(fs.readFileSync(queueFile, "utf8")).job?.status === "running";
      } catch {
        return false;
      }
    }),
    "the queue file is written before the restore",
  );
  const restored = make();
  const job = await restored.restore();
  assert.equal(job.status, "paused");
  assert.throws(() => restored.start({ models: MODELS.slice(0, 1) }), (error) => error.code === "tune_in_progress");
  first.cancel();
  await settle();
});

test("a model missing from the saved order tunes last, not first", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "modelduck-queue-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));
  const queueFile = path.join(dir, "queue.json");
  const item = (model) => ({ id: model.id, profileId: model.profileId, name: model.name, fileName: model.fileName, lane: null, phase: null, status: "queued", progress: null, exitCode: null, error: null, guard: null, provisional: false, log: [], live: null });
  fs.writeFileSync(queueFile, JSON.stringify({ schema: 1, job: { id: "j", status: "running", paused: false, startedAt: new Date().toISOString(), finishedAt: null, stages: ["quality"], tasks: null, settings: null, force: false, continueRun: false, quick: false, guard: false, guardQueue: false, order: ["qwen"], items: [item(MODELS[0]), item(MODELS[1])] } }));
  const spawn = spawner();
  const runner = new TuneScheduler({ homeDir: dir, modelsDir: "models", queueFile, scriptPath: "tune-run.mjs", spawnImpl: spawn.spawnImpl, readLanes: async () => ({ cpu: 1, gpu: 0 }), readLane: async () => "cpu", logger: { warn() {} } });
  await runner.restore();
  runner.resume();
  await settle();
  assert.ok(spawn.children.length >= 1);
  assert.equal(value(spawn.children[0].args, "--model"), "qwen.gguf", "the model without a saved order position waits its turn");
  // Stop the queue before deleting its home: the scheduler still owns the
  // queue file on Windows until the cancel settles.
  runner.cancel();
  await settle();
});

test("a finished queue file is not resurrected", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "modelduck-queue-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));
  const queueFile = path.join(dir, "queue.json");
  const item = (model) => ({ id: model.id, profileId: model.profileId, name: model.name, fileName: model.fileName, status: "done" });
  fs.writeFileSync(queueFile, JSON.stringify({ schema: 1, job: { id: "j", status: "complete", paused: false, finishedAt: new Date().toISOString(), stages: ["quality"], tasks: null, settings: null, force: false, continueRun: false, quick: false, guard: false, guardQueue: false, order: ["a"], items: [item(MODELS[0])] } }));
  const runner = new TuneScheduler({ homeDir: dir, modelsDir: "models", queueFile, scriptPath: "tune-run.mjs", spawnImpl: spawner().spawnImpl, readLanes: async () => ({ cpu: 1, gpu: 0 }), readLane: async () => "cpu", logger: { warn() {} } });
  assert.equal(await runner.restore(), null, "a terminal queue stays finished");
});

test("reordering refuses a model that is no longer queued", async () => {
  const spawn = spawner();
  const runner = scheduler(spawn);
  runner.start({ models: MODELS.slice(0, 2), stages: ["quality"] });
  await settle();
  assert.equal(spawn.children.length, 2);
  spawn.children[0].finish(0);
  await settle();
  assert.equal(runner.get().items[0].status, "done");
  assert.equal(runner.get().status, "running");
  await assert.rejects(runner.move(MODELS[0].profileId, "down"), (error) => error.code === "tune_queue_model");
});

test("a resumed queue keeps per-model force", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "modelduck-queue-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));
  const queueFile = path.join(dir, "queue.json");
  const spawn = spawner();
  const make = (impl) => new TuneScheduler({ homeDir: dir, modelsDir: "models", queueFile, scriptPath: "tune-run.mjs", spawnImpl: impl, readLanes: async () => ({ cpu: 1, gpu: 0 }), readLane: async () => "cpu", logger: { warn() {} } });
  const first = make(spawn.spawnImpl);
  first.start({ models: [{ ...MODELS[0], force: true }], stages: ["quality"] });
  // restore() reads the queue file, so wait for the persisted running item —
  // not just the in-memory flag — before restoring over it.
  assert.ok(
    await waitFor(() => {
      try {
        const job = JSON.parse(fs.readFileSync(queueFile, "utf8")).job;
        return job?.status === "running" && job.items?.[0]?.force === true;
      } catch {
        return false;
      }
    }),
    "the queue file records the forced running item",
  );
  const next = spawner();
  const runner = make(next.spawnImpl);
  await runner.restore();
  runner.resume();
  await settle();
  assert.ok(next.children.length >= 1);
  assert.ok(next.children[0].args.includes("--force"), "the resumed tune still starts the stale model over");
  // Stop the queue before deleting its home: the scheduler still owns the
  // queue file on Windows until the cancel settles.
  runner.cancel();
  await settle();
});

test("a run of only some settings passes them to every tune", async () => {
  const spawn = spawner();
  const runner = scheduler(spawn);
  runner.start({ models: MODELS.slice(0, 1), stages: ["quality", "speed"], settings: ["contextSize", "threads"] });
  await settle();
  assert.equal(value(spawn.children[0].args, "--settings"), "contextSize,threads");
  assert.deepEqual(runner.get().settings, ["contextSize", "threads"]);
});

test("a continued run asks every tune to continue, not to start over", async () => {
  const spawn = spawner();
  const runner = scheduler(spawn);
  runner.start({ models: MODELS.slice(0, 1), stages: ["prompt"], continueRun: true });
  await settle();
  assert.ok(spawn.children[0].args.includes("--continue"));
  assert.equal(spawn.children[0].args.includes("--force"), false);
});

test("force can be set per model, so only out-of-date profiles start over", async () => {
  const spawn = spawner();
  const runner = scheduler(spawn);
  runner.start({ models: [{ ...MODELS[0], force: true }, MODELS[1]], stages: ["quality"] });
  await settle();
  const forced = spawn.children.map((child) => [value(child.args, "--model"), child.args.includes("--force")]);
  assert.deepEqual(forced, [["smol.gguf", true], ["qwen.gguf", false]]);
});

test("a running tune keeps a live summary of its answers, the setting it tries and what it decided", async () => {
  const spawn = spawner();
  const runner = scheduler(spawn);
  let changes = 0;
  const stop = runner.subscribe(() => { changes += 1; });
  runner.start({ models: MODELS.slice(0, 1), stages: ["prompt"] });
  await settle();
  const child = spawn.children[0];
  const line = (event) => child.stdout.write(`${JSON.stringify(event)}\n`);
  line({ type: "estimate", expectedAnswers: 480 });
  line({ type: "tune-candidate", stage: "prompt", task: "code", axis: "systemPrompt", rung: 12, patch: { systemPrompt: "A" }, rate: 50, latencyMs: 300, runs: 12, eta: "about 9 min left" });
  line({ type: "tune-candidate", stage: "prompt", task: "code", axis: "systemPrompt", rung: 12, patch: { systemPrompt: "B" }, rate: 75, latencyMs: 320, runs: 24, eta: "about 8 min left" });
  line({ type: "tune-candidate", stage: "prompt", task: "code", axis: "systemPrompt", rung: 48, patch: { systemPrompt: "B" }, rate: 80, latencyMs: 310, runs: 60, eta: "about 6 min left" });
  line({ type: "tune-sweep", stage: "prompt", task: "code", axis: "systemPrompt", winner: { systemPrompt: "B" }, changed: true, runs: 60 });
  line({ type: "tune-candidate", stage: "prompt", task: "code", axis: "reasoning", rung: 12, patch: { reasoning: "off" }, rate: 80, latencyMs: 300, runs: 72 });
  await settle();
  const live = runner.get().items[0].live;
  assert.equal(live.expectedAnswers, 480);
  assert.equal(live.answers, 72);
  assert.equal(live.eta, "about 6 min left", "the latest time left is kept until a newer one comes");
  assert.equal(live.axis.axis, "reasoning", "a new setting starts a new list of candidates");
  assert.deepEqual(live.axis.candidates.map((candidate) => candidate.patch.reasoning), ["off"]);
  assert.deepEqual(live.decisions.map((decision) => [decision.axis, decision.winner.systemPrompt, decision.changed]), [["systemPrompt", "B", true]]);
  assert.ok(changes >= 6, `subscribers heard every change (${changes})`);
  stop();
  const before = changes;
  line({ type: "tune-sweep", stage: "prompt", task: "code", axis: "reasoning", winner: { reasoning: "off" }, changed: false, runs: 80 });
  await settle();
  assert.equal(changes, before, "an unsubscribed listener hears nothing");
  child.finish(0);
  await settle();
});

test("a setting's candidate keeps only its latest round", async () => {
  const spawn = spawner();
  const runner = scheduler(spawn);
  runner.start({ models: MODELS.slice(0, 1), stages: ["sampling"] });
  await settle();
  const child = spawn.children[0];
  for (const [rung, rate] of [[12, 50], [24, 60]]) {
    child.stdout.write(`${JSON.stringify({ type: "tune-candidate", stage: "sampling", task: "chat", axis: "temperature", rung, patch: { temperature: 0 }, rate, runs: rung })}\n`);
  }
  await settle();
  const { candidates } = runner.get().items[0].live.axis;
  assert.equal(candidates.length, 1);
  assert.deepEqual([candidates[0].rung, candidates[0].rate], [24, 60]);
  child.finish(0);
  await settle();
});

// --- per-model time budget ------------------------------------------------------

function budgetScheduler(spawn, clock) {
  return new TuneScheduler({
    homeDir: "home", modelsDir: "models", scriptPath: "tune-run.mjs", spawnImpl: spawn.spawnImpl,
    readLanes: async () => ({ cpu: 1, gpu: 0 }), readLane: async () => "cpu", logger: { warn() {} }, clock,
  });
}

test("a per-model budget passes each process the minutes its model has left", async () => {
  let now = 0;
  const spawn = spawner();
  const runner = budgetScheduler(spawn, () => now);
  runner.start({ models: [MODELS[0]], budgetMinutes: 5 });
  await settle();
  const probe = spawn.children[0];
  assert.equal(value(probe.args, "--stages"), "device");
  assert.equal(value(probe.args, "--budget"), "5", "the device probe gets the whole budget");
  now += 60_000;
  probe.finish(0);
  await settle();
  const tuneChild = spawn.children[1];
  assert.equal(value(tuneChild.args, "--budget"), "4", "the rest gets what the probe left");
  tuneChild.finish(0);
  await settle();
  assert.equal(runner.get().budgetMinutes, 5);
  assert.equal(runner.get().status, "complete");
});

test("a quick pass that used up its model's budget keeps the provisional preset and skips the full continue", async () => {
  let now = 0;
  const spawn = spawner();
  const runner = budgetScheduler(spawn, () => now);
  runner.start({ models: [MODELS[0]], stages: ["quality", "sampling"], quick: true, budgetMinutes: 2 });
  await settle();
  const quickChild = spawn.children[0];
  assert.ok(quickChild.args.includes("--quick"));
  now += 2 * 60_000;
  quickChild.finish(0, [{ type: "complete", phase: "tune", quick: true }]);
  await settle();
  assert.equal(spawn.children.length, 1, "no full continue is started");
  const item = runner.get().items[0];
  assert.equal(item.status, "done");
  assert.equal(item.provisional, true, "the saved quick preset stays marked provisional");
  assert.match(item.log.at(-1) ?? "", /budget/i);
});

test("a quick pass with budget left continues on the remaining minutes", async () => {
  let now = 0;
  const spawn = spawner();
  const runner = budgetScheduler(spawn, () => now);
  runner.start({ models: [MODELS[0]], stages: ["quality"], quick: true, budgetMinutes: 10 });
  await settle();
  now += 3 * 60_000;
  spawn.children[0].finish(0, [{ type: "complete", phase: "tune", quick: true }]);
  await settle();
  const continueChild = spawn.children[1];
  assert.ok(continueChild.args.includes("--continue"));
  assert.equal(value(continueChild.args, "--budget"), "7");
  continueChild.finish(0);
  await settle();
  assert.equal(runner.get().items[0].provisional, false);
});

test("without a budget no --budget flag is passed, and a bad budget is refused", async () => {
  const spawn = spawner();
  const runner = budgetScheduler(spawn, () => 0);
  runner.start({ models: [MODELS[0]], stages: ["quality"] });
  await settle();
  assert.equal(spawn.children[0].args.includes("--budget"), false);
  spawn.children[0].finish(0);
  await settle();
  for (const bad of [0, -1, 1441, "x"]) {
    assert.throws(() => budgetScheduler(spawner(), () => 0).start({ models: [MODELS[0]], budgetMinutes: bad }), (error) => error.code === "tune_budget_invalid", `refuses ${bad}`);
  }
});

// --- budget bookkeeping (review findings 15-18) ---------------------------------------------

test("a model's budget counts only its own processes, not waiting for others or a pause", async () => {
  let now = 0;
  const spawn = spawner();
  const runner = budgetScheduler(spawn, () => now);
  runner.start({ models: [MODELS[0], MODELS[1]], stages: ["device", "quality"], budgetMinutes: 5 });
  await settle();
  now += 60_000;
  spawn.children[0].finish(0); // first probe: 1 minute
  await settle();
  now += 2 * 60_000;
  spawn.children[1].finish(0); // second probe: 2 minutes, while the first model waits
  await settle();
  assert.equal(value(spawn.children[2].args, "--budget"), "4", "the first model waited 2 minutes for the other probe; that is not its time");
  runner.pause();
  now += 60_000;
  spawn.children[2].finish(0);
  await settle();
  now += 10 * 60_000; // paused between models
  runner.resume();
  assert.ok(await waitFor(() => spawn.children.length === 4), "the second model starts after resuming");
  assert.equal(value(spawn.children[3].args, "--budget"), "3", "ten paused minutes do not count");
  spawn.children[3].finish(0);
  await settle();
});

test("a new tune gives a model its whole budget again", async () => {
  let now = 0;
  const spawn = spawner();
  const runner = budgetScheduler(spawn, () => now);
  runner.start({ models: [MODELS[0]], stages: ["quality"], budgetMinutes: 5 });
  await settle();
  now += 4 * 60_000;
  spawn.children[0].finish(0);
  await settle();
  assert.equal(runner.get().status, "complete");
  now += 60 * 60_000;
  runner.start({ models: [MODELS[0]], stages: ["quality"], budgetMinutes: 5 });
  await settle();
  assert.equal(value(spawn.children[1].args, "--budget"), "5");
  spawn.children[1].finish(0);
  await settle();
});

test("no process starts once a model's budget is spent", async () => {
  let now = 0;
  const spawn = spawner();
  const runner = budgetScheduler(spawn, () => now);
  runner.start({ models: [MODELS[0]], stages: ["device", "quality"], budgetMinutes: 1 });
  await settle();
  now += 90_000; // the device probe alone took longer than the budget
  spawn.children[0].finish(0);
  await settle();
  assert.equal(spawn.children.length, 1, "the tune is not started on borrowed time");
  const item = runner.get().items[0];
  // "done" would say the model was tuned; a stage the budget cancelled is skipped.
  assert.equal(item.status, "skipped");
  assert.equal(item.skippedFor, "budget");
  assert.match(item.log.at(-1) ?? "", /budget/i);
  assert.equal(runner.get().status, "complete");
});

test("a full tune that ran out of time is marked provisional", async () => {
  let now = 0;
  const spawn = spawner();
  const runner = budgetScheduler(spawn, () => now);
  runner.start({ models: [MODELS[0]], stages: ["quality"], budgetMinutes: 2 });
  await settle();
  now += 2 * 60_000;
  spawn.children[0].finish(0, [{ type: "complete", phase: "tune", quick: false, timeExhausted: true }]);
  await settle();
  assert.equal(runner.get().items[0].provisional, true, "the best settings so far are saved but the search did not finish");
});

// --- restart keeps what the budget and the provisional label recorded -----------------------

function savedQueue(dir, items, extra = {}) {
  const queueFile = path.join(dir, "queue.json");
  fs.writeFileSync(queueFile, JSON.stringify({ schema: 1, job: { id: "j", status: "running", paused: false, startedAt: new Date().toISOString(), finishedAt: null, stages: ["quality"], tasks: null, settings: null, force: false, continueRun: false, quick: false, guard: false, guardQueue: false, order: items.map((item) => item.profileId), items, ...extra } }));
  return queueFile;
}
const savedItem = (model, extra = {}) => ({ id: model.id, profileId: model.profileId, name: model.name, fileName: model.fileName, lane: null, phase: null, status: "queued", progress: null, exitCode: null, error: null, guard: null, provisional: false, ...extra });

test("a restart keeps a finished model's provisional label, and drops it from one that must run again", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "modelduck-queue-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));
  const queueFile = savedQueue(dir, [
    savedItem(MODELS[0], { status: "done", provisional: true }),
    savedItem(MODELS[1], { status: "running", provisional: true }),
  ]);
  const runner = new TuneScheduler({ homeDir: dir, modelsDir: "models", queueFile, scriptPath: "tune-run.mjs", spawnImpl: spawner().spawnImpl, readLanes: async () => ({ cpu: 1, gpu: 0 }), readLane: async () => "cpu", logger: { warn() {} } });
  const job = await runner.restore();
  const byId = Object.fromEntries(job.items.map((item) => [item.profileId, item]));
  assert.equal(byId.smol.provisional, true, "its time-boxed preset is still unfinished after the restart");
  assert.equal(byId.qwen.provisional, false, "an interrupted model starts over and earns the label again");
});

test("a restart keeps the minutes a model already spent", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "modelduck-queue-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));
  const queueFile = savedQueue(dir, [savedItem(MODELS[0], { budgetUsedMs: 3 * 60_000 })], { budgetMinutes: 5 });
  const spawn = spawner();
  const runner = new TuneScheduler({ homeDir: dir, modelsDir: "models", queueFile, scriptPath: "tune-run.mjs", spawnImpl: spawn.spawnImpl, readLanes: async () => ({ cpu: 1, gpu: 0 }), readLane: async () => "cpu", logger: { warn() {} }, clock: () => 0 });
  await runner.restore();
  runner.resume();
  assert.ok(await waitFor(() => spawn.children.length >= 1), "the resumed model starts");
  assert.equal(value(spawn.children[0].args, "--budget"), "2", "5 minutes minus the 3 already used");
  spawn.children[0].finish(0);
  assert.ok(await waitFor(() => runner.get().status === "complete"));
});

test("the engine speed test that opens the device stage shows what is being timed, then the table", async () => {
  const spawn = spawner();
  const runner = scheduler(spawn);
  runner.start({ models: MODELS.slice(0, 1), stages: ["device"] });
  await settle();
  const child = spawn.children[0];
  const line = (event) => child.stdout.write(`${JSON.stringify(event)}\n`);
  line({ type: "engines-progress", engine: "llama-server:vulkan", stage: "measure" });
  await settle();
  assert.deepEqual(runner.get().items[0].live.enginesNow, { engine: "llama-server:vulkan", stage: "measure" });
  line({
    type: "engines",
    fastest: "llama-server:vulkan",
    results: [
      { id: "node-llama-cpp:cpu", label: "node-llama-cpp (cpu)", ok: true, genTps: 132.1, promptTps: 665.5, version: "node-llama-cpp 3.22.2", detail: "x", location: "C:\private\path" },
      { id: "llama-server:vulkan", label: "llama.cpp b12521 llama-server (vulkan)", ok: true, genTps: 406.1, promptTps: 18919, version: "1.0.0-dev (6f311d7ad)" },
      { id: "ollama", label: "Ollama", ok: false, available: false, reason: "No Ollama server answered at http://127.0.0.1:11434." },
      { id: "node-llama-cpp:cuda", label: "node-llama-cpp (cuda)", ok: false, available: true, error: "boom" },
    ],
  });
  await settle();
  const live = runner.get().items[0].live;
  assert.equal(live.enginesNow, null, "the marker clears when the table arrives");
  assert.deepEqual(live.engines.map((engine) => [engine.id, engine.ok, engine.genTps]), [["node-llama-cpp:cpu", true, 132.1], ["llama-server:vulkan", true, 406.1], ["ollama", false, null], ["node-llama-cpp:cuda", false, null]]);
  assert.equal(live.engines[2].note, "No Ollama server answered at http://127.0.0.1:11434.", "why an engine is missing reaches the panel");
  assert.equal(live.engines[3].note, "boom", "a failure beats a reason");
  assert.equal("location" in live.engines[0], false, "file paths stay out of the live state");
  child.finish(0);
  await settle();
});
