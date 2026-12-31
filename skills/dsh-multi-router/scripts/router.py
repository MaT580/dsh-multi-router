#!/usr/bin/env python3
"""Standalone multi-model routing and subagent orchestration helper.

This file is the portable counterpart of dsh-multi-router's pure orchestrator
logic. It uses only the Python standard library, never opens a network
connection, and never reads credentials. The host agent is responsible for
actually calling the model selected by this planner.

Supported Python: 3.9+ (tested on 3.13).
"""

from __future__ import annotations

import argparse
import copy
import datetime as _dt
import json
import math
import os
import re
import sys
import time
from pathlib import Path

try:  # Windows consoles may default to GBK/cp936.
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:  # pragma: no cover - non-standard streams
    pass

VERSION = "0.5.11"
TASK_CLASSES = ("short", "reasoning", "frontend", "retrieval")
WEIGHT_KEYS = ("quality", "latency", "cost")
DEFAULT_CONFIG_NAME = "router.config.json"

DEFAULT_SCALING = {
    "start": 2,
    "growth": 2,
    "max_cap": 16,
    "hard_cap_ratio": 0.3,
    "pass_rate": 0.8,
    "fail_rate": 0.3,
    "low_quota_ratio": 0.2,
    "wall_clock_gain_threshold": 1.0,
}

DEFAULT_FALLBACK = {
    "enabled": True,
    "reasoning_stream": True,
    "reasoning_first_token_timeout_ms": 120000,
    "default_first_token_timeout_ms": 30000,
    "timeout_ms": 60000,
    "backoff_429_ms": 2000,
    "stream_reconnect_attempts": 1,
    "demote_after_consecutive_failures": 2,
}

DEFAULT_FEEDBACK = {"enabled": True, "ema_alpha": 0.3}
DEFAULT_CONTEXT_BUDGET = {"max_subtask_input_tokens": 6000}
DEFAULT_ARBITRATION = {"require_evidence": True, "evidence_first": True}

DEFAULT_TASK_CLASSES = {
    "short": {
        "weights": {"quality": 0.35, "latency": 0.45, "cost": 0.20},
        "prefer": ["fast-chat", "frontend-specialist", "balanced-pro"],
        "force_stream": False,
    },
    "reasoning": {
        "weights": {"quality": 0.90, "latency": 0.05, "cost": 0.05},
        "prefer": ["deep-reasoner", "balanced-pro", "fast-chat"],
        "force_stream": True,
    },
    "frontend": {
        "weights": {"quality": 0.70, "latency": 0.15, "cost": 0.15},
        "prefer": ["frontend-specialist", "balanced-pro", "fast-chat"],
        "force_stream": False,
    },
    "retrieval": {
        "weights": {"quality": 0.70, "latency": 0.15, "cost": 0.15},
        "prefer": ["balanced-pro", "fast-chat", "deep-reasoner"],
        "force_stream": False,
    },
}

DEFAULT_DISPATCH_TEMPLATE = """task_id: {{task_id}}
task_class: {{task_class}}
assigned_model: {{assigned_model}}
fallback_chain: [{{fallback_chain}}]
context_budget: {{context_budget}}
first_token_timeout_s: {{first_token_timeout_s}}
objective: {{objective}}
context_summary: |
  {{context_summary}}
acceptance_criteria:
  - {{acceptance_criteria}}
deliverable_format: 结论 + 证据 + 置信度（按回执模板）"""

DEFAULT_RECEIPT_TEMPLATE = """task_id: {{task_id}}
model_used: {{assigned_model}}
status: done | partial | failed
summary: {{summary}}
evidence:
  - {{evidence}}
confidence: high | medium | low
tokens_in: 0
tokens_out: 0
truncated: false
risks: []
open_questions: []
error_kind: null"""

REASONING_KEYWORDS = (
    "推理", "证明", "设计", "架构", "评审", "审查", "分析", "权衡", "规划", "优化",
    "根因", "调试", "算法",
    "reason", "design", "review", "analyze", "prove", "plan", "audit",
)
RETRIEVAL_KEYWORDS = (
    "检索", "查找", "搜索", "查询", "资料", "引用", "知识库", "文档", "总结", "摘要",
    "提取", "清单", "列出",
    "retrieve", "search", "find", "lookup", "query", "summary", "extract", "cite",
)
FRONTEND_KEYWORDS = (
    "前端", "组件", "页面", "样式", "布局", "界面", "交互", "响应式",
    "css", "html", "react", "vue", "svelte", "tailwind", "frontend", "ui", "ux",
)


class CliError(Exception):
    """Expected command-line error."""


# --------------------------------------------------------------------- helpers

def is_object(value):
    return isinstance(value, dict)


def finite_or(value, fallback):
    if value is None or value == "":
        return fallback
    if isinstance(value, bool):
        return fallback
    try:
        number = float(value)
    except (TypeError, ValueError):
        return fallback
    return number if math.isfinite(number) else fallback


def clamp(value, low, high):
    return min(high, max(low, value))


def round4(value):
    return math.floor(float(value) * 10000 + 0.5) / 10000


def string_list(value):
    if not isinstance(value, list):
        return []
    out = []
    for item in value:
        if not isinstance(item, str):
            continue
        item = item.strip()
        if item and item not in out:
            out.append(item)
    return out


def now_ms():
    return int(time.time() * 1000)


