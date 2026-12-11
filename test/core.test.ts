import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { findSvgIconProblem } from "@getpaseo/plugin";
import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  EMPTY_REVEAL,
  applyDiffFolding,
  computeUnchangedRegions,
  revealRegionAbove,
  revealRegionAll,
  revealRegionBelow,
} from "../client/diff/folding";
import { buildMarksByLine, mergeSyntaxAndDiffMarks } from "../client/diff/mergeSpans";
import { buildSplitRows, buildUnifiedRows, findNearestRightLine } from "../client/diff/rows";
import {
  buildFileTree,
  flattenFileTree,
  getBaseName,
  getDirName,
  sortFileChangesForList,
} from "../client/git/fileTree";
import { messages } from "../client/i18n";
import { buildReviewMarkdownPrompt, groupSelectedSegments } from "../client/review/promptBuilder";
import {
  buildScopedDiffCacheKey,
  buildScopedPreviewCacheKey,
  consumePromotedState,
  getCachedFileDraft,
  resolvePaseoFileTargetPath,
  setCachedFileDraft,
  stashPromotedState,
} from "../client/tabPreview";
import {
  applyAutoLayoutToWorkspace,
  createHybridAutoLayoutStorage,
  createWorkspaceAutoLayoutController,
  mergeProcessedStateDelta,
  type AutoLayoutStorage,
  type PersistedProcessedState,
} from "../client/workspaceAutoLayout";
import { appearanceSettingsSchema } from "../shared/settings";
import { handleDiffLoad } from "../server/diff/compute";
import { hasAmbiguousGotoColon } from "../server/editor/vscode";
import {
  clearSyncJobs,
  handleCommit,
  handleDiscard,
  handleDiscardPreview,
  handleStage,
  handleSyncStart,
} from "../server/git/actions";
import { enqueueGitWrite } from "../server/git/exec";
import {
  assertPathWithinRoot,
  discoverWorkspaceRepos,
  isSameOrChildPath,
  isStrictlyInsidePath,
} from "../server/git/repos";
import { clearSchedulerCaches, handleWorkspaceSnapshot } from "../server/git/scheduler";
import { parsePorcelainV2 } from "../server/git/status";
import { clearWorkspaceCaches } from "../server/git/workspace";
import { disposeHighlighter, handleHighlightChunk, registerHighlightSource } from "../server/highlight/shiki";
import { resolveSyntaxTheme } from "../shared/contracts";
import {
  MATERIAL_ICON_SVGS,
  resolveFileIcon,
  resolveFileIconId,
  resolveFolderIcon,
  resolveFolderIconId,
} from "../shared/fileIcons";
import {
  alignSurrogateRange,
  decodeTokenLine,
  detectLanguage,
  encodeTokenLine,
  normalizeTextLines,
} from "../shared/highlightCodec";

/** 构造模拟的 Paseo Handler Context（映射 workspaceId -> 临时目录） */
function createMockContext(workspaceMap: Record<string, string>): PluginHandlerContext {
  return {
    paseo: {
      workspaces: {
        ref(id: string) {
          return {
            async refresh() {
              const dir = workspaceMap[id];
              return dir ? { workspaceDirectory: dir } : null;
            },
          };
        },
      },
    },
  } as unknown as PluginHandlerContext;
}

/** 在临时仓库设置基础提交者身份 */
function initGitRepoWithUser(dir: string): void {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
}

/** 清理测试阶段初始化的单例 Shiki 引擎与缓存 */
after(async () => {
  clearSchedulerCaches();
  clearWorkspaceCaches();
  clearSyncJobs();
  await disposeHighlighter();
});

describe("shared/highlightCodec", () => {
  it("应正确完成 Token 紧凑字符串编解码", () => {
    const spans = [
      { start: 0, end: 5, colorIdx: 1, fontStyle: 0 },
      { start: 6, end: 12, colorIdx: 3, fontStyle: 1 },
    ];
    const encoded = encodeTokenLine(spans);
    assert.equal(encoded, "0,5,1,0;6,12,3,1");
    assert.deepEqual(decodeTokenLine(encoded), spans);
    assert.deepEqual(decodeTokenLine(""), []);
  });

  it("应对 Emoji UTF-16 代理对边界做安全对齐，防止截断乱码", () => {
    const text = "a😀b😁c";
    // 😀 位于索引 [1, 3)，故意传入仅覆盖低代理项 [2, 3)
    const [s, e] = alignSurrogateRange(text, 2, 3);
    assert.deepEqual([s, e], [1, 3]);
    assert.equal(text.slice(s, e), "😀");
  });

  it("应准确识别主流多语言代码并防原型污染且统一换行符", () => {
    assert.equal(detectLanguage("src/App.vue"), "vue");
    assert.equal(detectLanguage("src/index.tsx"), "tsx");
    assert.equal(detectLanguage("tsconfig.json"), "jsonc");
    assert.equal(detectLanguage("tsconfig.app.json"), "jsonc");
    assert.equal(detectLanguage("backend/main.py"), "python");
    assert.equal(detectLanguage("cmd/server/main.go"), "go");
    assert.equal(detectLanguage("crates/core/src/lib.rs"), "rust");
    assert.equal(detectLanguage("deploy/Dockerfile.prod"), "dockerfile");
    assert.equal(detectLanguage(".env.local"), "dotenv");
    assert.equal(detectLanguage("db/schema.sql"), "sql");
    assert.equal(detectLanguage("Cargo.toml"), "toml");
    assert.equal(detectLanguage("src/Widget.svelte"), "svelte");
    assert.equal(detectLanguage("src/pages/index.astro"), "astro");
    assert.equal(detectLanguage("scripts/setup.ps1"), "powershell");
    assert.equal(detectLanguage("scripts/build.bat"), "bat");
    assert.equal(detectLanguage("README.unknown"), "text");
    assert.equal(detectLanguage("constructor"), "text");
    assert.equal(detectLanguage("file.toString"), "text");

    const norm = normalizeTextLines("a\r\nb\r\n");
    assert.equal(norm.text, "a\nb\n");
    assert.deepEqual(norm.lines, ["a", "b", ""]);
    assert.deepEqual(norm.lineStarts, [0, 2, 4]);
  });
});

describe("client/diff 合并与折叠算法", () => {
  it("应正确处理跨行范围末行第 1 列无涂色及 Emoji 代理对", () => {
    const lines = ["const icon = '😀';", "nextLine();"];
    // 跨行结束在 [2, 1]（第 2 行第 1 列），第 2 行不应有任何字符高亮
    const marks = buildMarksByLine([[1, 16, 2, 1]], lines);
    assert.equal(marks.has(2), false);
    const line1Marks = marks.get(1);
    assert.ok(line1Marks && line1Marks.length === 1);
    // 索引 15 落在 😀 的低代理项，对齐后应扩展覆盖整个 😀（索引 14..16）
    assert.equal(lines[0].slice(line1Marks[0][0], line1Marks[0][1]), "😀';");
  });

  it("应正确叠加 Shiki 前景色与词级 Diff 背景色", () => {
    const line = "const count = 1;";
    const tokens = [
      { start: 0, end: 5, colorIdx: 1, fontStyle: 0 },
      { start: 6, end: 11, colorIdx: 2, fontStyle: 0 },
      { start: 14, end: 15, colorIdx: 3, fontStyle: 2 },
    ];
    const segments = mergeSyntaxAndDiffMarks(line, tokens, [[6, 15]]);
    assert.equal(segments.map((s) => s.text).join(""), line);
    const markedSegs = segments.filter((s) => s.marked);
    assert.equal(markedSegs.map((s) => s.text).join(""), "count = 1");
    assert.equal(markedSegs[0].colorIdx, 2);
    assert.equal(markedSegs[markedSegs.length - 1].colorIdx, 3);
  });

  it("应正确折叠未改动区域并支持上下/全量展开与删除行邻近定位", () => {
    const orig = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
    const mod = [...orig];
    mod[14] = "line 15 changed";
    const changes = [{ original: [15, 16] as [number, number], modified: [15, 16] as [number, number], inner: [] }];

    const unified = buildUnifiedRows({ originalLines: orig, modifiedLines: mod, changes });
    const regions = computeUnchangedRegions(changes, orig.length, mod.length);
    assert.equal(regions.length, 2);

    const folded = applyDiffFolding(unified, regions, new Map(), true);
    const foldItems = folded.filter((item) => item.rowType === "fold");
    assert.equal(foldItems.length, 2);

    const expandedTop = revealRegionAbove(regions[0], EMPTY_REVEAL, 5);
    assert.equal(expandedTop.top, 5);
    const expandedBottom = revealRegionBelow(regions[0], expandedTop, 3);
    assert.equal(expandedBottom.bottom, 3);
    const allOpen = revealRegionAll(regions[0]);
    assert.equal(allOpen.top, regions[0].length);

    const split = buildSplitRows({ originalLines: orig, modifiedLines: mod, changes });
    const removeIdx = unified.findIndex((r) => r.kind === "remove");
    assert.equal(findNearestRightLine(unified, removeIdx), 15);
    assert.ok(split.some((r) => r.changed && r.left?.lineNumber === 15 && r.right?.lineNumber === 15));
  });
});

