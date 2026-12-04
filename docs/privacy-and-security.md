# Privacy and security

For what the plugin itself can and can't do on your computer (no hooks, MCP servers, dependencies or downloads, and how to verify your copy), see [Is it safe to install?](is-it-safe.md).

## What runs where

| Part | Where it runs | What it sends |
|---|---|---|
| Scan, build, updates | your computer (Node.js) | nothing |
| Writing names and descriptions | your coding agent, through your session | the files it reads, the same as any other task you give it |
| The map | your browser | nothing. Its layout engine and fonts are bundled into the file, so it works offline |
| The map's server (`serve.mjs`) | your computer, listening on `127.0.0.1` only | nothing on its own |
| Asking questions (Claude Code CLI) | a `claude -p` session on your computer, with your account | your question, and the files Claude chooses to read |
| Asking questions (Codex) | a `codex exec` run on your computer, with your ChatGPT sign-in, not saved to your Codex history | your question, and the files Codex chooses to read |
| Asking questions (omp) | an `omp` print-mode run on your computer, using your configured model provider, without saving a session | your question, and the files or URLs omp reads |
| Asking questions (Pi) | a `pi` JSON-mode run on your computer, using your configured model provider, without saving a session | your question and the map and source files Pi reads |
| Asking questions (OpenCode) | an `opencode run` session on your computer, archived in a private temporary database, using your configured model provider | your question, absolute project-root and map-index paths in its instructions, up to four earlier question/answer pairs (or the previous full reply and validation errors when retrying a Blueprint Change), global OpenCode instructions, and the map, source and Blueprint files OpenCode reads |
| Changing a blueprint from the map | the same as asking questions; the server accepts changes only to the plan inputs in `floorplan/` and then regenerates map artifacts | your request, plan/architecture/PRD files the agent reads, and on a validation retry the previous full reply and validation errors |
| Asking questions (Claude app) | your claude.ai account | the map (names, descriptions, structure), never your source code. Claude asks before publishing it there |
| Exporting a copy | your computer: the map's server writes one HTML file | nothing. You decide who gets the file. It holds the map, plus Health or recent work only if you tick them, and never your folder path, git remotes or source code |
| Floorplan Cloud waitlist (only if you sign up) | the map's server, to Floorplan's waitlist service | the email you typed or chose, and "just me" or "with my team". See [below](#floorplan-cloud-waitlist) |

Floorplan has no analytics or telemetry, no dependencies to install, and no install scripts. Its only outside connection is the opt-in waitlist below, and nothing reaches it unless you sign up. The map's few links to documentation open only when you click them.

The layout engine ([elkjs](https://github.com/kieler/elkjs) 0.9.3, EPL-2.0) and fonts (Inter and JetBrains Mono, SIL Open Font License) are bundled in `skills/floorplan/assets/vendor/` with their licenses, and every build copies them into the map.

## The local server

- It listens on `127.0.0.1` only, so other machines on your network can't reach it.
- Every start creates a random token, which only the map page it serves receives. Asking questions and saving flows require that token, and those requests are refused when they come from another website.
- It answers only to `127.0.0.1` and `localhost` at its own port, so a website that points its own domain at your computer (DNS rebinding) can't load the map or its token.
- Questions run Claude with **read-only** tools: reading files, searching, and the map's own lookup script. It can't edit files or run other commands.
- With Codex, questions run in Codex's **read-only** sandbox: it can read and search, but not write files.
- With Pi, questions use only read, grep and ls. Pi starts outside the project to avoid project-local startup migrations; the server disables extensions, MCP, skills, prompt templates, context files and project-local configuration. This is not an OS sandbox: the tools can read files the user can access.
- With omp, questions use only the read, grep and glob tools, with extensions, MCP, skills, rules and context files disabled. This is not an OS sandbox: reads can access files and URLs available to the user.
- With OpenCode, questions use a private server configured to disable saved
  automations, allow only reads, and deny shell commands, edits, searches, MCP
  servers, skills and optional plugins. Floorplan blocks discovered dotenv
  hard-link and symlink aliases, links outside the scanned project and symlinked
  directories. Files with hard links outside the checkout are also denied because
  their source paths cannot be classified safely; this can limit access to
  hard-linked dependencies. If an alias is named `AGENTS.md` or `CLAUDE.md`,
  it also blocks reads in that directory so
  OpenCode cannot auto-load the aliased file as instructions. **Higher-priority
  OpenCode configuration or Console policies can override these restrictions**,
  including the shell and edit denials. Review those settings before using Ask.
  This is not an OS sandbox; OpenCode runs with your user's permissions.
  Ask requires the SQLite CLI to create a private temporary snapshot of
  OpenCode's database with automations and existing sessions removed, so its
  scheduler and Console watches cannot act on the original database's work.
  Ask uses a separate data directory to prevent importing legacy credentials.
  If credentials are awaiting migration, open OpenCode normally first. If
  stored OAuth or external credentials make the default provider ambiguous,
  Ask requires an explicit `--model provider/model`. A Console OAuth connection
  requires an OpenCode model; a Console API key can enforce policies alongside
  another provider. A provider whose ID differs from its credential integration
  may not be usable with Ask. OAuth refreshes in the copy do not propagate to
  the original database, so you may need to reauthenticate.
  **Change** requests use the same agent restrictions described above. The agent returns plan data; the server validates and saves `floorplan/plan.json`, `floorplan/architecture.json` and `floorplan/recent-work.json`, keeping the old copies for Undo. The plan/build scripts also regenerate the scan cache, graph, page and server support files.
- It stops by itself two hours after the last tab closes, and `node floorplan/serve.mjs --stop` stops it immediately.

## Floorplan Cloud waitlist

Once a map has been open for two minutes, a card in its bottom-left corner asks whether you'd like an email when **Floorplan Cloud** launches. It's a hosted version with one shared map per team, kept in sync with GitHub. It asks once:
- **Not now** asks again in two weeks.
- **Don't ask again** and signing up both stop it for good, in every project.

Nothing is sent unless you click **Notify me**.

**What's sent:** only the email address in the box, and whether you'd use Floorplan Cloud just yourself or with a team. Nothing about you, your project or your code goes with it.

**Use my Claude email:** this button fills the box with the email of the Claude account your Claude Code is signed in with. Claude Code is asked only at that moment, and you see the address before anything is sent. Nothing is read when you don't click it.

**Where it goes:**
- The map's local server sends it to a small service on Google Cloud Run. You can read its code [here](https://github.com/haydenschmitty/floorplan/blob/4cb4ff9337b2d021abbd52148e25a1e0016f099d/services/waitlist/server.mjs). It's kept in this repo's history rather than in the plugin, so it isn't downloaded when you install Floorplan.
- That service adds a row to a private Google Sheet that only Floorplan's maker, [Hayden Smith](https://github.com/haydenschmitty), can see. The row holds the date, the email and your answer.

**What it's used for:** only to email you when Floorplan Cloud launches, and to gauge whether it's worth building. The list is never sold or shared. Every email on it will include a way to unsubscribe, and you can ask to be removed at any time by emailing [hismith142@gmail.com](mailto:hismith142@gmail.com).

**Your IP address** is used briefly to rate-limit sign-ups and is never written to the sheet. Google Cloud keeps its standard request logs, which include IP addresses, for 30 days.

**Turning it off:**
- Click **Don't ask again**, or
- set the environment variable `FLOORPLAN_NO_PROMPTS=1`.

Your answer is kept in `~/.floorplan/settings.json`.

**How the service is protected:** its address is in Floorplan's public code, so it's built to be harmless if abused.
- It only accepts new sign-ups, and never returns anything from the list.
- A repeat sign-up looks the same as a new one, so nobody can check whether an address is on the list.
- Input is checked strictly and saved as plain text.
- Sign-ups are limited per IP address and overall, and the list has a size cap.
- It runs as a single small instance, so a flood of requests can't run up costs.

## Secrets

The Health check looks for passwords, API keys and private keys in your code, and for `.env` files that would be committed. When it finds one, it records only the file, the line, the kind of secret, and a masked hint like "starts AKIA…, 20 characters". **Secret values are never stored in the map, printed, or sent anywhere**, and Claude is instructed never to repeat them.

Text written about your code is checked too. If a description, label, summary, note or recent-work entry (in `architecture.json`, `descriptions/`, `recent-work.json` and the other files in `floorplan/`), or a comment the scan picked up, holds something that looks like a secret, the build puts it in the map as «hidden» and warns, naming the file and the field but never the value, so you can take it out. Your files are left as they are. It looks for well-known key formats, passwords in database addresses, quoted values given a secret-sounding name, `NAME=value` settings, and long generated-looking strings; ordinary words, file paths, commit hashes and IDs are left alone.

The check is a helpful first pass, not a security audit.

## Maps of code you didn't write

A map shows text Floorplan didn't write: file names, endpoint paths and comments from the code, and descriptions written by an AI or a person. All of it is treated as text, never as part of the page: it's escaped wherever it's shown, it goes into the page's data in a form the browser can't mistake for markup, and characters that are invisible or reverse the text around them (which can make one file name read as another) are shown as a visible marker such as `[U+202E]`. Every map carries a Content-Security-Policy that lets only its own scripts run and keeps an exported copy from contacting anything (see [Is it safe to install?](is-it-safe.md#the-network)). A pattern in `architecture.json` that isn't valid is reported as a build error, and the scan skips config files over 1 MB and reads large files without slowing down.

## Git

Nothing Floorplan creates is committed. See [What's in your project](project-files.md#staying-out-of-git).

## Reporting a vulnerability

Please report security problems privately, as described in [SECURITY.md](../SECURITY.md), rather than in a public issue.
