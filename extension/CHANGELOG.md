# Changelog

## 0.7.0

- **What happens inside a function.** Double-click a function to read its steps in simple sentences, in order, with the line of code under each. "If", "otherwise", loops and failures are shown as ways to go. Click a step to see where its values come from and which later steps rely on it. A step that runs another of your functions leads inside that one.
- Robot code is told in its own words: sending on a topic, listening to one, timers, services.
- A switch at the top goes between **What happens inside** and **What is around it**.
- A new icon.
- Functions opened before an update of Skein no longer show up empty in the expert view.
- The tour closes when you go somewhere else.

## 0.6.0

- Only your code: folders written by a build are left out whatever they are called. ROS `install/` and `devel/`, CMake build folders, renamed Python environments, and the output folders of many other tools no longer hide the real code.
- A **Libraries** button at the top left hides or shows the code made by others, in both looks. Skein remembers it.
- Links that no import shows: ROS launch files to the programs, settings, robot models and other launch files they name; `package.json`, `pyproject.toml` and `setup.py` commands, Dockerfiles, compose files, web pages, Makefiles, shell scripts and CI files to the files they start or load.
- ROS topics: `cmd_vel` and `/cmd_vel` are one topic, and a topic name that comes from a parameter uses its default.
- Links between folders that are only probable are now drawn as "probably", like links between files.
- C and C++: a blank at the end of a `#define NAME` line no longer hides the include or function on the next line.
- In a ROS package, the `scripts` folder is part of the main code.

## 0.5.0

- A second look for the simple map: **Town map**. Your code is one district, code made by others is another one, and links are streets on the ground. Switch between **Blocks** and **Town map** at the top left; Skein remembers your choice for every panel.
- In a small panel the search box shares a row with the buttons.

## 0.4.1

- "What changed" tells for sure who used code that was removed, also when a whole Python file is gone, when another function has the same name, and for shared values. It no longer mixes up names that only look alike.
- "I have looked at this" clears only what the list showed; a rebuilt index keeps the point of comparison.
- "What could break?" on a file marks the functions inside other files. "See it step by step" opens the steps. Functions inside functions can be opened.
- Guesses from names say so everywhere. Files that could not be read say so.
- Values in credential files are never stored.

## 0.4.0

- The panel opens on a simple 3D map for people who did not write the code: a few labelled blocks at a time, each explained in plain words, with a tour, "What could break?" and "What changed". The full graph is under **… → Expert view**.
- New commands: **Skein: What Changed, and What Can It Break?** and **Skein: Explain This Code** (also on right-click). The status bar shows how many files changed since you last looked.
- Files written by coding agents or other programs are noticed without an editor save (`skein.indexOnSave` covers both).
- Security: `skein.nodePath` and `skein.enginePath` are read from user settings only (a workspace's `.vscode/settings.json` can no longer choose what the extension runs) and must be absolute paths to an existing file (`.mjs`/`.js` for the engine); anything else is logged and the bundled engine or automatic runtime discovery is used.

## 0.2.0

- Tested inside VS Code 1.147, Cursor 3.22.7 and Antigravity 1.107 (isolated profiles, packaged extension).
- The graph panel is restored after a window reload; without WebGL the graph explains why it cannot draw.
- Impact and Re-index act on the code editor you were in even when focus is in the Output panel; "Show Log" no longer takes keyboard focus.
- The engine ships as one bundled file (plus the tree-sitter runtime and grammars) instead of about 2,600 copied files.
- Zero-setup runtime: uses the editor's own runtime when it supports `node:sqlite`, else finds Node.js 22.5+ on PATH or in common version managers, else says exactly what to install.
- The engine is restarted after a crash; indexing shows progress, can be cancelled and is incremental on save. Multi-root workspaces: one index per folder.
- CodeLens with dependents, an Impact view and an Entry points and facts view in a new activity-bar container.
- The graph follows the cursor and opens the source of a clicked node. The webview validates every message.
- Language-server tier: call edges from the editor's language servers, and symbols for languages Skein cannot parse.
- MCP registration for VS Code agent mode and Cursor; a setup page for Antigravity and other agents.
- New icon.

## 0.1.0

- First package (never run inside an editor).