describe("client/git/fileTree 与 client/review/promptBuilder", () => {
  it("应压缩单一中间目录链并自然排序", () => {
    const tree = buildFileTree([
      { path: "src/components/game/Lobby.vue", status: "M" },
      { path: "src/components/game/Card.vue", status: "A" },
      { path: "package.json", status: "M" },
    ]);
    const rows = flattenFileTree(tree, new Set(), "g");
    assert.equal(rows[0].kind, "folder");
    if (rows[0].kind === "folder") {
      assert.equal(rows[0].folder.name, "src/components/game");
    }
    assert.equal(rows[rows.length - 1].kind, "file");
  });

  it("列表视图应准确拆出文件名与相对父目录路径并自然排序", () => {
    assert.equal(getBaseName("src/views/lobby/Game.vue"), "Game.vue");
    assert.equal(getDirName("src/views/lobby/Game.vue"), "src/views/lobby");
    assert.equal(getBaseName("package.json"), "package.json");
    assert.equal(getDirName("package.json"), "");
    assert.equal(getBaseName("src/new-dir/"), "new-dir");
    assert.equal(getDirName("src/new-dir/"), "src");

    const sorted = sortFileChangesForList([
      { path: "src/views/b.vue", status: "M" },
      { path: "package.json", status: "M" },
      { path: "src/views/a.vue", status: "?" },
    ]);
    assert.deepEqual(
      sorted.map((f) => f.path),
      ["package.json", "src/views/a.vue", "src/views/b.vue"],
    );
  });

  it("应在 Unified 混选增删行时按侧别分组并转义代码块围栏", () => {
    const segments = groupSelectedSegments([
      { side: "original", versionRef: "HEAD 1234567", lineNumber: 10, text: "old1", prefix: "-" },
      { side: "original", versionRef: "HEAD 1234567", lineNumber: 11, text: "old2", prefix: "-" },
      { side: "modified", versionRef: "working-tree", lineNumber: 10, text: "```new```", prefix: "+" },
    ]);
    assert.equal(segments.length, 2);

    const mdEn = buildReviewMarkdownPrompt({
      workspaceRelativePath: "sub-game/src/App.vue",
      lang: "vue",
      comment: "Please check edge cases here",
      lines: [
        { side: "original", versionRef: "HEAD 1234567", lineNumber: 10, text: "old1", prefix: "-" },
        { side: "modified", versionRef: "working-tree", lineNumber: 10, text: "```new```", prefix: "+" },
      ],
    });
    assert.ok(mdEn.includes("`sub-game/src/App.vue:10` (before / HEAD 1234567)"));
    assert.ok(mdEn.includes("`sub-game/src/App.vue:10` (after / working-tree)"));
    assert.ok(mdEn.includes("````vue"));

    const mdZh = buildReviewMarkdownPrompt({
      workspaceRelativePath: "sub-game/src/App.vue",
      lang: "vue",
      comment: "请核对这里的边界条件",
      lines: [
        { side: "original", versionRef: "HEAD 1234567", lineNumber: 10, text: "old1", prefix: "-" },
      ],
      labels: {
        before: "变更前",
        after: "变更后",
        commentPrefix: "批注：",
        defaultComment: "请检查以上代码片段。",
      },
    });
    assert.ok(mdZh.includes("`sub-game/src/App.vue:10` (变更前 / HEAD 1234567)"));
    assert.ok(mdZh.includes("> 批注：请核对这里的边界条件"));
  });
});

