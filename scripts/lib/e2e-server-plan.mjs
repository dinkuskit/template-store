// Derives which Playwright webServers (proof and/or shipping) are required for
// a given `playwright test` invocation from its CLI arguments.
//
// Fail-closed rules:
// - Unrecognized invocations (missing `test` subcommand) or invalid regex args
//   boot both servers.
// - Explicitly requesting any `shipping-*` project always boots the shipping
//   server.
// - Unfiltered runs (no spec filters and no project filters) boot both servers.
const SHIPPING_ONLY_SPECS = [
  "tests/e2e/shipping-storefront-profile.spec.ts",
];

const SHIPPING_SHARED_SPECS = [
  "tests/e2e/site-visibility.spec.ts",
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

function stripLineSuffix(filter) {
  return filter.replace(/(?::\d+)+$/u, "");
}

function classifySpecFilter(filter) {
  const pattern = stripLineSuffix(filter);
  let regex;
  try {
    regex = new RegExp(pattern, "iu");
  } catch {
    return { matchesShipping: true, matchesProof: true };
  }

  const matchesShippingOnly = SHIPPING_ONLY_SPECS.some((spec) => regex.test(spec));
  const matchesShippingShared = SHIPPING_SHARED_SPECS.some((spec) => regex.test(spec));
  const matchesShipping = matchesShippingOnly || matchesShippingShared;

  // Only skip the proof server when a filter explicitly narrows solely to
  // `shipping-storefront-profile` (which proof projects ignore). Any broader or
  // compound pattern conservatively keeps the proof server enabled.
  const onlyShippingOnly =
    matchesShippingOnly &&
    !matchesShippingShared &&
    /^(?:tests\/e2e\/)?shipping-storefront-profile(?:\\?\.spec\\?\.ts\$?)?$/iu.test(pattern);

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
      const value = args[index + 1];
      if (typeof value === "string" && value.length > 0) {
        projects.push(value);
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

export function planE2EServers(args) {
  const { projects, specFilters } = parsePlaywrightArgs(args);

  const hasExplicitProjects = projects.length > 0;
  const hasShippingProject = projects.some((name) => name.startsWith("shipping-"));
  const hasProofProject = projects.some((name) => !name.startsWith("shipping-"));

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
    const result = classifySpecFilter(filter);
    if (result.matchesShipping) anyMatchesShipping = true;
    if (result.matchesProof) anyMatchesProof = true;
  }

  return {
    proof: (!hasExplicitProjects || hasProofProject) && anyMatchesProof,
    shipping: hasShippingProject || (!hasExplicitProjects && anyMatchesShipping),
  };
}

export function extractPlaywrightTestArgs(argv = process.argv) {
  if (!Array.isArray(argv)) return null;
  const testIndex = argv.indexOf("test", 2);
  if (testIndex === -1) return null;
  return argv.slice(testIndex + 1);
}

export function planE2EServersFromArgv(argv = process.argv) {
  const testArgs = extractPlaywrightTestArgs(argv);
  if (testArgs === null) return { proof: true, shipping: true };
  return planE2EServers(testArgs);
}
