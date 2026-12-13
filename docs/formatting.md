English | [中文](formatting.zh-CN.md)

# Message formatting

Messages can use a small subset of Markdown. There is no toolbar and no new message type: formatting is only how a client that understands it draws the text.

## What you can write

| Syntax | Result |
|---|---|
| `**bold**` | Bold |
| `*italic*` or `_italic_` | Italic |
| `~~strikethrough~~` | Strikethrough |
| `` `code` `` | Inline code |
| A line of three backticks (optionally followed by a language name, such as ` ```js `), ended by another three backticks | Code block, highlighted for the language if one is given, with a copy button at the top right |
| Lines starting with `- ` or `* ` | Bulleted list; indent two spaces for the next level |
| Lines starting with `1. ` | Numbered list, showing the numbers you wrote |
| Lines starting with `> ` | Quote |
| `[text](https://address)` | Link; a pasted address becomes a link too |
| `# Heading`, `---`, `\| a \| b \|` tables | Headings, rules and tables (mostly found in AI answers) |
| `\*` | A backslash cancels the meaning of the following character |

On a computer: select text and press Ctrl/Cmd+B, I or E to add (or remove) the markers for bold, italic or code around it.

Where formatting is shown: chat bubbles, threads, starred messages, @AI answers (including ones still being generated), AI summaries.
Where only plain text is shown (markers removed): quoted text in replies, the last message in the chat list, notifications, search results, pins, tasks made from messages, and the preview at the top of the long-press menu. When you edit a message, the box holds the original text. Copying a message copies the original text too.

## Where it differs from standard Markdown

Chatting isn't writing documents, so this deliberately doesn't follow CommonMark:

- A new line is a new line. No need for two trailing spaces or a blank line.
- `2 * 3 * 4`, `5*3`, `snake_case_name` and `__init__` stay as they are. `_` makes italics only at both ends of a word, and there is no `__bold__`.
- `>` needs a space after it to be a quote, so `>_<` isn't one. `#` needs a space after it to be a heading, so `#topic` isn't one. `-` needs a space after it to be a list, so `-5 degrees` isn't one.
- Unclosed markers (`**unfinished`) show as written.
- Quotes and lists nest at most 6 levels; anything deeper shows as written.

## The message itself is unchanged

The formatting markers are just part of the message text. Payload, encryption and storage are all as before, and nothing changed on the server. So:

- Pages not yet reloaded to the new version (or clients written by others) see the original text with markers. Markdown was designed to read well as plain text anyway.
- Search looks in both the original text and the text with markers removed: searching "release plan" finds `release **plan**`, and link addresses are searchable too.
- The opening of the original included in a reply (the 140 characters for members who joined later) has its markers removed before sending.

## Security

Messages are written by others (or by the AI, or a webhook), so they are treated as untrusted input before being drawn, as everywhere else that parses other people's data (see [security-review.md](security-review.md)):

- **No HTML is generated.** `src/shared/markdown.ts` parses text into a tree with only a fixed set of node kinds (paragraph, bold, code, link, …), and `web/components/MessageText.vue` builds one element per node with Vue's `h()`, inserting text as text. There is no `v-html` and no `innerHTML` anywhere along the way, so a `<script>` or `<img onerror=…>` in a message shows up as literal text, and there is no "the sanitizer missed a case" problem. CSP is still the second line of defense.
- **No images are loaded.** `![caption](address)` shows as a link with the text "caption". Loading an image from a server someone else picks would tell that server the reader's IP address and when they read it, which amounts to a read tracker on every message. To send an image, use an attachment (encrypted and sent through Veil's server). For the same reason, links have no preview cards.
- **Links only accept `http:`, `https:` and `mailto:`**, and the address is rewritten by a URL parser rather than copied as written. `javascript:`, `data:`, `file:` and the like never become links; neither do addresses with a username (`https://bank.example@evil.example/`) or with hidden or bidirectional override characters. Links open in a new tab with `rel="noopener noreferrer"` and `referrerpolicy="no-referrer"`, so the other site doesn't learn which Veil site you came from.
- **Link text can't pose as an address.** Something like `[https://bank.example](https://evil.example)`, where the text is one address and the link goes to another site, isn't made into a link: it shows as written, with the real address clickable on its own. For other links with text, hovering shows the real address. Phones have no hover, so you can't see the address before tapping, as in other chat apps that support Markdown links; there is no extra confirmation dialog. Hidden characters in link text are removed.
- **The work is bounded.** Any member can send any text, so parsing time grows roughly in proportion to length, with nothing a crafted input can push to quadratic time. Text over 200,000 characters isn't parsed and shows as written. Code over 20,000 characters isn't highlighted.
- **@mentions work as before**: which text counts as mentioning whom is still decided only by the member list declared in the message payload. Formatting can't turn text into a mention, and an `@name` inside code doesn't count. System notices ("Dana joined the group") don't go through the formatter.
- Code highlighting uses lowlight (built on highlight.js), loaded only the first time a code block with a language appears. It also produces a tree rather than HTML, and the interface takes only its text and class names starting with `hljs-`.

Tests: `npm run test:markdown` (parsing rules, addresses that must not become links, the time bound), `npm run test:fuzz` (random piles of markers: no exceptions, only known node kinds, links only to allowed addresses), `npm run test:format-ui` (sends all kinds of formatting and malicious HTML in Chrome, and checks that no extra elements appear on the page and no request goes to another site).
