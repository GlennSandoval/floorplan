# Getting started

Prefer to watch? The [walkthrough video](https://youtu.be/NTUUzC7L_NQ) covers installing Floorplan and touring a finished map.

Floorplan works in **Claude Code**, **Codex**, **omp**, **Pi** and **OpenCode**.
Making and using a map is the same in each; installation differs.
[Floorplan in Codex](codex.md) has more Codex details.

## What you need

- A supported coding agent with a configured account or model provider.
- **[Node.js](https://nodejs.org) 18 or newer.** Floorplan's scripts run on it. Check with `node --version`.
- **With Claude Code, recommended: the [Claude Code CLI](https://code.claude.com/docs/en/overview)**, even if you mainly use the desktop app. With it, the map's Ask bar can read your actual code when answering questions. Codex needs nothing extra: its app includes what the Ask bar uses.

## Install

**In Codex**, open **Plugins → Add a marketplace**, enter `haydenschmitty/floorplan`, and install Floorplan. Details in [Floorplan in Codex](codex.md#install).

### OpenCode

Install [OpenCode](https://opencode.ai/docs/) (2.4.4 or newer for Ask) and
the SQLite CLI (`sqlite3`) on your PATH for Ask. Clone Floorplan and link its
complete skill directory into the shared `.agents/skills` directory. If you
already linked it there for omp, reuse it.


On macOS or Linux:

```bash
git clone https://github.com/haydenschmitty/floorplan.git "$HOME/.local/share/floorplan"
mkdir -p "$HOME/.agents/skills"
ln -s "$HOME/.local/share/floorplan/skills/floorplan" "$HOME/.agents/skills/floorplan"
```

On Windows PowerShell, create a junction. This works without enabling Developer
Mode or configuring Git Bash symlink handling:

```powershell
git clone https://github.com/haydenschmitty/floorplan.git "$HOME/.local/share/floorplan"
New-Item -ItemType Directory -Force "$HOME/.agents/skills" | Out-Null
New-Item -ItemType Junction -Path "$HOME/.agents/skills/floorplan" -Target "$HOME/.local/share/floorplan/skills/floorplan"
```

In OpenCode, use `/connect` to configure a model provider and ask “Use
@floorplan to map this app.” To update the skill, run
`git -C "$HOME/.local/share/floorplan" pull`. To remove it, delete the
`~/.agents/skills/floorplan` link or junction (`rm` on macOS or Linux; in
PowerShell, run `cmd /c rmdir "$HOME\.agents\skills\floorplan"`). The clone
holds the scripts and assets, so keep it while the skill is installed.

If this project already has a map created by an older Floorplan version,
first update the skill and ask OpenCode `@floorplan refresh this map`. This
rebuilds the generated server with the current version. If the server cannot
find `opencode`, or you want to select it explicitly, stop the map server and
start it with the new settings from your project:

```bash
node floorplan/serve.mjs --stop
node floorplan/serve.mjs --engine opencode
```

Use `--model <provider/model>` to pick a different model.

### pi

Install the shared skill as a [Pi package](https://pi.dev):

```bash
pi install git:github.com/haydenschmitty/floorplan
```

Start a new Pi session in your project and ask for a floorplan, or invoke
`/skill:floorplan`. Update with
`pi update --extensions`, or remove it with
`pi remove git:github.com/haydenschmitty/floorplan`.

The Ask bar uses your configured Pi provider. Use Pi 1.7 or newer and install
[ripgrep](https://github.com/BurntSushi/ripgrep#installation) for map searches.
Pi's cached copy also works. Ask requires a Node-based Pi installation on all
platforms, such as the npm or managed installation. Native Pi binaries and
arbitrary shell wrappers cannot enforce the search safety guard.
If the server does not find `pi`, give it the executable's path:

```bash
node floorplan/serve.mjs --engine pi --pi /path/to/pi
```

Use `--model <provider/model>` to override Pi's default model. Ask sessions have
read-only tools and are not saved to Pi's history.

### omp

Clone the repository and link its complete skill directory into the shared
skills directory. Keep the clone: the skill's scripts and assets run from it.

```bash
git clone https://github.com/haydenschmitty/floorplan.git "$HOME/.local/share/floorplan"
mkdir -p "$HOME/.agents/skills"
ln -s "$HOME/.local/share/floorplan/skills/floorplan" "$HOME/.agents/skills/floorplan"
```

Start a new omp session. To update, run:

```bash
git -C "$HOME/.local/share/floorplan" pull
```

Start another session after updating. To remove the skill, remove the
`~/.agents/skills/floorplan` link and, if no longer needed, the clone.

### Claude Code

**In Claude Code**, run these once, in any terminal:

```bash
claude plugin marketplace add haydenschmitty/floorplan
claude plugin install floorplan@floorplan
```

The first command adds this repository as a plugin source. The second installs Floorplan for all your projects. The desktop app and the CLI share the same settings, so it shows up in both.

**Start a new session** afterwards. Plugins load when a session starts.

> In the Claude desktop app you can also browse plugins with the **+** button next to the prompt box (**Add plugins**, or **Plugins → Browse plugins**). It lists plugins from marketplaces you've already added.

## Make your first map

1. **Open your project.** In the Claude desktop app's Code tab, choose your project's folder in the row under the prompt box before sending your first message. In the Codex app, open the project's folder. In a terminal, run `claude`, `codex`, `omp`, `pi` or `opencode` from the project folder.

   If your app is split across several repos (say `web/` and `api/` side by side), open the folder that contains them all. Floorplan maps them together and connects the requests between them.

2. **Ask for it:**

   > Make me a floorplan of this app.

   In Claude Code you can also pick **floorplan** from the **/** menu, or type `/floorplan:floorplan`. In Codex, type `$floorplan`. In omp or Pi, type `/skill:floorplan`. In OpenCode, mention `@floorplan` in your prompt.

3. **Let it work.** This is what happens:
   - A scan lists every file, import, endpoint and web request. This takes seconds and costs no tokens.
   - The agent reads your READMEs, setup files and entry points, then decides the main parts of your app and what each one is for.
   - It writes a plain-English name and a one-line description for every file and endpoint. For large projects, it can split the work across parallel helpers.
   - The map is built and checked: connections, Health issues and screens.

   A small app takes a few minutes, a large one longer. You may be asked to let it run Floorplan's scripts (`node …`); allow them. Codex also asks to start the map's server outside its sandbox, so the map keeps running and its Ask bar can reach Codex.

4. **Look around.** The map opens by itself, in the app's browser pane or your web browser. A one-minute **Start here** tour runs the first time. The reply sums up how your app fits together and points out anything serious the Health check found.

See [Using the map](using-the-map.md) for everything you can do on it.

## Keep it up to date

After you, or your AI, have worked on the code:

> Update the floorplan.

Floorplan re-scans and compares with the last map. Moved files keep their descriptions, deleted ones disappear, and only what's new or what changed in purpose is rewritten. A map already open in your browser reloads itself, and the cards that just changed light up green under **Recent work**.

## Plan something you haven't built yet

Everything above is about Floorplan's main job: mapping code that already exists. It has a second use, for when there's no code yet: drawing a **blueprint** of an app from a PRD, a spec or a description of what you want to build. Open the folder you'll build it in (an empty one is fine), share the document, and ask:

> Here's my PRD. Make me a floorplan of what we'd need to build.

You get a **blueprint**: the same map, with every part, file, endpoint and screen the app would need, how they connect, and the outside services they rely on. Its cards have dashed outlines so you can tell it's a plan. The reply names the stack the agent chose, what it assumed, and the questions your PRD leaves open.

On the map:
- **Review** lists what the plan still has to decide, like endpoints anyone could use or open questions. **Resolve on the map** settles one: for a question, you just type your answer.
- Switch the Ask bar to **Change** to shape the plan ("also plan out refunds"). The map redraws with what changed highlighted, and **Undo** puts it back.
- Each part has a **Build this with** button for your agent, with a ready request to build just that part.

Once the code exists, ask your agent to "map the real code now", and the blueprint becomes a normal map. See [Blueprints](how-it-works.md#blueprints) for how it works.

## Open the map yourself

The map is a folder in your project. Either:

```bash
node floorplan/serve.mjs
```

serves it at http://127.0.0.1:4378 with a working Ask bar, or double-click `floorplan/index.html`, where everything works except asking questions.

When the map is opened for you, the server runs in the background and stops by itself two hours after you close the last tab. To stop it sooner:

```bash
node floorplan/serve.mjs --stop
```

## Update the plugin

For Codex, see [Update or remove it](codex.md#update-or-remove-it). For the
other agents, see [omp](#omp), [Pi](#pi) or [OpenCode](#opencode).

In Claude Code, plugins installed from GitHub don't update automatically unless you turn that on. To get the latest version:

```bash
claude plugin update floorplan@floorplan
```

Or turn on automatic updates: in a Claude Code session, run `/plugin`, open **Marketplaces**, and choose **Enable auto-update**. Either way, updates apply in your next session. See the [changelog](../CHANGELOG.md) for what changed.

## Remove it

```bash
claude plugin uninstall floorplan@floorplan
```

For Codex, see [Update or remove it](codex.md#update-or-remove-it). For the
other agents, see [omp](#omp), [Pi](#pi) or [OpenCode](#opencode). Then delete
the `floorplan/` folder (and, if you used Claude Code, the Floorplan section
of `CLAUDE.local.md`) from any project you used it in.
