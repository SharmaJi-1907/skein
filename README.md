<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="images/banner-dark.png">
    <img src="images/banner-light.png" alt="Skein: see how your code is connected, and what breaks if you change it" width="100%">
  </picture>
</p>

<p align="center">
  <a href="https://github.com/SharmaJi-1907/skein/actions/workflows/ci.yml"><img src="https://github.com/SharmaJi-1907/skein/actions/workflows/ci.yml/badge.svg" alt="Tests"></a>
  <a href="https://github.com/SharmaJi-1907/skein/releases/latest"><img src="https://img.shields.io/github/v/release/SharmaJi-1907/skein?label=release&color=1f6b4c" alt="Latest release"></a>
  <a href="https://github.com/SharmaJi-1907/skein/releases"><img src="https://img.shields.io/github/downloads/SharmaJi-1907/skein/total?label=downloads&color=0f62a6" alt="Downloads"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-4b5d62" alt="MIT license"></a>
</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#first-five-minutes">First five minutes</a> ·
  <a href="#what-it-reads">What it reads</a> ·
  <a href="#for-coding-agents">For coding agents</a> ·
  <a href="docs/README.md">Documents</a>
</p>

Skein draws a map of a project inside your editor and explains every part of it in plain words. It is made for code you did not write yourself: a project you inherited, a robot with a dozen packages, or an app an AI built for you.

- **See the shape.** Folders, files, functions and libraries, a few at a time, with what uses what.
- **Know what a change can break** before you make it, across files and across languages.
- **Check what an AI changed** since you last looked, and what that can affect.

It runs on your computer only. No account, no upload, no AI inside. What Skein is not sure about, it says.

![The town map: one part is chosen, with streets to what it uses and from what uses it](images/screenshots/guide-town.png)

## Install

Works in **Antigravity**, **Cursor** and **VS Code**.

1. Download [**skein-vscode.vsix**](https://github.com/SharmaJi-1907/skein/releases/latest/download/skein-vscode.vsix).
2. In the editor press `Ctrl+Shift+P`, choose **Extensions: Install from VSIX…** and pick the file.
3. Open your project folder and say that you trust it.

Nothing else to install or set. Tested on Linux; Windows and macOS are not tested yet.

## First five minutes

1. Press `Ctrl+Shift+P` and run **Skein: Understand This Project (3D Map)**, or click **Skein** in the status bar.
2. Click a block to read what it does. Double-click to go inside: a folder, then a file, then a function. **Back** comes out.
3. Press **What could break?** to colour everything that relies on that block.
4. After you or an AI edit the code, press **What changed**.

| On the map | What it is for |
|---|---|
| **Blocks / Town map** | Two looks of the same map: a 3D model you can turn, or a flat town with your code and other people's code in separate districts |
| **What happens inside** | The steps of a function in plain sentences, what each one needs, and what relies on it |
| **Libraries** | Hides or shows the code made by others |
| **Tour** | Walks through the project from where it starts |
| **Copy for my AI** | Copies the facts about a part, ready to paste in any AI chat |
| **… → Expert view** | The full graph with every link |

In the code itself, a line above each function says how many places depend on it.

![What changed: the changed parts stand out, with what to check first](images/screenshots/guide-changes.png)

![Inside a function: its steps in plain words. One step is chosen; the steps that rely on it are marked](images/screenshots/guide-inside.png)

## What it reads

**16 languages:** Python, C, C++ and Arduino, JavaScript, TypeScript, Java, Kotlin, Scala, C#, Go, Rust, Zig, Ruby, PHP, Lua and shell. In an editor, other languages are read through their language server.

**Links that no import shows:**

| | |
|---|---|
| Robotics | ROS 1 and 2 launch files, topics, services, actions and parameters; MQTT |
| Web | HTTP calls matched to the routes that answer them, across languages |
| Starting points | `package.json`, `pyproject.toml`, Dockerfile, compose, Makefile, CI files, web pages, shell scripts |
| Data | Database tables, configuration keys, Kafka, AMQP, Redis, NATS and Socket.IO |

Folders written by a build or an install are left out: `node_modules`, `venv`, `target`, ROS `build`, `install` and `log`, and many more. Skein recognises them by what is in them, also when they have another name.

### How sure is it?

Every link is marked, and the marks never look the same:

| Mark | Meaning |
|---|---|
| **certain** | read directly from the code |
| **probable** | very likely, for example two programs that use the same topic name |
| **unknown** | could not be followed; listed, never hidden |

Skein finds most links, not all. Code that decides at run time what to call cannot be followed completely by reading it.

## For coding agents

Skein is also an MCP server with twelve tools, so an agent can ask *what breaks if I change this?* before it edits. The extension registers it in the editor. For other agents:

```bash
skein setup          # shows what it would register
skein setup --yes    # does it
```

## In the terminal

<details>
<summary>Install and commands (needs Node.js 22.5 or newer)</summary>

```bash
git clone https://github.com/SharmaJi-1907/skein.git && cd skein
npm install && npm run build
npm install -g .

skein explain path/to/project            # the project in plain words
skein explain some_name path/to/project  # one file, class, function or library
skein impact some_function path/to/project   # what breaks if this changes
skein changes path/to/project            # what changed since you last looked
skein view path/to/project               # the map, in your browser, on this computer only
skein --help                             # everything else
```

The index is one file, `.skein/index.db`, in the project. Set `SKEIN_INDEX_DIR` to keep it elsewhere.

</details>

## Principles

- **Local only.** No server, no telemetry, no network calls.
- **No AI.** A parser gives the same answer every time.
- **Honest.** A sentence on the map is a comment from the code, a fact from the graph, or a guess that says it is one.
- **Read only.** Skein never runs or changes your code.

## More

[What is new](extension/CHANGELOG.md) · [All documents](docs/README.md) · [How to help](CONTRIBUTING.md) · [Report a security problem](SECURITY.md)

[MIT license](LICENSE). The parts made by others are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