describe("server/git 解析、多仓扫描与 Shiki Vue SFC 分词", () => {
  it("应正确解析 porcelain v2 中的分支、暂存、未跟踪目录、重命名、冲突与子模块", () => {
    const sample = [
      "# branch.oid 0123456789abcdef0123456789abcdef01234567",
      "# branch.head main",
      "# branch.upstream origin/main",
      "# branch.ab +2 -1",
      "1 M. N... 100644 100644 100644 aaa bbb src/staged.ts",
      "1 .M S.M. 160000 160000 160000 aaa bbb libs/submod",
      "2 R. N... 100644 100644 100644 aaa bbb R100 src/new.ts\0src/old.ts",
      "u UU N... 100644 100644 100644 100644 a b c src/conflict.vue",
      "? new-folder/",
      "",
    ].join("\0");

    const parsed = parsePorcelainV2(sample);
    assert.equal(parsed.branch, "main");
    assert.equal(parsed.ahead, 2);
    assert.equal(parsed.behind, 1);
    assert.equal(parsed.staged.length, 2);
    assert.equal(parsed.staged[1].from, "src/old.ts");
    assert.equal(parsed.conflicts.length, 1);
    assert.equal(parsed.conflicts[0].conflict, "UU");
    assert.equal(parsed.changes.length, 2);
    assert.equal(parsed.changes[0].isSubmodule, true);
    assert.equal(parsed.changes[1].isDir, true);
    assert.equal(parsed.changes[1].path, "new-folder");
  });

  it("应能扫描父目录下多子仓并拒绝路径穿越", async () => {
    const base = mkdtempSync(join(tmpdir(), "paseo-git-panel-test-"));
    try {
      const repoA = join(base, "game-a");
      const repoB = join(base, "packages", "game-b");
      mkdirSync(repoA, { recursive: true });
      mkdirSync(repoB, { recursive: true });
      execFileSync("git", ["init", "-q"], { cwd: repoA });
      execFileSync("git", ["init", "-q"], { cwd: repoB });
      writeFileSync(join(repoA, "index.ts"), "export const a = 1;\n");

      const discovery = await discoverWorkspaceRepos(base, false);
      assert.equal(discovery.repos.length, 2);
      assert.deepEqual(
        discovery.repos.map((r) => r.repoId),
        ["game-a", "packages/game-b"],
      );

      await assert.rejects(() => assertPathWithinRoot(repoA, "../escape.txt", { allowNonExistent: true }));
      const valid = await assertPathWithinRoot(repoA, "index.ts");
      assert.equal(valid.exists, true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("应使用 Shiki Oniguruma 引擎完整分词 Vue SFC（含 TS 与 SCSS）", async () => {
    const vueCode = [
      "<template>",
      "  <div v-if=\"ready\" @click=\"onPlay\">{{ title }}</div>",
      "</template>",
      "<script setup lang=\"ts\">",
      "const title: string = 'Paseo';",
      "</script>",
      "<style scoped lang=\"scss\">",
      ".box { color: #ff0000; }",
      "</style>",
    ].join("\n");

    const norm = normalizeTextLines(vueCode);
    const key = registerHighlightSource(norm.text, norm.lines, norm.lineStarts, "vue");
    assert.ok(key);

    const darkChunk = await handleHighlightChunk({
      tokenKey: key,
      themeMode: "dark",
      syntaxTheme: "one-dark-pro",
      startLine: 0,
      endLine: norm.lines.length,
    });
    assert.equal(darkChunk.expired, false);
    assert.equal(darkChunk.skipped, false);
    assert.ok(darkChunk.palette.length >= 4);
    assert.equal(darkChunk.lines.length, norm.lines.length);
    assert.ok(decodeTokenLine(darkChunk.lines[4]).length >= 3);

    const lightChunk = await handleHighlightChunk({
      tokenKey: key,
      themeMode: "light",
      syntaxTheme: "one-dark-pro",
      startLine: 0,
      endLine: norm.lines.length,
    });
    assert.ok(lightChunk.palette.length >= 4);
    assert.notDeepEqual(darkChunk.palette, lightChunk.palette);

    // 验证多语法主题（vscode-plus / github）与缓存隔离正常
    const vscodeDark = await handleHighlightChunk({
      tokenKey: key,
      themeMode: "dark",
      syntaxTheme: "vscode-plus",
      startLine: 0,
      endLine: norm.lines.length,
    });
    const githubDark = await handleHighlightChunk({
      tokenKey: key,
      themeMode: "dark",
      syntaxTheme: "github",
      startLine: 0,
      endLine: norm.lines.length,
    });
    assert.ok(vscodeDark.palette.length >= 4);
    assert.ok(githubDark.palette.length >= 4);
    assert.notDeepEqual(darkChunk.palette, vscodeDark.palette);
    assert.notDeepEqual(darkChunk.palette, githubDark.palette);

    // 验证扩展语言按需懒加载（Python / Rust / Dockerfile / SQL / Protobuf）
    const extraSamples: Array<[string, string]> = [
      ["python", "def greet(name: str) -> str:\n    return f'hi {name}'\n"],
      ["rust", "pub fn add(a: i32, b: i32) -> i32 { a + b }\n"],
      ["dockerfile", "FROM node:20-alpine\nRUN npm ci\n"],
      ["sql", "SELECT id, name FROM users WHERE active = 1;\n"],
      ["protobuf", "syntax = \"proto3\";\nmessage User { string id = 1; }\n"],
    ];
    for (const [lang, sample] of extraSamples) {
      const sampleNorm = normalizeTextLines(sample);
      const sampleKey = registerHighlightSource(sampleNorm.text, sampleNorm.lines, sampleNorm.lineStarts, lang);
      assert.ok(sampleKey, `语言 ${lang} 应允许注册高亮源`);
      const res = await handleHighlightChunk({
        tokenKey: sampleKey,
        themeMode: "dark",
        syntaxTheme: "one-dark-pro",
        startLine: 0,
        endLine: sampleNorm.lines.length,
      });
      assert.equal(res.expired, false);
      assert.ok(res.palette.length >= 2, `语言 ${lang} 应成功按需加载并分词`);
      assert.ok(decodeTokenLine(res.lines[0]).length >= 2, `语言 ${lang} 首行应产出有效 Token`);
    }
  });
});

describe("回归测试：Codex 审校发现的核心边界场景", () => {
  it("平级外部仓库在 git.scanRepositories 中不应被误登记为父仓库", async () => {
    const base = mkdtempSync(join(tmpdir(), "paseo-git-panel-sib-"));
    try {
      const ws = join(base, "ws");
      const sibling = join(base, "sibling-repo");
      mkdirSync(join(ws, ".vscode"), { recursive: true });
      mkdirSync(sibling, { recursive: true });
      initGitRepoWithUser(ws);
      initGitRepoWithUser(sibling);
      writeFileSync(
        join(ws, ".vscode", "settings.json"),
        JSON.stringify({ "git.scanRepositories": ["../sibling-repo"] }),
      );

      const discovery = await discoverWorkspaceRepos(ws, true);
      assert.equal(discovery.repos.length, 1);
      assert.equal(discovery.repos[0].repoId, ".");
      assert.equal(discovery.parentOffer, null);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("父仓对包含独立子仓的未跟踪目录执行全部暂存不应误加 160000 gitlink", async () => {
    const base = mkdtempSync(join(tmpdir(), "paseo-git-panel-nested-"));
    try {
      initGitRepoWithUser(base);
      mkdirSync(join(base, "apps", "child"), { recursive: true });
      initGitRepoWithUser(join(base, "apps", "child"));
      writeFileSync(join(base, "apps", "child", "sub.ts"), "export const x = 1;\n");
      writeFileSync(join(base, "apps", "parent-file.ts"), "export const p = 1;\n");

      const ctx = createMockContext({ ws1: base });
      await handleStage({ workspaceId: "ws1", repoId: ".", files: [], all: true }, ctx);

      const stagedOut = execFileSync("git", ["ls-files", "--stage"], { cwd: base, encoding: "utf8" });
      assert.ok(stagedOut.includes("apps/parent-file.ts"));
      assert.equal(stagedOut.includes("160000 "), false);
      assert.equal(stagedOut.includes("apps/child"), false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("Discard 确认期间文件被 Agent 改写时应跳过保护不覆盖新内容", async () => {
    const base = mkdtempSync(join(tmpdir(), "paseo-git-panel-discard-"));
    try {
      initGitRepoWithUser(base);
      const file = join(base, "app.ts");
      writeFileSync(file, "v1\n");
      execFileSync("git", ["add", "app.ts"], { cwd: base });
      execFileSync("git", ["commit", "-m", "init"], { cwd: base });

      // 弹窗确认前内容为 v2
      writeFileSync(file, "v2\n");
      const ctx = createMockContext({ ws2: base });
      const preview = await handleDiscardPreview(
        { workspaceId: "ws2", repoId: ".", files: [{ path: "app.ts", status: "M" }] },
        ctx,
      );
      assert.equal(preview.items.length, 1);

      // 确认弹窗期间模拟 Agent 写入 v3
      writeFileSync(file, "v3-from-agent\n");
      const res = await handleDiscard(
        { workspaceId: "ws2", repoId: ".", items: preview.items, mode: "trash" },
        ctx,
      );
      assert.deepEqual(res.skipped, ["app.ts"]);
      assert.equal(readFileSync(file, "utf8"), "v3-from-agent\n");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("enqueueGitWrite 失败不应触发未处理 rejection，且等待超时后绝不补执行", async () => {
    let unhandledTriggered = false;
    const listener = () => {
      unhandledTriggered = true;
    };
    process.on("unhandledRejection", listener);
    try {
      await assert.rejects(
        () =>
          enqueueGitWrite("test-lock-err", async () => {
            throw new Error("boom");
          }),
        /boom/,
      );
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(unhandledTriggered, false);

      // 模拟耗时队列任务占锁，后续带 waitTimeoutMs 的任务超时取消且不执行
      let secondExecuted = false;
      const first = enqueueGitWrite("test-lock-timeout", async () => {
        await new Promise((r) => setTimeout(r, 80));
        return "first-done";
      });
      await assert.rejects(
        () =>
          enqueueGitWrite(
            "test-lock-timeout",
            async () => {
              secondExecuted = true;
              return "second";
            },
            { waitTimeoutMs: 20 },
          ),
        /wait timed out and was cancelled/,
      );
      assert.equal(await first, "first-done");
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(secondExecuted, false);
    } finally {
      process.off("unhandledRejection", listener);
    }
  });

  it("同 requestId 并发调用 sync-start 应只创建一个 jobId", async () => {
    const base = mkdtempSync(join(tmpdir(), "paseo-git-panel-sync-"));
    try {
      initGitRepoWithUser(base);
      const ctx = createMockContext({ wsSync: base });
      const reqId = `dup-req-${Date.now()}`;
      const [a, b] = await Promise.all([
        handleSyncStart({ workspaceId: "wsSync", repoId: ".", action: "fetch", requestId: reqId }, ctx),
        handleSyncStart({ workspaceId: "wsSync", repoId: ".", action: "fetch", requestId: reqId }, ctx),
      ]);
      assert.equal(a.jobId, b.jobId);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("跨工作区共享同一仓库并并发刷新快照时不应串用 repoId", async () => {
    const base = mkdtempSync(join(tmpdir(), "paseo-git-panel-shared-"));
    try {
      const childRepo = join(base, "repo");
      mkdirSync(childRepo, { recursive: true });
      initGitRepoWithUser(childRepo);
      writeFileSync(join(childRepo, "demo.ts"), "export const k = 1;\n");

      const ctx = createMockContext({ wsRoot: childRepo, wsParent: base });
      const [snapRoot, snapParent] = await Promise.all([
        handleWorkspaceSnapshot({ workspaceId: "wsRoot", forceRefresh: true }, ctx),
        handleWorkspaceSnapshot({ workspaceId: "wsParent", forceRefresh: true }, ctx),
      ]);
      assert.equal(snapRoot.repos.length, 1);
      assert.equal(snapParent.repos.length, 1);
      assert.equal(snapRoot.repos[0].repoId, ".");
      assert.equal(snapParent.repos[0].repoId, "repo");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("应正确处理 0:target.txt 显式 stage、符号链接 Diff、纯缩进变更与重命名双侧路径", async () => {
    const base = mkdtempSync(join(tmpdir(), "paseo-git-panel-diff-edge-"));
    try {
      initGitRepoWithUser(base);
      writeFileSync(join(base, "target.txt"), "tracked target\n");
      writeFileSync(join(base, "Makefile"), "\techo hi\n");
      writeFileSync(join(base, "oldName.ts"), "export const v = 1;\n");
      symlinkSync("target.txt", join(base, "link.txt"));
      execFileSync("git", ["add", "target.txt", "Makefile", "oldName.ts", "link.txt"], { cwd: base });
      execFileSync("git", ["commit", "-m", "init"], { cwd: base });

      const ctx = createMockContext({ wsDiff: base });

      // 1) 未跟踪 0:target.txt 不应误读到已跟踪 target.txt 的索引内容（Windows 文件名不允许冒号，仅在 POSIX 平台验证）
      if (process.platform !== "win32") {
        writeFileSync(join(base, "0:target.txt"), "untracked colon file\n");
        const colonDiff = await handleDiffLoad(
          { workspaceId: "wsDiff", repoId: ".", path: "0:target.txt", group: "changes" },
          ctx,
        );
        assert.equal(colonDiff.kind, "diff");
        if (colonDiff.kind === "diff") {
          assert.deepEqual(colonDiff.originalLines, []);
          assert.equal(colonDiff.leftLabel, "Untracked");
        }
      }

      // 2) 符号链接指向变化（含悬空目标）应对比链接字符串本身而非目标正文
      rmSync(join(base, "link.txt"));
      symlinkSync("non-existent-target.txt", join(base, "link.txt"));
      const linkDiff = await handleDiffLoad(
        { workspaceId: "wsDiff", repoId: ".", path: "link.txt", group: "changes" },
        ctx,
      );
      assert.equal(linkDiff.kind, "diff");
      if (linkDiff.kind === "diff") {
        assert.deepEqual(linkDiff.originalLines, ["target.txt"]);
        assert.deepEqual(linkDiff.modifiedLines, ["non-existent-target.txt"]);
      }

      // 3) Makefile Tab 改空格（纯缩进修改）必须展示变更块，不能消失
      writeFileSync(join(base, "Makefile"), "  echo hi\n");
      const indentDiff = await handleDiffLoad(
        { workspaceId: "wsDiff", repoId: ".", path: "Makefile", group: "changes" },
        ctx,
      );
      assert.equal(indentDiff.kind, "diff");
      if (indentDiff.kind === "diff") {
        assert.ok(indentDiff.changes.length > 0);
      }

      // 4) 重命名 staged Diff 返回左右各自路径与 HEAD 提交哈希引用
      execFileSync("git", ["mv", "oldName.ts", "newName.ts"], { cwd: base });
      const renameDiff = await handleDiffLoad(
        { workspaceId: "wsDiff", repoId: ".", path: "newName.ts", from: "oldName.ts", group: "staged" },
        ctx,
      );
      assert.equal(renameDiff.kind, "diff");
      if (renameDiff.kind === "diff") {
        assert.equal(renameDiff.leftWorkspaceRelativePath, "oldName.ts");
        assert.equal(renameDiff.workspaceRelativePath, "newName.ts");
        assert.ok(renameDiff.leftVersionRef.startsWith("HEAD "));
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("合并冲突全部选 ours 暂存后 index 与 HEAD 一致仍应允许生成合并提交", async () => {
    const base = mkdtempSync(join(tmpdir(), "paseo-git-panel-merge-"));
    try {
      initGitRepoWithUser(base);
      writeFileSync(join(base, "a.txt"), "base\n");
      execFileSync("git", ["add", "a.txt"], { cwd: base });
      execFileSync("git", ["commit", "-m", "base"], { cwd: base });
      execFileSync("git", ["checkout", "-b", "feature", "-q"], { cwd: base });
      writeFileSync(join(base, "a.txt"), "feature\n");
      execFileSync("git", ["commit", "-am", "feature"], { cwd: base });
      execFileSync("git", ["checkout", "-", "-q"], { cwd: base });
      writeFileSync(join(base, "a.txt"), "main\n");
      execFileSync("git", ["commit", "-am", "main"], { cwd: base });

      try {
        execFileSync("git", ["merge", "feature"], { cwd: base });
      } catch {
        // 预期产生冲突
      }
      // 选 ours 并暂存（此时 index 与 HEAD 完全一致，无 staged 差异）
      writeFileSync(join(base, "a.txt"), "main\n");
      execFileSync("git", ["add", "a.txt"], { cwd: base });

      const ctx = createMockContext({ wsMerge: base });
      const commitRes = await handleCommit(
        { workspaceId: "wsMerge", repoId: ".", message: "merge feature keep ours", amend: false, stageAll: false },
        ctx,
      );
      assert.equal(commitRes.ok, true);
      const parents = execFileSync("git", ["rev-list", "--parents", "-n", "1", "HEAD"], {
        cwd: base,
        encoding: "utf8",
      })
        .trim()
        .split(" ");
      assert.equal(parents.length, 3); // commit + 2 个父提交
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("shared/fileIcons", () => {
  it("所有内置 Material SVG 均应通过 Paseo 官方规范校验且不含 id 冲突", () => {
    const entries = Object.entries(MATERIAL_ICON_SVGS);
    assert.ok(entries.length >= 120);
    for (const [id, svg] of entries) {
      assert.equal(findSvgIconProblem(svg), null, `图标 ${id} 未通过 Paseo SVG 校验`);
      assert.equal(/\sid=/.test(svg), false, `图标 ${id} 不应残留 id 属性`);
      assert.equal(/xlink:/.test(svg), false, `图标 ${id} 不应残留 xlink 引用`);
    }
  });

  it("应正确识别全球主流语言文件、复合后缀、配置文件与语义目录双态图标", () => {
    assert.equal(resolveFileIconId("src/App.vue"), "vue");
    assert.equal(resolveFileIconId("src/types/env.d.ts"), "typescript-def");
    assert.equal(resolveFileIconId("test/core.test.ts"), "test-ts");
    assert.equal(resolveFileIconId("client/Button.tsx"), "react_ts");
    assert.equal(resolveFileIconId("client/Button.stories.tsx"), "storybook");
    assert.equal(resolveFileIconId("styles/theme.scss"), "sass");
    assert.equal(resolveFileIconId("package.json"), "nodejs");
    assert.equal(resolveFileIconId("pnpm-lock.yaml"), "pnpm");
    assert.equal(resolveFileIconId("tsconfig.app.json"), "tsconfig");
    assert.equal(resolveFileIconId("vite.config.ts"), "vite");
    assert.equal(resolveFileIconId(".env.production"), "tune");
    assert.equal(resolveFileIconId("README.md"), "readme");
    assert.equal(resolveFileIconId("README.zh-CN.md"), "readme");
    assert.equal(resolveFileIconId("LICENSE"), "certificate");
    assert.equal(resolveFileIconId("CHANGELOG.md"), "changelog");
    assert.equal(resolveFileIconId("backend/app.py"), "python");
    assert.equal(resolveFileIconId("go.mod"), "go-mod");
    assert.equal(resolveFileIconId("cmd/main.go"), "go");
    assert.equal(resolveFileIconId("Cargo.toml"), "rust");
    assert.equal(resolveFileIconId("src/lib.rs"), "rust");
    assert.equal(resolveFileIconId("src/App.svelte"), "svelte");
    assert.equal(resolveFileIconId("prisma/schema.prisma"), "prisma");
    assert.equal(resolveFileIconId("db/init.sql"), "database");
    assert.equal(resolveFileIconId("infra/main.tf"), "terraform");
    assert.equal(resolveFileIconId("assets/logo.svg"), "svg");
    assert.equal(resolveFileIconId("assets/hero.webp"), "image");
    assert.equal(resolveFileIconId("notes.unknownext"), "file");

    // 同一图标应返回预分配的同一对象引用，避免 React 重渲染重复解析
    assert.equal(resolveFileIcon("a.vue"), resolveFileIcon("b.vue"));
    assert.equal(resolveFolderIcon("src", false), resolveFolderIcon("src", false));

    // 紧凑目录链应按末级目录名匹配，并区分折叠/展开双态
    assert.equal(resolveFolderIconId("src", false), "folder-src");
    assert.equal(resolveFolderIconId("src", true), "folder-src-open");
    assert.equal(resolveFolderIconId("src/components", false), "folder-components");
    assert.equal(resolveFolderIconId("src/components", true), "folder-components-open");
    assert.equal(resolveFolderIconId(".github", false), "folder-github");
    assert.equal(resolveFolderIconId("docs", true), "folder-docs-open");
    assert.equal(resolveFolderIconId("packages", false), "folder-packages");
    assert.equal(resolveFolderIconId("src/unknown-dir", false), "folder");
    assert.equal(resolveFolderIconId("src/unknown-dir", true), "folder-open");

    // 原型链同名文件/目录（如 constructor / toString）不应误命中 Object.prototype
    assert.equal(resolveFileIconId("constructor"), "file");
    assert.equal(resolveFileIconId("toString"), "file");
    assert.equal(resolveFileIconId("foo.constructor"), "file");
    assert.equal(resolveFolderIconId("constructor", false), "folder");
    assert.equal(resolveFolderIconId("toString", true), "folder-open");
  });

  it("跨工作区同名文件的草稿缓存与预览锁定移交键应完全隔离", () => {
    const keyA = buildScopedDiffCacheKey("ws-A", { repoId: ".", path: "src/App.vue", group: "changes" });
    const keyB = buildScopedDiffCacheKey("ws-B", { repoId: ".", path: "src/App.vue", group: "changes" });
    assert.notEqual(keyA, keyB);

    setCachedFileDraft(keyA, "A 的批注草稿");
    stashPromotedState(keyA, { draft: "A 的锁定草稿" });
    assert.equal(getCachedFileDraft(keyB), "");
    assert.equal(consumePromotedState(keyB), null);
    assert.equal(consumePromotedState(keyA)?.draft, "A 的锁定草稿");
    setCachedFileDraft(keyA, "");

    assert.notEqual(
      buildScopedPreviewCacheKey("ws-A", "src/App.vue"),
      buildScopedPreviewCacheKey("ws-B", "src/App.vue"),
    );
  });

  it("应正确解析主题跟随与代码高亮主题自动匹配规则", () => {
    assert.equal(resolveSyntaxTheme("follow-paseo", "auto"), "one-dark-pro");
    assert.equal(resolveSyntaxTheme("one-dark-pro", "auto"), "one-dark-pro");
    assert.equal(resolveSyntaxTheme("vscode-modern", "auto"), "vscode-plus");
    assert.equal(resolveSyntaxTheme("follow-paseo", "github"), "github");
    assert.equal(resolveSyntaxTheme("one-dark-pro", "vscode-plus"), "vscode-plus");
  });

  it("应正确解析传给 Paseo 内置文件面板的相对路径、父仓路径、UNC 路径与 POSIX 特殊字符路径", () => {
    assert.equal(resolvePaseoFileTargetPath("/ws/proj", "src/App.vue"), "src/App.vue");
    assert.equal(resolvePaseoFileTargetPath("/ws/proj", "./sub/src/main.ts"), "sub/src/main.ts");
    assert.equal(resolvePaseoFileTargetPath("/ws/proj/sub", "../shared/util.ts"), "/ws/proj/shared/util.ts");
    assert.equal(resolvePaseoFileTargetPath("/ws/proj", "/abs/path/index.ts"), "/abs/path/index.ts");
    // UNC 与 Windows 盘符根父仓路径保持根锚点完整
    assert.equal(
      resolvePaseoFileTargetPath("\\\\server\\share\\ws\\sub", "../shared/a.ts"),
      "//server/share/ws/shared/a.ts",
    );
    assert.equal(
      resolvePaseoFileTargetPath("//server/share/ws/sub", "../shared/a.ts"),
      "//server/share/ws/shared/a.ts",
    );
    assert.equal(resolvePaseoFileTargetPath("D:\\sub", "../root.ts"), "D:/root.ts");
    // POSIX 下保留文件名中的字面反斜杠（含类似 C:\notes.txt）与末尾空格
    assert.equal(resolvePaseoFileTargetPath("/ws/proj", "src/foo\\bar.ts"), "src/foo\\bar.ts");
    assert.equal(resolvePaseoFileTargetPath("/ws/proj", "C:\\notes.txt"), "C:\\notes.txt");
    assert.equal(resolvePaseoFileTargetPath("/ws/proj", "note .txt"), "note .txt");

    // 路径包含判断应正确处理根目录与 "..foo" 合法子目录名
    assert.equal(isSameOrChildPath("/", "/repo"), true);
    assert.equal(isStrictlyInsidePath("/", "/repo"), true);
    assert.equal(isSameOrChildPath("/ws/proj", "/ws/proj/..foo"), true);
    assert.equal(isSameOrChildPath("/ws/proj", "/ws/other"), false);
  });

  it("assertPathWithinRoot 应允许根目录内合法的 ..config 文件名并拒绝真实路径穿越", async () => {
    const base = mkdtempSync(join(tmpdir(), "paseo-git-panel-dotdot-"));
    try {
      writeFileSync(join(base, "..config"), "ok\n");
      const checked = await assertPathWithinRoot(base, "..config");
      assert.equal(checked.exists, true);
      assert.equal(checked.normalizedRel, "..config");
      await assert.rejects(() => assertPathWithinRoot(base, "../escape", { allowNonExistent: true }));
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("已登记的中文名 Git 子模块在 core.quotePath=true 时不应被误判为未登记嵌套子仓", async () => {
    const base = mkdtempSync(join(tmpdir(), "paseo-git-panel-submod-zh-"));
    try {
      const parent = join(base, "parent");
      const subOrigin = join(base, "sub-origin");
      mkdirSync(parent, { recursive: true });
      mkdirSync(subOrigin, { recursive: true });
      initGitRepoWithUser(subOrigin);
      writeFileSync(join(subOrigin, "mod.ts"), "export const m = 1;\n");
      execFileSync("git", ["add", "mod.ts"], { cwd: subOrigin });
      execFileSync("git", ["commit", "-m", "init sub"], { cwd: subOrigin });

      initGitRepoWithUser(parent);
      execFileSync("git", ["config", "core.quotePath", "true"], { cwd: parent });
      execFileSync("git", ["-c", "protocol.file.allow=always", "submodule", "add", subOrigin, "模块"], {
        cwd: parent,
      });
      execFileSync("git", ["commit", "-m", "add zh submodule"], { cwd: parent });

      // 推进子模块新提交，使其在父仓中呈待暂存状态
      writeFileSync(join(parent, "模块", "mod.ts"), "export const m = 2;\n");
      execFileSync("git", ["commit", "-am", "bump sub"], { cwd: join(parent, "模块") });

      const discovery = await discoverWorkspaceRepos(parent, false);
      const rootRepo = discovery.repos.find((r) => r.repoId === ".");
      assert.ok(rootRepo);
      assert.ok(rootRepo.registeredSubmodulePrefixes.includes("模块"));
      assert.equal(rootRepo.unregisteredNestedRepoPrefixes.includes("模块"), false);

      const ctx = createMockContext({ wsSubZh: parent });
      await handleStage(
        { workspaceId: "wsSubZh", repoId: ".", files: [{ path: "模块", status: "M", isSubmodule: true }], all: false },
        ctx,
      );
      const stagedOut = execFileSync("git", ["diff", "--cached", "--name-only", "-z"], {
        cwd: parent,
        encoding: "utf8",
      });
      assert.ok(stagedOut.split("\0").includes("模块"));
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("Shiki 冷启动高并发期间触发 disposeHighlighter 不应抛出已销毁异常且卸载后可恢复使用", async () => {
    await disposeHighlighter();
    const samples: Array<[string, string]> = [
      ["typescript", "export const a: number = 1;\n"],
      ["python", "def f(x: int) -> int:\n    return x + 1\n"],
      ["rust", "fn main() { println!(\"hi\"); }\n"],
      ["go", "package main\nfunc main() {}\n"],
    ];
    const keys = samples.map(([lang, code]) => {
      const norm = normalizeTextLines(code);
      const key = registerHighlightSource(norm.text, norm.lines, norm.lineStarts, lang);
      assert.ok(key);
      return { key, lines: norm.lines.length };
    });

    // 4 路并发冷启动：等一轮微任务进入初始化与排队后再触发卸载，不能出现未捕获报错且旧请求均安全作废
    const requests = keys.map((item) =>
      handleHighlightChunk({
        tokenKey: item.key,
        themeMode: "dark",
        syntaxTheme: "one-dark-pro",
        startLine: 0,
        endLine: item.lines,
      }),
    );
    await Promise.resolve();
    await Promise.resolve();
    const disposeTask = disposeHighlighter();
    // 卸载期间新登记的高亮源应被拒绝，防止回填已清空缓存
    assert.equal(registerHighlightSource("const x = 1;\n", ["const x = 1;", ""], [0, 13], "typescript"), null);
    const results = await Promise.all(requests);
    await disposeTask;
    assert.equal(results.length, 4);
    assert.ok(results.every((r) => r.expired === true));

    // 卸载完成后再次注册并分词应无缝恢复正常
    const afterNorm = normalizeTextLines("const ok: boolean = true;\n");
    const afterKey = registerHighlightSource(afterNorm.text, afterNorm.lines, afterNorm.lineStarts, "typescript");
    assert.ok(afterKey);
    const afterRes = await handleHighlightChunk({
      tokenKey: afterKey,
      themeMode: "dark",
      syntaxTheme: "one-dark-pro",
      startLine: 0,
      endLine: afterNorm.lines.length,
    });
    assert.equal(afterRes.expired, false);
    assert.ok(afterRes.palette.length >= 2);
  });

  it("跨平台 VS Code --goto 冒号歧义检测应忽略 Windows 盘符冒号", () => {
    assert.equal(hasAmbiguousGotoColon("C:\\Users\\dev\\project\\index.ts"), false);
    assert.equal(hasAmbiguousGotoColon("D:/workspace/src/App.vue"), false);
    assert.equal(hasAmbiguousGotoColon("C:\\Users\\dev\\file:12.ts"), true);
    assert.equal(hasAmbiguousGotoColon("/Users/dev/project/file:12.ts"), true);
    assert.equal(hasAmbiguousGotoColon("/Users/dev/project/index.ts"), false);
  });

  it("多语言文案字典应完整覆盖英文与简体中文，并在运行时正确解析 zh / zh-CN / zh-Hans / en", () => {
    const collectKeys = (obj: Record<string, unknown>, prefix = ""): string[] => {
      const keys: string[] = [];
      for (const [k, v] of Object.entries(obj)) {
        const path = prefix ? `${prefix}.${k}` : k;
        if (typeof v === "string") keys.push(path);
        else if (v && typeof v === "object") keys.push(...collectKeys(v as Record<string, unknown>, path));
      }
      return keys.sort();
    };
    const enKeys = collectKeys(messages.resources.en as Record<string, unknown>);
    const zhKeys = collectKeys(messages.resources.zh as Record<string, unknown>);
    assert.deepEqual(zhKeys, enKeys);

    let currentLocale = "en";
    const runtime = new PluginTranslationRuntime({
      getLocale: () => currentLocale,
      subscribe: () => () => {},
    });
    try {
      assert.equal(runtime.t(messages, "sc.title"), "Source Control");
      assert.equal(runtime.t(messages, "sc.filterDirty", { count: 3 }), "Changed 3");
      currentLocale = "zh-CN";
      assert.equal(runtime.t(messages, "sc.title"), "源代码管理");
      assert.equal(runtime.t(messages, "sc.filterDirty", { count: 3 }), "变更 3");
      currentLocale = "zh-Hans";
      assert.equal(runtime.t(messages, "panels.sourceControl"), "Git 面板");
      currentLocale = "fr-FR";
      assert.equal(runtime.t(messages, "sc.title"), "Source Control");
    } finally {
      runtime.dispose();
    }
  });
});

describe("client/workspaceAutoLayout 工作区自动布局", () => {
  /** 构造可模拟主窗格、异步 closeTab、默认未物化快照、移动与展开行为的 PluginWorkspaceLayout */
  function createMockLayout(initial: {
    explorerVisible: boolean;
    explorerActiveTabId?: string | null;
    tabs: Array<{ id: string; panelId: string; paneId?: string | null }>;
    expandOnOpen?: boolean;
    /** 模拟 Paseo 尚未物化真实布局的默认快照（close 为空操作，直到 open 或显式 materialize） */
    untouched?: boolean;
    /** 模拟 Paseo 0.20.3 真实异步 closeTab（微任务后移除标签并触发 layout.subscribe） */
    asyncClose?: boolean;
    /** 本安装解析裸 source-control 时使用的限定前缀（默认 git-panel） */
    ownPluginId?: string;
  }) {
    const calls: string[] = [];
    const ownPluginId = initial.ownPluginId ?? "git-panel";
    let explorerVisible = initial.explorerVisible;
    let explorerActiveTabId = initial.explorerActiveTabId ?? null;
    let materialized = !initial.untouched;
    let nextTabSeq = initial.tabs.length;
    const tabs = initial.tabs.map((t) => ({
      id: t.id,
      paneId: t.paneId === undefined ? "explorer-1" : t.paneId,
      panelId: t.panelId,
      params: {},
      locations: ["explorer", "workspace"] as const,
      title: t.panelId,
      modified: false,
    }));
    const listeners = new Set<() => void>();

    const emitChange = () => {
      for (const fn of Array.from(listeners)) {
        fn();
      }
    };

    const layout = {
      workspaceId: "ws-1",
      open(target: { panelId: string }, options?: { placement?: { type: string }; intent?: string }) {
        calls.push(
          `open:${target.panelId}:${options?.placement?.type ?? "default"}:${options?.intent ?? "reveal"}`,
        );
        materialized = true;
        const qualifiedPanelId = target.panelId.includes("/")
          ? target.panelId
          : `${ownPluginId}/${target.panelId}`;
        const existing = tabs.find(
          (t) => t.panelId === qualifiedPanelId || t.panelId === target.panelId,
        );
        const tabId = existing ? existing.id : `tab-${++nextTabSeq}`;
        const targetPaneId =
          options?.placement?.type === "explorer" ? "explorer-1" : "main-1";
        if (!existing) {
          tabs.push({
            id: tabId,
            paneId: targetPaneId,
            panelId: qualifiedPanelId,
            params: {},
            locations: ["explorer", "workspace"] as const,
            title: qualifiedPanelId,
            modified: false,
          });
        }
        const actualPaneId = existing ? existing.paneId : targetPaneId;
        if (options?.intent !== "background" && actualPaneId === "explorer-1") {
          explorerActiveTabId = tabId;
        }
        if (initial.expandOnOpen && targetPaneId === "explorer-1") {
          explorerVisible = true;
        }
        return { tabId, paneId: actualPaneId };
      },
      focus() {},
      close(tabId: string) {
        calls.push(`close:${tabId}`);
        // 复现 Paseo 0.20.3：未物化的默认快照下 closeTab 为静默空操作
        if (!materialized) return;
        const doRemove = () => {
          const idx = tabs.findIndex((t) => t.id === tabId);
          if (idx >= 0) {
            tabs.splice(idx, 1);
            emitChange();
          }
        };
        if (initial.asyncClose) {
          queueMicrotask(doRemove);
        } else {
          doRemove();
        }
      },
      move(tabId: string, placement: { type: string }) {
        calls.push(`move:${tabId}:${placement.type}`);
        materialized = true;
        const tab = tabs.find((t) => t.id === tabId);
        if (tab) {
          tab.paneId = placement.type === "explorer" ? "explorer-1" : "main-1";
        }
        return { tabId, paneId: tab?.paneId ?? null };
      },
      closePane() {},
      explorer: {
        show() {
          calls.push("explorer.show");
          explorerVisible = true;
        },
        hide() {
          calls.push("explorer.hide");
          explorerVisible = false;
        },
        toggle() {
          explorerVisible = !explorerVisible;
        },
      },
      get() {
        const mainTabs = tabs.filter((t) => t.paneId === "main-1");
        const explorerTabs = tabs.filter((t) => t.paneId === "explorer-1");
        const panes: Array<{
          id: string;
          kind: "main" | "explorer";
          tabIds: string[];
          activeTabId: string | null;
        }> = [];
        if (mainTabs.length > 0) {
          panes.push({
            id: "main-1",
            kind: "main",
            tabIds: mainTabs.map((t) => t.id),
            activeTabId: mainTabs[0].id,
          });
        }
        if (explorerVisible) {
          panes.push({
            id: "explorer-1",
            kind: "explorer",
            tabIds: explorerTabs.map((t) => t.id),
            activeTabId: explorerActiveTabId,
          });
        }
        return {
          panes,
          tabs: [...tabs],
          focusedPaneId: mainTabs.length > 0 ? "main-1" : null,
          focusedTabId: mainTabs.length > 0 ? mainTabs[0].id : null,
          explorer: { visible: explorerVisible },
        };
      },
      subscribe(listener: () => void) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    };

    return {
      layout: layout as unknown as Parameters<typeof applyAutoLayoutToWorkspace>[0],
      calls,
      isExplorerVisible: () => explorerVisible,
      getPanelIds: () => tabs.map((t) => t.panelId),
      getExplorerPanelIds: () => tabs.filter((t) => t.paneId === "explorer-1").map((t) => t.panelId),
      materializeAndEmit: () => {
        materialized = true;
        emitChange();
      },
      emitChange,
      listenerCount: () => listeners.size,
    };
  }

  /** 构造内存态增量持久化存储替身 */
  function createMemoryStorage() {
    const map = new Map<string, PersistedProcessedState>();
    const storage: AutoLayoutStorage = {
      load: (scopeId) => map.get(scopeId) ?? null,
      applyDelta: (scopeId, delta) => {
        map.set(scopeId, mergeProcessedStateDelta(map.get(scopeId), delta));
      },
    };
    return { map, storage };
  }

  it("自动布局开关在设置 Schema 中应默认关闭", () => {
    const parsed = appearanceSettingsSchema.parse({});
    assert.equal(parsed.autoOpenInExplorer, false);
    assert.equal(parsed.autoCloseNativeChanges, false);
  });

  it("Explorer 可见且停留在原生更改面板时应先打开 Git 面板并异步结算关闭 paseo/changes（不重复发 close）", async () => {
    const mock = createMockLayout({
      explorerVisible: true,
      explorerActiveTabId: "tab-changes",
      asyncClose: true,
      tabs: [
        { id: "tab-changes", panelId: "paseo/changes" },
        { id: "tab-files", panelId: "paseo/files" },
      ],
    });

    let learnedId: string | null = null;
    const res = await applyAutoLayoutToWorkspace(mock.layout, {
      needOpen: true,
      needCloseChanges: true,
      knownSourceControlPanelId: null,
      onLearnSourceControlPanelId: (id) => {
        learnedId = id;
      },
    });

    assert.deepEqual(res, {
      workspaceReady: true,
      openedCompleted: true,
      closedChangesCompleted: true,
      openedGitPanel: true,
      closedNativeChanges: true,
    });
    assert.equal(learnedId, "git-panel/source-control");
    assert.equal(mock.isExplorerVisible(), true);
    assert.deepEqual(mock.getExplorerPanelIds(), ["paseo/files", "git-panel/source-control"]);
    assert.equal(mock.calls.filter((c) => c === "close:tab-changes").length, 1);
    assert.ok(
      mock.calls.indexOf("open:source-control:explorer:background") <
        mock.calls.indexOf("close:tab-changes"),
    );
  });

  it("Explorer 原本隐藏时绝不默认展开（即使宿主 open 触发了展开且 close 为异步）", async () => {
    const mock = createMockLayout({
      explorerVisible: false,
      expandOnOpen: true,
      asyncClose: true,
      tabs: [
        { id: "tab-agent", panelId: "paseo/agent", paneId: "main-1" },
        { id: "tab-changes", panelId: "paseo/changes" },
        { id: "tab-files", panelId: "paseo/files" },
      ],
    });

    const res = await applyAutoLayoutToWorkspace(mock.layout, {
      needOpen: true,
      needCloseChanges: true,
      knownSourceControlPanelId: "git-panel/source-control",
    });

    assert.deepEqual(res, {
      workspaceReady: true,
      openedCompleted: true,
      closedChangesCompleted: true,
      openedGitPanel: true,
      closedNativeChanges: true,
    });
    assert.equal(mock.isExplorerVisible(), false);
    assert.ok(mock.getExplorerPanelIds().includes("git-panel/source-control"));
    assert.ok(!mock.getPanelIds().includes("paseo/changes"));
  });

  it("Git 面板已开在主窗格时应迁入 Explorer，且其他插件的 */source-control 不应误判为已满足", async () => {
    const mainPaneMock = createMockLayout({
      explorerVisible: false,
      tabs: [
        { id: "tab-git-main", panelId: "git-panel/source-control", paneId: "main-1" },
        { id: "tab-changes", panelId: "paseo/changes", paneId: "explorer-1" },
      ],
    });
    const resMain = await applyAutoLayoutToWorkspace(mainPaneMock.layout, {
      needOpen: true,
      needCloseChanges: false,
      knownSourceControlPanelId: null,
    });
    assert.equal(resMain.openedCompleted, true);
    assert.equal(resMain.openedGitPanel, true);
    assert.ok(mainPaneMock.calls.includes("move:tab-git-main:explorer"));
    assert.ok(mainPaneMock.getExplorerPanelIds().includes("git-panel/source-control"));
    assert.equal(mainPaneMock.isExplorerVisible(), false);

    const otherPluginMock = createMockLayout({
      explorerVisible: true,
      tabs: [{ id: "tab-other", panelId: "other-plugin/source-control", paneId: "explorer-1" }],
    });
    const resOther = await applyAutoLayoutToWorkspace(otherPluginMock.layout, {
      needOpen: true,
      needCloseChanges: false,
      knownSourceControlPanelId: null,
    });
    assert.equal(resOther.openedCompleted, true);
    assert.equal(resOther.openedGitPanel, true);
    assert.ok(otherPluginMock.getExplorerPanelIds().includes("git-panel/source-control"));
  });

  it("仅开启关闭原生更改且命中未物化默认快照时不应误标完成，应在物化后自动异步关闭", async () => {
    const { map: storageMap, storage } = createMemoryStorage();

    const untouchedWs = createMockLayout({
      explorerVisible: false,
      untouched: true,
      asyncClose: true,
      tabs: [
        { id: "c-default", panelId: "paseo/changes", paneId: "explorer-1" },
        { id: "f-default", panelId: "paseo/files", paneId: "explorer-1" },
      ],
    });

    const listenerBox: {
      fn: ((ev: { hostScopeId: string; autoOpenInExplorer: boolean; autoCloseNativeChanges: boolean }) => void) | null;
    } = { fn: null };

    const mockClient = {
      subscribe(_contract: unknown, _input: unknown, onEvent: (ev: { hostScopeId: string; autoOpenInExplorer: boolean; autoCloseNativeChanges: boolean }) => void) {
        listenerBox.fn = onEvent;
        return Object.assign(() => {}, { ready: Promise.resolve(), release: async () => {} });
      },
      workspaceLayout: () => untouchedWs.layout,
      paseo: {
        workspaces: {
          subscribe: () => () => {},
          async list(opts?: { subscribe?: object }) {
            return {
              entries: [{ id: "ws-new", background: false, archivingAt: null }],
              pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
              ...(opts?.subscribe ? { subscription: { release: async () => {} } } : {}),
            };
          },
        },
      },
    };

    const ctrl = createWorkspaceAutoLayoutController(
      mockClient as unknown as Parameters<typeof createWorkspaceAutoLayoutController>[0],
      storage,
    );
    ctrl.start();
    listenerBox.fn!({
      hostScopeId: "host-a",
      autoOpenInExplorer: false,
      autoCloseNativeChanges: true,
    });
    await new Promise((r) => setTimeout(r, 120));

    // 默认快照下 close 为空操作：paseo/changes 仍在，绝不能写入已处理集合，并保留 layout 监听
    assert.ok(untouchedWs.getPanelIds().includes("paseo/changes"));
    assert.equal(storageMap.get("host-a")?.closedChanges.includes("ws-new") ?? false, false);
    assert.equal(untouchedWs.listenerCount(), 1);

    // 模拟用户首次进入该工作区物化真实布局：监听触发并完成异步关闭且释放监听
    untouchedWs.materializeAndEmit();
    await new Promise((r) => setTimeout(r, 25));
    assert.ok(!untouchedWs.getPanelIds().includes("paseo/changes"));
    assert.equal(storageMap.get("host-a")?.closedChanges.includes("ws-new"), true);
    assert.equal(untouchedWs.listenerCount(), 0);

    ctrl.stop();
  });

  it("同 Daemon 多 --id 安装实例应隔离 Web 键、配额回退宿主后重载可回读、且多端并发冲突重试不丢记录", async () => {
    const webStore = new Map<string, string>();
    type HostDoc = {
      revision: string;
      values: {
        installationScopeId: string;
        buckets: Record<string, { opened: string[]; closedChanges: string[] }>;
      };
    };
    const docs: Record<string, HostDoc> = {
      installA: { revision: "r1", values: { installationScopeId: "", buckets: {} } },
      installB: { revision: "r1", values: { installationScopeId: "", buckets: {} } },
    };

    let revSeq = 2;
    const makeInstallClient = (installKey: "installA" | "installB") =>
      ({
        async rpc(contract: { name: string }, input: Record<string, unknown>) {
          const doc = docs[installKey];
          if (contract.name === "settings.auto-layout-state.read") {
            return {
              status: "ready",
              revision: doc.revision,
              values: structuredClone(doc.values),
            };
          }
          if (contract.name === "settings.auto-layout-state.write") {
            if (input.revision !== doc.revision) {
              return { status: "conflict", error: "revision mismatch" };
            }
            const nextRev = `r${++revSeq}`;
            docs[installKey] = {
              revision: nextRev,
              values: structuredClone(input.values as HostDoc["values"]),
            };
            return {
              status: "saved",
              revision: nextRev,
              values: structuredClone(docs[installKey].values),
            };
          }
          throw new Error(`Unexpected rpc: ${contract.name}`);
        },
      }) as unknown as Parameters<typeof createHybridAutoLayoutStorage>[0];

    const makeWebBridge = (opts?: { failWrite?: boolean; platformBucket?: string }) => ({
      read<T>(key: string) {
        const raw = webStore.get(key);
        return { available: true, value: raw ? (JSON.parse(raw) as T) : null };
      },
      write(key: string, value: unknown) {
        if (opts?.failWrite) return false;
        webStore.set(key, JSON.stringify(value));
        return true;
      },
      remove(key: string) {
        webStore.delete(key);
      },
      getPlatformBucket: () => opts?.platformBucket ?? "web-restricted",
    });

    // 1. 同 Daemon 相同 hostScopeId 下的两个 --id 安装实例：各自拥有独立 installationScopeId，互不覆盖
    const storageA = createHybridAutoLayoutStorage(makeInstallClient("installA"), makeWebBridge());
    const storageB = createHybridAutoLayoutStorage(makeInstallClient("installB"), makeWebBridge());
    await storageA.applyDelta("same-host", { addOpened: ["ws-a"], addClosedChanges: ["ws-a"] });
    await storageB.applyDelta("same-host", { addOpened: ["ws-b"] });
    assert.deepEqual(await storageA.load("same-host"), { opened: ["ws-a"], closedChanges: ["ws-a"] });
    assert.deepEqual(await storageB.load("same-host"), { opened: ["ws-b"], closedChanges: [] });

    // 2. Web getItem 可用但 setItem 触发配额失败：自动清旧键回退写宿主，且新实例重载后能从宿主回读
    const quotaStorage = createHybridAutoLayoutStorage(
      makeInstallClient("installA"),
      makeWebBridge({ failWrite: true }),
    );
    await quotaStorage.applyDelta("same-host", { addOpened: ["ws-quota"] });
    const reloadedStorage = createHybridAutoLayoutStorage(
      makeInstallClient("installA"),
      makeWebBridge(),
    );
    const reloaded = await reloadedStorage.load("same-host");
    assert.ok(reloaded?.opened.includes("ws-quota"));

    // 3. 多端并发写入同一宿主桶触发 revision 冲突：delta merge 重试后两条记录均完整保留
    const nativeClient1 = createHybridAutoLayoutStorage(makeInstallClient("installB"), {
      read: () => ({ available: false, value: null }),
      write: () => false,
      remove: () => {},
      getPlatformBucket: () => "ios",
    });
    const nativeClient2 = createHybridAutoLayoutStorage(makeInstallClient("installB"), {
      read: () => ({ available: false, value: null }),
      write: () => false,
      remove: () => {},
      getPlatformBucket: () => "ios",
    });
    await Promise.all([
      nativeClient1.applyDelta("same-host", { addClosedChanges: ["ws-ios-1"] }),
      nativeClient2.applyDelta("same-host", { addClosedChanges: ["ws-ios-2"] }),
    ]);
    const mergedIos = await nativeClient1.load("same-host");
    assert.deepEqual([...(mergedIos?.closedChanges ?? [])].sort(), ["ws-ios-1", "ws-ios-2"]);
  });

  it("重连快照应补扫断线期间新建工作区、旧分页结果不应覆盖实时归档状态、且取消时应立刻终止后续翻页与首帧前批处理", async () => {
    const wsActive = createMockLayout({
      explorerVisible: false,
      asyncClose: true,
      tabs: [{ id: "c-act", panelId: "paseo/changes" }],
    });
    const wsArchDuringPage = createMockLayout({
      explorerVisible: false,
      asyncClose: true,
      tabs: [{ id: "c-arch", panelId: "paseo/changes" }],
    });
    const wsReconnectNew = createMockLayout({
      explorerVisible: false,
      asyncClose: true,
      tabs: [{ id: "c-recon", panelId: "paseo/changes" }],
    });

    const listenerBox: {
      fn: ((ev: { hostScopeId: string; autoOpenInExplorer: boolean; autoCloseNativeChanges: boolean }) => void) | null;
    } = { fn: null };
    const wsUpdateBox: {
      fn:
        | ((
            update:
              | { kind: "upsert"; workspace: { id: string; archivingAt?: string | null } }
              | { kind: "remove"; id: string },
          ) => void)
        | null;
    } = { fn: null };
    const snapshotBox: {
      fn: ((snap: {
        subscriptionId: string;
        entries: Array<{ id: string; background?: boolean; archivingAt?: string | null }>;
        pageInfo: { hasMore: boolean; nextCursor: string | null; prevCursor: string | null };
      }) => void) | null;
    } = { fn: null };

    let listCalls = 0;
    let page3Calls = 0;
    let releasedStreams = 0;
    let resolvePage2: ((val: unknown) => void) | null = null;
    let mode: "archive-race" | "cancel-page2" | "normal" = "archive-race";

    const mockClient = {
      subscribe(_contract: unknown, _input: unknown, onEvent: (ev: { hostScopeId: string; autoOpenInExplorer: boolean; autoCloseNativeChanges: boolean }) => void) {
        listenerBox.fn = onEvent;
        return Object.assign(() => {}, { ready: Promise.resolve(), release: async () => {} });
      },
      workspaceLayout(id: string) {
        if (id === "ws-arch") return wsArchDuringPage.layout;
        if (id === "ws-recon") return wsReconnectNew.layout;
        return wsActive.layout;
      },
      paseo: {
        workspaces: {
          subscribe(fn: typeof wsUpdateBox.fn) {
            wsUpdateBox.fn = fn;
            return () => {
              wsUpdateBox.fn = null;
            };
          },
          async list(opts?: { subscribe?: object; page?: { cursor?: string } }) {
            listCalls += 1;
            if (opts?.page?.cursor === "p3") {
              page3Calls += 1;
              return { entries: [], pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } };
            }
            if (opts?.page?.cursor === "p2") {
              return new Promise((resolve) => {
                resolvePage2 = resolve;
              });
            }
            if (opts?.subscribe && (mode === "archive-race" || mode === "cancel-page2")) {
              return {
                subscriptionId: "sub-1",
                entries: [
                  { id: "ws-act", background: false, archivingAt: null },
                  { id: "ws-arch", background: false, archivingAt: null },
                ],
                pageInfo: { hasMore: true, nextCursor: "p2", prevCursor: null },
                subscription: {
                  subscriptionId: "sub-1",
                  subscribe(obs: { snapshot: NonNullable<typeof snapshotBox.fn> }) {
                    snapshotBox.fn = obs.snapshot;
                    return () => {
                      snapshotBox.fn = null;
                    };
                  },
                  release: async () => {
                    releasedStreams += 1;
                  },
                },
              };
            }
            return {
              entries: [{ id: "ws-act", background: false, archivingAt: null }],
              pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
            };
          },
        },
      },
    };

    const ctrl = createWorkspaceAutoLayoutController(
      mockClient as unknown as Parameters<typeof createWorkspaceAutoLayoutController>[0],
    );
    ctrl.start();

    // 1. 首帧到达前发起「立即应用」，随后首帧收到全关闭：应立即取消，不改动任何布局
    const earlyApply = ctrl.applyAllNow({ autoOpenInExplorer: true, autoCloseNativeChanges: true });
    listenerBox.fn!({
      hostScopeId: "host-r",
      autoOpenInExplorer: false,
      autoCloseNativeChanges: false,
    });
    const earlySummary = await earlyApply;
    assert.equal(earlySummary.cancelled, true);
    assert.deepEqual(wsActive.calls, []);

    // 2. 开启开关进入分页拉取：第 1 页含 ws-arch，第 2 页挂起期间收到 ws-arch 归档事件，放行第 2 页后绝不改动 ws-arch
    listenerBox.fn!({
      hostScopeId: "host-r",
      autoOpenInExplorer: true,
      autoCloseNativeChanges: true,
    });
    await new Promise((r) => setTimeout(r, 15));
    wsUpdateBox.fn?.({
      kind: "upsert",
      workspace: { id: "ws-arch", archivingAt: "2026-12-11T00:00:00Z" },
    });
    resolvePage2!({
      entries: [],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
    });
    await new Promise((r) => setTimeout(r, 25));
    assert.deepEqual(wsActive.getExplorerPanelIds(), ["git-panel/source-control"]);
    assert.deepEqual(wsArchDuringPage.calls, []);

    // 3. 断线重连后收到新快照（含断线期间新建的 ws-recon）：即使开关值未变也应自动补扫处理 ws-recon
    assert.ok(snapshotBox.fn);
    snapshotBox.fn({
      subscriptionId: "sub-2",
      entries: [
        { id: "ws-act", background: false, archivingAt: null },
        { id: "ws-recon", background: false, archivingAt: null },
      ],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
    });
    await new Promise((r) => setTimeout(r, 25));
    assert.deepEqual(wsReconnectNew.getExplorerPanelIds(), ["git-panel/source-control"]);

    // 4. 保存无关设置（开关未变且 watcher 已就绪）仍跳过冗余拉取
    const callsBeforeNoop = listCalls;
    listenerBox.fn!({
      hostScopeId: "host-r",
      autoOpenInExplorer: true,
      autoCloseNativeChanges: true,
    });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(listCalls, callsBeforeNoop);

    // 5. 关闭再重开进入第 2 页挂起态，在放行第 2 页前关闭开关：不应继续请求第 3 页且立刻释放流
    listenerBox.fn!({
      hostScopeId: "host-r",
      autoOpenInExplorer: false,
      autoCloseNativeChanges: false,
    });
    await new Promise((r) => setTimeout(r, 10));
    mode = "cancel-page2";
    resolvePage2 = null;
    listenerBox.fn!({
      hostScopeId: "host-r",
      autoOpenInExplorer: true,
      autoCloseNativeChanges: false,
    });
    await new Promise((r) => setTimeout(r, 15));
    const releasedBeforeCancel = releasedStreams;
    listenerBox.fn!({
      hostScopeId: "host-r",
      autoOpenInExplorer: false,
      autoCloseNativeChanges: false,
    });
    resolvePage2!({
      entries: [],
      pageInfo: { hasMore: true, nextCursor: "p3", prevCursor: null },
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(page3Calls, 0);
    assert.equal(releasedStreams, releasedBeforeCancel + 1);

    ctrl.stop();
  });

  it("立即应用应正确等待异步关闭结算并区分已完成与未水合工作区", async () => {
    const readyWs = createMockLayout({
      explorerVisible: false,
      asyncClose: true,
      tabs: [{ id: "c-ready", panelId: "paseo/changes" }],
    });
    const coldWs = createMockLayout({ explorerVisible: false, tabs: [] });
    const mockClient = {
      subscribe: () => Object.assign(() => {}, { ready: Promise.resolve(), release: async () => {} }),
      workspaceLayout: (id: string) => (id === "ws-ready" ? readyWs.layout : coldWs.layout),
      paseo: {
        workspaces: {
          subscribe: () => () => {},
          async list() {
            return {
              entries: [
                { id: "ws-ready", background: false, archivingAt: null },
                { id: "ws-cold", background: false, archivingAt: null },
              ],
              pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
            };
          },
        },
      },
    };
    const ctrl = createWorkspaceAutoLayoutController(
      mockClient as unknown as Parameters<typeof createWorkspaceAutoLayoutController>[0],
    );
    const summary = await ctrl.applyAllNow({
      autoOpenInExplorer: true,
      autoCloseNativeChanges: true,
    });
    assert.equal(summary.cancelled, false);
    assert.equal(summary.total, 2);
    assert.equal(summary.appliedCount, 1);
    assert.equal(summary.skippedCount, 1);
    assert.equal(summary.openedCount, 1);
    assert.equal(summary.closedCount, 1);
    assert.equal(readyWs.calls.filter((c) => c === "close:c-ready").length, 1);
    ctrl.stop();
  });

  it("配置订阅 ready 拒绝时应被内部接管而不产生未处理 rejection", async () => {
    let unhandled = false;
    const onUnhandled = () => {
      unhandled = true;
    };
    process.once("unhandledRejection", onUnhandled);
    try {
      const mockClient = {
        subscribe: () =>
          Object.assign(() => {}, {
            ready: Promise.reject(new Error("settings io error")),
            release: async () => {},
          }),
        workspaceLayout: () => createMockLayout({ explorerVisible: false, tabs: [] }).layout,
        paseo: {
          workspaces: {
            subscribe: () => () => {},
            list: async () => ({
              entries: [],
              pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
            }),
          },
        },
      };
      const ctrl = createWorkspaceAutoLayoutController(
        mockClient as unknown as Parameters<typeof createWorkspaceAutoLayoutController>[0],
      );
      ctrl.start();
      await new Promise((r) => setTimeout(r, 20));
      ctrl.stop();
      assert.equal(unhandled, false);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
