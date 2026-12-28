# Security

Skein reads code that may be hostile, so problems here matter.

**Please do not open a public issue.** Use [Report a vulnerability](https://github.com/SharmaJi-1907/skein/security/advisories/new) on GitHub. Only the maintainer sees it. If that page is not open to you, open an issue that only says you found a security problem, without any detail, and we will find a private way. Say which version, what happens, and how to repeat it.

The newest release gets fixes.

What counts:

- a project that makes Skein run code, write outside its `.skein` folder, or read files outside the project
- anything that sends data off the computer
- a web page that can reach the local map
- a project that makes Skein hang or use all the memory

The threat model is decision D28 in [docs/decisions.md](docs/decisions.md).
