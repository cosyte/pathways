/**
 * The alert rules the starter carries, held to the metrics `/metrics` serves: every metric, label
 * and outcome a rule names is one the engine writes, so a rule cannot wait for a series that never
 * comes. The rules the metrics page shows are the same rules, and the page for operators says what
 * each alert means. Prometheus's own checker runs in .github/workflows/compose.yml, on
 * test/alerts/pathways-alerts.test.yml.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";

import { EngineMetrics, METRIC_FAMILIES } from "../src/engine/metrics.js";
import { page, ROOT, titled } from "./_helpers/docs-helpers.js";

interface Rule {
  readonly alert: string;
  readonly expr: string;
  readonly for?: string;
  readonly annotations?: { readonly summary: string };
}

const rulesOf = (yaml: string): readonly Rule[] =>
  (parse(yaml) as { groups: { rules: Rule[] }[] }).groups.flatMap((group) => group.rules);

const FILE = join(ROOT, "templates", "starter", "monitoring", "pathways-alerts.yml");
const rules = rulesOf(readFileSync(FILE, "utf8"));

/** The series Prometheus itself makes for each target, and the labels it puts on it. */
const PROMETHEUS_SERIES: Readonly<Record<string, readonly string[]>> = { up: ["job", "instance"] };

/** Each sample name `/metrics` serves with its labels: a counter's ends in `_total`. */
const served = new Map<string, readonly string[]>(
  METRIC_FAMILIES.filter((family) => family.type !== "histogram").map((family) => [
    family.type === "counter" ? `${family.name}_total` : family.name,
    family.labels,
  ]),
);

/** The metrics an expression reads: every name outside quotes that is no keyword, label or function. */
function metricsIn(expr: string): string[] {
  const bare = expr
    .replace(/"[^"]*"/g, "")
    .replace(/\{[^}]*\}/g, "")
    .replace(/\[[^\]]*\]/g, "")
    .replace(/\bby \([^)]*\)/g, "");
  return [...bare.matchAll(/[a-z_][a-z0-9_:]*(?!\s*\()\b/g)]
    .map(([name]) => name)
    .filter((name) => !["max", "sum", "or", "and", "unless", "absent", "increase"].includes(name));
}

describe("the starter's alert rules", () => {
  it("read only metrics the engine serves", () => {
    expect(rules.length).toBeGreaterThan(5);
    for (const { alert, expr } of rules) {
      const names = metricsIn(expr);
      expect(names, alert).not.toEqual([]);
      const unknown = names.filter((name) => !served.has(name) && !(name in PROMETHEUS_SERIES));
      expect(unknown, alert).toEqual([]);
    }
  });

  it("group, select and name only labels those metrics carry", () => {
    for (const { alert, expr, annotations } of rules) {
      const carried = metricsIn(expr).flatMap(
        (name) => served.get(name) ?? PROMETHEUS_SERIES[name] ?? [],
      );
      const grouped = [...expr.matchAll(/\bby \(([^)]*)\)/g)].flatMap(([, list = ""]) =>
        list.split(",").map((label) => label.trim()),
      );
      const selected = [...expr.matchAll(/([a-z_]+)=~?"/g)].map(([, label = ""]) => label);
      const named = [...(annotations?.summary ?? "").matchAll(/\$labels\.([a-z_]+)/g)].map(
        ([, label = ""]) => label,
      );
      // Prometheus adds the instance to every series it scrapes.
      const known = new Set([...carried, "instance"]);
      const unknown = [...grouped, ...selected, ...named].filter((label) => !known.has(label));
      expect(unknown, alert).toEqual([]);
    }
  });

  it("select only outcomes the engine counts", () => {
    // A fresh engine serves every outcome of every counter, at 0.
    const text = new EngineMetrics([{ name: "adt", destinations: ["lab"] }]).render({
      channels: [],
    });
    const selectors = rules.flatMap(({ expr }) => [
      ...expr.matchAll(/([a-z_]+)\{outcome=~"([^"]+)"\}/g),
    ]);
    expect(selectors.length).toBeGreaterThan(0);
    for (const [, name = "", outcomes = ""] of selectors) {
      for (const outcome of outcomes.split("|")) {
        const line = text
          .split("\n")
          .find((l) => l.startsWith(`${name}{`) && l.includes(`outcome="${outcome}"`));
        expect(line, `${name} ${outcome}`).toBeDefined();
      }
    }
  });

  it("include each rule the metrics page shows, with the same expression and wait", () => {
    const shown = rulesOf(titled("collect-metrics.md", "pathways-alerts.yml"));
    expect(shown.length).toBeGreaterThan(0);
    const wanted = rules
      .filter(({ alert }) => shown.some((rule) => rule.alert === alert))
      .map(({ annotations: _, ...rule }) => rule);
    expect([...shown].sort((a, b) => a.alert.localeCompare(b.alert))).toEqual(
      wanted.sort((a, b) => a.alert.localeCompare(b.alert)),
    );
  });

  it("are each explained on the page for operators, and no other is", () => {
    const explained = [...page("watch-the-engine.md").matchAll(/^\| `(Pathways\w+)`/gm)].map(
      ([, name]) => name,
    );
    expect(explained.sort()).toEqual(rules.map(({ alert }) => alert).sort());
  });
});
