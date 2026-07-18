# Clarity RAG

A retrieval-augmented generation app for asking questions over your own documents (PDF, TXT, MD). Same dark-purple glass interface as Clarity AI / Clarity JPG. Static frontend + two tiny serverless functions, deployed on Vercel.

**Live demo:** _https://tda-gen-agentic-ai-week5.vercel.app/_

---

## How it works (pipeline)

```
Upload file(s)
      │
      ▼
Text extraction        PDF → pdf.js (client-side) · TXT/MD → read directly
      │
      ▼
Chunking                ~1000 chars/chunk, 150-char overlap, snapped to
                         word boundaries (script.js: chunkText)
      │
      ▼
Embedding                each chunk → POST /api/embed → Gemini
                         text-embedding-004 (batched, 20 chunks/request)
      │
      ▼
Vector store             in-memory array of {text, docName, embedding},
                         persisted to localStorage so the KB survives reloads
      │
      ▼
Query                    user question → embedded the same way
      │
      ▼
Retrieval                cosine similarity against every stored chunk,
                         top 5 by score (script.js: retrieve / cosineSim)
      │
      ▼
Grounded generation       retrieved chunks are numbered and injected into a
                         system instruction → POST /api/chat → Gemini
                         2.0 Flash, streamed back over SSE
      │
      ▼
Answer + citations        inline [1] [2] markers in the answer map to a
                         collapsible "Sources" panel showing the exact
                         chunk + source file used
```

## Why these choices

- **Embedding model — Gemini `text-embedding-004`.** Same provider as generation, so one API key covers the whole pipeline. 768-dim vectors, batchable, cheap enough to embed a whole document on upload.
- **Vector database — in-memory cosine similarity + localStorage.** No external vector DB (Chroma/FAISS/Pinecone) is running; for a knowledge base sized for a demo (a handful of documents, low thousands of chunks), a linear scan over JS arrays is fast enough and keeps the app a single static deploy with no database to provision. Swapping in Chroma/FAISS later is a drop-in replacement for `retrieve()`.
- **Generation model — Gemini `gemini-2.0-flash`.** Fast, cheap, streams well, good instruction-following for "answer only from this context."
- **API key never touches the browser.** Both `/api/embed` and `/api/chat` are Vercel serverless functions that read `GEMINI_API_KEY` from the environment and proxy the request. The client only ever talks to `/api/*`.
- **Conversation memory.** The last 12 turns are kept in `history` and included in every request, so follow-up questions ("what about the second one?") resolve correctly.
- **Streaming.** `/api/chat` calls Gemini's `streamGenerateContent?alt=sse` and pipes the raw SSE stream straight through; the client parses it incrementally so the answer types out live instead of appearing all at once.

## Features

- Multi-format ingestion: PDF (via pdf.js), TXT, MD
- Multiple documents, queried together (multi-document retrieval)
- Per-document delete + "clear all", with live chunk/doc counts
- Grounded answers with inline numbered citations linked to a sources panel
- Conversation memory across turns
- Streaming responses
- Persistent knowledge base (localStorage) — survives page reloads without re-embedding

## Project structure

```
clarity-rag/
├── index.html        UI shell
├── style.css          Clarity purple glassmorphism theme
├── script.js          chunking, embedding calls, retrieval, chat, rendering
├── api/
│   ├── embed.js       proxies Gemini batchEmbedContents
│   └── chat.js        proxies Gemini streamGenerateContent (SSE passthrough)
└── package.json
```

## Running locally / deploying

1. Install the [Vercel CLI](https://vercel.com/docs/cli): `npm i -g vercel`
2. From this folder: `vercel dev` (local) or `vercel` (deploy)
3. In the Vercel project settings → **Environment Variables**, add:
   - `GEMINI_API_KEY` — your Google AI Studio key ([aistudio.google.com/apikey](https://aistudio.google.com/apikey))
4. Redeploy after adding the env var so the functions pick it up.

No build step, no framework — it's plain HTML/CSS/JS served statically, with the two files under `api/` auto-detected by Vercel as serverless functions.

## Limitations / not built for scale

- Vector search is linear (O(n) per query) — fine for a demo KB, not for thousands of documents.
- The KB lives in the browser's localStorage, so it's per-browser, not shared across devices or users. Adding real auth + a hosted vector DB (Chroma/Pinecone/Supabase pgvector) would be the natural next step for multi-user document management.
- PDF extraction is text-layer only — scanned/image PDFs need OCR first.
