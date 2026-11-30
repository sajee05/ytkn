import { describe, expect, it, vi } from 'vitest';
import { TFile } from 'obsidian';

vi.mock('obsidian', async () => {
	const mod = await import('../mocks/obsidian');
	return mod;
});

import {
	MAX_INLINE_PDF_BYTES,
	classifyContextFile,
	injectContextTextIntoPrompt,
	mergeContextFileRefs,
	resolveContextFilesForProvider,
} from '../../src/generation/contextFiles';
import { ResponseCache } from '../../src/ai/reliability/responseCache';
import type { ContextFileRef } from '../../src/types';

describe('contextFiles', () => {
	it('classifies PDFs, images, and text files, and rejects binary files', () => {
		expect(classifyContextFile('notes.pdf', '')).toEqual({ kind: 'pdf', mimeType: 'application/pdf' });
		expect(classifyContextFile('slide.png', '')).toEqual({ kind: 'image', mimeType: 'image/png' });
		expect(classifyContextFile('syllabus.md', '')).toEqual({ kind: 'text', mimeType: 'text/plain' });

		const binaryBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff]).buffer;
		expect(() => classifyContextFile('archive.zip', 'application/zip', binaryBytes)).toThrow(/Unsupported file/);
	});

	it('sends native PDF inline attachments for Gemini/Anthropic <= 12 MB and extracts text for OpenAI or > 12 MB', async () => {
		const smallPdf: ContextFileRef = {
			id: 'p1',
			name: 'handout.pdf',
			source: 'local',
			mimeType: 'application/pdf',
			sizeBytes: 1024,
			kind: 'pdf',
			base64Data: btoa('%PDF-1.4'),
		};

		const geminiRes = await resolveContextFilesForProvider(null, [smallPdf], 'gemini');
		expect(geminiRes.binaryAttachments).toHaveLength(1);
		expect(geminiRes.binaryAttachments[0]).toMatchObject({ name: 'handout.pdf', kind: 'pdf' });
		expect(geminiRes.textBlocks).toHaveLength(0);

		const extractPdfText = vi.fn(async () => '[Page 1]\nExtracted PDF content');
		const openaiRes = await resolveContextFilesForProvider(null, [smallPdf], 'openai', extractPdfText);
		expect(extractPdfText).toHaveBeenCalledTimes(1);
		expect(openaiRes.binaryAttachments).toHaveLength(0);
		expect(openaiRes.textBlocks).toEqual([
			{ name: 'handout.pdf (extracted text)', content: '[Page 1]\nExtracted PDF content' },
		]);

		const largePdf: ContextFileRef = {
			...smallPdf,
			id: 'p2',
			name: 'big.pdf',
			sizeBytes: MAX_INLINE_PDF_BYTES + 1,
		};
		const largeGeminiRes = await resolveContextFilesForProvider(null, [largePdf], 'gemini', extractPdfText);
		expect(largeGeminiRes.binaryAttachments).toHaveLength(0);
		expect(largeGeminiRes.textBlocks).toHaveLength(1);
		expect(largeGeminiRes.warnings[0]).toContain('inline limit');
	});

	it('reads vault text files and deduplicates merged context lists', async () => {
		const vaultFile = Object.assign(new TFile(), {
			path: 'Refs/notes.md',
			name: 'notes.md',
			extension: 'md',
			stat: { size: 20 },
		});
		const mockApp = {
			vault: {
				getAbstractFileByPath: vi.fn(() => vaultFile),
				cachedRead: vi.fn(async () => 'Vault context text'),
			},
		} as any;

		const ref: ContextFileRef = {
			id: 'v1',
			name: 'notes.md',
			source: 'vault',
			vaultPath: 'Refs/notes.md',
			mimeType: 'text/plain',
			sizeBytes: 20,
			kind: 'text',
		};
		const merged = mergeContextFileRefs([ref], [{ ...ref, id: 'v2' }]);
		expect(merged).toHaveLength(1);

		const resolved = await resolveContextFilesForProvider(mockApp, merged, 'gemini');
		expect(resolved.textBlocks).toEqual([{ name: 'notes.md', content: 'Vault context text' }]);
	});

	it('injects context files before Transcript without changing custom instructions', () => {
		const prompt = 'Custom instruction: keep concise.\n\nTranscript:\nHello world';
		const injected = injectContextTextIntoPrompt(prompt, [{ name: 'doc.txt', content: 'Extra fact' }]);
		expect(injected).toContain('Custom instruction: keep concise.');
		expect(injected.indexOf('Extra fact')).toBeGreaterThan(injected.indexOf('Custom instruction: keep concise.'));
		expect(injected.indexOf('Extra fact')).toBeLessThan(injected.indexOf('Transcript:\nHello world'));
	});

	it('differentiates ResponseCache keys when binary attachments change', () => {
		const base = {
			providerType: 'gemini',
			model: 'gemini-3.8-flash',
			temperature: 0.3,
			prompt: 'same prompt',
		};
		const kNone = ResponseCache.keyFor(base);
		const kPdf1 = ResponseCache.keyFor({
			...base,
			attachments: [{ name: 'a.pdf', mimeType: 'application/pdf', sizeBytes: 10, kind: 'pdf', base64Data: 'AAAA' }],
		});
		const kPdf2 = ResponseCache.keyFor({
			...base,
			attachments: [{ name: 'b.pdf', mimeType: 'application/pdf', sizeBytes: 10, kind: 'pdf', base64Data: 'BBBB' }],
		});
		expect(kNone).not.toBe(kPdf1);
		expect(kPdf1).not.toBe(kPdf2);
	});
});

