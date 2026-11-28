// Builds (or rebuilds, if the corpus / chunker / embedder changed) the pgvector index.
// The app also does this lazily on first request, so this is optional.
import { getStore } from "../lib/server/rag/store";
const s = await getStore();
console.log(s.info());
process.exit(0);
