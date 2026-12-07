import mammoth from "mammoth";
import { extractText, getDocumentProxy } from "unpdf";

export const MAX_RESUME_BYTES = 10 * 1024 * 1024;

/** Pulls the plain text out of an uploaded resume file (PDF, Word .docx, .txt or .md). */
export async function resumeText(fileName: string, data: Buffer): Promise<string> {
  const ext = fileName.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? "";
  let text: string;
  if (ext === "pdf") {
    try {
      const pdf = await getDocumentProxy(new Uint8Array(data));
      text = (await extractText(pdf, { mergePages: true })).text;
    } catch (e) {
      throw new Error(`Couldn't read this PDF (${(e as Error).message}). It may be damaged or password-protected.`);
    }
  } else if (ext === "docx") {
    try {
      text = (await mammoth.extractRawText({ buffer: data })).value;
    } catch (e) {
      throw new Error(`Couldn't read this Word file (${(e as Error).message}). It may be damaged or not a real .docx.`);
    }
  } else if (ext === "doc") {
    throw new Error("Old Word .doc files aren't supported. Open it in Word and use File → Save As → .docx, then upload that.");
  } else if (ext === "txt" || ext === "md") {
    text = data.toString("utf8");
  } else {
    throw new Error("Upload a PDF, Word (.docx), .txt or .md file.");
  }
  text = text.replace(/\r\n?/g, "\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (!text) throw new Error("No text found in this file. If it's a scanned PDF (an image of text), paste the text instead.");
  return text;
}
