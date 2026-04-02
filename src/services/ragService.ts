import { GoogleGenAI } from "@google/genai";
import * as pdfjsLib from "pdfjs-dist";

// Configure pdfjs worker using a robust URL-based import
pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
  "pdfjs-dist/build/pdf.worker.min.mjs",
  import.meta.url
).toString();

export interface Chunk {
  text: string;
  embedding?: number[];
}

export class RAGService {
  private ai: GoogleGenAI;
  private chunks: Chunk[] = [];

  constructor(apiKey: string) {
    this.ai = new GoogleGenAI({ apiKey });
  }

  async processPDF(file: File): Promise<number> {
    try {
      if (file.size > 10 * 1024 * 1024) {
        throw new Error("File size exceeds 10MB limit. Please upload a smaller PDF.");
      }

      const arrayBuffer = await file.arrayBuffer();
      const loadingTask = pdfjsLib.getDocument({ data: arrayBuffer });
      
      const pdf = await loadingTask.promise;
      let fullText = "";

      for (let i = 1; i <= pdf.numPages; i++) {
        try {
          const page = await pdf.getPage(i);
          const textContent = await page.getTextContent();
          const pageText = textContent.items
            .map((item: any) => item.str)
            .join(" ");
          fullText += pageText + "\n";
        } catch (pageErr) {
          console.warn(`Failed to extract text from page ${i}:`, pageErr);
        }
      }

      if (!fullText.trim()) {
        throw new Error("No readable text found in the PDF. It might be an image-only PDF or encrypted.");
      }

      this.chunks = this.splitText(fullText);
      await this.generateEmbeddings();
      return this.chunks.length;
    } catch (err: any) {
      console.error("PDF Processing Error:", err);
      throw new Error(err.message || "An unexpected error occurred while processing the PDF.");
    }
  }

  getChunks(): Chunk[] {
    return this.chunks;
  }

  setChunks(chunks: Chunk[]) {
    this.chunks = chunks;
  }

  private splitText(text: string, chunkSize = 1000, overlap = 200): Chunk[] {
    const chunks: Chunk[] = [];
    let start = 0;

    while (start < text.length) {
      const end = Math.min(start + chunkSize, text.length);
      chunks.push({ text: text.substring(start, end) });
      start += chunkSize - overlap;
    }

    return chunks;
  }

  private async generateEmbeddings() {
    try {
      const texts = this.chunks.map((c) => c.text);
      const batchSize = 100; // Gemini API limit for batch embeddings
      const allEmbeddings: any[] = [];

      for (let i = 0; i < texts.length; i += batchSize) {
        const batch = texts.slice(i, i + batchSize);
        const result = await this.ai.models.embedContent({
          model: "gemini-embedding-2-preview",
          contents: batch,
        });
        
        if (result.embeddings) {
          allEmbeddings.push(...result.embeddings);
        }
      }

      if (allEmbeddings.length === 0) {
        throw new Error("Failed to generate embeddings from the AI model.");
      }

      allEmbeddings.forEach((emb, i) => {
        if (this.chunks[i]) {
          this.chunks[i].embedding = emb.values;
        }
      });
    } catch (err: any) {
      console.error("Embedding Generation Error:", err);
      throw new Error("Failed to generate document embeddings. Please check your API key or network connection.");
    }
  }

  async query(question: string, model: string = "gemini-3-flash-preview"): Promise<string> {
    try {
      if (this.chunks.length === 0) {
        throw new Error("No document context available. Please upload a PDF first.");
      }

      // 1. Embed the question
      let qEmb;
      try {
        const qEmbResult = await this.ai.models.embedContent({
          model: "gemini-embedding-2-preview",
          contents: [question],
        });
        qEmb = qEmbResult.embeddings[0].values;
      } catch (embErr) {
        throw new Error("Failed to process your question. Please check your network connection.");
      }

      // 2. Find top-k relevant chunks (cosine similarity)
      const scoredChunks = this.chunks
        .filter(chunk => chunk.embedding) // Ensure embedding exists
        .map((chunk) => ({
          text: chunk.text,
          score: this.cosineSimilarity(qEmb, chunk.embedding!),
        }))
        .sort((a, b) => b.score - a.score)
        .slice(0, 5);

      if (scoredChunks.length === 0) {
        return "I couldn't find any relevant information in the document to answer your question.";
      }

      const context = scoredChunks.map((c) => c.text).join("\n\n---\n\n");

      // 3. Generate answer with Gemini
      try {
        const response = await this.ai.models.generateContent({
          model: model,
          contents: `
            You are a helpful assistant that answers questions based ONLY on the provided context.
            If the answer is not in the context, say "I don't know based on the document."
            
            Context:
            ${context}
            
            Question: ${question}
          `,
        });

        return response.text || "The AI model returned an empty response.";
      } catch (genErr: any) {
        if (genErr.message?.includes("safety")) {
          return "I cannot answer this question due to safety filters.";
        }
        throw new Error("Failed to generate an answer. The model might be overloaded or your query is too complex.");
      }
    } catch (err: any) {
      console.error("Query Error:", err);
      throw err;
    }
  }

  private cosineSimilarity(vecA: number[], vecB: number[]): number {
    let dotProduct = 0;
    let normA = 0;
    let normB = 0;
    for (let i = 0; i < vecA.length; i++) {
      dotProduct += vecA[i] * vecB[i];
      normA += vecA[i] * vecA[i];
      normB += vecB[i] * vecB[i];
    }
    return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
  }
}
