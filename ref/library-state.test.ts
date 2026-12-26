import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  closeRefState,
  isLibraryRoot,
  isRefFile,
  mergePlaces,
  openRefState,
  parseRefOpen,
  readable,
  retitleRefState,
  shouldAutoReopen,
  stripLibraryPrefix,
  tracked,
} from "../web/src/lib/reading.ts";
import { mergeServerView } from "../web/src/lib/view.ts";
import { placePath, resolveLibraryRel, resolvePlaceAlias, roots as placeRoots } from "../server/places.ts";

describe("ref.open state transitions", () => {
  test("isRefFile accepts any concrete file under ~/Ref, not just ~/Ref/reading/", () => {
    assert.equal(isRefFile("~/Ref/reading/shannon-1948.pdf"), true);
    assert.equal(isRefFile("~/Ref/codemode-theory-paper.pdf"), true);
    assert.equal(isRefFile("~/Ref/software/cloudflare/README.md"), true);
    assert.equal(isRefFile("~/Ref"), false);
    assert.equal(isRefFile("~/Ref/"), false);
    assert.equal(isRefFile("~/Artifacts/notes.md"), false);
  });

  test("opening a file marks open: true; explicit close keeps Resume metadata with open: false", () => {
    const opened = openRefState(undefined, "~/Ref/codemode-theory-paper.pdf", "codemode-theory-paper.pdf", 1000);
    assert.deepEqual(opened, {
      path: "~/Ref/codemode-theory-paper.pdf",
      title: "codemode-theory-paper.pdf",
      open: true,
      at: 1000,
    });
    assert.equal(shouldAutoReopen(opened), true);

    const closed = closeRefState(opened, "~/Ref/codemode-theory-paper.pdf", 2000);
    assert.deepEqual(closed, {
      path: "~/Ref/codemode-theory-paper.pdf",
      title: "codemode-theory-paper.pdf",
      open: false,
      at: 2000,
    });
    assert.equal(shouldAutoReopen(closed), false);
    // Closing again is a no-op
    assert.equal(closeRefState(closed, "~/Ref/codemode-theory-paper.pdf", 3000), undefined);
    // Closing a different path does not clobber the active file
    assert.equal(closeRefState(opened, "~/Ref/reading/other.pdf", 3000), undefined);
  });

  test("retitleRefState updates title only for matching path and never flips open: false back to true", () => {
    const closed = closeRefState(
      openRefState(undefined, "~/Ref/reading/shannon-1948.pdf", "shannon-1948.pdf", 1000),
      "~/Ref/reading/shannon-1948.pdf",
      1500,
    );
    const retitled = retitleRefState(closed, "~/Ref/reading/shannon-1948.pdf", "A Mathematical Theory of Communication");
    assert.deepEqual(retitled, {
      path: "~/Ref/reading/shannon-1948.pdf",
      title: "A Mathematical Theory of Communication",
      open: false,
      at: 1500,
    });
    assert.equal(retitleRefState(closed, "~/Ref/reading/other.pdf", "Other"), undefined);
  });

  test("legacy ref.open records without open boolean parse for Resume but do not hijack #library", () => {
    const legacy = parseRefOpen({ path: "~/Ref/reading/huxley-1963.pdf", title: "Evolution" });
    assert.deepEqual(legacy, {
      path: "~/Ref/reading/huxley-1963.pdf",
      title: "Evolution",
      open: undefined,
      at: undefined,
    });
    assert.equal(shouldAutoReopen(legacy), false);
  });
});

