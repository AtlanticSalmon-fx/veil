// Shared by the browser tests: get past the recovery-key screen the way a
// user does. Reads the 24 words, says "written down", then answers the quiz
// that asks for a few of them. Returns the words.
import type { Page } from "playwright-core";

export async function confirmPhrase(p: Page): Promise<string[]> {
  const words = await p.locator("#phrase li").allTextContents();
  await p.click("#phraseDone");
  await p.waitForSelector("#phraseQuiz input");
  for (const input of await p.locator("#phraseQuiz input").all()) {
    await input.fill(words[Number(await input.getAttribute("data-pos"))]);
  }
  await p.click("#quizDone");
  return words;
}
