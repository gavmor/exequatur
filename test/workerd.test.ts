import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const SUBPATHS = [
  { name: "./schema", entry: "./src/schema/index.ts", allowedExternals: [] as string[] },
  { name: "./writer", entry: "./src/writer/index.ts", allowedExternals: [] as string[] },
  { name: "./reader", entry: "./src/reader/index.ts", allowedExternals: [] as string[] },
  { name: "./audit", entry: "./src/audit/index.ts", allowedExternals: [] as string[] },
  { name: "./hono", entry: "./src/hono/index.ts", allowedExternals: ["node:crypto"] },
] as const;

const FORBIDDEN_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  { label: "__dirname", regex: /\b__dirname\b/ },
  { label: "__filename", regex: /\b__filename\b/ },
  { label: "__require shim", regex: /\b__require\b/ },
  { label: "createRequire", regex: /\bcreateRequire\b/ },
  { label: "process.cwd", regex: /\bprocess\.cwd\b/ },
];

const IMPORT_FROM_RE = /\b(?:import|export)\s+(?:[^"'`]*?\s+from\s+)?["']([^"']+)["']/g;

describe("workerd compatibility across all runtime subpaths", () => {
  test("package.json has no pg-format runtime dependency", () => {
    const pkg = JSON.parse(readFileSync(resolve(process.cwd(), "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };

    expect(pkg.dependencies?.["pg-format"]).toBeUndefined();
    expect(pkg.devDependencies?.["@types/pg-format"]).toBeUndefined();
  });

  for (const subpath of SUBPATHS) {
    test(`bundles ${subpath.name} cleanly for workerd without CJS/Node startup hazards`, async () => {
      const result = await Bun.build({
        entrypoints: [subpath.entry],
        target: "browser",
        format: "esm",
        conditions: ["workerd", "worker", "browser", "import", "default"],
        external: ["node:*"],
      });

      expect(result.success).toBe(true);
      expect(result.outputs.length).toBeGreaterThan(0);

      const code = await result.outputs[0]!.text();

      for (const { label, regex } of FORBIDDEN_PATTERNS) {
        expect(regex.test(code), `${subpath.name} workerd bundle must not contain ${label}`).toBe(
          false,
        );
      }

      const externals = new Set<string>();
      for (const match of code.matchAll(IMPORT_FROM_RE)) {
        const spec = match[1];
        if (spec) {
          externals.add(spec);
        }
      }

      expect([...externals].toSorted()).toEqual([...subpath.allowedExternals].toSorted());

      // Smoke-load the bundled ESM output to verify top-level evaluation succeeds
      const mod = (await import(
        `data:text/javascript;base64,${Buffer.from(code, "utf8").toString("base64")}`
      )) as Record<string, unknown>;

      expect(Object.keys(mod).length).toBeGreaterThan(0);

      if (subpath.name === "./schema") {
        const createSchema = mod.createExequaturSchema as () => {
          generateTablesDdl: () => string;
          generateSecurityDdl: () => string;
        };
        const schema = createSchema();
        expect(schema.generateTablesDdl()).toContain("dependency_versions");
        expect(schema.generateSecurityDdl()).toContain("get_public_projection");
      }
    });
  }
});
