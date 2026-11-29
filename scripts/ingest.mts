// Builds (or rebuilds, if the corpus / chunker / embedder changed) the pgvector index.
// Runs before every build (prebuild) so production never re-indexes on a live request
// (a cold re-index on a small serverless CPU can exceed the function time limit).
// Without DATABASE_URL it just builds the in-memory index and exits.
import { getStore } from "../lib/server/rag/store";
const s = await getStore();
console.log(s.info());
process.exit(0);
