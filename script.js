pdfjsLib.GlobalWorkerOptions.workerSrc =
  "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";

const CHUNK_SIZE = 1000;
const CHUNK_OVERLAP = 150;
const TOP_K = 5;
const STORAGE_KEY = "clarity_rag_store_v1";

let store = { docs: [], chunks: [] };
let history = [];
let busy = false;

const $ = (sel) => document.querySelector(sel);
const dropzone = $("#dropzone");
const fileInput = $("#fileInput");
const docList = $("#docList");
const docEmpty = $("#docEmpty");
const kbStats = $("#kbStats");
const statDocs = $("#statDocs");
const statChunks = $("#statChunks");
const ingestProgress = $("#ingestProgress");
const ingestFill = $("#ingestFill");
const ingestLabel = $("#ingestLabel");
const chatLog = $("#chatLog");
const composerForm = $("#composerForm");
const queryInput = $("#queryInput");
const sendBtn = $("#sendBtn");
const statusPill = $("#statusPill");
const statusText = $("#statusText");
const clearAllBtn = $("#clearAllBtn");

function loadStore() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) store = JSON.parse(raw);
  } catch (e) { store = { docs: [], chunks: [] }; }
}
function saveStore() {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(store)); }
  catch (e) { toast("Local storage full — knowledge base won't persist on reload.", true); }
}

function toast(msg, isError = false) {
  let el = document.querySelector(".toast");
  if (!el) {
    el = document.createElement("div");
    el.className = "toast";
    document.body.appendChild(el);
  }
  el.textContent = msg;
  el.classList.toggle("error", isError);
  el.classList.add("show");
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove("show"), 3200);
}

function setBusy(isBusy, label) {
  busy = isBusy;
  statusPill.classList.toggle("busy", isBusy);
  if (label) statusText.textContent = label;
  updateComposerState();
}

function updateComposerState() {
  const hasChunks = store.chunks.length > 0;
  queryInput.disabled = !hasChunks || busy;
  sendBtn.disabled = !hasChunks || busy;
  if (busy) return;
  statusPill.classList.toggle("ready", hasChunks);
  statusText.textContent = hasChunks
    ? `${store.docs.length} document${store.docs.length === 1 ? "" : "s"} ready`
    : "No documents loaded";
}

function renderDocList() {
  docList.querySelectorAll(".doc-item").forEach((n) => n.remove());
  docEmpty.hidden = store.docs.length > 0;
  kbStats.hidden = store.docs.length === 0;
  statDocs.textContent = store.docs.length;
  statChunks.textContent = store.chunks.length;

  const tpl = $("#docItemTemplate");
  for (const doc of store.docs) {
    const node = tpl.content.cloneNode(true);
    const item = node.querySelector(".doc-item");
    item.dataset.docId = doc.id;
    node.querySelector(".doc-name").textContent = doc.name;
    const n = store.chunks.filter((c) => c.docId === doc.id).length;
    node.querySelector(".doc-sub").textContent = `${n} chunk${n === 1 ? "" : "s"} · ${formatBytes(doc.size)}`;
    node.querySelector(".doc-remove").addEventListener("click", () => removeDoc(doc.id));
    docList.appendChild(node);
  }
  updateComposerState();
}

function formatBytes(b) {
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(1)} MB`;
}

dropzone.addEventListener("dragover", (e) => { e.preventDefault(); dropzone.classList.add("drag-over"); });
dropzone.addEventListener("dragleave", () => dropzone.classList.remove("drag-over"));
dropzone.addEventListener("drop", (e) => {
  e.preventDefault();
  dropzone.classList.remove("drag-over");
  handleFiles(e.dataTransfer.files);
});
fileInput.addEventListener("change", (e) => {
  handleFiles(e.target.files);
  fileInput.value = "";
});

async function handleFiles(fileList) {
  const files = Array.from(fileList);
  if (!files.length) return;
  setBusy(true, "Reading files…");
  ingestProgress.hidden = false;

  for (const file of files) {
    try {
      await ingestFile(file);
    } catch (err) {
      console.error(err);
      toast(`Couldn't process ${file.name}: ${err.message}`, true);
    }
  }

  ingestProgress.hidden = true;
  saveStore();
  renderDocList();
  setBusy(false);
}

