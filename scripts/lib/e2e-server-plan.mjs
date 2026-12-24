import { realpathSync } from "node:fs";
import { resolve } from "node:path";

// Derives which Playwright webServers (proof and/or shipping) are required for
// a given `playwright test` invocation from its CLI arguments.
//
// Fail-closed rules:
// - Unrecognized invocations (missing `test` subcommand) or invalid regex args
//   boot both servers.
// - Project selectors (including Playwright `*` wildcards such as
//   `--project='*chromium-desktop'`) are matched against the configured projects;
//   any selector matching a `shipping-*` project boots the shipping server, and
//   unrecognized project selectors fail closed (both servers).
// - Spec filters are matched against both relative (`tests/e2e/...`) and
//   resolved absolute paths so absolute invocations like
//   `"$PWD/tests/e2e/shipping-storefront-profile.spec.ts"` are recognized.
// - Unfiltered runs (no spec filters and no project filters) boot both servers.
export const CONFIGURED_PROJECTS = Object.freeze([
  { name: "chromium-desktop", server: "proof" },
  { name: "chromium-mobile", server: "proof" },
  { name: "shipping-chromium-desktop", server: "shipping" },
  { name: "shipping-chromium-mobile", server: "shipping" },
]);

const SHIPPING_ONLY_SPECS = [
  "tests/e2e/shipping-storefront-profile.spec.ts",
];

const SHIPPING_SHARED_SPECS = [
  "tests/e2e/site-visibility.spec.ts",
  "tests/e2e/sitemap-visibility.spec.ts",
];

export const SHIPPING_SPEC_PATHS = Object.freeze([
  ...SHIPPING_ONLY_SPECS,
  ...SHIPPING_SHARED_SPECS,
]);

// Playwright CLI flags that consume the following argv token when written as
// `--flag value` (without `=`).
const VALUE_FLAGS = new Set([
  "-c",
  "-g",
  "-j",
  "--browser",
  "--channel",
  "--config",
  "--global-timeout",
  "--grep",
  "--grep-invert",
  "--max-failures",
  "--output",
  "--project",
  "--repeat-each",
  "--reporter",
  "--retries",
  "--shard",
  "--test-list",
  "--test-list-invert",
  "--timeout",
  "--trace",
  "--tsconfig",
  "--ui-host",
  "--ui-port",
  "--workers",
]);

function normalizePath(pathValue) {
  return pathValue.replaceAll("\\", "/");
}

function stripLineSuffix(filter) {
  return filter.replace(/(?::\d+)+$/u, "");
}

function projectSelectorToRegex(selector) {
  const escaped = selector.replace(/[.+?^${}()|[\]\\]/gu, "\\$&").replaceAll("*", ".*");
  return new RegExp(`^${escaped}$`, "iu");
}

function resolveRequestedServers(projectSelectors) {
  let hasProofProject = false;
  let hasShippingProject = false;

  for (const selector of projectSelectors) {
    const matcher = projectSelectorToRegex(selector);
    const matched = CONFIGURED_PROJECTS.filter((project) => matcher.test(project.name));
    if (matched.length === 0) {
      // Fail closed if an unknown project selector is passed.
      return { hasProofProject: true, hasShippingProject: true };
    }
    for (const project of matched) {
      if (project.server === "proof") hasProofProject = true;
      if (project.server === "shipping") hasShippingProject = true;
    }
  }

  return { hasProofProject, hasShippingProject };
}

function candidatePathsFor(spec, cwd) {
  const candidates = new Set([normalizePath(spec), normalizePath(resolve(cwd, spec))]);
  try {
    candidates.add(normalizePath(resolve(realpathSync(cwd), spec)));
  } catch {
    // Non-existent synthetic cwd in unit tests falls back to resolve(cwd, spec).
  }
  return [...candidates];
}

