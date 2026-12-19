"""Standard-library tests for the portable router CLI.

Run from the skill directory:
    python3 -m unittest discover -s scripts -p "test_*.py" -v
"""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
SKILL_ROOT = HERE.parent
EXAMPLE = SKILL_ROOT / "assets" / "router.config.json"
sys.path.insert(0, str(HERE))

import router  # noqa: E402


def load_example():
    return router.load_config(EXAMPLE)


class ClassificationTests(unittest.TestCase):
    def test_keyword_and_length_classification(self):
        self.assertEqual(router.classify_task_class("请分析这个架构的根因并评审"), "reasoning")
        self.assertEqual(router.classify_task_class("Implement a React component and CSS layout"), "frontend")
        self.assertEqual(router.classify_task_class("请检索资料并总结文档，列出引用"), "retrieval")
        self.assertEqual(router.classify_task_class("hello"), "short")
        self.assertEqual(router.classify_task_class("x" * 161), "reasoning")
        self.assertEqual(router.classify_task_class("hello", "reasoning"), "reasoning")


class PlanningTests(unittest.TestCase):
    def test_example_config_is_self_consistent(self):
        cfg = load_example()
        manifest = router.build_manifest(cfg)
        self.assertEqual(len(manifest), 5)
        self.assertTrue(all(item["available"] for item in manifest))
        self.assertEqual(set(cfg["orchestrator"]["task_classes"]), {"short", "reasoning", "frontend", "retrieval", "vision"})

    def test_weights_normalize(self):
        weights = router.normalize_weights({"quality": 2, "latency": 1, "cost": 1})
        self.assertAlmostEqual(sum(weights.values()), 1.0, places=6)
        self.assertAlmostEqual(weights["quality"], 0.5, places=6)

    def test_reasoning_prefers_deep_reasoner(self):
        plan = router.plan_task(load_example(), text="请分析架构根因并给出评审意见")
        self.assertTrue(plan["ok"])
        self.assertEqual(plan["task_class"], "reasoning")
        self.assertEqual(plan["primary"]["id"], "deep-reasoner")
        self.assertEqual(plan["fallback"], ["balanced-pro", "fast-chat"])
        self.assertTrue(plan["constraints"]["stream"])
        self.assertEqual(plan["constraints"]["first_token_timeout_ms"], 120000)
        self.assertFalse(plan["constraints"]["self_select_model"])
        self.assertFalse(plan["constraints"]["self_accept"])
        self.assertNotIn("deep-reasoner", plan["fallback"])

    def test_frontend_weighting_selects_specialist(self):
        plan = router.plan_task(load_example(), text="实现 React 页面组件，调整样式和布局")
        self.assertEqual(plan["task_class"], "frontend")
        self.assertEqual(plan["primary"]["id"], "frontend-specialist")

    def test_strict_policy_and_manifest_fallback(self):
        cfg = load_example()
        cfg["orchestrator"]["task_classes"]["short"]["prefer"] = ["missing-model"]
        cfg["orchestrator"]["strict_policy"] = True
        strict = router.plan_task(cfg, text="hello", task_class="short")
        self.assertFalse(strict["ok"])
        self.assertEqual(strict["error"], "no_allowed_interface")
        cfg["orchestrator"]["strict_policy"] = False
        fallback = router.plan_task(cfg, text="hello", task_class="short")
        self.assertTrue(fallback["ok"])
        self.assertEqual(fallback["candidate_source"], "manifest")
        # catalogOnly models must never be chosen by the automatic fallback.
        self.assertNotEqual(fallback["primary"]["id"], "catalog-only-vision")

    def test_catalog_only_requires_explicit_prefer(self):
        cfg = load_example()
        vision = router.plan_task(cfg, text="看这张图", task_class="vision")
        self.assertEqual(vision["primary"]["id"], "catalog-only-vision")
        cfg["orchestrator"]["task_classes"]["vision"]["prefer"] = []
        fallback = router.plan_task(cfg, text="看这张图", task_class="vision")
        self.assertTrue(fallback["ok"])
        self.assertNotEqual(fallback["primary"]["id"], "catalog-only-vision")

    def test_capability_filter_and_allowed_list(self):
        cfg = load_example()
        plan = router.plan_task(cfg, text="看这张图", task_class="vision", requires_capabilities=["vision"])
        self.assertEqual(plan["primary"]["id"], "catalog-only-vision")
        limited = router.plan_task(cfg, text="hello", allowed_model_ids=["fast-chat"])
        self.assertEqual(limited["primary"]["id"], "fast-chat")
        none = router.plan_task(cfg, text="hello", requires_capabilities=["nonexistent-capability"])
        self.assertFalse(none["ok"])
        self.assertEqual(none["error"], "no_available_interface")

    def test_context_budget_truncates_deterministically(self):
        summary = router.build_context_summary("A" * 100 + "B" * 100, 40)
        self.assertTrue(summary["truncated"])
        self.assertLessEqual(len(summary["text"]), 40)
        self.assertIn("…[已截断摘要]…", summary["text"])
        self.assertTrue(summary["text"].startswith("A"))
        self.assertTrue(summary["text"].endswith("B"))

    def test_unknown_task_class_is_reported(self):
        plan = router.plan_task(load_example(), text="hello", task_class="no-such-class")
        self.assertFalse(plan["ok"])
        self.assertEqual(plan["error"], "unknown_task_class")


