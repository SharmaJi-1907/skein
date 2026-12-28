# Publishing the extension

How a new version reaches people. Pushing a tag such as `v0.7.0` starts [the release workflow](../.github/workflows/release.yml). It builds the extension, offers it as a download on GitHub, and sends it to the stores that are switched on.

| Store | Editors that search it | Switched on by |
|---|---|---|
| VS Code Marketplace | VS Code | the repository variable `PUBLISH_VSCODE` = `yes` |
| Open VSX | Antigravity, Cursor | the repository variable `PUBLISH_OPENVSX` = `yes` and the secret `OVSX_PAT` |

Each store has to be set up once, by the owner of the accounts. Until then its step is skipped and the download still works.

## VS Code Marketplace, once

1. Sign in at <https://marketplace.visualstudio.com/manage> with a Microsoft account.
2. Create a publisher with the ID `skein-code`. It must match `publisher` in `extension/package.json` and cannot be changed later.
3. On the publisher page open **Trusted Publishing** and create a policy: repository owner `SharmaJi-1907`, repository `skein`, workflow `release.yml`, environment empty. The Marketplace then trusts the workflow, and no password is stored anywhere.
4. On GitHub, under **Settings → Secrets and variables → Actions → Variables**, add `PUBLISH_VSCODE` with the value `yes`.

If the Marketplace refuses the first version because the extension does not exist yet, upload `skein-vscode.vsix` by hand once on the manage page. Later versions go through the workflow.

## Open VSX, once

1. Make an account at <https://accounts.eclipse.org/user/register> and fill in the exact GitHub username.
2. Log in at <https://open-vsx.org> with GitHub. In **Settings → Profile** choose **Log in with Eclipse**, then read and accept the Publisher Agreement.
3. Make an access token at <https://open-vsx.org/user-settings/tokens>. Treat it like a password: it belongs in the GitHub secret below and nowhere else.
4. Create the namespace, once, on your own computer: `npx ovsx create-namespace skein-code -p <token>`
5. On GitHub, under **Settings → Secrets and variables → Actions**, add the secret `OVSX_PAT` with the token, and the variable `PUBLISH_OPENVSX` with the value `yes`.

When the first version is live, Open VSX can also trust the workflow without a token: <https://open-vsx.org/user-settings/trusted-publishers>.

## A new version

1. Set the same version in `package.json`, `extension/package.json`, both lock files, `server.json`, `src/cli/index.ts` and `src/mcp/server.ts`, and describe it in `extension/CHANGELOG.md`.
2. Run every check in [the manual](manual.md), including the two editor suites.
3. Merge to `main`, then push the tag: `git tag v0.7.0 && git push origin v0.7.0`

A version that a store has accepted cannot be replaced. A mistake needs a new version number.

## A store that was set up later

On GitHub open **Actions → Release → Run workflow**, choose the tag of the newest version under **Use workflow from**, and run it. The download stays as it is, and the version goes to every store that is switched on. A store that already has it is left alone.
