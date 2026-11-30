import type { App } from 'obsidian';
import { loadPdfJs, TFile } from 'obsidian';
import type {
	AiBinaryAttachment,
	ContextFileKind,
	ContextFileRef,
	ProviderType,
} from '../types';
import { createJobId } from '../utils';

export const MAX_INLINE_PDF_BYTES = 12 * 1024 * 1024;
export const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_TEXT_FILE_BYTES = 2 * 1024 * 1024;

const IMAGE_MIME_BY_EXT: Record<string, string> = {
	png: 'image/png',
	jpg: 'image/jpeg',
	jpeg: 'image/jpeg',
	webp: 'image/webp',
	gif: 'image/gif',
};

const TEXT_EXTENSIONS = new Set([
	'md', 'markdown', 'txt', 'csv', 'tsv', 'json', 'jsonl', 'yaml', 'yml', 'xml',
	'html', 'htm', 'srt', 'vtt', 'tex', 'log', 'ini', 'toml', 'conf', 'cfg', 'env',
	'py', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'java', 'c', 'cpp', 'h', 'hpp',
	'cs', 'go', 'rs', 'rb', 'php', 'sh', 'bash', 'zsh', 'ps1', 'sql', 'r', 'css',
	'scss', 'less', 'svg', 'org', 'rst', 'adoc',
]);

export interface ContextTextBlock {
	name: string;
	content: string;
}

export interface ResolvedContextPayload {
	textBlocks: ContextTextBlock[];
	binaryAttachments: AiBinaryAttachment[];
	warnings: string[];
}

export type PdfTextExtractor = (bytes: ArrayBuffer) => Promise<string>;

function extensionOf(fileName: string): string {
	const idx = fileName.lastIndexOf('.');
	return idx >= 0 ? fileName.slice(idx + 1).toLowerCase() : '';
}

export function isSupportedVaultContextFile(file: TFile): boolean {
	const ext = file.extension.toLowerCase();
	return ext === 'pdf' || ext in IMAGE_MIME_BY_EXT || TEXT_EXTENSIONS.has(ext);
}

export function classifyContextFile(
	fileName: string,
	mimeType: string,
	bytes?: ArrayBuffer,
): { kind: ContextFileKind; mimeType: string } {
	const ext = extensionOf(fileName);
	if (ext === 'pdf' || mimeType === 'application/pdf') {
		return { kind: 'pdf', mimeType: 'application/pdf' };
	}
	if (ext in IMAGE_MIME_BY_EXT) {
		return { kind: 'image', mimeType: IMAGE_MIME_BY_EXT[ext] };
	}
	if (mimeType.startsWith('image/') && Object.values(IMAGE_MIME_BY_EXT).includes(mimeType)) {
		return { kind: 'image', mimeType };
	}
	if (TEXT_EXTENSIONS.has(ext) || mimeType.startsWith('text/')) {
		return { kind: 'text', mimeType: mimeType || 'text/plain' };
	}
	if (bytes && isLikelyUtf8Text(bytes)) {
		return { kind: 'text', mimeType: 'text/plain' };
	}
	throw new Error(`Unsupported file "${fileName}". Attach PDF, image (PNG/JPG/WebP/GIF), or text/Markdown files.`);
}

export function isLikelyUtf8Text(bytes: ArrayBuffer): boolean {
	const view = new Uint8Array(bytes);
	const sampleLen = Math.min(view.length, 8192);
	for (let i = 0; i < sampleLen; i++) {
		if (view[i] === 0) {
			return false;
		}
	}
	try {
		const decoded = new TextDecoder('utf-8', { fatal: true }).decode(view.slice(0, sampleLen));
		return !decoded.includes('\uFFFD');
	} catch {
		return false;
	}
}

export function arrayBufferToBase64(buffer: ArrayBuffer): string {
	const bytes = new Uint8Array(buffer);
	const chunkSize = 0x8000;
	const parts: string[] = [];
	for (let i = 0; i < bytes.length; i += chunkSize) {
		const slice = bytes.subarray(i, i + chunkSize);
		parts.push(String.fromCharCode(...slice));
	}
	return btoa(parts.join(''));
}