async function ingestFile(file) {
  const ext = file.name.split(".").pop().toLowerCase();
  let text = "";

  if (ext === "pdf") {
    ingestLabel.textContent = `Extracting text from ${file.name}…`;
    text = await extractPdfText(file);
  } else if (ext === "txt" || ext === "md") {
    text = await file.text();
  } else {
    throw new Error("Unsupported file type");
  }

  text = text.replace(/\s+/g, " ").trim();
  if (!text) throw new Error("No extractable text found");

  const docId = crypto.randomUUID();
  store.docs.push({ id: docId, name: file.name, size: file.size, addedAt: Date.now() });

  const chunkTexts = chunkText(text, CHUNK_SIZE, CHUNK_OVERLAP);

  ingestLabel.textContent = `Embedding ${chunkTexts.length} chunk${chunkTexts.length === 1 ? "" : "s"} from ${file.name}…`;
  const embeddings = await embedBatch(chunkTexts, (done, total) => {
    const pct = Math.round((done / total) * 100);
    ingestFill.style.width = `${pct}%`;
  });

  chunkTexts.forEach((t, i) => {
    store.chunks.push({
      id: crypto.randomUUID(),
      docId,
      docName: file.name,
      text: t,
      embedding: embeddings[i],
    });
  });
  ingestFill.style.width = "0%";
}

async function extractPdfText(file) {
  const buf = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: buf }).promise;
  let full = "";
  for (let p = 1; p <= pdf.numPages; p++) {
    const page = await pdf.getPage(p);
    const content = await page.getTextContent();
    full += content.items.map((it) => it.str).join(" ") + "\n";
  }
  return full;
}

function chunkText(text, size, overlap) {
  const chunks = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + size, text.length);
    if (end < text.length) {
      const lastSpace = text.lastIndexOf(" ", end);
      if (lastSpace > start + size * 0.5) end = lastSpace;
    }
    chunks.push(text.slice(start, end).trim());
    if (end >= text.length) break;
    start = end - overlap;
  }
  return chunks.filter(Boolean);
}

function removeDoc(docId) {
  store.docs = store.docs.filter((d) => d.id !== docId);
  store.chunks = store.chunks.filter((c) => c.docId !== docId);
  saveStore();
  renderDocList();
}

clearAllBtn.addEventListener("click", () => {
  if (!store.docs.length) return;
  if (!confirm("Remove all documents from the knowledge base?")) return;
  store = { docs: [], chunks: [] };
  history = [];
  saveStore();
  renderDocList();
  chatLog.querySelectorAll(".msg").forEach((n) => n.remove());
});

async function embedBatch(texts, onProgress) {
  const BATCH = 20;
  const out = [];
  for (let i = 0; i < texts.length; i += BATCH) {
    const slice = texts.slice(i, i + BATCH);
    const res = await fetch("/api/embed", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ texts: slice }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `Embedding request failed (${res.status})`);
    }
    const data = await res.json();
    out.push(...data.embeddings);
    if (onProgress) onProgress(out.length, texts.length);
  }
  return out;
}

async function embedOne(text) {
  const [e] = await embedBatch([text]);
  return e;
}

function cosineSim(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) + 1e-8);
}

function retrieve(queryEmbedding, k = TOP_K) {
  const scored = store.chunks.map((c) => ({
    chunk: c,
    score: cosineSim(queryEmbedding, c.embedding),
  }));
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, k);
}

composerForm.addEventListener("submit", (e) => {
  e.preventDefault();
  const q = queryInput.value.trim();
  if (!q || busy) return;
  queryInput.value = "";
  autoResize();
  runQuery(q);
});

queryInput.addEventListener("input", autoResize);
queryInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    composerForm.requestSubmit();
  }
});
function autoResize() {
  queryInput.style.height = "auto";
  queryInput.style.height = Math.min(queryInput.scrollHeight, 140) + "px";
}

function clearWelcome() {
  const w = chatLog.querySelector(".chat-welcome");
  if (w) w.remove();
}

function addUserMessage(text) {
  clearWelcome();
  const node = $("#msgUserTemplate").content.cloneNode(true);
  node.querySelector(".msg-bubble").textContent = text;
  chatLog.appendChild(node);
  scrollToBottom();
}

function addAssistantMessage() {
  const node = $("#msgAssistantTemplate").content.cloneNode(true);
  const msg = node.querySelector(".msg-assistant");
  chatLog.appendChild(node);
  scrollToBottom();
  return chatLog.lastElementChild;
}

function scrollToBottom() {
  chatLog.scrollTop = chatLog.scrollHeight;
}

