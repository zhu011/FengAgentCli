/**
 * 根 `package.json` 的 script 必须指向真实存在的入口。
 *
 * 起因：`runtime:install` 曾指向不存在的 `scripts/install-multica-runtime.ts`，
 * `bun run runtime:install` 必报错，而且这种坏链没有任何测试能发现。
 * 这里把「上手三件套」（setup / runtime:install / runtime:install:dev）的入口钉死。
 */

import { describe, test, expect } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "../../../..");

interface RootPackageJson {
  scripts: Record<string, string>;
}

const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf-8")) as RootPackageJson;

/** script 名 → 期望指向的仓内文件（相对仓库根） */
const EXPECTED_TARGETS: Array<[string, string]> = [
  ["setup", "scripts/setup.ts"],
  ["runtime:install", "packages/cli/src/entry.ts"],
  ["runtime:install:dev", "packages/cli/src/entry.ts"],
  ["runtime:uninstall", "packages/cli/src/entry.ts"],
];

describe("根 package.json scripts 指向真实入口", () => {
  for (const [name, target] of EXPECTED_TARGETS) {
    test(`${name} → ${target}（文件存在）`, () => {
      const command = pkg.scripts[name];
      expect(command).toBeDefined();
      expect(command!).toContain(target);
      expect(existsSync(join(repoRoot, target))).toBe(true);
    });
  }

  test("不再引用已删除的 install-multica-runtime.ts", () => {
    const flattened = Object.entries(pkg.scripts)
      .map(([name, command]) => `${name}=${command}`)
      .join("\n");
    expect(flattened).not.toContain("install-multica-runtime");
  });

  test("runtime:install:dev 带 --dev（免全局安装）", () => {
    expect(pkg.scripts["runtime:install:dev"]!).toContain("runtime install --dev");
  });
});