export async function buildContextFileRefFromVaultFile(app: App, file: TFile): Promise<ContextFileRef> {
	const ext = file.extension.toLowerCase();
	const sizeBytes = file.stat.size;
	const { kind, mimeType } = classifyContextFile(file.name, ext === 'pdf' ? 'application/pdf' : '');

	if (kind === 'text') {
		if (sizeBytes > MAX_TEXT_FILE_BYTES) {
			throw new Error(`Text file "${file.name}" exceeds the ${formatFileSize(MAX_TEXT_FILE_BYTES)} limit.`);
		}
		const content = await app.vault.cachedRead(file);
		return {
			id: createJobId(),
			name: file.name,
			source: 'vault',
			vaultPath: file.path,
			mimeType,
			sizeBytes,
			kind,
			textContent: content,
		};
	}

	if (kind === 'image' && sizeBytes > MAX_INLINE_IMAGE_BYTES) {
		throw new Error(`Image "${file.name}" exceeds the ${formatFileSize(MAX_INLINE_IMAGE_BYTES)} limit.`);
	}

	return {
		id: createJobId(),
		name: file.name,
		source: 'vault',
		vaultPath: file.path,
		mimeType,
		sizeBytes,
		kind,
	};
}

export async function buildContextFileRefFromLocalFile(file: File): Promise<ContextFileRef> {
	const bytes = await file.arrayBuffer();
	const { kind, mimeType } = classifyContextFile(file.name, file.type, bytes);

	if (kind === 'text') {
		if (bytes.byteLength > MAX_TEXT_FILE_BYTES) {
			throw new Error(`Text file "${file.name}" exceeds the ${formatFileSize(MAX_TEXT_FILE_BYTES)} limit.`);
		}
		const textContent = new TextDecoder('utf-8').decode(bytes);
		return {
			id: createJobId(),
			name: file.name,
			source: 'local',
			mimeType,
			sizeBytes: bytes.byteLength,
			kind,
			textContent,
		};
	}

	if (kind === 'image' && bytes.byteLength > MAX_INLINE_IMAGE_BYTES) {
		throw new Error(`Image "${file.name}" exceeds the ${formatFileSize(MAX_INLINE_IMAGE_BYTES)} limit.`);
	}

	return {
		id: createJobId(),
		name: file.name,
		source: 'local',
		mimeType,
		sizeBytes: bytes.byteLength,
		kind,
		base64Data: arrayBufferToBase64(bytes),
	};
}

export function mergeContextFileRefs(...lists: Array<ContextFileRef[] | undefined>): ContextFileRef[] {
	const merged: ContextFileRef[] = [];
	const seen = new Set<string>();
	for (const list of lists) {
		for (const item of list ?? []) {
			const dedupeKey = item.source === 'vault' && item.vaultPath
				? `vault:${item.vaultPath}`
				: `local:${item.name}:${item.sizeBytes}:${item.kind}`;
			if (seen.has(dedupeKey)) continue;
			seen.add(dedupeKey);
			merged.push(item);
		}
	}
	return merged;
}

export function formatFileSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export async function extractPdfTextWithObsidian(bytes: ArrayBuffer): Promise<string> {
	const pdfjs = (await loadPdfJs()) as {
		getDocument(src: { data: Uint8Array }): {
			promise: Promise<{
				numPages: number;
				getPage(pageNum: number): Promise<{
					getTextContent(): Promise<{ items: Array<{ str?: string }> }>;
				}>;
			}>;
		};
	};
	const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes) }).promise;
	const pages: string[] = [];
	for (let pageNum = 1; pageNum <= doc.numPages; pageNum++) {
		const page = await doc.getPage(pageNum);
		const content = await page.getTextContent();
		const text = content.items
			.map((item) => item.str ?? '')
			.join(' ')
			.replace(/\s+/g, ' ')
			.trim();
		if (text) {
			pages.push(`[Page ${pageNum}]\n${text}`);
		}
	}
	return pages.join('\n\n');
}

function base64ToArrayBuffer(base64: string): ArrayBuffer {
	const binary = atob(base64);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) {
		bytes[i] = binary.charCodeAt(i);
	}
	return bytes.buffer;
}

