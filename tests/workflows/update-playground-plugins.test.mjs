import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("the playground plugin workflow reuses one open PR instead of a timestamp branch", () => {
  const workflow = readFileSync(new URL("../../.github/workflows/update-playground-plugins.yml", import.meta.url), "utf8");
  assert.match(workflow, /branch="playground-plugins\/update"/);
  assert.doesNotMatch(workflow, /date -u \+%Y%m%d%H%M%S/);
  assert.match(workflow, /gh pr list --repo "\$GITHUB_REPOSITORY" --base main --head "\$branch" --state open/);
  assert.match(workflow, /gh pr edit "\$existing"/);
  assert.match(workflow, /git fetch "\$remote" "\$branch:refs\/remotes\/origin\/\$branch"/);
  assert.match(workflow, /--force-with-lease="refs\/heads\/\$\{branch\}:\$\(git rev-parse "refs\/remotes\/origin\/\$branch"\)"/);
});