class FeedbackAndScalingTests(unittest.TestCase):
    def test_feedback_ema_demotion_and_recovery(self):
        cfg = load_example()
        state = {}
        first = router.record_feedback(
            state,
            {"interface_id": "deep-reasoner", "task_class": "reasoning", "success": False, "total_ms": 9000, "cost": 0.1},
            cfg,
            at_ms=1000,
        )
        self.assertFalse(first["changed_prefer"])
        second = router.record_feedback(
            first["feedback"],
            {"interface_id": "deep-reasoner", "task_class": "reasoning", "success": False, "total_ms": 9000, "cost": 0.1},
            cfg,
            at_ms=2000,
        )
        self.assertTrue(second["changed_prefer"])
        self.assertTrue(second["demoted"])
        self.assertEqual(second["prefer_by_class"]["reasoning"][0], "balanced-pro")
        self.assertTrue(second["feedback"]["interfaces"]["deep-reasoner"]["demoted"])
        self.assertEqual(second["feedback"]["interfaces"]["deep-reasoner"]["consecutive_failures"], 0)

        router.apply_feedback_prefer(cfg, second)
        plan = router.plan_task(cfg, text="请分析架构根因并评审", feedback=second["feedback"])
        self.assertEqual(plan["primary"]["id"], "balanced-pro")

        recovered = router.record_feedback(
            second["feedback"],
            {"interface_id": "deep-reasoner", "task_class": "reasoning", "success": True, "total_ms": 1500, "cost": 0.02},
            cfg,
            at_ms=3000,
        )
        self.assertFalse(recovered["feedback"]["interfaces"]["deep-reasoner"]["demoted"])
        self.assertEqual(recovered["feedback"]["interfaces"]["deep-reasoner"]["consecutive_failures"], 0)
        self.assertEqual(recovered["feedback"]["interfaces"]["deep-reasoner"]["successes"], 1)

    def test_demote_penalty_affects_score_but_ema_takes_precedence(self):
        cfg = load_example()
        feedback = {
            "interfaces": {
                "deep-reasoner": {
                    "demoted": True,
                    "ema": {"quality": 0.96, "latency": 0.96, "cost": 0.9},
                }
            }
        }
        plan = router.plan_task(cfg, text="请分析架构根因并评审", feedback=feedback)
        deep = next(item for item in plan["scores"] if item["id"] == "deep-reasoner")
        self.assertEqual(deep["penalty"], 0.15)
        self.assertAlmostEqual(deep["score"], deep["raw_score"] - 0.15, places=4)

    def test_scaling_expand_shrink_hold(self):
        expand = router.decide_scaling(2, {"passRate": 0.9, "wallClockGain": 1.5}, {})
        self.assertEqual((expand["action"], expand["agents"]), ("expand", 4))
        low_quota = router.decide_scaling(4, {"passRate": 1, "remainingRatio": 0.1}, {})
        self.assertEqual((low_quota["action"], low_quota["agents"]), ("shrink", 2))
        failures = router.decide_scaling(4, {"passRate": 0.5}, {})
        self.assertEqual((failures["action"], failures["agents"]), ("shrink", 2))
        no_gain = router.decide_scaling(2, {"passRate": 0.95, "wallClockGain": 1.0}, {})
        self.assertEqual((no_gain["action"], no_gain["agents"]), ("hold", 2))
        cap = router.decide_scaling(16, {"passRate": 1, "wallClockGain": 2}, {})
        self.assertEqual((cap["action"], cap["agents"]), ("hold", 16))

    def test_ledger_summary_and_weakest_ratio(self):
        summary = router.summarize_ledger([
            {"id": "a", "remaining": 50, "initial": 100},
            {"id": "b", "remaining": None, "initial": 100},
            {"id": "c", "remaining": 20, "initial": 40, "kind": "tokens"},
        ])
        self.assertTrue(summary["configured"])
        self.assertAlmostEqual(summary["ratio"], 0.5)
        empty = router.summarize_ledger([])
        self.assertFalse(empty["configured"])
        self.assertIsNone(empty["ratio"])