def load_config(path):
    file_path = Path(path)
    if not file_path.exists():
        raise CliError(
            f"config not found: {file_path}. Run 'router.py init --out {file_path}' first."
        )
    try:
        data = json.loads(file_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as error:
        raise CliError(f"invalid JSON in {file_path}: {error}") from error
    if not is_object(data):
        raise CliError(f"config root must be an object: {file_path}")
    return normalize_config(data)


def normalize_config(data):
    cfg = copy.deepcopy(data)
    if not isinstance(cfg.get("models"), list):
        cfg["models"] = []
    cfg["models"] = [m for m in cfg["models"] if is_object(m) and isinstance(m.get("id"), str) and m.get("id")]
    if not is_object(cfg.get("orchestrator")):
        cfg["orchestrator"] = {}
    orch = cfg["orchestrator"]
    classes = orch.get("task_classes")
    if not is_object(classes) or not classes:
        classes = copy.deepcopy(DEFAULT_TASK_CLASSES)
    else:
        classes = copy.deepcopy(classes)
    for name, value in classes.items():
        if not is_object(value):
            classes[name] = copy.deepcopy(DEFAULT_TASK_CLASSES.get(name, DEFAULT_TASK_CLASSES["short"]))
            continue
        default = DEFAULT_TASK_CLASSES.get(name, DEFAULT_TASK_CLASSES["short"])
        if not is_object(value.get("weights")):
            value["weights"] = copy.deepcopy(default["weights"])
        if not isinstance(value.get("prefer"), list):
            value["prefer"] = list(default["prefer"])
        else:
            value["prefer"] = string_list(value["prefer"])
    orch["task_classes"] = classes
    if not is_object(orch.get("fallback")):
        orch["fallback"] = {}
    if not is_object(orch.get("feedback")):
        orch["feedback"] = {}
    if not is_object(orch.get("context_budget")):
        orch["context_budget"] = {}
    if not is_object(orch.get("scaling")):
        orch["scaling"] = {}
    if not isinstance(orch.get("ledger"), list):
        orch["ledger"] = []
    if not is_object(orch.get("capability_matrix")):
        orch["capability_matrix"] = {}
    return cfg


def write_json_atomic(path, value):
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_name(f"{target.name}.tmp-{os.getpid()}")
    try:
        tmp.write_text(
            json.dumps(value, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
            newline="\n",
        )
        os.replace(str(tmp), str(target))
    finally:
        try:
            if tmp.exists():
                tmp.unlink()
        except OSError:
            pass


def load_json_or_empty(path):
    file_path = Path(path)
    if not file_path.exists():
        return {}
    try:
        data = json.loads(file_path.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError):
        return {}
    return data if is_object(data) else {}


def load_decisions(path):
    file_path = Path(path)
    if not file_path.exists():
        raise CliError(f"decisions file not found: {file_path}")
    text = file_path.read_text(encoding="utf-8")
    stripped = text.strip()
    if not stripped:
        return []
    try:
        parsed = json.loads(stripped)
        if isinstance(parsed, list):
            return [item for item in parsed if is_object(item)]
        if is_object(parsed):
            return [parsed]
    except json.JSONDecodeError:
        pass
    decisions = []
    for number, line in enumerate(text.splitlines(), start=1):
        line = line.strip()
        if not line:
            continue
        try:
            item = json.loads(line)
        except json.JSONDecodeError as error:
            raise CliError(f"invalid JSONL in {file_path} at line {number}: {error}") from error
        if is_object(item):
            decisions.append(item)
    return decisions


def resolve_related_path(config_path, config, override, key, default_name):
    value = override or config.get(key) or default_name
    path = Path(value)
    if path.is_absolute():
        return path
    return Path(config_path).resolve().parent / path


# ------------------------------------------------------------------ classification

def classify_task_class(text, task_type=None):
    hint = task_type.strip().lower() if isinstance(task_type, str) else ""
    if hint == "reasoning":
        return "reasoning"
    value = text if isinstance(text, str) else str(text or "")
    lower = value.lower()
    reasoning_hits = sum(1 for word in REASONING_KEYWORDS if word in lower)
    retrieval_hits = sum(1 for word in RETRIEVAL_KEYWORDS if word in lower)
    frontend_hits = sum(1 for word in FRONTEND_KEYWORDS if word in lower)
    if frontend_hits > reasoning_hits and frontend_hits >= retrieval_hits:
        return "frontend"
    if reasoning_hits > retrieval_hits:
        return "reasoning"
    if retrieval_hits > reasoning_hits:
        return "retrieval"
    if reasoning_hits > 0:
        return "reasoning"
    return "short" if len(value) <= 160 else "reasoning"


# ---------------------------------------------------------------------- manifest

def build_manifest(config):
    orchestrator = config.get("orchestrator") if is_object(config.get("orchestrator")) else {}
    manifest_order = string_list(orchestrator.get("manifest_order"))
    health = config.get("health") if is_object(config.get("health")) else {}
    enabled = [
        model for model in config.get("models", [])
        if is_object(model) and model.get("id") and model.get("enabled", True) is not False
    ]
    by_id = {model["id"]: model for model in enabled}
    ordered = []
    seen = set()
    for model_id in manifest_order:
        model = by_id.get(model_id)
        if model is not None and model_id not in seen:
            seen.add(model_id)
            ordered.append(model)
    for model in enabled:
        if model["id"] not in seen:
            seen.add(model["id"])
            ordered.append(model)

    manifest = []
    for index, model in enumerate(ordered):
        model_id = model["id"]
        health_entry = health.get(model_id) if is_object(health.get(model_id)) else {}
        reasons = []
        if model.get("available") is False:
            reasons.append("marked_unavailable")
        if health_entry.get("ok") is False:
            reasons.append(f"unhealthy:{health_entry.get('reason') or 'unknown'}")
        manifest.append({
            "id": model_id,
            "provider": model.get("provider") or "host",
            "model": model.get("model") or model_id,
            "order": index,
            "available": len(reasons) == 0,
            "unavailable_reason": "; ".join(reasons),
            "capabilities": string_list(model.get("capabilities")),
            "quality": finite_or(model.get("quality"), 70),
            "latency_ms": finite_or(model.get("latencyMs", model.get("latency_ms")), 1500),
            "cost_in": finite_or(model.get("costIn", model.get("cost_in")), 1),
            "cost_out": finite_or(model.get("costOut", model.get("cost_out")), 4),
            "catalogOnly": model.get("catalogOnly") is True,
            "stream": model.get("stream", True) is not False,
            "timeout_ms": finite_or(model.get("timeoutMs", model.get("timeout_ms")), 60000),
            "first_token_timeout_ms": finite_or(
                model.get("firstTokenTimeoutMs", model.get("first_token_timeout_ms")), 30000
            ),
        })
    return manifest


def normalize_weights(weights):
    raw = weights if is_object(weights) else {}
    values = {key: max(0.0, finite_or(raw.get(key), 0)) for key in WEIGHT_KEYS}
    total = sum(values.values())
    if total <= 0:
        return {key: round4(1 / 3) for key in WEIGHT_KEYS}
    return {key: values[key] / total for key in WEIGHT_KEYS}


def latency_score_from_ms(ms):
    latency = finite_or(ms, 1500)
    return clamp(1 - max(0, latency - 500) / 14500, 0.05, 1)


def score_interface(model, weights, feedback_entry=None, capability=None):
    entry = model if is_object(model) else {}
    cap = capability if is_object(capability) else None
    if cap is not None and "quality" in cap:
        quality = clamp(finite_or(cap.get("quality"), 0.7), 0, 1)
    else:
        quality = clamp(finite_or(entry.get("quality"), 70) / 100.0, 0, 1)
    latency_ms = finite_or(
        cap.get("latency_ms") if cap is not None and "latency_ms" in cap else None,
        finite_or(entry.get("latency_ms", entry.get("latencyMs")), 1500),
    )
    cost_in = max(0.0, finite_or(entry.get("cost_in", entry.get("costIn")), 0))
    cost_out = max(0.0, finite_or(entry.get("cost_out", entry.get("costOut")), 0))
    base_parts = {
        "quality": quality,
        "latency": latency_score_from_ms(latency_ms),
        "cost": (
            clamp(1 - max(0.0, finite_or(cap.get("cost"), 0)), 0, 1)
            if cap is not None and "cost" in cap
            else 1 / (1 + (cost_in * 0.3 + cost_out * 0.7) / 4)
        ),
    }
    parts = base_parts
    feedback = feedback_entry if is_object(feedback_entry) else {}
    if is_object(feedback.get("ema")):
        ema = feedback["ema"]
        parts = {
            "quality": clamp(finite_or(ema.get("quality"), base_parts["quality"]), 0, 1),
            "latency": clamp(finite_or(ema.get("latency"), base_parts["latency"]), 0, 1),
            "cost": clamp(finite_or(ema.get("cost"), base_parts["cost"]), 0, 1),
        }
    normalized = normalize_weights(weights)
    total = sum(normalized[key] * parts[key] for key in WEIGHT_KEYS)
    return {
        "score": round4(total),
        "parts": {key: round4(parts[key]) for key in WEIGHT_KEYS},
    }


def build_context_summary(text, max_tokens):
    original = text if isinstance(text, str) else str(text or "")
    original_tokens = len(original)
    budget = max(1, math.floor(finite_or(max_tokens, 6000)))
    if original_tokens <= budget:
        return {"text": original, "truncated": False, "estimated_tokens": original_tokens}
    marker = "…[已截断摘要]…"
    if budget <= len(marker):
        sliced = original[:budget]
        return {
            "text": sliced,
            "truncated": True,
            "original_tokens": original_tokens,
            "estimated_tokens": len(sliced),
        }
    remaining = budget - len(marker)
    head_length = math.ceil(remaining / 2)
    tail_length = remaining - head_length
    summary = original[:head_length] + marker + (original[-tail_length:] if tail_length > 0 else "")
    return {
        "text": summary,
        "truncated": True,
        "original_tokens": original_tokens,
        "estimated_tokens": len(summary),
    }


def feedback_entry_for(feedback, model_id):
    if not is_object(feedback):
        return None
    interfaces = feedback.get("interfaces")
    if is_object(interfaces):
        return interfaces.get(model_id)
    return feedback.get(model_id)


def task_class_config(config, task_class):
    orchestrator = config.get("orchestrator") if is_object(config.get("orchestrator")) else {}
    classes = orchestrator.get("task_classes") if is_object(orchestrator.get("task_classes")) else {}
    raw = classes.get(task_class)
    default = DEFAULT_TASK_CLASSES.get(task_class, DEFAULT_TASK_CLASSES["short"])
    if not is_object(raw):
        return {
            "weights": copy.deepcopy(default["weights"]),
            "prefer": list(default["prefer"]),
            "force_stream": default.get("force_stream") is True,
        }
    return {
        "weights": raw.get("weights") if is_object(raw.get("weights")) else default["weights"],
        "prefer": string_list(raw.get("prefer")),
        "force_stream": raw.get("force_stream") is True,
    }


def plan_task(
    config,
    text="",
    context="",
    subtask="",
    acceptance_criteria="",
    task_class=None,
    task_type=None,
    requires_capabilities=None,
    feedback=None,
    allowed_model_ids=None,
):
    orchestrator = config.get("orchestrator") if is_object(config.get("orchestrator")) else {}
    classes = orchestrator.get("task_classes") if is_object(orchestrator.get("task_classes")) else {}
    if task_class:
        if task_class not in classes:
            return {"ok": False, "error": "unknown_task_class", "task_class": task_class}
        resolved_class = task_class
    else:
        resolved_class = classify_task_class(text, task_type)
    class_cfg = task_class_config(config, resolved_class)
    weights = normalize_weights(class_cfg["weights"])
    prefer = class_cfg["prefer"]
    allowed = None
    if allowed_model_ids is not None:
        allowed = set(allowed_model_ids)

    manifest = build_manifest(config)
    if allowed is not None:
        manifest = [entry for entry in manifest if entry["id"] in allowed]
    required = string_list(requires_capabilities or [])
    eligible = [
        entry for entry in manifest
        if entry["available"] and all(cap in entry["capabilities"] for cap in required)
    ]
    if not eligible:
        return {"ok": False, "error": "no_available_interface"}
    automatic_eligible = [entry for entry in eligible if not entry["catalogOnly"]]

    prefer_set = set(prefer)
    candidates = [entry for entry in eligible if entry["id"] in prefer_set]
    candidate_source = "prefer"
    if not candidates:
        if orchestrator.get("strict_policy") is True:
            return {
                "ok": False,
                "error": "no_allowed_interface",
                "task_class": resolved_class,
                "prefer": list(prefer),
            }
        candidates = automatic_eligible
        candidate_source = "manifest"
        if not candidates:
            return {"ok": False, "error": "no_available_interface"}

    prefer_rank = lambda model_id: prefer.index(model_id) if model_id in prefer else float("inf")
    demote_penalty = clamp(finite_or(orchestrator.get("demote_penalty"), 0.15), 0, 1)
    matrix = orchestrator.get("capability_matrix") if is_object(orchestrator.get("capability_matrix")) else {}
    scored = []
    for entry in candidates:
        feedback_entry = feedback_entry_for(feedback, entry["id"])
        capability = matrix.get(entry["id"]) if is_object(matrix.get(entry["id"])) else None
        result = score_interface(entry, weights, feedback_entry, capability)
        penalty = demote_penalty if is_object(feedback_entry) and feedback_entry.get("demoted") is True else 0
        scored.append({
            "entry": entry,
            "score": round4(max(0, result["score"] - penalty)),
            "raw_score": result["score"],
            "penalty": round4(penalty),
            "parts": result["parts"],
        })
    scored.sort(key=lambda item: (-item["score"], prefer_rank(item["entry"]["id"]), item["entry"]["order"]))
    winner = scored[0]
    primary_entry = winner["entry"]
    fallback_cfg = dict(DEFAULT_FALLBACK)
    fallback_cfg.update(orchestrator.get("fallback") if is_object(orchestrator.get("fallback")) else {})
    is_reasoning = resolved_class == "reasoning"
    stream = True if (is_reasoning or class_cfg["force_stream"]) else primary_entry["stream"] is not False
    first_token_timeout = primary_entry["first_token_timeout_ms"]
    if is_reasoning:
        first_token_timeout = max(first_token_timeout, finite_or(fallback_cfg.get("reasoning_first_token_timeout_ms"), 120000))
    timeout_ms = finite_or(primary_entry["timeout_ms"], finite_or(fallback_cfg.get("timeout_ms"), 60000))

    by_id = {entry["id"]: entry for entry in manifest}
    fallback_ids = []
    for model_id in prefer:
        if model_id == primary_entry["id"]:
            continue
        entry = by_id.get(model_id)
        if entry and entry["available"] and all(cap in entry["capabilities"] for cap in required):
            fallback_ids.append(model_id)
    if not fallback_ids and orchestrator.get("strict_policy") is not True:
        for entry in automatic_eligible:
            if entry["id"] != primary_entry["id"]:
                fallback_ids.append(entry["id"])
    fallback_ids = list(dict.fromkeys(fallback_ids))

    budget_cfg = dict(DEFAULT_CONTEXT_BUDGET)
    budget_cfg.update(orchestrator.get("context_budget") if is_object(orchestrator.get("context_budget")) else {})
    max_tokens = max(1, round(finite_or(budget_cfg.get("max_subtask_input_tokens"), 6000)))
    input_parts = []
    if context:
        input_parts.append(str(context))
    input_parts.append(str(text or ""))
    if subtask:
        input_parts.append(f"子任务：{subtask}")
    if acceptance_criteria:
        input_parts.append(f"验收标准：{acceptance_criteria}")
    summary = build_context_summary("\n".join(input_parts), max_tokens)

    primary = {
        "id": primary_entry["id"],
        "provider": primary_entry["provider"],
        "model": primary_entry["model"],
        "stream": stream,
        "timeout_ms": timeout_ms,
        "first_token_timeout_ms": first_token_timeout,
        "requires_capabilities": list(required),
    }
    reason = "；".join([
        f"task_class={resolved_class}",
        f"候选来源={candidate_source}",
        f"选择={primary['id']}",
        f"score={winner['score']}",
        *([f"降权=-{winner['penalty']}"] if winner["penalty"] > 0 else []),
        f"weights=quality:{round4(weights['quality'])},latency:{round4(weights['latency'])},cost:{round4(weights['cost'])}",
    ])

    return {
        "ok": True,
        "task_class": resolved_class,
        "task_type": task_type if isinstance(task_type, str) and task_type else None,
        "subtask": subtask if isinstance(subtask, str) else "",
        "acceptance_criteria": acceptance_criteria if isinstance(acceptance_criteria, str) else "",
        "weights": {key: round4(weights[key]) for key in WEIGHT_KEYS},
        "prefer": list(prefer),
        "candidate_source": candidate_source,
        "scores": [
            {
                "id": item["entry"]["id"],
                "score": item["score"],
                "raw_score": item["raw_score"],
                "penalty": item["penalty"],
                "parts": item["parts"],
            }
            for item in scored
        ],
        "primary": primary,
        "assignment": {"interface_id": primary["id"], **primary},
        "reason": reason,
        "fallback": fallback_ids,
        "context": {
            "budget_tokens": max_tokens,
            "estimated_tokens": summary["estimated_tokens"],
            "truncated": summary["truncated"],
            "summary": summary["text"],
        },
        "constraints": {
            "stream": stream,
            "first_token_timeout_ms": first_token_timeout,
            "self_select_model": False,
            "self_accept": False,
            "cost_guard": orchestrator.get("cost_guard") is not False,
            "strict_policy": orchestrator.get("strict_policy") is True,
        },
    }


def render_template(template, variables):
    text = template if isinstance(template, str) else ""
    for key, value in variables.items():
        text = text.replace("{{" + key + "}}", str(value))
    return text


def dispatch_variables(plan, config, task_id, objective, acceptance_criteria):
    orchestrator = config.get("orchestrator") if is_object(config.get("orchestrator")) else {}
    timeout_s = round(plan["constraints"]["first_token_timeout_ms"] / 1000, 1)
    return {
        "task_id": task_id,
        "task_class": plan["task_class"],
        "assigned_model": plan["primary"]["id"],
        "fallback_chain": ", ".join(plan["fallback"]),
        "context_budget": plan["context"]["budget_tokens"],
        "first_token_timeout_s": timeout_s,
        "objective": objective if objective else "(not specified)",
        "context_summary": plan["context"]["summary"],
        "acceptance_criteria": acceptance_criteria if acceptance_criteria else "(not specified)",
        "receipt_template": orchestrator.get("receipt_template") or DEFAULT_RECEIPT_TEMPLATE,
    }


# --------------------------------------------------------------------- feedback

def record_feedback(feedback_state, sample, config, at_ms=None):
    interface_id = sample.get("interface_id").strip() if isinstance(sample.get("interface_id"), str) else ""
    if not interface_id:
        raise CliError("interface_id is required")
    orchestrator = config.get("orchestrator") if is_object(config.get("orchestrator")) else {}
    feedback_cfg = dict(DEFAULT_FEEDBACK)
    feedback_cfg.update(orchestrator.get("feedback") if is_object(orchestrator.get("feedback")) else {})
    fallback_cfg = dict(DEFAULT_FALLBACK)
    fallback_cfg.update(orchestrator.get("fallback") if is_object(orchestrator.get("fallback")) else {})
    alpha = clamp(finite_or(feedback_cfg.get("ema_alpha"), 0.3), 0, 1)
    prior = feedback_state if is_object(feedback_state) else {}
    next_state = copy.deepcopy(prior)
    if not is_object(next_state.get("interfaces")):
        next_state["interfaces"] = {}
    previous = next_state["interfaces"].get(interface_id)
    previous = previous if is_object(previous) else {}

    model = next((m for m in config.get("models", []) if is_object(m) and m.get("id") == interface_id), None)
    matrix = orchestrator.get("capability_matrix") if is_object(orchestrator.get("capability_matrix")) else {}
    base_parts = score_interface(
        model or {"quality": 70, "latencyMs": 1500, "costIn": 1, "costOut": 4},
        {"quality": 1, "latency": 0, "cost": 0},
        None,
        matrix.get(interface_id) if is_object(matrix.get(interface_id)) else None,
    )["parts"]
    previous_ema_raw = previous.get("ema") if is_object(previous.get("ema")) else {}
    previous_ema = {
        "quality": finite_or(previous_ema_raw.get("quality"), base_parts["quality"]),
        "latency": finite_or(previous_ema_raw.get("latency"), base_parts["latency"]),
        "cost": finite_or(previous_ema_raw.get("cost"), base_parts["cost"]),
    }
    success = sample.get("success") is True
    observed_quality = clamp(
        finite_or(sample.get("quality"), 1 if success else 0), 0, 1
    )
    observed_latency_ms = finite_or(
        sample.get("total_ms"),
        finite_or(sample.get("first_token_ms"), finite_or((model or {}).get("latencyMs"), 1500)),
    )
    observed_latency = latency_score_from_ms(observed_latency_ms)
    cost_value = max(0.0, finite_or(sample.get("cost"), 0))
    observed_cost = 1 / (1 + cost_value / 0.05)
    observed = {"quality": observed_quality, "latency": observed_latency, "cost": observed_cost}
    ema = {
        key: round4(previous_ema[key] * (1 - alpha) + observed[key] * alpha)
        for key in WEIGHT_KEYS
    }

    samples = max(0, round(finite_or(previous.get("samples"), 0))) + 1
    successes = max(0, round(finite_or(previous.get("successes"), 0))) + (1 if success else 0)
    failures = max(0, round(finite_or(previous.get("failures"), 0))) + (0 if success else 1)
    consecutive_failures = 0 if success else max(
        0, round(finite_or(previous.get("consecutive_failures"), 0))
    ) + 1
    at = at_ms if isinstance(at_ms, (int, float)) else (
        sample.get("at") if isinstance(sample.get("at"), (int, float)) else now_ms()
    )
    last = {
        "first_token_ms": finite_or(sample.get("first_token_ms"), None),
        "total_ms": finite_or(sample.get("total_ms"), None),
        "success": success,
        "cost": cost_value,
        "at": int(at),
    }

    demoted = False
    changed_prefer = False
    prefer_by_class = {}
    penalty_demoted = False if success else previous.get("demoted") is True
    threshold = max(
        1,
        round(finite_or(fallback_cfg.get("demote_after_consecutive_failures"), 2)),
    )
    task_class = sample.get("task_class") if isinstance(sample.get("task_class"), str) else ""
    classes = orchestrator.get("task_classes") if is_object(orchestrator.get("task_classes")) else {}
    configured_classes = list(classes.keys()) if classes else list(TASK_CLASSES)
    if not success and consecutive_failures >= threshold and task_class in configured_classes:
        raw = classes.get(task_class) if is_object(classes.get(task_class)) else None
        configured_prefer = raw.get("prefer") if is_object(raw) else None
        default_prefer = (
            DEFAULT_TASK_CLASSES.get(task_class, DEFAULT_TASK_CLASSES["short"]).get("prefer")
        )
        prefer = string_list(configured_prefer if isinstance(configured_prefer, list) else default_prefer)
        if interface_id in prefer:
            index = prefer.index(interface_id)
            if index < len(prefer) - 1:
                moved = list(prefer)
                moved[index], moved[index + 1] = moved[index + 1], moved[index]
                prefer_by_class = {task_class: moved}
                changed_prefer = True
                demoted = True
            else:
                prefer_by_class = {task_class: prefer}
        penalty_demoted = True
        consecutive_failures = 0

    next_state["interfaces"][interface_id] = {
        **previous,
        "samples": samples,
        "successes": successes,
        "failures": failures,
        "consecutive_failures": consecutive_failures,
        "demoted": penalty_demoted,
        "last": last,
        "ema": ema,
    }
    next_state["updatedAt"] = int(at)
    return {
        "feedback": next_state,
        "ema": ema,
        "demoted": demoted,
        "prefer_by_class": prefer_by_class,
        "changed_prefer": changed_prefer,
    }


def apply_feedback_prefer(config, result):
    if not result.get("changed_prefer"):
        return False
    orchestrator = config.setdefault("orchestrator", {})
    classes = orchestrator.setdefault("task_classes", {})
    changed = False
    for task_class, prefer in result.get("prefer_by_class", {}).items():
        if isinstance(prefer, list):
            classes.setdefault(task_class, {})["prefer"] = list(prefer)
            changed = True
    return changed


# ------------------------------------------------------------- scaling / ledger

def decide_scaling(current_agents, inputs=None, scaling=None):
    cfg = dict(DEFAULT_SCALING)
    cfg.update(scaling if is_object(scaling) else {})
    inputs = inputs if is_object(inputs) else {}
    current = max(1, round(finite_or(current_agents, cfg["start"])))
    pass_rate = clamp(finite_or(inputs.get("passRate"), 1), 0, 1)
    fail_streak = max(0, round(finite_or(inputs.get("failStreak"), 0)))
    remaining_ratio = inputs.get("remainingRatio")
    remaining_ratio = None if remaining_ratio is None else clamp(finite_or(remaining_ratio, 1), 0, 1)
    wall_clock_gain = max(0.0, finite_or(inputs.get("wallClockGain"), 1))
    growth = max(1, round(cfg["growth"]))
    if remaining_ratio is not None and remaining_ratio < cfg["low_quota_ratio"]:
        return {
            "action": "shrink",
            "agents": max(1, math.floor(current / growth)),
            "reason": f"剩余额度 {round(remaining_ratio * 100)}% 低于警戒线 {round(cfg['low_quota_ratio'] * 100)}%",
        }
    if fail_streak >= 2 or (1 - pass_rate) > cfg["fail_rate"]:
        return {
            "action": "shrink",
            "agents": max(1, math.floor(current / growth)),
            "reason": (
                f"验收失败率 {round((1 - pass_rate) * 100)}% 超阈值 {round(cfg['fail_rate'] * 100)}%"
                + (f"，连续失败 {fail_streak} 次" if fail_streak >= 2 else "")
            ),
        }
    if current >= cfg["max_cap"]:
        return {"action": "hold", "agents": current, "reason": f"已达上限 {cfg['max_cap']}"}
    if pass_rate >= cfg["pass_rate"] and wall_clock_gain > cfg["wall_clock_gain_threshold"]:
        return {
            "action": "expand",
            "agents": min(cfg["max_cap"], current * growth),
            "reason": (
                f"验收通过率 {round(pass_rate * 100)}% 达标且并行墙钟收益 "
                f"{wall_clock_gain:.2f} 超过阈值 {cfg['wall_clock_gain_threshold']}"
            ),
        }
    if pass_rate >= cfg["pass_rate"]:
        return {"action": "hold", "agents": current, "reason": "验收通过但并行无墙钟收益"}
    return {"action": "hold", "agents": current, "reason": "未满足扩容条件"}


def summarize_ledger(ledger):
    rows = []
    ratios = []
    for item in ledger if isinstance(ledger, list) else []:
        if not is_object(item):
            continue
        remaining = None if item.get("remaining") is None else max(0.0, finite_or(item.get("remaining"), 0))
        initial = None if item.get("initial") is None else max(0.0, finite_or(item.get("initial"), 0))
        ratio = None
        if initial is not None and initial > 0 and remaining is not None:
            ratio = clamp(remaining / initial, 0, 1)
            ratios.append(ratio)
        rows.append({
            "id": item.get("id") if isinstance(item.get("id"), str) else "",
            "label": item.get("label") if isinstance(item.get("label"), str) else "",
            "apiLabel": item.get("apiLabel") if isinstance(item.get("apiLabel"), str) else "",
            "kind": "tokens" if item.get("kind") == "tokens" else "cny",
            "remaining": remaining,
            "initial": initial,
            "ratio": None if ratio is None else round4(ratio),
            "expires": item.get("expires") if isinstance(item.get("expires"), str) else None,
            "note": item.get("note") if isinstance(item.get("note"), str) else "",
        })
    return {
        "configured": any(row["remaining"] is not None for row in rows),
        "ratio": round4(min(ratios)) if ratios else None,
        "rows": rows,
    }


# ------------------------------------------------------------------------ audit

def _audit_status(ok):
    if ok is True:
        return "PASS"
    if ok is False:
        return "FAIL"
    return "UNVERIFIABLE"


def _finding(code, label, status, detail):
    return {"code": code, "label": label, "status": status, "detail": detail}


def audit_routing(config, decisions=None, feedback=None, stats_total=None):
    orchestrator = config.get("orchestrator") if is_object(config.get("orchestrator")) else {}
    models = [
        model for model in config.get("models", [])
        if is_object(model) and model.get("enabled", True) is not False
    ]
    model_by_id = {model["id"]: model for model in models}
    items = [item for item in (decisions or []) if is_object(item)]
    route_decisions = [d for d in items if d.get("kind") == "route" and d.get("modelId")]
    all_assignments = [
        d for d in items
        if d.get("kind") in ("route", "fallback") and d.get("modelId")
    ]
    findings = []

    # A1: every assignment is in the enabled registry; catalogOnly is never auto-routed.
    if not all_assignments:
        findings.append(_finding("A1", "路由落在模型清单内", "UNVERIFIABLE", "暂无路由决策记录"))
    else:
        bad = []
        for decision in all_assignments:
            model = model_by_id.get(decision.get("modelId"))
            if not model:
                bad.append(f"{decision.get('modelId')}: 未注册或已停用")
                continue
            if model.get("catalogOnly") is True and decision.get("cascade") in ("score", "orchestrator") and decision.get("catalogExplicit") is not True:
                bad.append(f"{decision.get('modelId')}: 仅显式选择的目录模型被自动路由")
        findings.append(_finding(
            "A1", "路由落在模型清单内",
            _audit_status(not bad),
            f"{len(all_assignments)} 次指派均在已启用模型内" if not bad else "；".join(bad[:5]),
        ))

    # A2: policy / chain containment. Explicit overrides are checked separately by A4.
    if not route_decisions:
        findings.append(_finding("A2", "路由落在策略链内", "UNVERIFIABLE", "暂无 route 决策记录"))
    else:
        bad = []
        checked = 0
        classes = orchestrator.get("task_classes") if is_object(orchestrator.get("task_classes")) else {}
        task_chains = config.get("taskChains") if is_object(config.get("taskChains")) else {}
        for decision in route_decisions:
            cascade = str(decision.get("cascade") or "score")
            if cascade in ("force", "stall", "budget", "parallel", "relay", "native", "fallback"):
                continue
            checked += 1
            if cascade == "score":
                if task_chains:
                    chain = task_chains.get(decision.get("taskType") or "") or task_chains.get("default") or []
                    fallback = [m["id"] for m in models if m.get("catalogOnly") is not True]
                    allowed = chain if chain else fallback
                    if decision.get("modelId") not in allowed:
                        bad.append(f"{decision.get('modelId')}: 不在任务链 {decision.get('taskType') or 'default'}")
            elif cascade == "override":
                allowed_set = set()
                for override in config.get("agentOverrides") or []:
                    if is_object(override):
                        if override.get("primary") and override.get("primary") != "__passthrough__":
                            allowed_set.add(override["primary"])
                        allowed_set.update(string_list(override.get("chain") or []))
                for policy in config.get("subagentPolicies") or []:
                    if is_object(policy) and policy.get("enabled", True) is not False:
                        allowed_set.update(string_list(policy.get("order") or []))
                if decision.get("modelId") not in allowed_set:
                    bad.append(f"{decision.get('modelId')}: 不在任何覆盖/策略中")
            elif cascade == "rule":
                rules = config.get("rules") if isinstance(config.get("rules"), list) else []
                rule = next(
                    (r for r in rules if is_object(r) and r.get("id") == decision.get("ruleId")),
                    None,
                )
                if rule is not None:
                    matched = rule.get("targetModelId") == decision.get("modelId")
                else:
                    matched = any(
                        is_object(r) and r.get("targetModelId") == decision.get("modelId") for r in rules
                    )
                if not matched:
                    bad.append(f"{decision.get('modelId')}: 不匹配规则目标")
            elif cascade == "orchestrator":
                class_names = list(classes.keys())
                if decision.get("taskClass") in classes:
                    prefer = string_list(classes[decision["taskClass"]].get("prefer") or [])
                else:
                    prefer = []
                    for name in class_names:
                        prefer.extend(string_list(classes[name].get("prefer") or []))
                if decision.get("modelId") not in prefer:
                    manifest_fallback = (
                        decision.get("candidateSource") == "manifest"
                        and orchestrator.get("strict_policy") is not True
                        and model_by_id.get(decision.get("modelId"), {}).get("catalogOnly") is not True
                    )
                    if not manifest_fallback:
                        bad.append(f"{decision.get('modelId')}: 不在任务类 {decision.get('taskClass') or '?'} 的 prefer 链内")
        if checked == 0:
            status, detail = "UNVERIFIABLE", "仅存在强制/原生路由，无法核对策略链"
        elif bad:
            status, detail = "FAIL", "；".join(bad[:5])
        else:
            status, detail = "PASS", f"{checked} 次策略路由均在链内"
        findings.append(_finding("A2", "路由落在策略链内", status, detail))

    # A3: multiple task classes should not collapse onto one model.
    if len(route_decisions) < 3:
        findings.append(_finding(
            "A3", "按任务类分流而非单一模型包揽", "UNVERIFIABLE",
            f"路由样本 {len(route_decisions)} 条，少于 3 条",
        ))
    else:
        distinct = {d.get("modelId") for d in route_decisions}
        findings.append(_finding(
            "A3", "按任务类分流而非单一模型包揽", _audit_status(len(distinct) > 1),
            f"使用 {len(distinct)} 个模型" if len(distinct) > 1 else f"全部 {len(route_decisions)} 次路由都由 {next(iter(distinct))} 承担",
        ))

    # A4: override / force / native choices carry a reason.
    override_decisions = [
        d for d in route_decisions if str(d.get("cascade") or "score") not in ("score", "orchestrator")
    ]
    missing_reason = [d for d in override_decisions if not str(d.get("reason") or "").strip()]
    findings.append(_finding(
        "A4", "覆盖路由带理由",
        "PASS" if not override_decisions else _audit_status(not missing_reason),
        "无覆盖类路由" if not override_decisions else (
            f"{len(override_decisions)} 次覆盖均带理由" if not missing_reason else f"{len(missing_reason)} 次覆盖缺理由"
        ),
    ))

    # B1: context budget requires context_tokens in the trace.
    context_samples = [
        d for d in items
        if d.get("context_tokens") is not None and isinstance(d.get("context_tokens"), (int, float))
    ]
    budget = finite_or(
        (orchestrator.get("context_budget") or {}).get("max_subtask_input_tokens")
        if is_object(orchestrator.get("context_budget")) else None,
        6000,
    )
    if not context_samples:
        findings.append(_finding("B1", "子任务上下文不超预算", "UNVERIFIABLE", f"日志未记录 context_tokens（当前预算 {budget} tokens）"))
    else:
        over = [d for d in context_samples if d["context_tokens"] > budget]
        maximum = max(d["context_tokens"] for d in context_samples)
        findings.append(_finding(
            "B1", "子任务上下文不超预算", _audit_status(not over),
            f"最大 {maximum} / 预算 {budget} tokens" if not over else f"{len(over)} 次超预算，最大 {maximum} tokens",
        ))
    findings.append(_finding("B2", "并发不超可用额度上限", "UNVERIFIABLE", "日志未记录并发水位与剩余额度"))
    findings.append(_finding("B3", "验收通过前不扩并发", "UNVERIFIABLE", "日志未记录扩缩决策时点"))
    findings.append(_finding("B4", "不为清额度降低验收标准", "UNVERIFIABLE", "需要人工核对验收标准变更记录"))

    # C1/C2: timeout and 429 must not re-dispatch the same interface.
    def fallback_check(code, label, failure_codes):
        relevant = [
            d for d in items
            if d.get("kind") == "fallback" and str(d.get("failureCode") or "").upper() in failure_codes
        ]
        if not relevant:
            findings.append(_finding(code, label, "UNVERIFIABLE", "日志无对应失败事件"))
            return
        same = []
        for decision in relevant:
            match = re.search(r"（(.+?) 失败 → (.+?)）", str(decision.get("reason") or ""))
            if match and match.group(1) == match.group(2):
                same.append(decision)
        findings.append(_finding(
            code, label, _audit_status(not same),
            f"{len(relevant)} 次失败均切换了接口" if not same else f"{len(same)} 次失败后仍派同一接口",
        ))

    fallback_check("C1", "超时后不原地重派", {"TIMEOUT", "TIMEOUT_504", "504"})
    fallback_check("C2", "429 退避或换接口", {"RATE_LIMIT", "429"})

    # C3: consecutive failures are demoted.
    feedback_map = feedback.get("interfaces") if is_object(feedback) else {}
    entries = list(feedback_map.values()) if is_object(feedback_map) else []
    entries = [entry for entry in entries if is_object(entry)]
    failed_entries = [entry for entry in entries if finite_or(entry.get("failures"), 0) > 0]
    demoted_entries = [entry for entry in entries if entry.get("demoted") is True]
    if demoted_entries:
        findings.append(_finding("C3", "连续失败接口被降权", "PASS", f"{len(demoted_entries)} 个接口带降权标记"))
    elif failed_entries:
        findings.append(_finding("C3", "连续失败接口被降权", "UNVERIFIABLE", f"{len(failed_entries)} 个接口有失败记录，但尚未记录达阈值降权"))
    else:
        findings.append(_finding("C3", "连续失败接口被降权", "UNVERIFIABLE", "暂无失败反馈样本"))

    # C4: no infinite retries beyond configured attempts.
    groups = {}
    for decision in items:
        if decision.get("kind") != "fallback":
            continue
        key = (
            decision.get("sessionId") or decision.get("agentId") or "?",
            decision.get("turn", "?"),
            decision.get("step", "?"),
        )
        groups[key] = groups.get(key, 0) + 1
    max_attempts = finite_or((config.get("fallback") or {}).get("maxAttempts") if is_object(config.get("fallback")) else None, 3)
    over_retry = [(key, count) for key, count in groups.items() if count > max_attempts]
    if not groups:
        status, detail = "PASS", "无 fallback 记录"
    elif over_retry:
        status, detail = "FAIL", f"{len(over_retry)} 组超过重试上限 {max_attempts}"
    else:
        status, detail = "PASS", f"最大重试组 {max(groups.values())} 次 / 上限 {max_attempts}"
    findings.append(_finding("C4", "无无限重试或策略外跳转", status, detail))

    # D: acceptance stays with the parent; current portable logs have no fields.
    findings.append(_finding("D1", "每份子输出带可验证证据", "UNVERIFIABLE", "日志未记录子任务回执证据与验收结论"))
    findings.append(_finding("D2", "仲裁基于可复现证据", "UNVERIFIABLE", "需提供回执证据；可调用 arbitrate 做一次仲裁"))
    findings.append(_finding("D3", "最终交付标注置信等级", "UNVERIFIABLE", "日志未记录置信等级"))
    findings.append(_finding("D4", "验收未下放给子智能体", "UNVERIFIABLE", "配置与契约要求 parent 验收，日志无最终验收记录"))

    # E: feedback / ledger.
    stats_total = stats_total if is_object(stats_total) else {}
    if finite_or(stats_total.get("requests"), 0) > 0:
        findings.append(_finding(
            "E1", "记录时延/成功率/成本", "PASS",
            f"已记录 {stats_total.get('requests')} 次请求、平均 {round(finite_or(stats_total.get('avgLatencyMs'), 0))}ms、成功率 {round4(finite_or(stats_total.get('successRate'), 0))}",
        ))
    else:
        findings.append(_finding("E1", "记录时延/成功率/成本", "UNVERIFIABLE", "暂无用量统计"))
    feedback_cfg = orchestrator.get("feedback") if is_object(orchestrator.get("feedback")) else {}
    if feedback_cfg.get("enabled") is False:
        findings.append(_finding("E2", "指标 EMA 回写权重", "FAIL", "feedback.enabled=false"))
    elif entries and finite_or(feedback.get("updatedAt"), 0) > 0:
        findings.append(_finding("E2", "指标 EMA 回写权重", "PASS", f"{len(entries)} 个接口已有 EMA 样本"))
    else:
        findings.append(_finding("E2", "指标 EMA 回写权重", "UNVERIFIABLE", "反馈文件暂无样本"))
    ledger = orchestrator.get("ledger") if isinstance(orchestrator.get("ledger"), list) else []
    summary = summarize_ledger(ledger)
    findings.append(_finding(
        "E3", "额度账更新并标注临期", "PASS" if summary["configured"] else "UNVERIFIABLE",
        f"已录入 {len(summary['rows'])} 条额度，最短板 {('—' if summary['ratio'] is None else str(round(summary['ratio'] * 100)) + '%')}" if summary["configured"] else "额度账为空（需手动录入）",
    ))

    hard_fail = any(f["code"][0] in "ABCD" and f["status"] == "FAIL" for f in findings)
    e_fail = any(f["code"].startswith("E") and f["status"] == "FAIL" for f in findings)
    unverifiable = any(f["status"] == "UNVERIFIABLE" for f in findings)
    if hard_fail:
        verdict, code = "打回", "reject"
    elif e_fail:
        verdict, code = "有条件通过", "conditional"
    elif unverifiable:
        verdict, code = "待人工复核", "manual_review"
    else:
        verdict, code = "通过", "pass"
    return {
        "verdict": verdict,
        "verdict_code": code,
        "findings": findings,
        "summary": {
            "total": len(findings),
            "pass": sum(1 for f in findings if f["status"] == "PASS"),
            "fail": sum(1 for f in findings if f["status"] == "FAIL"),
            "unverifiable": sum(1 for f in findings if f["status"] == "UNVERIFIABLE"),
        },
    }


# ------------------------------------------------------------------ arbitration

def arbitrate_results(results, require_evidence=True, evidence_first=True):
    items = [result for result in (results or []) if is_object(result)]
    analyzed = []
    for index, result in enumerate(items):
        tests = result.get("tests") if is_object(result.get("tests")) else None
        tests_present = bool(tests) and ("passed" in tests or "failed" in tests)
        passed = max(0, round(finite_or(tests.get("passed") if tests else None, 0)))
        failed = max(0, round(finite_or(tests.get("failed") if tests else None, 0)))
        evidence = result.get("evidence") if isinstance(result.get("evidence"), list) else []
        verified = sum(1 for item in evidence if (is_object(item) and item.get("verified") is True) or item is True)
        interface_id = result.get("interface_id").strip() if isinstance(result.get("interface_id"), str) and result.get("interface_id").strip() else f"result-{index}"
        analyzed.append({
            "index": index,
            "result": result,
            "interface_id": interface_id,
            "tests_passed": passed,
            "tests_failed": failed,
            "tests_present": tests_present,
            "verified_evidence": verified,
            "has_verifiable": verified > 0 or (tests_present and passed > 0),
            "self_claimed_pass": result.get("self_claimed_pass") is True,
        })

    def sort_key(item):
        if evidence_first:
            quality = (-item["verified_evidence"], item["tests_failed"], -item["tests_passed"])
        else:
            quality = (item["tests_failed"], -item["tests_passed"], -item["verified_evidence"])
        return (0 if item["has_verifiable"] else 1, *quality, item["index"])

    ranked = sorted(analyzed, key=sort_key)
    top = ranked[0] if ranked else None
    selected = None
    if top and top["has_verifiable"]:
        selected = top["result"]
    elif not require_evidence and items:
        selected = items[0]
    selected_index = items.index(selected) if selected is not None else -1
    discarded = [item["interface_id"] for item in analyzed if item["result"] is not selected]
    conflicts = []
    for item in analyzed:
        if not item["self_claimed_pass"]:
            continue
        if not item["has_verifiable"]:
            conflicts.append(f"{item['interface_id']}: 自述通过但无可验证测试/证据（已忽略 self_claimed_pass）")
        elif item["tests_failed"] > 0:
            conflicts.append(f"{item['interface_id']}: 自述通过但测试有 {item['tests_failed']} 项失败")
    if selected is not None and top and top["has_verifiable"]:
        reason = (
            f"选择 {top['interface_id']}：可验证测试通过 {top['tests_passed']} 项、失败 {top['tests_failed']} 项，"
            f"verified 证据 {top['verified_evidence']} 条；已忽略 self_claimed_pass"
        )
    elif selected is not None:
        first_id = analyzed[0]["interface_id"] if analyzed else ""
        reason = f"无证据，未验收；require_evidence=false 时保留第一个结果 {first_id}；已忽略 self_claimed_pass"
    else:
        reason = "无证据，未验收（未选择任何结果）；已忽略 self_claimed_pass"
    return {
        "selected": selected,
        "discarded": discarded,
        "conflicts": conflicts,
        "reason": reason,
        "ranking": [
            {
                "interface_id": item["interface_id"],
                "tests_passed": item["tests_passed"],
                "tests_failed": item["tests_failed"],
                "verified_evidence": item["verified_evidence"],
                "has_verifiable": item["has_verifiable"],
                "selected": item["index"] == selected_index,
            }
            for item in ranked
        ],
    }


# --------------------------------------------------------------------------- CLI

def default_config_path():
    return os.environ.get("ROUTER_CONFIG") or DEFAULT_CONFIG_NAME


def example_config_path():
    return Path(__file__).resolve().parent.parent / "assets" / "router.config.json"


def emit_json(value):
    print(json.dumps(value, ensure_ascii=False, indent=2))


def parse_list_option(value):
    if value is None:
        return None
    return [item.strip() for item in str(value).split(",") if item.strip()]


def cmd_init(args):
    source = example_config_path()
    if not source.exists():
        raise CliError(f"example config missing: {source}")
    target = Path(args.out)
    if target.exists() and not args.force:
        raise CliError(f"config already exists: {target} (use --force to overwrite)")
    write_json_atomic(target, json.loads(source.read_text(encoding="utf-8")))
    print(f"created {target}")
    print("Edit models, task_classes, and ledger for your platform before use.")


def cmd_validate(args):
    cfg = load_config(args.config)
    orch = cfg["orchestrator"]
    manifest = build_manifest(cfg)
    errors = []
    ids = [m["id"] for m in cfg["models"]]
    if len(ids) != len(set(ids)):
        errors.append("duplicate model ids")
    for name, cls in orch["task_classes"].items():
        for model_id in cls.get("prefer", []):
            if model_id not in ids:
                errors.append(f"task class {name} references unknown model {model_id}")
    for name, cls in orch["task_classes"].items():
        weights = normalize_weights(cls.get("weights"))
        if abs(sum(weights.values()) - 1) > 1e-6:
            errors.append(f"task class {name} weights do not normalize")
    if errors:
        for error in errors:
            print(f"[config] {error}")
        return 1
    summary = {
        "ok": True,
        "models": len(manifest),
        "available": sum(1 for m in manifest if m["available"]),
        "task_classes": list(orch["task_classes"].keys()),
        "strict_policy": bool(orch.get("strict_policy")),
        "ledger_rows": len(orch.get("ledger", [])),
        "feedback_file": cfg.get("feedback_file") or "feedback.json",
    }
    if args.json:
        emit_json(summary)
    else:
        print("配置有效")
        print(f"模型: {summary['models']} 个（可用 {summary['available']}）")
        print(f"任务类: {', '.join(summary['task_classes'])}")
        print(f"严格策略: {summary['strict_policy']}")
        print(f"额度账: {summary['ledger_rows']} 行")
    return 0


def cmd_plan(args):
    cfg = load_config(args.config)
    feedback_override = args.feedback
    if args.text_file:
        text = Path(args.text_file).read_text(encoding="utf-8")
    elif args.text == "-":
        text = sys.stdin.read()
    elif args.text is not None:
        text = args.text
    else:
        raise CliError("provide --text or --text-file (or --text - to read stdin)")
    feedback_path = resolve_related_path(args.config, cfg, feedback_override, "feedback_file", "feedback.json")
    feedback = load_json_or_empty(feedback_path)
    plan = plan_task(
        cfg,
        text=text,
        context=args.context,
        subtask=args.subtask,
        acceptance_criteria=args.accept,
        task_class=args.task_class,
        task_type=args.task_type,
        requires_capabilities=parse_list_option(args.capabilities),
        feedback=feedback,
        allowed_model_ids=parse_list_option(args.allowed),
    )
    if not plan.get("ok"):
        if args.json:
            emit_json(plan)
        else:
            print(f"无法规划：{plan.get('error')}")
            if plan.get("prefer"):
                print(f"任务类 {plan.get('task_class')} 的 prefer 为空或全部不可用；可放宽 strict_policy 或补充 prefer。")
        return 2

    task_id = args.task_id or f"task-{_dt.datetime.now().strftime('%Y%m%d-%H%M%S')}"
    objective = args.subtask or (text[:200] + ("…" if len(text) > 200 else ""))
    variables = dispatch_variables(plan, cfg, task_id, objective, args.accept)
    dispatch_template = cfg["orchestrator"].get("dispatch_template") or DEFAULT_DISPATCH_TEMPLATE
    dispatch_text = render_template(dispatch_template, variables)
    plan["dispatch"] = {
        "task_id": task_id,
        "template_vars": {key: value for key, value in variables.items() if key != "receipt_template"},
        "rendered": dispatch_text,
    }
    if args.json:
        emit_json(plan)
        return 0
    print("路由结果")
    print(f"任务类: {plan['task_class']}（候选来源: {plan['candidate_source']}）")
    print(f"主模型: {plan['primary']['id']}（score={plan['scores'][0]['score']}）")
    print(f"备选: {', '.join(plan['fallback']) if plan['fallback'] else '(无)'}")
    print(f"理由: {plan['reason']}")
    print(
        f"上下文: {plan['context']['estimated_tokens']} / {plan['context']['budget_tokens']} tokens"
        f"（{'已截断' if plan['context']['truncated'] else '未截断'}）"
    )
    print(f"流式: {'是' if plan['constraints']['stream'] else '否'}；首包超时: {plan['constraints']['first_token_timeout_ms']} ms")
    print("\n派单契约\n--------")
    print(dispatch_text)
    return 0


def cmd_feedback(args):
    cfg = load_config(args.config)
    feedback_path = resolve_related_path(args.config, cfg, args.feedback, "feedback_file", "feedback.json")
    state = load_json_or_empty(feedback_path)
    sample = {
        "interface_id": args.interface,
        "task_class": args.task_class,
        "success": bool(args.success),
        "first_token_ms": args.first_token_ms,
        "total_ms": args.total_ms,
        "cost": args.cost,
        "quality": args.quality,
        "at": args.at,
    }
    result = record_feedback(state, sample, cfg, at_ms=args.at)
    config_changed = apply_feedback_prefer(cfg, result)
    write_json_atomic(feedback_path, result["feedback"])
    if config_changed:
        write_json_atomic(args.config, cfg)
    output = {
        "ok": True,
        "interface_id": args.interface,
        "ema": result["ema"],
        "demoted": result["demoted"],
        "changed_prefer": result["changed_prefer"],
        "prefer_by_class": result["prefer_by_class"],
        "feedback_file": str(feedback_path),
        "config_updated": config_changed,
    }
    if args.json:
        emit_json(output)
    else:
        print(f"已记录 {args.interface} 反馈")
        print(f"EMA: quality={result['ema']['quality']} latency={result['ema']['latency']} cost={result['ema']['cost']}")
        print(f"降权: {'是' if result['demoted'] else '否'}；偏好顺序变更: {'是' if result['changed_prefer'] else '否'}")
        if result["changed_prefer"]:
            print(f"新 prefer: {result['prefer_by_class']}")
    return 0


def cmd_scaling(args):
    cfg = load_config(args.config)
    orch = cfg["orchestrator"]
    ledger_summary = summarize_ledger(orch.get("ledger", []))
    remaining = args.remaining_ratio
    if remaining is None:
        remaining = ledger_summary["ratio"]
    decision = decide_scaling(
        args.current,
        {
            "passRate": args.pass_rate,
            "failStreak": args.fail_streak,
            "remainingRatio": remaining,
            "wallClockGain": args.wall_clock_gain,
        },
        orch.get("scaling"),
    )
    output = {
        "ok": True,
        "decision": decision,
        "context": {
            "current_agents": args.current,
            "remaining_ratio": remaining,
            "ledger_ratio": ledger_summary["ratio"],
        },
        "advisory_only": True,
    }
    if args.json:
        emit_json(output)
    else:
        print(f"建议: {decision['action']} -> {decision['agents']} 个并行子智能体")
        print(f"理由: {decision['reason']}")
        print("注意: 这是建议；本工具不会创建或停止子智能体。")
    return 0


def cmd_ledger(args):
    cfg = load_config(args.config)
    orch = cfg["orchestrator"]
    ledger = orch.setdefault("ledger", [])
    update_fields = [args.label, args.kind, args.remaining, args.initial, args.expires, args.note]
    if args.id is None:
        if any(value is not None for value in update_fields):
            raise CliError("--id is required when updating a ledger row")
    else:
        if not isinstance(ledger, list):
            ledger = []
            orch["ledger"] = ledger
        row = next((item for item in ledger if is_object(item) and item.get("id") == args.id), None)
        if row is None:
            row = {"id": args.id}
            ledger.append(row)
        if args.label is not None:
            row["label"] = args.label
        if args.kind is not None:
            row["kind"] = args.kind
        if args.remaining is not None:
            row["remaining"] = args.remaining
        if args.initial is not None:
            row["initial"] = args.initial
        if args.expires is not None:
            row["expires"] = args.expires
        if args.note is not None:
            row["note"] = args.note
        write_json_atomic(args.config, cfg)
    summary = summarize_ledger(ledger)
    output = {"ok": True, "summary": summary, "updated": args.id is not None}
    if args.json:
        emit_json(output)
    else:
        if args.id is not None:
            print(f"已更新额度行: {args.id}")
        if not summary["rows"]:
            print("额度账为空")
        for row in summary["rows"]:
            ratio = "—" if row["ratio"] is None else f"{round(row['ratio'] * 100)}%"
            print(
                f"- {row['id'] or '(未命名)'} | {row['label']} | {row['kind']} | "
                f"剩余 {row['remaining']} / 初始 {row['initial']} | 比例 {ratio} | 到期 {row['expires'] or '—'}"
            )
        print(f"最短板比例: {'—' if summary['ratio'] is None else str(round(summary['ratio'] * 100)) + '%'}")
    return 0


def cmd_audit(args):
    cfg = load_config(args.config)
    decisions = load_decisions(args.decisions)
    feedback_path = resolve_related_path(args.config, cfg, args.feedback, "feedback_file", "feedback.json")
    feedback = load_json_or_empty(feedback_path)
    stats_total = {}
    if args.stats:
        try:
            stats_payload = json.loads(Path(args.stats).read_text(encoding="utf-8"))
            if is_object(stats_payload) and is_object(stats_payload.get("total")):
                stats_total = stats_payload["total"]
        except (OSError, json.JSONDecodeError):
            stats_total = {}
    audit = audit_routing(cfg, decisions, feedback, stats_total)
    if args.json:
        emit_json(audit)
    else:
        print(f"审核结论: {audit['verdict']} ({audit['verdict_code']})")
        print(
            f"共 {audit['summary']['total']} 项：PASS {audit['summary']['pass']}，"
            f"FAIL {audit['summary']['fail']}，不可核对 {audit['summary']['unverifiable']}"
        )
        for finding in audit["findings"]:
            print(f"[{finding['status']}] {finding['code']} {finding['label']}: {finding['detail']}")
    return 0


def cmd_arbitrate(args):
    try:
        data = json.loads(Path(args.results).read_text(encoding="utf-8"))
    except OSError as error:
        raise CliError(f"cannot read results: {error}") from error
    except json.JSONDecodeError as error:
        raise CliError(f"invalid JSON in {args.results}: {error}") from error
    results = data if isinstance(data, list) else (data.get("results") if is_object(data) else [])
    result = arbitrate_results(
        results,
        require_evidence=not args.allow_unverified,
        evidence_first=not args.tests_first,
    )
    if args.json:
        emit_json(result)
    else:
        selected = result["selected"]
        if selected is None:
            print("未选择任何结果")
        else:
            print(f"选中: {selected.get('interface_id', '(unknown)')}")
        print(f"理由: {result['reason']}")
        if result["conflicts"]:
            print("冲突:")
            for conflict in result["conflicts"]:
                print(f"- {conflict}")
    return 0


def cmd_demo(args):
    cfg = load_config(example_config_path())
    plan = plan_task(
        cfg,
        text="请分析这个架构的根因，给出评审意见和优化方案，并证明关键权衡。",
        subtask="架构评审",
        acceptance_criteria="列出证据、影响范围和可复现结论",
    )
    if not plan.get("ok"):
        raise CliError(f"demo plan failed: {plan.get('error')}")
    decision = decide_scaling(2, {"passRate": 0.9, "wallClockGain": 1.5}, cfg["orchestrator"].get("scaling"))
    ledger = summarize_ledger(cfg["orchestrator"].get("ledger", []))
    print("demo: reasoning task")
    print(f"primary={plan['primary']['id']} fallback={plan['fallback']}")
    print(f"reason={plan['reason']}")
    print(f"scaling={decision['action']} -> {decision['agents']} ({decision['reason']})")
    print(f"ledger_weakest_ratio={ledger['ratio']}")
    print("This demo reads the bundled example config; it does not call any model or network.")
    return 0


def build_parser():
    parser = argparse.ArgumentParser(
        prog="router.py",
        description="Standalone multi-model routing and subagent orchestration (no network, no credentials).",
    )
    parser.add_argument("--version", action="version", version=f"dsh-multi-router skill {VERSION}")
    subparsers = parser.add_subparsers(dest="command", required=True)

    def add_config(sub):
        sub.add_argument("--config", default=default_config_path(), help="path to router config JSON")
        return sub

    init_parser = subparsers.add_parser("init", help="copy the example config")
    init_parser.add_argument("--out", default=DEFAULT_CONFIG_NAME, help="output path")
    init_parser.add_argument("--force", action="store_true", help="overwrite an existing file")
    init_parser.set_defaults(func=cmd_init)

    validate_parser = add_config(subparsers.add_parser("validate", help="validate config and references"))
    validate_parser.add_argument("--json", action="store_true")
    validate_parser.set_defaults(func=cmd_validate)

    plan_parser = add_config(subparsers.add_parser("plan", help="choose a primary model, fallbacks and dispatch contract"))
    plan_parser.add_argument("--text", help="task text (or '-' to read stdin)")
    plan_parser.add_argument("--text-file", help="read task text from a UTF-8 file")
    plan_parser.add_argument("--context", default="", help="supporting context; truncated to the context budget")
    plan_parser.add_argument("--subtask", default="", help="short objective for the dispatch contract")
    plan_parser.add_argument("--accept", default="", help="acceptance criteria")
    plan_parser.add_argument("--task-class", help="force a configured task class")
    plan_parser.add_argument("--task-type", help="classification hint (e.g. reasoning)")
    plan_parser.add_argument("--capabilities", help="comma-separated required capabilities")
    plan_parser.add_argument("--allowed", help="comma-separated host allowlist of model ids")
    plan_parser.add_argument("--feedback", help="feedback JSON path")
    plan_parser.add_argument("--task-id", help="task id for the rendered dispatch contract")
    plan_parser.add_argument("--json", action="store_true")
    plan_parser.set_defaults(func=cmd_plan)

    feedback_parser = add_config(subparsers.add_parser("feedback", help="record an outcome and update EMA/demotion"))
    feedback_parser.add_argument("--feedback", help="feedback JSON path")
    feedback_parser.add_argument("--interface", required=True, help="model/interface id")
    feedback_parser.add_argument("--task-class", required=True, help="task class used for prefer demotion")
    success = feedback_parser.add_mutually_exclusive_group(required=True)
    success.add_argument("--success", action="store_true")
    success.add_argument("--failure", action="store_true")
    feedback_parser.add_argument("--first-token-ms", type=float)
    feedback_parser.add_argument("--total-ms", type=float)
    feedback_parser.add_argument("--cost", type=float, default=0.0)
    feedback_parser.add_argument("--quality", type=float, help="optional 0..1 observed quality")
    feedback_parser.add_argument("--at", type=int, help="epoch milliseconds; defaults to now")
    feedback_parser.add_argument("--json", action="store_true")
    feedback_parser.set_defaults(func=cmd_feedback)

    scaling_parser = add_config(subparsers.add_parser("scaling", help="advisory concurrency decision"))
    scaling_parser.add_argument("--current", type=int, default=2, help="current parallel subagents")
    scaling_parser.add_argument("--pass-rate", type=float, default=1.0)
    scaling_parser.add_argument("--fail-streak", type=int, default=0)
    scaling_parser.add_argument("--remaining-ratio", type=float, help="0..1; defaults to ledger weak link")
    scaling_parser.add_argument("--wall-clock-gain", type=float, default=1.0)
    scaling_parser.add_argument("--json", action="store_true")
    scaling_parser.set_defaults(func=cmd_scaling)

    ledger_parser = add_config(subparsers.add_parser("ledger", help="show or update the manual quota ledger"))
    ledger_parser.add_argument("--id")
    ledger_parser.add_argument("--label")
    ledger_parser.add_argument("--kind", choices=["cny", "tokens"])
    ledger_parser.add_argument("--remaining", type=float)
    ledger_parser.add_argument("--initial", type=float)
    ledger_parser.add_argument("--expires", help="YYYY-MM-DD")
    ledger_parser.add_argument("--note")
    ledger_parser.add_argument("--json", action="store_true")
    ledger_parser.set_defaults(func=cmd_ledger)

    audit_parser = add_config(subparsers.add_parser("audit", help="field-level A-E audit of decisions"))
    audit_parser.add_argument("--decisions", required=True, help="decisions.jsonl or JSON array")
    audit_parser.add_argument("--feedback", help="feedback JSON path")
    audit_parser.add_argument("--stats", help="optional stats.json for E1")
    audit_parser.add_argument("--json", action="store_true")
    audit_parser.set_defaults(func=cmd_audit)

    arbitrate_parser = subparsers.add_parser("arbitrate", help="pick a result using verifiable tests/evidence only")
    arbitrate_parser.add_argument("--results", required=True, help="JSON array or {results:[...]}")
    arbitrate_parser.add_argument("--allow-unverified", action="store_true", help="keep the first result when no evidence exists")
    arbitrate_parser.add_argument("--tests-first", action="store_true", help="rank tests before verified evidence")
    arbitrate_parser.add_argument("--json", action="store_true")
    arbitrate_parser.set_defaults(func=cmd_arbitrate)

    demo_parser = subparsers.add_parser("demo", help="run an offline demo against the bundled example config")
    demo_parser.set_defaults(func=cmd_demo)
    return parser


def main(argv=None):
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return args.func(args)
    except CliError as error:
        print(f"error: {error}", file=sys.stderr)
        return 2
    except KeyboardInterrupt:
        return 130


if __name__ == "__main__":
    raise SystemExit(main())
