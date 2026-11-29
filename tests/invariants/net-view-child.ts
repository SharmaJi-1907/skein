// The viewer server (skein view), started under net-blocker.cjs by security-no-network.test.ts. Prints its URL on stdout.
import { serveViewer } from "../../src/cli/serve.js";
await serveViewer(process.argv[2]!, { port: 0, open: false, log: (s) => process.stdout.write(s + "\n") });
process.exit(0);