class AuditAndArbitrationTests(unittest.TestCase):
    def test_audit_marks_missing_fields_unverifiable(self):
        cfg = load_example()
        decisions = [
            {"kind": "route", "cascade": "orchestrator", "taskClass": "reasoning", "modelId": "deep-reasoner", "candidateSource": "prefer", "reason": "x"},
            {"kind": "route", "cascade": "orchestrator", "taskClass": "short", "modelId": "fast-chat", "candidateSource": "prefer", "reason": "x"},
            {"kind": "route", "cascade": "orchestrator", "taskClass": "frontend", "modelId": "frontend-specialist", "candidateSource": "prefer", "reason": "x"},
        ]
        audit = router.audit_routing(cfg, decisions, {}, {})
        by_code = {item["code"]: item for item in audit["findings"]}
        self.assertEqual(by_code["A1"]["status"], "PASS")
        self.assertEqual(by_code["A2"]["status"], "PASS")
        self.assertEqual(by_code["A3"]["status"], "PASS")
        self.assertEqual(by_code["B1"]["status"], "UNVERIFIABLE")
        self.assertEqual(by_code["D1"]["status"], "UNVERIFIABLE")
        self.assertEqual(audit["verdict_code"], "manual_review")

    def test_audit_rejects_single_model_monopoly_and_unknown_model(self):
        cfg = load_example()
        decisions = [
            {"kind": "route", "cascade": "orchestrator", "taskClass": "reasoning", "modelId": "deep-reasoner"},
            {"kind": "route", "cascade": "orchestrator", "taskClass": "short", "modelId": "deep-reasoner"},
            {"kind": "route", "cascade": "orchestrator", "taskClass": "frontend", "modelId": "deep-reasoner"},
            {"kind": "route", "cascade": "orchestrator", "taskClass": "short", "modelId": "ghost-model"},
        ]
        audit = router.audit_routing(cfg, decisions, {}, {})
        by_code = {item["code"]: item for item in audit["findings"]}
        self.assertEqual(by_code["A1"]["status"], "FAIL")
        self.assertEqual(by_code["A3"]["status"], "PASS")
        self.assertEqual(audit["verdict_code"], "reject")
        monopoly = router.audit_routing(cfg, decisions[:3], {}, {})
        self.assertEqual({item["code"]: item for item in monopoly["findings"]}["A3"]["status"], "FAIL")

    def test_arbitration_ignores_self_claimed_pass(self):
        results = [
            {"interface_id": "a", "self_claimed_pass": True, "tests": {"passed": 0, "failed": 0}, "evidence": []},
            {"interface_id": "b", "self_claimed_pass": False, "tests": {"passed": 2, "failed": 0}, "evidence": [{"verified": True}]},
        ]
        arbitration = router.arbitrate_results(results)
        self.assertEqual(arbitration["selected"]["interface_id"], "b")
        self.assertTrue(any("a:" in conflict for conflict in arbitration["conflicts"]))
        no_evidence = router.arbitrate_results([results[0]])
        self.assertIsNone(no_evidence["selected"])
        allowed = router.arbitrate_results([results[0]], require_evidence=False)
        self.assertEqual(allowed["selected"]["interface_id"], "a")


