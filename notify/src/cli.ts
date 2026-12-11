// Entry point of the built file (notify/veil-notify.mjs). "serve" keeps running
// after main() returns, so the process is never told to exit here.
import { main } from "./main.js";

main().then((code) => {
  if (code) process.exitCode = code;
});
