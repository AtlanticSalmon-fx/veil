// Shared by the browser tests: get past the recovery-key screen the way a
// user does (tick "written down", continue). Returns the 24 words.
import type { Page } from "playwright-core";

export async function confirmPhrase(p: Page): Promise<string[]> {
  const words = await p.locator("#phrase li").allTextContents();
  await p.check("#phraseSaved");
  await p.click("#phraseDone");
  return words;
}