class CliTests(unittest.TestCase):
    def run_cli(self, *args):
        return subprocess.run(
            [sys.executable, str(HERE / "router.py"), *args],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            check=False,
        )

    def test_cli_init_validate_plan_feedback_and_audit(self):
        with tempfile.TemporaryDirectory() as temp:
            work = Path(temp)
            config = work / "router.config.json"
            result = self.run_cli("init", "--out", str(config))
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertTrue(config.exists())

            validated = self.run_cli("validate", "--config", str(config), "--json")
            self.assertEqual(validated.returncode, 0, validated.stderr)
            self.assertEqual(json.loads(validated.stdout)["models"], 5)

            planned = self.run_cli(
                "plan", "--config", str(config), "--text", "请分析这个架构的根因并评审",
                "--subtask", "架构评审", "--accept", "列出证据", "--task-id", "t-1", "--json",
            )
            self.assertEqual(planned.returncode, 0, planned.stderr)
            plan = json.loads(planned.stdout)
            self.assertEqual(plan["primary"]["id"], "deep-reasoner")
            self.assertIn("task_id: t-1", plan["dispatch"]["rendered"])
            self.assertIn("assigned_model: deep-reasoner", plan["dispatch"]["rendered"])

            for _ in range(2):
                feedback = self.run_cli(
                    "feedback", "--config", str(config), "--interface", "deep-reasoner",
                    "--task-class", "reasoning", "--failure", "--total-ms", "9000", "--cost", "0.1", "--json",
                )
                self.assertEqual(feedback.returncode, 0, feedback.stderr)
            after = json.loads(self.run_cli(
                "plan", "--config", str(config), "--text", "请分析这个架构的根因并评审", "--json"
            ).stdout)
            self.assertEqual(after["prefer"][0], "balanced-pro")
            self.assertTrue((work / "feedback.json").exists())

            decisions = work / "decisions.jsonl"
            decisions.write_text("\n".join(json.dumps(item, ensure_ascii=False) for item in [
                {"kind": "route", "cascade": "orchestrator", "taskClass": "short", "modelId": "fast-chat"},
                {"kind": "route", "cascade": "orchestrator", "taskClass": "reasoning", "modelId": "deep-reasoner"},
                {"kind": "route", "cascade": "orchestrator", "taskClass": "frontend", "modelId": "frontend-specialist"},
            ]), encoding="utf-8")
            audited = self.run_cli("audit", "--config", str(config), "--decisions", str(decisions), "--json")
            self.assertEqual(audited.returncode, 0, audited.stderr)
            audit = json.loads(audited.stdout)
            self.assertEqual(audit["verdict_code"], "manual_review")
            self.assertTrue(any(item["code"] == "B1" and item["status"] == "UNVERIFIABLE" for item in audit["findings"]))

    def test_cli_scaling_and_ledger(self):
        with tempfile.TemporaryDirectory() as temp:
            config = Path(temp) / "router.config.json"
            self.assertEqual(self.run_cli("init", "--out", str(config)).returncode, 0)
            scaling = self.run_cli(
                "scaling", "--config", str(config), "--current", "2", "--pass-rate", "0.9",
                "--remaining-ratio", "0.5", "--wall-clock-gain", "1.5", "--json",
            )
            self.assertEqual(scaling.returncode, 0, scaling.stderr)
            decision = json.loads(scaling.stdout)["decision"]
            self.assertEqual((decision["action"], decision["agents"]), ("expand", 4))

            updated = self.run_cli(
                "ledger", "--config", str(config), "--id", "balanced-pro-credit",
                "--remaining", "10", "--initial", "100", "--json",
            )
            self.assertEqual(updated.returncode, 0, updated.stderr)
            summary = json.loads(updated.stdout)["summary"]
            self.assertAlmostEqual(summary["ratio"], 0.1)


if __name__ == "__main__":
    unittest.main()
