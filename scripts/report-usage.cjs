#!/usr/bin/env node
/**
 * Parse le execution_file de claude-code-action et POST la consommation tokens
 * à feedback-app (/api/agent-callback/usage), qui calcule le coût et persiste
 * en DB.
 *
 * ⚠️ Ne calcule PAS le coût et n'écrit AUCUN fichier (contrairement à l'ancien
 * scripts/parse-claude-execution.ts de cockpit qui commitait .claude/usage/*.jsonl
 * dans le repo cible). Le coût € est calculé côté feedback-app — table de prix
 * unique. Ici on n'envoie que les tokens bruts, par modèle (cf. parseUsage),
 * plus l'estimation `total_cost_usd` de Claude Code, à titre de contrôle.
 *
 * Tolérant : tout problème (fichier manquant, JSON invalide, réseau) → warn +
 * exit 0. Le tracking d'usage ne doit JAMAIS casser le pipeline.
 *
 * CommonJS (`.cjs`) + `http(s)` natif au lieu de `fetch` — délibéré. Les
 * runners self-hosted Coolify ne garantissent PAS un `node` moderne dans le
 * `PATH` (vu en prod : un `node` sans support ESM, plantant sur `import … from`
 * avec `SyntaxError: Unexpected token {` avant même d'atteindre `fetch`).
 * `require()` + `http`/`https` fonctionnent sur n'importe quelle version de
 * Node — ce script n'a aucun besoin d'API récente.
 *
 * IMPORTANT (comptage correct) : claude-code-action réutilise le même chemin
 * execution_file entre invocations. Appeler ce script juste après CHAQUE step
 * claude, avec le steps.<id>.outputs.execution_file de CE step, et AVANT que le
 * step claude suivant n'écrase le fichier. Sinon les tokens d'un modèle sont
 * recomptés pour un autre (ex. validate Sonnet attribué à implement Opus).
 *
 * Env attendues :
 *   EXEC_FILE             chemin du execution_file (steps.<id>.outputs.execution_file)
 *   ISSUE_NUM             numéro d'issue GitHub du ticket (absent/invalide → pas de POST)
 *   WORKFLOW_NAME         ex. "Claude Plan"
 *   STEP_NAME             ex. "plan" | "validate" | "implement"
 *   RUN_ID               github.run_id
 *   CLAUDE_MODEL          modèle du step (Sonnet pour validate, Opus pour implement…)
 *   REPO                 owner/repo (github.repository du repo cible)
 *   FEEDBACK_APP_URL     base URL feedback-app
 *   AGENT_CALLBACK_SECRET bearer secret
 *
 * Détection limite d'usage (abonnement Claude, cf. investigation COCKP-1237) :
 * en plus des tokens, on scanne `execution_file` pour des messages
 * `rate_limit_event` (SDKRateLimitEvent — @anthropic-ai/claude-agent-sdk) et
 * des erreurs de turn `rate_limit`/`overloaded`/`billing_error`/
 * `account_on_hold`. C'est le SEUL endroit où ce signal est observable :
 * `execution_file` vit sur le runner éphémère et n'est jamais persisté
 * ailleurs — feedback-app ne peut pas le relire après coup. Si trouvé
 * (status `allowed_warning`/`rejected`), posté à part dans le payload
 * (`usageLimit`) pour finir dans l'historique du ticket, même quand 0 token
 * n'a été consommé (un `rejected` bloque souvent l'appel AVANT toute
 * consommation).
 */

const { existsSync, readFileSync } = require("fs");
const http = require("http");
const https = require("https");
const { URL } = require("url");

function warn(msg) {
  process.stderr.write(`[report-usage] ${msg}\n`);
}

/**
 * POST JSON minimal via http(s) natif (pas de `fetch` — indisponible sur les
 * Node pré-18 qu'on peut rencontrer sur un runner self-hosted mal à jour).
 * Résout avec { ok, status, body } comme un `Response` simplifié ; ne rejette
 * jamais pour une erreur réseau (résolu avec ok:false à la place) — l'appelant
 * reste tolérant sans avoir à distinguer try/catch réseau vs statut HTTP.
 */
