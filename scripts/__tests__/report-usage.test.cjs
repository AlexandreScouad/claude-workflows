// Tests du parsing d'execution_file de report-usage.cjs.
// Lancer : node --test scripts/__tests__/report-usage.test.cjs
"use strict";
const test = require("node:test");
const assert = require("node:assert");
const { parseUsage, assistantUsageByModel } = require("../report-usage.cjs");

function assistant(id, model, usage) {
  return { type: "assistant", message: { id, model, usage } };
}

const U = (input, output, cacheCreate, cacheRead, cache1h) => ({
  input_tokens: input,
  output_tokens: output,
  cache_creation_input_tokens: cacheCreate,
  cache_read_input_tokens: cacheRead,
  ...(cache1h !== undefined ? { cache_creation: { ephemeral_1h_input_tokens: cache1h, ephemeral_5m_input_tokens: cacheCreate - cache1h } } : {}),
});

test("messages assistant : un id rediffusé (outils en parallèle) n'est compté qu'une fois", () => {
  const turns = [
    assistant("msg_1", "claude-opus-4-8", U(10, 1, 100, 1000)),
    assistant("msg_1", "claude-opus-4-8", U(10, 1, 100, 1000)),
    assistant("msg_1", "claude-opus-4-8", U(10, 1, 100, 1000)),
    assistant("msg_2", "claude-opus-4-8", U(5, 2, 0, 2000)),
  ];
  const byModel = assistantUsageByModel(turns);
  const e = byModel.get("claude-opus-4-8");
  assert.strictEqual(e.inputTokens, 15);
  assert.strictEqual(e.cacheCreationTokens, 100);
  assert.strictEqual(e.cacheReadTokens, 3000);
  assert.strictEqual(e.outputTokens, 3);
});

test("messages assistant : sortie rediffusée plus grande → on garde la plus grande", () => {
  const turns = [
    assistant("msg_1", "claude-opus-4-8", U(10, 1, 0, 0)),
    assistant("msg_1", "claude-opus-4-8", U(10, 40, 0, 0)),
  ];
  assert.strictEqual(assistantUsageByModel(turns).get("claude-opus-4-8").outputTokens, 40);
});

test("result.modelUsage : détail par modèle, sous-agents compris, estimation Claude Code reprise", () => {
  const turns = [
    assistant("msg_1", "claude-opus-4-8", U(10, 1, 500, 1000, 300)),
    assistant("msg_1", "claude-opus-4-8", U(10, 1, 500, 1000, 300)),
    {
      type: "result",
      duration_ms: 1234,
      total_cost_usd: 1.5,
      usage: U(10, 999, 500, 1000),
      modelUsage: {
        "claude-opus-4-8[1m]": { inputTokens: 20, outputTokens: 1500, cacheReadInputTokens: 9000, cacheCreationInputTokens: 800, costUSD: 1.4 },
        "claude-haiku-4-5": { inputTokens: 300, outputTokens: 50, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.1 },
        "claude-sonnet-4-6": { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0 },
      },
    },
  ];
  const r = parseUsage(turns, "claude-opus-4-8");
  assert.strictEqual(r.usageSource, "result_model_usage");
  assert.strictEqual(r.model, "claude-opus-4-8");
  assert.strictEqual(r.durationMs, 1234);
  assert.strictEqual(r.reportedCostUsd, 1.5);
  // Modèle à 0 token écarté.
  assert.deepStrictEqual(r.models.map((m) => m.model), ["claude-opus-4-8[1m]", "claude-haiku-4-5"]);
  assert.strictEqual(r.models[0].outputTokens, 1500);
  // Part 1 h lue dans les messages (dédoublonnés) du même modèle.
  assert.strictEqual(r.models[0].cacheCreation1hTokens, 300);
  assert.strictEqual(r.models[1].cacheCreation1hTokens, 0);
  assert.strictEqual(r.inputTokens, 320);
  assert.strictEqual(r.outputTokens, 1550);
  assert.strictEqual(r.cacheReadTokens, 9000);
  assert.strictEqual(r.cacheCreationTokens, 800);
});

test("result sans modelUsage : result.usage attribué au modèle du step", () => {
  const turns = [
    assistant("msg_1", "claude-sonnet-4-6", U(10, 1, 0, 0)),
    { type: "result", duration_ms: 10, usage: U(100, 50, 20, 30, 20) },
  ];
  const r = parseUsage(turns, "claude-sonnet-4-6");
  assert.strictEqual(r.usageSource, "result_usage");
  assert.deepStrictEqual(r.models, [
    { model: "claude-sonnet-4-6", inputTokens: 100, outputTokens: 50, cacheCreationTokens: 20, cacheReadTokens: 30, cacheCreation1hTokens: 20 },
  ]);
  assert.strictEqual(r.reportedCostUsd, null);
});

test("run interrompu (pas de result) : repli sur les messages dédoublonnés", () => {
  const turns = [
    assistant("msg_1", "claude-opus-4-8", U(10, 1, 0, 100)),
    assistant("msg_1", "claude-opus-4-8", U(10, 1, 0, 100)),
    assistant("msg_2", "claude-haiku-4-5", U(7, 2, 0, 0)),
  ];
  const r = parseUsage(turns, "");
  assert.strictEqual(r.usageSource, "assistant_dedup");
  assert.strictEqual(r.model, "claude-opus-4-8");
  assert.strictEqual(r.models.length, 2);
  assert.strictEqual(r.inputTokens, 17);
  assert.strictEqual(r.cacheReadTokens, 100);
  assert.strictEqual(r.durationMs, 0);
});

test("fichier vide : zéro token, aucun modèle", () => {
  const r = parseUsage([], "claude-opus-4-8");
  assert.strictEqual(r.inputTokens + r.outputTokens + r.cacheCreationTokens + r.cacheReadTokens, 0);
  assert.deepStrictEqual(r.models, []);
  assert.strictEqual(r.model, "claude-opus-4-8");
});
