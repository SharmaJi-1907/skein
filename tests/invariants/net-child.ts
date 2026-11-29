import { indexWorkspace } from "../../src/application/index.js";
const [root, indexFile] = process.argv.slice(2);
const rep = await indexWorkspace(root!, { reset: true, indexFile: indexFile! });
process.stdout.write(JSON.stringify({ nodes: rep.counts.nodes, edges: rep.counts.edges }));