function postJson(urlStr, payload, headers) {
  return new Promise((resolve) => {
    let url;
    try {
      url = new URL(urlStr);
    } catch (e) {
      resolve({ ok: false, status: 0, body: `URL invalide: ${e.message}` });
      return;
    }
    const body = JSON.stringify(payload);
    const client = url.protocol === "http:" ? http : https;
    const req = client.request(
      url,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf-8");
          const status = res.statusCode || 0;
          resolve({ ok: status >= 200 && status < 300, status, body: text });
        });
      },
    );
    req.on("error", (e) => resolve({ ok: false, status: 0, body: e.message }));
    req.write(body);
    req.end();
  });
}

/**
 * Charge et parse `execution_file`. `[]` si absent/invalide (tolérant —
 * chaque appelant retombe sur son propre défaut).
 */
function loadTurns(path) {
  if (!path || !existsSync(path)) {
    warn(`execution_file absent: ${path}`);
    return [];
  }
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    warn(`JSON invalide dans ${path}: ${e.message}`);
    return [];
  }
}

/** Normalise `resetsAt` (SDK : epoch en secondes OU millisecondes selon la
 * source) en ISO string. Heuristique standard : sous 10^12 → secondes. */
function normalizeResetsAt(resetsAt) {
  if (typeof resetsAt !== "number" || !Number.isFinite(resetsAt)) return null;
  const ms = resetsAt < 1e12 ? resetsAt * 1000 : resetsAt;
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

const CONCERNING_ASSISTANT_ERRORS = new Set([
  "rate_limit",
  "overloaded",
  "billing_error",
  "account_on_hold",
]);

/**
 * Scanne les turns pour un signal de limite d'usage à conserver :
 * - le DERNIER `rate_limit_event` dont `status` est `allowed_warning`/`rejected`
 *   (le SDK émet aussi des événements `allowed` purement informatifs, à
 *   ignorer — sinon chaque run "sain" polluerait l'historique du ticket) ;
 * - toute erreur de turn assistant dans `CONCERNING_ASSISTANT_ERRORS`.
 * `null` si rien de notable (cas normal, immense majorité des runs).
 */
function detectUsageLimit(turns) {
  let lastConcerning = null;
  const assistantErrors = [];

  for (const turn of turns) {
    if (!turn || typeof turn !== "object") continue;
    if (turn.type === "rate_limit_event" && turn.rate_limit_info) {
      const info = turn.rate_limit_info;
      if (info.status === "allowed_warning" || info.status === "rejected") {
        lastConcerning = info;
      }
    }
    const err = turn.message?.error;
    if (typeof err === "string" && CONCERNING_ASSISTANT_ERRORS.has(err)) {
      assistantErrors.push(err);
    }
  }

  if (!lastConcerning && assistantErrors.length === 0) return null;

  return {
    status: lastConcerning?.status ?? "rejected", // erreur de turn sans rate_limit_event associé → traiter comme rejeté
    rateLimitType: lastConcerning?.rateLimitType ?? null,
    resetsAt: normalizeResetsAt(lastConcerning?.resetsAt),
    errorCode: lastConcerning?.errorCode ?? null,
    assistantErrors: assistantErrors.length > 0 ? assistantErrors : null,
  };
}

/**
 * Entier ≥ 0 tolérant (champ absent, null, chaîne…).
 */
function count(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** "claude-opus-4-8[1m]" → "claude-opus-4-8" (clés de `modelUsage` vs `message.model`). */
function baseModel(model) {
  return String(model || "").replace(/\[[^\]]*\]\s*$/, "").trim();
}

/** Dernier message `result` (le seul qui porte les totaux justes). */
function findResult(turns) {
  let result = null;
  for (const turn of turns) {
    if (turn && typeof turn === "object" && turn.type === "result") result = turn;
  }
  return result;
}

/**
 * Tokens des messages `assistant`, PAR MODÈLE, dédoublonnés par `message.id`.
 *
 * Doc SDK (Cost tracking) : quand Claude appelle des outils en parallèle,
 * plusieurs messages partagent le même `id` avec un `usage` identique — les
 * additionner tous gonfle le total. Et l'`output_tokens` par message est
 * provisoire : seul le message `result` donne la sortie juste. Ce comptage ne
 * sert donc que de repli (run interrompu sans `result`) et pour la part
 * d'écritures cache en TTL 1 h, que `modelUsage` ne détaille pas.
 */
function assistantUsageByModel(turns) {
  const seen = new Map(); // message.id → entrée déjà comptée
  const byModel = new Map();
  let anonymous = 0;

  for (const turn of turns) {
    if (!turn || typeof turn !== "object" || turn.type !== "assistant") continue;
    const msg = turn.message;
    if (!msg || !msg.usage) continue;
    const u = msg.usage;
    const id = typeof msg.id === "string" && msg.id ? msg.id : `anon-${anonymous++}`;
    const prev = seen.get(id);
    if (prev) {
      // Même message rediffusé : on ne garde que la plus grande sortie vue.
      const out = count(u.output_tokens);
      if (out > prev.lastOutput) {
        prev.entry.outputTokens += out - prev.lastOutput;
        prev.lastOutput = out;
      }
      continue;
    }
    const model = baseModel(msg.model);
    const entry = byModel.get(model) || {
      model,
      inputTokens: 0,
      outputTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      cacheCreation1hTokens: 0,
    };
    entry.inputTokens += count(u.input_tokens);
    entry.outputTokens += count(u.output_tokens);
    entry.cacheCreationTokens += count(u.cache_creation_input_tokens);
    entry.cacheReadTokens += count(u.cache_read_input_tokens);
    entry.cacheCreation1hTokens += count(u.cache_creation?.ephemeral_1h_input_tokens);
    byModel.set(model, entry);
    seen.set(id, { entry, lastOutput: count(u.output_tokens) });
  }
  return byModel;
}

/**
 * Consommation d'un step, par ordre de fiabilité :
 *  1. `result.modelUsage` — par modèle, sous-agents compris, sortie juste
 *     (usageSource "result_model_usage") ;
 *  2. `result.usage` — boucle principale seule, attribuée au modèle du step
 *     (usageSource "result_usage", vieux Claude Code sans `modelUsage`) ;
 *  3. messages `assistant` dédoublonnés — run interrompu, sortie sous-estimée
 *     (usageSource "assistant_dedup").
 * `reportedCostUsd` = `result.total_cost_usd`, l'estimation de Claude Code
 * (calculée côté client, pas la facturation) — envoyée pour contrôle croisé,
 * feedback-app garde son propre calcul.
 */
function parseUsage(turns, stepModelEnv) {
  const result = findResult(turns);
  const assistant = assistantUsageByModel(turns);

  let stepModel = stepModelEnv || "";
  if (!stepModel) {
    for (const turn of turns) {
      const m = turn && typeof turn === "object" ? turn.message?.model || turn.model : "";
      if (m) {
        stepModel = m;
        break;
      }
    }
  }

  let models = [];
  let usageSource = "assistant_dedup";
  const modelUsage = result && result.modelUsage;
  if (modelUsage && typeof modelUsage === "object" && Object.keys(modelUsage).length > 0) {
    usageSource = "result_model_usage";
    for (const [model, m] of Object.entries(modelUsage)) {
      if (!m || typeof m !== "object") continue;
      const cacheCreationTokens = count(m.cacheCreationInputTokens);
      const fromAssistant = assistant.get(baseModel(model));
      models.push({
        model,
        inputTokens: count(m.inputTokens),
        outputTokens: count(m.outputTokens),
        cacheCreationTokens,
        cacheReadTokens: count(m.cacheReadInputTokens),
        // Borne basse : boucle principale seulement (les sous-agents ne sont pas
        // dans les messages). Plafonnée au total d'écritures cache du modèle.
        cacheCreation1hTokens: Math.min(fromAssistant ? fromAssistant.cacheCreation1hTokens : 0, cacheCreationTokens),
      });
    }
  } else if (result && result.usage && typeof result.usage === "object") {
    usageSource = "result_usage";
    const u = result.usage;
    const cacheCreationTokens = count(u.cache_creation_input_tokens);
    let cache1h = count(u.cache_creation?.ephemeral_1h_input_tokens);
    if (!cache1h) for (const e of assistant.values()) cache1h += e.cacheCreation1hTokens;
    models.push({
      model: stepModel,
      inputTokens: count(u.input_tokens),
      outputTokens: count(u.output_tokens),
      cacheCreationTokens,
      cacheReadTokens: count(u.cache_read_input_tokens),
      cacheCreation1hTokens: Math.min(cache1h, cacheCreationTokens),
    });
  } else {
    models = [...assistant.values()].map((e) => ({ ...e, model: e.model || stepModel }));
  }

  models = models.filter(
    (m) => m.model && m.inputTokens + m.outputTokens + m.cacheCreationTokens + m.cacheReadTokens > 0,
  );

  const sum = (k) => models.reduce((acc, m) => acc + m[k], 0);
  const reported = result ? Number(result.total_cost_usd) : NaN;

  return {
    model: stepModel || (models[0] && models[0].model) || "",
    inputTokens: sum("inputTokens"),
    outputTokens: sum("outputTokens"),
    cacheCreationTokens: sum("cacheCreationTokens"),
    cacheReadTokens: sum("cacheReadTokens"),
    durationMs: result && typeof result.duration_ms === "number" ? result.duration_ms : 0,
    models,
    usageSource,
    reportedCostUsd: Number.isFinite(reported) && reported >= 0 ? reported : null,
  };
}

async function main() {
  const base = process.env.FEEDBACK_APP_URL;
  const secret = process.env.AGENT_CALLBACK_SECRET;
  if (!base || !secret) {
    warn("FEEDBACK_APP_URL / AGENT_CALLBACK_SECRET manquants — skip");
    return;
  }
  const repo = process.env.REPO || "";
  const [owner, ...rest] = repo.split("/");
  const name = rest.join("/");
  if (!owner || !name) {
    warn(`REPO invalide (attendu owner/repo): "${repo}" — skip`);
    return;
  }

  // Sans ticket, la ligne ne servirait à rien (l'agrégation se fait par issue) :
  // on ne poste pas plutôt que de tout ranger sous #0 (ancien comportement).
  const issueRaw = String(process.env.ISSUE_NUM || "").trim();
  if (!/^[1-9]\d*$/.test(issueRaw)) {
    warn(`ISSUE_NUM absent ou invalide ("${issueRaw}", step=${process.env.STEP_NAME}) — skip`);
    return;
  }

  const turns = loadTurns(process.env.EXEC_FILE || "");
  const tokens = parseUsage(turns, process.env.CLAUDE_MODEL || "");
  const total =
    tokens.inputTokens + tokens.outputTokens + tokens.cacheCreationTokens + tokens.cacheReadTokens;
  const usageLimit = detectUsageLimit(turns);
  if (total === 0 && !usageLimit) {
    warn(`0 token parsé (step=${process.env.STEP_NAME}) — skip POST`);
    return;
  }
  if (usageLimit) {
    warn(
      `limite d'usage détectée (step=${process.env.STEP_NAME}): status=${usageLimit.status} type=${usageLimit.rateLimitType} resetsAt=${usageLimit.resetsAt}`,
    );
  }

  const payload = {
    repo: { owner, name },
    ghIssueNumber: Number(issueRaw),
    runId: process.env.RUN_ID || "unknown",
    workflow: process.env.WORKFLOW_NAME || "unknown",
    step: process.env.STEP_NAME || "unknown",
    model: tokens.model,
    inputTokens: tokens.inputTokens,
    outputTokens: tokens.outputTokens,
    cacheCreationTokens: tokens.cacheCreationTokens,
    cacheReadTokens: tokens.cacheReadTokens,
    durationMs: tokens.durationMs,
    // Détail par modèle + provenance + estimation Claude Code. Les totaux
    // ci-dessus restent envoyés : une feedback-app pas encore à jour les lit
    // seuls (déploiement des deux dépôts dans n'importe quel ordre).
    models: tokens.models,
    usageSource: tokens.usageSource,
    reportedCostUsd: tokens.reportedCostUsd,
    ...(usageLimit ? { usageLimit } : {}),
  };

  const res = await postJson(`${base.replace(/\/$/, "")}/api/agent-callback/usage`, payload, {
    authorization: `Bearer ${secret}`,
  });
  if (!res.ok) {
    warn(`POST usage ${res.status}: ${res.body.slice(0, 200)}`);
    return;
  }
  warn(
    `usage envoyé: ${total} tokens (${payload.model}, step=${payload.step}, source=${payload.usageSource}, ` +
      `modèles=${payload.models.map((m) => m.model).join("+") || "-"}, estimation Claude Code=${payload.reportedCostUsd ?? "-"} $)`,
  );
}

module.exports = { parseUsage, assistantUsageByModel, findResult, baseModel, detectUsageLimit };

if (require.main === module) {
  main().catch((e) => {
    warn(`erreur inattendue: ${e.message}`);
    process.exit(0);
  });
}
