// Measure real latency against a deployment:  VEIL_URL=https://veil-poc.xxx.workers.dev npm run test:latency
import { VeilClient } from "../src/client/veil.ts";

const BASE = process.env.VEIL_URL ?? "http://127.0.0.1:8787";
const RUN = Date.now().toString(36);
const ROOM = `lat-${RUN}`;
const ROUNDS = Number(process.env.ROUNDS ?? 50);

const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))];
const fmt = (xs: number[]) => `p50 ${pct(xs, 50).toFixed(0)}ms · p95 ${pct(xs, 95).toFixed(0)}ms · max ${Math.max(...xs).toFixed(0)}ms`;

async function main() {
  console.log(`目标: ${BASE}`);
  const mk = (n: string) => new VeilClient({ name: `${n}-${RUN}`, baseUrl: BASE, room: ROOM });
  const [alice, bob, carol] = ["alice", "bob", "carol"].map(mk);
  let t = performance.now();
  await Promise.all([alice, bob, carol].map((c) => c.init()));
  const tInit = performance.now() - t;
  t = performance.now();
  await Promise.all([alice, bob, carol].map((c) => c.connect()));
  const tConnect = performance.now() - t;
  await alice.createGroup(ROOM);
  t = performance.now();
  await alice.add(bob.name);
  await alice.add(carol.name);
  while (carol.epoch !== 2 || bob.epoch !== 2) await new Promise((r) => setTimeout(r, 5));
  const tSetup = performance.now() - t;

  // alice -> everyone, message delivery latency
  const deliver: number[] = [];
  for (let i = 0; i < ROUNDS; i++) {
    const text = `ping-${i}`;
    const t0 = performance.now();
    const got = Promise.all(
      [bob, carol].map((c) => new Promise<void>((res) => {
        const prev = c.onMessage;
        c.onMessage = (m) => { prev?.(m); if (m.text === text) { c.onMessage = prev; res(); } };
      })),
    );
    await alice.sendText(text);
    await got;
    deliver.push(performance.now() - t0);
  }

  // commit round trip (build + server accept + adopt)
  const commit: number[] = [];
  for (let i = 0; i < Math.min(ROUNDS, 30); i++) {
    const t0 = performance.now();
    await alice.rotate();
    commit.push(performance.now() - t0);
  }
  // contention: all three commit at once
  const contested: number[] = [];
  for (let i = 0; i < 10; i++) {
    const t0 = performance.now();
    await Promise.all([alice, bob, carol].map((c) => c.rotate()));
    contested.push(performance.now() - t0);
  }

  console.log(`注册+生成密钥+上传 KeyPackage（3 人并行）: ${tInit.toFixed(0)}ms`);
  console.log(`WebSocket 连接（3 人并行）: ${tConnect.toFixed(0)}ms`);
  console.log(`建群加 2 人到对方可用: ${tSetup.toFixed(0)}ms`);
  console.log(`消息送达两人（${ROUNDS} 次）: ${fmt(deliver)}`);
  console.log(`单人提交往返（${commit.length} 次）: ${fmt(commit)}`);
  console.log(`三人同时提交全部完成（10 轮）: ${fmt(contested)}`);
  const errs = [alice, bob, carol].flatMap((c) => c.errors);
  console.log(errs.length ? `错误: ${errs.join("; ")}` : "无错误");
  for (const c of [alice, bob, carol]) c.disconnect();
  process.exit(errs.length ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
