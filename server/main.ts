import { mkdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createApi } from "./api";
import { profileProvider } from "./provider";
import { Storage } from "./storage";

const root = fileURLToPath(new URL("../", import.meta.url));

function env(key: string) {
  return process.env[`WORDBOOK_${key}`]?.trim() || undefined;
}
function beneath(path: string, parent: string) {
  const rel = relative(parent, path);
  return (
    rel === "" ||
    (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))
  );
}

function dataDir() {
  const dir = resolve(env("DATA_DIR") ?? join(root, ".local/wordbook"));
  const allowedInRepo = join(root, ".local");
  if (beneath(dir, root) && !beneath(dir, allowedInRepo))
    throw new Error(
      "WORDBOOK_DATA_DIR must be outside the project or under .local",
    );
  const forbidden = [join(root, "public"), join(root, "dist")];
  if (forbidden.some((parent) => beneath(dir, parent)))
    throw new Error("WORDBOOK_DATA_DIR must be outside public and dist");
  const resolvedForbidden = forbidden.map((parent) => {
    try {
      return realpathSync(parent);
    } catch {
      return parent;
    }
  });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const actual = realpathSync(dir);
  const project = realpathSync(root);
  if (beneath(actual, project) && !beneath(actual, join(project, ".local")))
    throw new Error(
      "WORDBOOK_DATA_DIR must be outside the project or under .local",
    );
  if (resolvedForbidden.some((parent) => beneath(actual, parent)))
    throw new Error("WORDBOOK_DATA_DIR must be outside public and dist");
  return actual;
}

function launch() {
  const host = env("HOST") ?? "127.0.0.1";
  const port = Number(env("PORT") ?? 5189);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error("WORDBOOK_PORT must be a valid TCP port");
  const index = JSON.parse(
    readFileSync(join(root, "public/atlas/index.json"), "utf8"),
  ) as { words: [string, string, ...unknown[]][] };
  const builtin = new Map(index.words.map(([id, word]) => [id, word]));
  const storage = new Storage(dataDir());
  storage.profiles.bootstrap(process.env);
  const provider = profileProvider(storage.profiles);
  const { server, stop } = createApi({ storage, provider, builtin });
  server.once("error", () => {
    console.error("Could not listen on WORDBOOK_HOST and WORDBOOK_PORT");
    stop();
    storage.close();
    process.exitCode = 1;
  });
  server.listen(port, host, () =>
    console.log(`Wordbook backend listening on ${host}:${port}`),
  );
  function shutdown() {
    stop();
    server.close(() => {
      storage.close();
      process.exit();
    });
    server.closeAllConnections();
  }
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}

try {
  launch();
} catch (err) {
  // Only validation messages we author above are safe to expose in service logs.
  console.error(
    err instanceof Error && err.message.startsWith("WORDBOOK_")
      ? err.message
      : "Could not initialize the Wordbook backend",
  );
  process.exitCode = 1;
}