async function runQuery(question) {
  addUserMessage(question);
  const assistantEl = addAssistantMessage();
  const bubble = assistantEl.querySelector(".msg-bubble");
  const sourcesBlock = assistantEl.querySelector(".sources-block");
  const sourcesList = assistantEl.querySelector(".sources-list");
  const sourcesToggle = assistantEl.querySelector(".sources-toggle");
  sourcesToggle.addEventListener("click", () => sourcesBlock.classList.toggle("open"));

  bubble.innerHTML = '<span class="msg-typing"><span></span><span></span><span></span></span>';

  setBusy(true, "Retrieving context…");

  try {
    const qEmbedding = await embedOne(question);
    const results = retrieve(qEmbedding, TOP_K);

    sourcesList.innerHTML = "";
    results.forEach((r, i) => {
      const item = document.createElement("div");
      item.className = "source-item";
      item.innerHTML = `
        <div class="source-num">${i + 1}</div>
        <div class="source-body">
          <div class="source-file">${escapeHtml(r.chunk.docName)}</div>
          <div class="source-snippet">${escapeHtml(truncate(r.chunk.text, 220))}</div>
        </div>`;
      sourcesList.appendChild(item);
    });
    sourcesBlock.hidden = false;

    const contextBlock = results
      .map((r, i) => `[${i + 1}] (Source: ${r.chunk.docName})\n${r.chunk.text}`)
      .join("\n\n");

    const systemInstruction = {
      parts: [{
        text: `You are Clarity, a precise research assistant. Answer the user's question using ONLY the numbered context blocks below, which were retrieved from their uploaded documents. Cite claims inline using bracketed numbers like [1] or [2] that match the context block numbers. If the context does not contain the answer, say so plainly rather than guessing. Be concise and direct.

CONTEXT:
${contextBlock}`
      }]
    };

    const contents = [
      ...history.map((h) => ({ role: h.role, parts: [{ text: h.text }] })),
      { role: "user", parts: [{ text: question }] },
    ];

    setBusy(true, "Generating answer…");
    bubble.innerHTML = "";
    let fullText = "";

    await streamChat(contents, systemInstruction, (delta) => {
      fullText += delta;
      bubble.innerHTML = renderMarkdownLite(fullText);
      scrollToBottom();
    });

    history.push({ role: "user", text: question });
    history.push({ role: "model", text: fullText });
    if (history.length > 12) history = history.slice(-12);

  } catch (err) {
    console.error(err);
    bubble.innerHTML = `<span style="color:#f87171">Something went wrong: ${escapeHtml(err.message)}</span>`;
    toast(err.message, true);
  } finally {
    setBusy(false);
    scrollToBottom();
  }
}

async function streamChat(contents, systemInstruction, onDelta) {
  const res = await fetch("/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ contents, systemInstruction }),
  });

  if (!res.ok || !res.body) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || `Chat request failed (${res.status})`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop();
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      try {
        const json = JSON.parse(payload);
        if (json.error) throw new Error(json.error.message || json.error);
        const text = json.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
        if (text) onDelta(text);
      } catch (e) {
        if (e.message && !e.message.includes("JSON")) throw e;
      }
    }
  }
}

function renderMarkdownLite(text) {
  const blocks = text.split(/\n{2,}/);

  const htmlBlocks = blocks.map((block) => {
    const lines = block.split("\n").filter((l) => l.trim() !== "");

    const isBulletList = lines.length && lines.every((l) => /^\s*[-*]\s+/.test(l));
    const isNumberedList = lines.length && lines.every((l) => /^\s*\d+\.\s+/.test(l));

    if (isBulletList) {
      const items = lines.map((l) => `<li>${inlineFormat(l.replace(/^\s*[-*]\s+/, ""))}</li>`).join("");
      return `<ul>${items}</ul>`;
    }
    if (isNumberedList) {
      const items = lines.map((l) => `<li>${inlineFormat(l.replace(/^\s*\d+\.\s+/, ""))}</li>`).join("");
      return `<ol>${items}</ol>`;
    }

    const headingMatch = block.match(/^(#{1,4})\s+(.*)$/);
    if (headingMatch) {
      const level = Math.min(headingMatch[1].length + 3, 6);
      return `<h${level}>${inlineFormat(headingMatch[2])}</h${level}>`;
    }

    const withBreaks = lines.map((l) => inlineFormat(l)).join("<br>");
    return `<p>${withBreaks}</p>`;
  });

  return htmlBlocks.join("");
}

function inlineFormat(line) {
  let html = escapeHtml(line);
  html = html.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
  html = html.replace(/(?<!\*)\*([^*]+)\*(?!\*)/g, "<em>$1</em>");
  html = html.replace(/`([^`]+)`/g, "<code>$1</code>");
  html = html.replace(/\[(\d+)\]/g, '<span class="cite">[$1]</span>');
  return html;
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function truncate(s, n) {
  return s.length > n ? s.slice(0, n).trim() + "…" : s;
}

loadStore();
renderDocList();
updateComposerState();
