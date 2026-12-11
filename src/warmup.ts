// Downloads and caches the local embedding model once (about 25 MB).
import { createEmbedder } from "./embeddings.js";
const e = createEmbedder("local");
const [v] = await e.embedMany(["warm up"]);
console.log(`embedding model ready (${v.length} dimensions)`);
