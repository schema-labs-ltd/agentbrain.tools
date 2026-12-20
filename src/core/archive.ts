import { zipSync } from "fflate";
import { readingPages } from "./reader.js";
import { extensionFor } from "./images.js";
import { checkArchiveSize, type BrainStore } from "./store.js";

// The number keeps even identical titles distinct. Only a short ASCII hint comes from the title.
function filename(index: number, title: string): string {
  const slug = title.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 48).replace(/^-|-$/g, "");
  return String(index + 1).padStart(3, "0") + (slug ? "-" + slug : "");
}

function label(title: string): string {
  return title.replace(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/gu, " ");
}

function archive() {
  const entries: Record<string, Uint8Array> = Object.create(null);
  const encoder = new TextEncoder();
  let bytes = 0;
  function add(path: string, content: string | Uint8Array): string {
    const data = typeof content === "string" ? encoder.encode(content) : content;
    bytes += data.byteLength;
    checkArchiveSize(bytes, 0); // Include the index and manifest in the final size.
    entries[path] = data;
    return path;
  }

  // Raster files are already compressed. Keep downloads simple and bound the
  // amount of CPU work on the server while packaging the files.
  return { add, finish: () => zipSync(entries, { level: 0 }) };
}

export function historyArchive(snapshot: ReturnType<BrainStore["historySnapshot"]>): Uint8Array {
  const { add, finish } = archive();
  const index = [
    "Document history", snapshot.reference, "document:" + snapshot.documentId,
    "Saved " + snapshot.exportedAt, "",
    "Retained revisions only. Images stay linked. See manifest.json for metadata.",
    "Keep this copy private. Closing the task does not delete it.", "",
  ];
  const revisions = snapshot.revisions.map(({ source, ...item }) => {
    const path = add(`r${item.revision}.md`, source);
    index.push(`${path}   ${label(item.title)} (revision ${item.revision})`,
      `  ${item.at}   ${label(item.kind)} by ${label(item.clientName ?? "Unnamed client")}`);
    if (item.summary) index.push("  " + label(item.summary));
    index.push("");
    return { ...item, path };
  });
  add("index.txt", index.join("\n"));
  add("manifest.json", JSON.stringify({ format: "agentbrain-document-history/1", ...snapshot, revisions }, null, 2) + "\n");
  return finish();
}

/** Package the saved snapshot without fetching image URLs or rewriting the owner's Markdown. */
export function taskArchive({ snapshot, files }: ReturnType<BrainStore["archiveSnapshot"]>, reader = false): Uint8Array {
  const { add, finish } = archive();
  const { reference, project, title, description, createdAt, exportedAt, finalCursor: cursor } = snapshot;
  const index = [
    label(title ?? "Untitled task"),
    "Project: " + label(project.name),
    reference,
    `Saved ${exportedAt} at cursor ${cursor}`,
    "",
    "Current files only. See manifest.json for IDs and metadata.",
    "Keep this copy private. Closing the task does not delete it.",
    "",
    `Documents (${snapshot.documents.length})`,
  ];
  const documents = snapshot.documents.map(({ markdown, ...doc }, i) => {
    const path = add(`documents/${filename(i, doc.title)}.md`, markdown);
    index.push(`${path}   document:${doc.id}   ${label(doc.title)} (revision ${doc.revision})`);
    return { ...doc, path };
  });
  index.push("", `Images (${snapshot.images.length})`);
  const images = snapshot.images.map(({ url: _publicUrl, ...image }, i) => {
    const path = add(`images/${filename(i, image.title)}.${extensionFor(image.mimeType)}`, files[i]!);
    index.push(`${path}   image:${image.id}   ${label(image.title)} (revision ${image.revision})`);
    return { ...image, path };
  });
  index.push("", `Requests (${snapshot.requests.length})`);
  const requests = snapshot.requests.map((request, i) => {
    const { id, title, to, deliverTo, status, revision, createdAt, updatedAt, details, result } = request;
    const name = "requests/" + filename(i, title);
    const path = add(name + ".md", details);
    const resultPath = result === null ? null : add(name + "-result.md", result);
    index.push(`${path}   request:${id}   [${status}] ${label(title)} for ${label(to)} (revision ${revision})`);
    if (resultPath) index.push(`  Result: ${resultPath}   request:${id}#result`);
    return { id, title, to, deliverTo, status, revision, createdAt, updatedAt, path, resultPath };
  });
  const manifest = { format: "agentbrain-archive/1", reference, project, title, description, createdAt, exportedAt, cursor, documents, images, requests };
  add("index.txt", index.join("\n") + "\n");
  add("manifest.json", JSON.stringify(manifest, null, 2) + "\n");
  if (reader) readingPages(snapshot, images, add);
  return finish();
}