function classifySpecFilter(filter, cwd) {
  const pattern = stripLineSuffix(filter).replace(/^\.\//u, "");
  let regex;
  try {
    regex = new RegExp(pattern, "iu");
  } catch {
    return { matchesShipping: true, matchesProof: true };
  }

  const matchesShippingOnly = SHIPPING_ONLY_SPECS.some((spec) =>
    candidatePathsFor(spec, cwd).some((candidate) => regex.test(candidate)),
  );
  const matchesShippingShared = SHIPPING_SHARED_SPECS.some((spec) =>
    candidatePathsFor(spec, cwd).some((candidate) => regex.test(candidate)),
  );
  const matchesShipping = matchesShippingOnly || matchesShippingShared;

  // Only skip the proof server when a filter explicitly narrows solely to
  // `shipping-storefront-profile` (relative or absolute path), which proof
  // projects ignore. Any broader or compound pattern conservatively keeps
  // the proof server enabled.
  const absoluteShippingOnly = candidatePathsFor(SHIPPING_ONLY_SPECS[0], cwd).slice(1);
  const exactAbsoluteShippingOnly = absoluteShippingOnly.some(
    (candidate) => pattern.toLowerCase() === candidate.toLowerCase(),
  );
  const onlyShippingOnly =
    matchesShippingOnly &&
    !matchesShippingShared &&
    (exactAbsoluteShippingOnly ||
      /^(?:tests\/e2e\/)?shipping-storefront-profile(?:\\?\.spec\\?\.ts\$?)?$/iu.test(pattern));

  return {
    matchesShipping,
    matchesProof: !onlyShippingOnly,
  };
}

export function parsePlaywrightArgs(args) {
  const projects = [];
  const specFilters = [];
  let positionalOnly = false;

  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (typeof token !== "string" || token.length === 0) continue;
    if (positionalOnly) {
      specFilters.push(token);
      continue;
    }
    if (token === "--") {
      positionalOnly = true;
      continue;
    }
    if (token === "--project") {
      // Playwright defines `--project <project-name...>` as variadic: consume all
      // consecutive non-flag tokens until the next option or `--` separator.
      while (index + 1 < args.length) {
        const next = args[index + 1];
        if (typeof next !== "string" || next.length === 0 || next.startsWith("-")) break;
        projects.push(next);
        index += 1;
      }
      continue;
    }
    if (token.startsWith("--project=")) {
      const value = token.slice("--project=".length);
      if (value.length > 0) projects.push(value);
      continue;
    }
    if (token.startsWith("-")) {
      if (!token.includes("=") && VALUE_FLAGS.has(token)) {
        index += 1;
      }
      continue;
    }
    specFilters.push(token);
  }

  return { projects, specFilters };
}

export function planE2EServers(args, options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const { projects, specFilters } = parsePlaywrightArgs(args);

  const hasExplicitProjects = projects.length > 0;
  const { hasProofProject, hasShippingProject } = hasExplicitProjects
    ? resolveRequestedServers(projects)
    : { hasProofProject: false, hasShippingProject: false };

  if (hasExplicitProjects && !hasProofProject) {
    return { proof: false, shipping: true };
  }

  if (specFilters.length === 0) {
    return {
      proof: !hasExplicitProjects || hasProofProject,
      shipping: !hasExplicitProjects || hasShippingProject,
    };
  }

  let anyMatchesShipping = false;
  let anyMatchesProof = false;
  for (const filter of specFilters) {
    const result = classifySpecFilter(filter, cwd);
    if (result.matchesShipping) anyMatchesShipping = true;
    if (result.matchesProof) anyMatchesProof = true;
  }

  return {
    proof: (!hasExplicitProjects || hasProofProject) && anyMatchesProof,
    shipping: (hasShippingProject && anyMatchesShipping) || (!hasExplicitProjects && anyMatchesShipping),
  };
}

export function extractPlaywrightTestArgs(argv = process.argv) {
  if (!Array.isArray(argv)) return null;
  const testIndex = argv.indexOf("test", 2);
  if (testIndex === -1) return null;
  return argv.slice(testIndex + 1);
}

export function planE2EServersFromArgv(argv = process.argv, options = {}) {
  const testArgs = extractPlaywrightTestArgs(argv);
  if (testArgs === null) return { proof: true, shipping: true };
  return planE2EServers(testArgs, options);
}
