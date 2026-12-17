"use strict";

const test = require("node:test");
const assert = require("node:assert");
const childProcess = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const indexPath = path.join(__dirname, "..", "index.js");

// Replace the Redis-backed queue so that the server can start without Redis.
const startScript = [
  "const Module = require(\"module\");",
  "const load = Module._load;",
  "Module._load = function(request) {",
  "  if (request === \"bee-queue\") {",
  "    return class {",
  "      on() {}",
  "      process() {}",
  "    };",
  "  }",
  "  return load.apply(this, arguments);",
  "};",
  "require(" + JSON.stringify(indexPath) + ");"
].join("\n");

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

async function isListening(port) {
  try {
    await fetch("http://127.0.0.1:" + port + "/");
    return true;
  }
  catch (_) {
    return false;
  }
}

// Resolves with the exit code, or with null if the process is still running after the delay.
function exitCodeWithin(exited, delay) {
  const timeout = new Promise(resolve => setTimeout(() => resolve(null), delay));
  return Promise.race([exited, timeout]);
}

// Starts index.js with the given DISABLE_LOGS value (undefined = not set).
async function start(disableLogs) {
  const port = await freePort();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "processing-engine-startup-"));
  const env = Object.assign({}, process.env, {
    PORT: String(port),
    KEYCLOAK_ENABLED: "false",
    KOMMONITOR_DATA_MANAGEMENT_URL: "http://data-management.example/management"
  });
  delete env.DISABLE_LOGS;
  if (disableLogs !== undefined) {
    env.DISABLE_LOGS = disableLogs;
  }

  const child = childProcess.spawn(process.execPath, ["-e", startScript], { cwd: directory, env: env });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", chunk => {
    stdout += chunk;
  });
  child.stderr.on("data", chunk => {
    stderr += chunk;
  });
  const exited = new Promise(resolve => child.on("exit", code => resolve(code)));

  let exitCode = null;
  let listening = false;
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    exitCode = await exitCodeWithin(exited, 200);
    if (exitCode !== null) {
      break;
    }
    if (await isListening(port)) {
      listening = true;
      break;
    }
  }

  if (exitCode === null) {
    child.kill();
    await exited;
  }
  fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  return { listening: listening, exitCode: exitCode, stdout: stdout, stderr: stderr };
}

test("server starts when DISABLE_LOGS is not set", async () => {
  const outcome = await start(undefined);
  assert.ok(outcome.listening, "server did not start: " + outcome.stderr);
  assert.match(outcome.stdout, /Your server is listening on port/);
});

test("server starts when DISABLE_LOGS is empty", async () => {
  const outcome = await start("");
  assert.ok(outcome.listening, "server did not start: " + outcome.stderr);
  assert.match(outcome.stdout, /Your server is listening on port/);
});

test("server starts when DISABLE_LOGS is not valid JSON", async () => {
  const outcome = await start("TRUE");
  assert.ok(outcome.listening, "server did not start: " + outcome.stderr);
  assert.match(outcome.stdout, /Your server is listening on port/);
});

test("DISABLE_LOGS=true still disables console logs", async () => {
  const outcome = await start("true");
  assert.ok(outcome.listening, "server did not start: " + outcome.stderr);
  assert.doesNotMatch(outcome.stdout, /Your server is listening on port/);
});

test("DISABLE_LOGS=false keeps console logs", async () => {
  const outcome = await start("false");
  assert.ok(outcome.listening, "server did not start: " + outcome.stderr);
  assert.match(outcome.stdout, /Your server is listening on port/);
});