describe("cross-device view and reading merges", () => {
  test("mergeServerView adopts fresher server state once earlier local writes settled", () => {
    const current = { "ref.open": { path: "~/Ref/reading/old.pdf", open: false }, raw: true };
    const server = { "ref.open": { path: "~/Ref/reading/new.pdf", open: true }, raw: false };
    const snap = new Map([["ref.open", 1]]);
    const curRev = new Map([["ref.open", 1]]);
    const merged = mergeServerView(current, server, snap, curRev, new Set(), new Set());
    assert.deepEqual(merged, server);
  });

  test("mergeServerView preserves pending, in-flight, and post-snapshot local writes (including deletions)", () => {
    const current: Record<string, unknown> = {
      pendingKey: "local-pending",
      inFlightKey: "local-inflight",
      racedKey: "local-newer",
      settledKey: "local-old",
    };
    const server: Record<string, unknown> = {
      pendingKey: "server-stale",
      inFlightKey: "server-stale",
      racedKey: "server-stale",
      deletedLocally: "server-stale",
      settledKey: "server-newer",
    };
    const snap = new Map([
      ["racedKey", 1],
      ["deletedLocally", 1],
      ["settledKey", 1],
    ]);
    const curRev = new Map([
      ["racedKey", 2],
      ["deletedLocally", 2],
      ["settledKey", 1],
    ]);
    const merged = mergeServerView(
      current,
      server,
      snap,
      curRev,
      new Set(["pendingKey"]),
      new Set(["inFlightKey"]),
    );
    assert.deepEqual(merged, {
      pendingKey: "local-pending",
      inFlightKey: "local-inflight",
      racedKey: "local-newer",
      settledKey: "server-newer",
    });
  });

  test("mergePlaces keeps whichever device has the newer timestamp per document", () => {
    const localMap = {
      "~/Ref/reading/a.pdf": { pos: { page: 10 }, label: "p. 10 of 50", t: 2000 },
      "~/Ref/reading/b.pdf": { pos: { page: 2 }, label: "p. 2 of 20", t: 1000 },
    };
    const remoteMap = {
      "~/Ref/reading/a.pdf": { pos: { page: 5 }, label: "p. 5 of 50", t: 1500 },
      "~/Ref/reading/b.pdf": { pos: { page: 12 }, label: "p. 12 of 20", t: 3000 },
      "~/Ref/reading/c.pdf": { pos: { page: 1 }, label: "p. 1 of 10", t: 2500 },
    };
    const merged = mergePlaces(localMap, remoteMap);
    assert.equal(merged["~/Ref/reading/a.pdf"].pos.page, 10);
    assert.equal(merged["~/Ref/reading/b.pdf"].pos.page, 12);
    assert.equal(merged["~/Ref/reading/c.pdf"].pos.page, 1);
  });

  test("~/.log-server/library paths are recognized alongside legacy ~/Ref aliases", () => {
    assert.equal(isLibraryRoot("~/.log-server/library"), true);
    assert.equal(isLibraryRoot("~/.log-server/library/"), true);
    assert.equal(isLibraryRoot("~/Ref"), true);
    assert.equal(readable("~/.log-server/library/reading/shannon-1948.pdf"), true);
    assert.equal(isRefFile("~/.log-server/library/codemode-theory-paper.pdf"), true);
    assert.equal(isRefFile("~/.log-server/library"), false);
    assert.equal(isRefFile("~/.log-server/library/"), false);
    assert.equal(tracked("~/.log-server/library/reading/shannon-1948.pdf"), true);
    assert.equal(tracked("~/.log-server/library/codemode-theory-paper.pdf"), false);
    assert.equal(stripLibraryPrefix("~/.log-server/library/reading/shannon-1948.pdf"), "reading/shannon-1948.pdf");
    assert.equal(stripLibraryPrefix("~/Ref/reading/shannon-1948.pdf"), "reading/shannon-1948.pdf");
  });

  test("resolveLibraryRel defaults to .log-server/library, falls back to ~/Ref pre-migration, and honors config", () => {
    const has = (...paths: string[]) => (p: string) => paths.includes(p);
    // Fresh install: neither exists -> .log-server/library
    assert.equal(resolveLibraryRel({ home: "/h", exists: has() }), ".log-server/library");
    // Pre-migration: only ~/Ref exists -> safe fallback to Ref
    assert.equal(resolveLibraryRel({ home: "/h", exists: has("/h/Ref") }), "Ref");
    // Post-migration (or both exist): ~/.log-server/library wins
    assert.equal(resolveLibraryRel({ home: "/h", exists: has("/h/.log-server/library", "/h/Ref") }), ".log-server/library");
    // Explicit places.library override wins over everything
    assert.equal(resolveLibraryRel({ home: "/h", libraryConfig: "Docs/Library", exists: has("/h/Ref") }), "Docs/Library");
    // Legacy places.ref override honored when places.library is at default
    assert.equal(resolveLibraryRel({ home: "/h", libraryConfig: ".log-server/library", refConfig: "CustomRef", exists: has("/h/.log-server/library") }), "CustomRef");
    // Custom places.state flows into default library path
    assert.equal(resolveLibraryRel({ home: "/h", stateRel: ".mylog", exists: has() }), ".mylog/library");
  });

  test("placePath, roots, and resolvePlaceAlias resolve library per custom home directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "places-home-"));
    try {
      const legacyHome = join(dir, "legacy");
      mkdirSync(join(legacyHome, "Ref"), { recursive: true });
      assert.equal(placePath("library", legacyHome), join(legacyHome, "Ref"));
      assert.ok(placeRoots(legacyHome).includes(join(legacyHome, "Ref")));
      assert.equal(
        resolvePlaceAlias(join(legacyHome, ".log-server", "library", "a.md"), legacyHome),
        join(legacyHome, "Ref", "a.md"),
      );

      const migratedHome = join(dir, "migrated");
      mkdirSync(join(migratedHome, ".log-server", "library"), { recursive: true });
      assert.equal(placePath("library", migratedHome), join(migratedHome, ".log-server", "library"));
      assert.ok(placeRoots(migratedHome).includes(join(migratedHome, ".log-server", "library")));
      assert.equal(
        resolvePlaceAlias(join(migratedHome, "Ref", "a.md"), migratedHome),
        join(migratedHome, ".log-server", "library", "a.md"),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
