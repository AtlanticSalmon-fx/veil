// CI only (.github/workflows/ci.yml): checks that GitHub can run notify/ as an
// action (`uses: ./notify`) on a real runner. tests/notify.ts covers what the
// tool does; this covers action.yml and the runner's Node.
//   tsx tests/notify-action.ts listen   stand in for a Veil server on a local port:
//                                       prints a configuration string as the step
//                                       output "config", keeps what arrives
//   tsx tests/notify-action.ts check    what arrived decrypts to the expected notification
import { createServer } from "node:http";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatHookConfig, hookBearer, newHook, openNote } from "../src/shared/hook.ts";

const FILE = join(process.env.RUNNER_TEMP ?? tmpdir(), "veil-notify-action.json");
const ROOM = "ci-room-0123456789abc";

if (process.argv[2] === "listen") {
  const h = await newHook();
  const server = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on("data", (d) => parts.push(d));
    req.on("end", () => {
      const state = JSON.parse(readFileSync(FILE, "utf8"));
      state.got.push({ path: req.url, auth: req.headers.authorization, data: Buffer.concat(parts).toString("base64") });
      writeFileSync(FILE, JSON.stringify(state));
      res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
    });
  });
  server.listen(0, "127.0.0.1", () => {
    const { port } = server.address() as { port: number };
    const config = formatHookConfig({ url: `http://127.0.0.1:${port}`, room: ROOM, hook: h.id, key: h.key, token: h.token });
    writeFileSync(FILE, JSON.stringify({ hook: h.id, key: Buffer.from(h.key).toString("base64"), bearer: hookBearer(h.token), got: [] }));
    console.log(`::add-mask::${config}`);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `config=${config}\n`);
    console.log(`listening on ${port}`);
  });
} else {
  const state = JSON.parse(readFileSync(FILE, "utf8"));
  const fail = (why: string) => {
    console.error(`FAIL  ${why}`);
    process.exit(1);
  };
  if (state.got.length !== 1) fail(`expected one delivery, got ${state.got.length}`);
  const g = state.got[0];
  if (g.path !== `/api/rooms/${ROOM}/hooks/${state.hook}`) fail(`path ${g.path}`);
  if (g.auth !== `Bearer ${state.bearer}`) fail("wrong Authorization header");
  const note = await openNote(new Uint8Array(Buffer.from(state.key, "base64")), ROOM, state.hook, new Uint8Array(Buffer.from(g.data, "base64")));
  if (!note) fail("the delivery does not decrypt");
  console.log(JSON.stringify(note));
  if (!/: .+ succeeded$/.test(note!.title) || note!.level !== "ok" || !/\/actions\/runs\/\d+$/.test(note!.url ?? "")) fail("not the notification a passing job should send");
  console.log("PASS  uses: ./notify delivered an encrypted notification");
}
