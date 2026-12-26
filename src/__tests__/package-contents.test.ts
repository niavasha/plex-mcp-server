import { describe, it, expect, beforeAll } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * What `npm publish` uploads is set by the "files" list in package.json.
 * Without that list npm packs every file in the folder that .npmignore does
 * not name. A publish run by hand from a working checkout then uploads local
 * files: .env backups, tmp/ scratch files (signed-in Trakt tokens among them)
 * and whole git worktrees. No published version holds any of these, but what
 * ships must not depend on the folder it is packed from.
 *
 * This lists the tarball with `npm pack --dry-run` and requires every path in
 * it to be compiled output or one of npm's standard top-level documents, and
 * every compiled file in build/ to be in it. npm adds any top-level README*,
 * LICENSE*, LICENCE* or COPYING* file whatever "files" says, so a backup such
 * as README.md.bak is caught here and nowhere else.
 *
 * The prepublishOnly script deletes build/, rebuilds it and runs this file, so
 * every `npm publish` checks the folder exactly as it will ship. Two checks run
 * only then: the compiled files must be exactly the output of source that git
 * tracks, and everything that goes into the package must be committed. Outside
 * a publish, build/ may be older or newer than the source (CI's per-commit job
 * builds every commit in one folder; a developer adds a file without
 * rebuilding), and it never ships.
 */
const root = fileURLToPath(new URL("../../", import.meta.url));
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
  main: string;
  bin: Record<string, string>;
};

const DOCUMENTS = new Set(["package.json", "README.md", "LICENSE", "LICENSE.md", "CHANGELOG.md"]);
const COMPILED = /^build\/(?!__tests__\/)[\w./-]+\.(?:js|d\.ts)$/;

function allowed(path: string): boolean {
  return DOCUMENTS.has(path) || (COMPILED.test(path) && !path.split("/").includes(".."));
}

function packedPaths(): string[] {
  let out: string;
  try {
    out = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 256 * 1024 * 1024,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error("npm is not on PATH, so the package contents cannot be listed");
    }
    throw error;
  }
  const [tarball] = JSON.parse(out) as Array<{ files: Array<{ path: string }> }>;
  return tarball.files.map((f) => f.path);
}

function git(args: string[]): string {
  try {
    return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error("git is not on PATH, so the publish cannot be checked against a commit");
    }
    throw error;
  }
}

/** Files that go into the package, or into building it, with uncommitted changes. */
function uncommitted(): string[] {
  const paths = ["src", "tsconfig.json", "package.json", "package-lock.json", ...DOCUMENTS];
  const changed = git(["status", "--porcelain", "--untracked-files=all", "--", ...paths]);
  // git status skips files flagged assume-unchanged (listed as "h") or
  // skip-worktree ("S"), so a local edit to one of them would ship unseen.
  const hidden = git(["ls-files", "-v", "--", ...paths])
    .split("\n")
    .filter((line) => line && !line.startsWith("H "));
  return [...changed.split("\n").filter(Boolean), ...hidden];
}

/**
 * Every compiled file in build/ on disk, outside build/__tests__/. Comparing
 * the package with what is actually built, rather than with what the source
 * would produce, keeps a build that predates new source from failing here.
 */
function compiledOnDisk(): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (path !== "build/__tests__") walk(path);
      } else if (path.endsWith(".js") || path.endsWith(".d.ts")) {
        found.push(path);
      }
    }
  };
  walk("build");
  return found.sort();
}

/**
 * The files under src/ that git tracks. Untracked and gitignored files are
 * not among them: .gitignore patterns such as exports/ and tmp/ also match
 * inside src/, so `git status` does not report such files, yet tsc compiles
 * them. Outside its own repository the package folder tracks nothing.
 */
function sourcesInGit(): string[] {
  return git(["ls-files", "-z", "--", "src"]).split("\0").filter(Boolean);
}

/** build/X.js and build/X.d.ts for every src/X.ts outside src/__tests__/. */
function compiledFrom(sources: string[]): string[] {
  return sources
    .filter((p) => p.endsWith(".ts") && !p.endsWith(".d.ts") && !p.startsWith("src/__tests__/"))
    .flatMap((p) => {
      const stem = p.slice("src/".length, -".ts".length);
      return [`build/${stem}.js`, `build/${stem}.d.ts`];
    })
    .sort();
}

describe("the rule for what may be published", () => {
  it.each([
    ".env",
    ".env.bak",
    ".env.bak2",
    ".env.example",
    "tmp/trakt-tokens.env",
    ".worktrees/trakt-device-sign-in/tmp/live/trakt.env",
    ".codex/config.toml",
    "audit.log",
    "exports/plex-export.json",
    "src/plex-mcp-server.ts",
    "build/__tests__/trakt-client-pagination.test.js",
    "build/../.env.js",
    "build/.env",
    "build/exports/plex-export.json",
    "build/trakt-tokens.json",
    "README.md.bak",
    "LICENSE.old",
    "Dockerfile",
    "release-please-config.json",
  ])("rejects %s", (path) => {
    expect(allowed(path)).toBe(false);
  });

  it.each(["package.json", "README.md", "build/plex-mcp-server.js", "build/trakt/client.d.ts"])(
    "accepts %s",
    (path) => {
      expect(allowed(path)).toBe(true);
    }
  );
});

describe("npm package contents", () => {
  let packed: string[];

  beforeAll(() => {
    packed = packedPaths();
  }, 60_000);

  it("packs only compiled output and npm's standard documents", () => {
    expect(packed.filter((path) => !allowed(path))).toEqual([]);
  });

  const entryPoints = [pkg.main, ...Object.values(pkg.bin)].map((p) => p.replace(/^\.\//, ""));

  it("allows every entry point named in package.json", () => {
    expect(entryPoints.filter((path) => !allowed(path))).toEqual([]);
  });

  // During a publish nothing may be skipped. Otherwise, publish.yml's ci job
  // runs the tests before it builds, so build/ may not exist yet.
  const publishing = process.env.npm_lifecycle_event === "prepublishOnly";
  const built = publishing || existsSync(join(root, "build"));

  it.skipIf(!built)("packs every entry point once built", () => {
    expect(entryPoints.filter((path) => !packed.includes(path))).toEqual([]);
  });

  it.skipIf(!built)("packs every compiled file in build/", () => {
    expect(compiledOnDisk().filter((path) => !packed.includes(path))).toEqual([]);
  });

  it.runIf(publishing)("publishes exactly what the tracked source compiles to", () => {
    expect(packed.filter((path) => path.startsWith("build/")).sort()).toEqual(
      compiledFrom(sourcesInGit())
    );
  });

  it.runIf(publishing)("publishes only committed files", () => {
    expect(uncommitted()).toEqual([]);
  });
});