async function readBinaryPayload(
	app: App | null,
	ref: ContextFileRef,
): Promise<{ bytes?: ArrayBuffer; base64Data: string }> {
	if (ref.base64Data) {
		return { base64Data: ref.base64Data };
	}
	if (ref.source === 'vault' && ref.vaultPath && app) {
		const abstract = app.vault.getAbstractFileByPath(ref.vaultPath);
		if (!(abstract instanceof TFile)) {
			throw new Error(`Context file not found in vault: ${ref.vaultPath}`);
		}
		const bytes = await app.vault.readBinary(abstract);
		return { bytes, base64Data: arrayBufferToBase64(bytes) };
	}
	throw new Error(`Missing data for context file "${ref.name}".`);
}

async function readTextPayload(app: App | null, ref: ContextFileRef): Promise<string> {
	if (typeof ref.textContent === 'string') {
		return ref.textContent;
	}
	if (ref.source === 'vault' && ref.vaultPath && app) {
		const abstract = app.vault.getAbstractFileByPath(ref.vaultPath);
		if (!(abstract instanceof TFile)) {
			throw new Error(`Context file not found in vault: ${ref.vaultPath}`);
		}
		return app.vault.cachedRead(abstract);
	}
	throw new Error(`Missing text content for context file "${ref.name}".`);
}

export async function resolveContextFilesForProvider(
	app: App | null,
	refs: ContextFileRef[] | undefined,
	providerType: ProviderType,
	extractPdfText: PdfTextExtractor = extractPdfTextWithObsidian,
): Promise<ResolvedContextPayload> {
	const textBlocks: ContextTextBlock[] = [];
	const binaryAttachments: AiBinaryAttachment[] = [];
	const warnings: string[] = [];

	for (const ref of refs ?? []) {
		if (ref.kind === 'text') {
			const content = await readTextPayload(app, ref);
			if (content.trim()) {
				textBlocks.push({ name: ref.name, content });
			}
			continue;
		}

		const payload = await readBinaryPayload(app, ref);
		if (ref.kind === 'image') {
			binaryAttachments.push({
				name: ref.name,
				mimeType: ref.mimeType,
				base64Data: payload.base64Data,
				sizeBytes: ref.sizeBytes,
				kind: 'image',
			});
			continue;
		}

		const supportsNativePdf = providerType === 'gemini' || providerType === 'anthropic';
		if (supportsNativePdf && ref.sizeBytes <= MAX_INLINE_PDF_BYTES) {
			binaryAttachments.push({
				name: ref.name,
				mimeType: 'application/pdf',
				base64Data: payload.base64Data,
				sizeBytes: ref.sizeBytes,
				kind: 'pdf',
			});
			continue;
		}

		const pdfBytes = payload.bytes ?? base64ToArrayBuffer(payload.base64Data);
		const extracted = await extractPdfText(pdfBytes);
		if (!extracted.trim()) {
			throw new Error(
				`Could not extract text from "${ref.name}". Scanned PDFs over ${formatFileSize(MAX_INLINE_PDF_BYTES)} or on OpenAI-compatible models require selectable text.`,
			);
		}
		if (supportsNativePdf && ref.sizeBytes > MAX_INLINE_PDF_BYTES) {
			warnings.push(`"${ref.name}" exceeded ${formatFileSize(MAX_INLINE_PDF_BYTES)} inline limit; sent extracted PDF text instead.`);
		}
		textBlocks.push({ name: `${ref.name} (extracted text)`, content: extracted });
	}

	return { textBlocks, binaryAttachments, warnings };
}

export function formatContextTextBlocks(blocks: ContextTextBlock[]): string {
	if (blocks.length === 0) {
		return '';
	}
	const sections = blocks.map(
		(block) => `--- File: ${block.name} ---\n${block.content.trim()}\n--- End of ${block.name} ---`,
	);
	return `Reference context files (use alongside the transcript while following all instructions above):\n\n${sections.join('\n\n')}`;
}

export function injectContextTextIntoPrompt(prompt: string, blocks: ContextTextBlock[]): string {
	const contextSection = formatContextTextBlocks(blocks);
	if (!contextSection) {
		return prompt;
	}
	const markers = ['\n\nTranscript:\n', '\n\nTranscript chunk:\n', '\n\nChunk summaries:\n', '\n\nChunk notes:\n'];
	for (const marker of markers) {
		const idx = prompt.lastIndexOf(marker);
		if (idx >= 0) {
			return `${prompt.slice(0, idx)}\n\n${contextSection}${prompt.slice(idx)}`;
		}
	}
	return `${prompt}\n\n${contextSection}`;
}
