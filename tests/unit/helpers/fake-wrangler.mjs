// A stand-in for Wrangler 4.145.0 in the deploy tests. It never touches the network: the "account" is the JSON file
// FAKE_ACCOUNT names. tests/unit/deploy-wrangler.test.ts holds the real Wrangler to the same words and shapes.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** One Wrangler run: its exit status and output. A null status is a run that has not ended. */
export function fakeWrangler(argv, env) {
  try {
    return answerTo(argv, env);
  } catch (error) {
    if (error.ended) return error.ended;
    throw error;
  }
}

function answerTo(argv, env) {
  const file = env.FAKE_ACCOUNT;
  const account = JSON.parse(readFileSync(file, "utf8"));
  const flag = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
  const command = argv.slice(0, argv.findIndex((arg, index) => index > 0 && arg.startsWith("--")) >>> 0).join(" ");
  const save = () => writeFileSync(file, JSON.stringify(account));
  const said = { stdout: "", stderr: "" };
  const end = (status) => { save(); throw Object.assign(new Error("ended"), { ended: { status, ...said } }); };
  const answer = (value) => { said.stdout += `${typeof value === "string" ? value : JSON.stringify(value, null, 2)}\n`; end(0); };
  // Wrangler draws errors in color and indents every line after the first.
  const refuse = (text) => { said.stderr += `\u001b[31m✘ \u001b[41;31m[\u001b[41;97mERROR\u001b[41;31m]\u001b[0m \u001b[1m${text.replaceAll("\n", "\n  ")}\u001b[0m\n\n`; end(1); };

  account.calls.push({ argv, accountEnv: env.CLOUDFLARE_ACCOUNT_ID, keyInEnv: "EMDASH_ENCRYPTION_KEY" in env,
    wranglerEnv: Object.fromEntries(Object.entries(env).filter(([name]) => name.startsWith("WRANGLER_") || name === "CLOUDFLARE_API_BASE_URL")) });
  if (account.fail?.[command]) refuse(account.fail[command]);
  const config = JSON.parse(readFileSync(flag("--config"), "utf8").replace(/^\s*\/\/.*$/gm, ""));
  const create = (list, entry, name) => {
    if (list.some((existing) => (existing.name ?? existing.title) === name)) refuse(`${name} already exists.`);
    list.push(entry);
  };
  const last = command.split(" ").at(-1);

  if (command === "whoami") {
    if (!account.loggedIn) { said.stdout = JSON.stringify({ loggedIn: false }); end(1); }
    answer({ loggedIn: true, authType: "OAuth Token", email: "owner@example.test", accounts: account.accounts });
  }
  if (command === "auth token") answer({ type: "oauth", token: account.token });
  if (command === "d1 list") answer(account.d1);
  if (command === "kv namespace list") answer(account.kv);
  if (command === "r2 bucket list") answer(`Listing buckets...\n${account.r2.map(({ name }) => `name:           ${name}\ncreation_date:  2026-12-01T00:00:00.000Z`).join("\n\n")}`);
  if (command.startsWith("d1 create ")) {
    const uuid = randomUUID();
    create(account.d1, { uuid, name: last }, last);
    answer(`✅ Successfully created DB '${last}'\nCreated your new D1 database.\n\n{\n  "d1_databases": [\n    {\n      "binding": "DB",\n      "database_name": "${last}",\n      "database_id": "${uuid}"\n    }\n  ]\n}`);
  }
  if (command.startsWith("kv namespace create ")) {
    const id = randomUUID().replaceAll("-", "");
    create(account.kv, { id, title: last }, last);
    answer(`🌀 Creating namespace with title "${last}"\n✨ Success!\n{\n  "kv_namespaces": [\n    {\n      "binding": "KV",\n      "id": "${id}"\n    }\n  ]\n}`);
  }
  if (command.startsWith("r2 bucket create ")) {
    create(account.r2, { name: last }, last);
    answer(`Creating bucket '${last}'...\n✅ Created bucket '${last}' with default storage class of Standard.`);
  }
  if (command === "secret list") {
    if (account.afterDeploy && account.calls.some(({ argv: [first] }) => first === "deploy")) account.afterDeploy === "absent" ? answer([]) : refuse("fetch failed");
    const worker = account.workers[flag("--name")];
    if (!worker) refuse(`Worker "${flag("--name")}" not found.\n\nIf this is a new Worker, run \`wrangler deploy\` first to create it.\nOtherwise, check that the Worker name is correct and you're logged into the right account.`);
    answer(Object.keys(worker.secrets).map((name) => ({ name, type: "secret_text" })));
  }
  if (command === "d1 execute DB") {
    const { database_id: id } = config.d1_databases.find(({ binding }) => binding === "DB");
    if (!account.d1.some(({ uuid }) => uuid === id)) refuse("The database was not found [code: 7404]");
    // The database is a real SQLite file, so the deploy's own SQL is what runs.
    const database = new DatabaseSync(account.database, { readOnly: true });
    let results;
    try { results = database.prepare(flag("--command")).all(); } catch (error) { refuse(`A request to the Cloudflare API failed. ${error.message}`); }
    answer([{ results, success: true, meta: {} }]);
  }
  if (command === "deploy") {
    account.devVarsAtDeploy = existsSync(`${dirname(flag("--config"))}/.dev.vars`);
    const worker = account.workers[config.name];
    const secretsFile = flag("--secrets-file");
    const uploaded = secretsFile ? JSON.parse(readFileSync(secretsFile, "utf8")) : {};
    if (secretsFile) {
      const hashed = Object.fromEntries(Object.entries(uploaded).map(([name, value]) => [name, createHash("sha256").update(value).digest("hex")]));
      account.secretsFile = { path: secretsFile, mode: statSync(secretsFile).mode & 0o777, directoryMode: statSync(dirname(secretsFile)).mode & 0o777, hashed };
      // A careless tool that echoes what it was given: the deploy command must hide it.
      for (const value of Object.values(uploaded)) {
        said.stdout += `debug: ${value}\n`;
        said.stderr += `debug: ${value}\n`;
      }
      if (account.hangOnDeploy) end(null);
    }
    if (account.deployError) refuse(account.deployError);
    // Wrangler keeps the Worker's saved secrets that the file does not name.
    const secrets = { ...worker?.secrets, ...(secretsFile ? account.secretsFile.hashed : {}) };
    if (!secrets.EMDASH_ENCRYPTION_KEY) refuse("The following required secrets have not been set: EMDASH_ENCRYPTION_KEY");
    account.workers[config.name] = { ...worker, secrets };
    account.workers[config.name].bindings = [{ type: "d1", name: "DB", id: config.d1_databases[0].database_id }];
    answer(`Uploaded ${config.name}\nDeployed ${config.name} triggers${account.silentDeploy ? "" : `\nCurrent Version ID: ${randomUUID()}`}`);
  }
  refuse(`unexpected command: ${argv.join(" ")}`);
}

if (import.meta.main) {
  const { status, stdout, stderr } = fakeWrangler(process.argv.slice(2), process.env);
  // Long enough for a test to interrupt a create after Cloudflare made the resource and before Wrangler says so.
  if (process.argv.includes("create")) await new Promise((done) => setTimeout(done, 1500));
  process.stdout.write(stdout);
  process.stderr.write(stderr);
  if (status === null) {
    writeFileSync(`${process.env.FAKE_ACCOUNT}.pid`, String(process.pid));
    setInterval(() => {}, 1000);
  }
  else process.exitCode = status;
}
