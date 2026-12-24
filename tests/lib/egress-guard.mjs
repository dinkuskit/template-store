export function isDinkusKitUrl(value) {
  try {
    const url = new URL(String(value));
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    const hostname = url.hostname.toLowerCase().replace(/\.$/u, "");
    return hostname === "dinkuskit.com" || hostname.endsWith(".dinkuskit.com");
  } catch {
    return false;
  }
}

export function assertNoDinkusKitEgress(value) {
  if (isDinkusKitUrl(value)) {
    throw new Error(`zero-dinkuskit-egress: refused ${String(value)}`);
  }
  return value;
}

export function installBrowserEgressGuard(context) {
  const violations = [];
  const record = (kind, value) => {
    if (!isDinkusKitUrl(value)) return;
    violations.push(`${kind}: ${String(value)}`);
  };
  context.on("request", (request) => record("request", request.url()));
  context.on("requestfailed", (request) => record("requestfailed", request.url()));
  context.on("response", (response) => {
    record("response", response.url());
    let redirect = response.request().redirectedFrom();
    while (redirect) {
      record("redirect", redirect.url());
      redirect = redirect.redirectedFrom();
    }
  });
  return {
    violations,
    assertClean() {
      if (violations.length) throw new Error(`zero-dinkuskit-egress browser violation(s): ${violations.join("; ")}`);
    },
  };
}
