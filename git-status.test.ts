import { expect, test } from "bun:test";
import { parseGitStatus } from "./provision";

test("shows changed submodules first and preserves paths with spaces", () => {
  const manifest = '[submodule "a"]\n path = lib/a\n[submodule "b"]\n path = "lib/my module"\n';
  const status = parseGitStatus(
    "# branch.head main\0# branch.ab +2 -1\0" +
      "1 .M S.M. 160000 160000 160000 abc abc lib/my module\0",
    manifest,
  );
  expect(status).toMatchObject({
    branch: "main", ahead: 2, behind: 1, dirty: true,
    submodules: [{ path: "lib/my module", changed: true }, { path: "lib/a", changed: false }],
  });
});

test("clean modules remain visible and ordinary renames are not modules", () => {
  const clean = parseGitStatus("# branch.head main\0", "path = lib/a\n");
  expect(clean.dirty).toBe(false);
  expect(clean.submodules).toEqual([{ path: "lib/a", changed: false }]);
  const renamed = parseGitStatus("2 R. N... 100644 100644 100644 a b R100 new\0old\0", "");
  expect(renamed.submodules).toEqual([]);
});
