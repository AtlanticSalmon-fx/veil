// Request bodies. Routes read JSON with c.req.json(), and anyone can send
// anything: a body that is not JSON, or JSON that is not an object or an
// array (null, 1, "x"), is answered with a 400 here instead of failing
// inside the route. (A 500 there would also count towards the error alert,
// ops.ts, so anyone could set it off.) Routes that read a body with
// .json().catch(...) still get their fallback.
import type { MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";

export const strictJson: MiddlewareHandler = async (c, next) => {
  const json = c.req.json.bind(c.req);
  const bad = () => new HTTPException(400, { res: Response.json({ error: "bad json" }, { status: 400 }) });
  c.req.json = (async () => {
    let v: unknown;
    try {
      v = await json();
    } catch {
      throw bad();
    }
    if (!v || typeof v !== "object") throw bad();
    return v;
  }) as typeof c.req.json;
  await next();
};
