import type { App } from 'obsidian';
import { Notice } from 'obsidian';
import type {
	AIModelProvider,
	AiBinaryAttachment,
	ContextFileRef,
	ModelConfig,
	ReliabilitySettings,
	TranscriptResponse,
} from '../../types';
import type { PromptService } from '../../ai/promptService';
import {
	abortableSleep,
	AiUnavailableError,
	DEFAULT_RELIABILITY_SETTINGS,
	ReliableProvider,
} from '../../ai/reliability/reliableProvider';
import { sharedKeyHealth } from '../../ai/reliability/keyHealth';
import { isAbortError } from '../../queue/progress';
import { classifyAiError, describeAiErrorCause } from '../aiErrorClassifier';
import {
	formatContextTextBlocks,
	injectContextTextIntoPrompt,
	resolveContextFilesForProvider,
	type PdfTextExtractor,
} from '../contextFiles';
import type { NoteInsertionTarget, ProgressState } from '../targets/noteTargets';
import type { GenerationWorkflowContext } from './context';

const MAX_TRANSIENT_CHAIN_CYCLES = 4;
const ESTIMATED_CHARS_PER_TOKEN = 4;

interface ModelChain {
	candidates: ModelConfig[];
	currentIndex: number;
	temperature: number;
	requestTimeoutMs: number;
	reliability?: ReliabilitySettings;
	/** Receives retry/wait status messages (e.g. for the status bar). */
	onStatus?: (message: string) => void;
	/** True when currentIndex advanced due to a transient overload/rate-limit error. */
	fellBackFromTransient?: boolean;
}

export interface AiContentContext {
	chain: ModelChain;
	promptService: PromptService;
}

interface AiContentResult {
	text: string;
	warnings: string[];
}

interface AiContentProgress {
	hasProgressContent: boolean;
	updateProgress(message: string): Promise<void>;
	updateStatus(message: string): void;
}

interface GenerateAiContentInput {
	app?: App;
	extractPdfText?: PdfTextExtractor;
	aiContext: AiContentContext;
	transcript: TranscriptResponse;
	url: string;
	progress: AiContentProgress;
	signal: AbortSignal;
	generateSummary: boolean;
	contextFiles?: ContextFileRef[];
}

async function generateAiContent(input: GenerateAiContentInput): Promise<AiContentResult> {
	return runWithModelChain(
		input.aiContext.chain,
		input.signal,
		(provider, model, extraWarnings) => generateWithModel(provider, model, input, extraWarnings),
		(message) => input.progress.updateStatus(message),
	);
}

export async function generateAiCompletion(
	aiContext: AiContentContext,
	prompt: string,
	signal: AbortSignal,
	contextOptions?: { app?: App; contextFiles?: ContextFileRef[]; extractPdfText?: PdfTextExtractor },
): Promise<AiContentResult> {
	return runWithModelChain(
		aiContext.chain,
		signal,
		async (provider, model, extraWarnings) => {
			if (!contextOptions?.contextFiles?.length) {
				return provider.summarizeVideo(prompt, signal);
			}
			const resolved = await resolveContextFilesForProvider(
				contextOptions.app ?? null,
				contextOptions.contextFiles,
				model.provider.type,
				contextOptions.extractPdfText,
			);
			extraWarnings.push(...resolved.warnings);
			const fullPrompt = resolved.textBlocks.length > 0
				? injectContextTextIntoPrompt(prompt, resolved.textBlocks)
				: prompt;
			return resolved.binaryAttachments.length > 0
				? provider.summarizeVideo(fullPrompt, signal, resolved.binaryAttachments)
				: provider.summarizeVideo(fullPrompt, signal);
		},
		aiContext.chain.onStatus,
	);
}

async function runWithModelChain(
	chain: ModelChain,
	signal: AbortSignal,
	attempt: (provider: AIModelProvider, model: ModelConfig, extraWarnings: string[]) => Promise<string>,
	onStatus?: (message: string) => void,
): Promise<AiContentResult> {
	const warnings: string[] = [];
	const maxRetries = Math.max(0, Math.floor(chain.reliability?.maxRetries ?? DEFAULT_RELIABILITY_SETTINGS.maxRetries));
	const maxWaitMs = Math.max(10_000, (chain.reliability?.maxRateLimitWaitSeconds ?? DEFAULT_RELIABILITY_SETTINGS.maxRateLimitWaitSeconds) * 1000);

	/* If an earlier run hopped away due to a temporary overload, return to primary once its rest expires. */
	if (chain.fellBackFromTransient && chain.currentIndex > 0 && chain.candidates.length > 1) {
		const primary = chain.candidates[0];
		const primaryKey = `${primary.provider.type}:${primary.provider.url ?? ''}:${primary.name}`;
		if (sharedKeyHealth.circuitOpenFor(primaryKey) === 0) {
			chain.currentIndex = 0;
			chain.fellBackFromTransient = false;
		}
	}

	let cycle = 0;
	let shortestTransientWaitMs: number | null = null;
	let noticedTransientError = false;

	for (;;) {
		const model = chain.candidates[chain.currentIndex];
		const extraWarnings: string[] = [];
		try {
			assertModelUsable(model);
			const provider = new ReliableProvider(model, chain.temperature, chain.requestTimeoutMs, {
				...DEFAULT_RELIABILITY_SETTINGS,
				...chain.reliability,
				hasFallback: chain.currentIndex + 1 < chain.candidates.length,
				onStatus: onStatus ?? chain.onStatus,
			});
			const text = await attempt(provider, model, extraWarnings);
			warnings.push(...extraWarnings);
			return { text, warnings };
		} catch (error) {
			warnings.push(...extraWarnings);
			if (isAbortError(error, signal)) {
				throw error;
			}
			if (error instanceof AiUnavailableError) {
				noticedTransientError = true;
				const candidateWait = error.retryAfterMs ?? 30_000;
				shortestTransientWaitMs = shortestTransientWaitMs === null
					? candidateWait
					: Math.min(shortestTransientWaitMs, candidateWait);
			}
			const next = chain.candidates[chain.currentIndex + 1];
			if (!next) {
				if (
					noticedTransientError
					&& maxRetries > 0
					&& chain.candidates.length > 1
					&& cycle < MAX_TRANSIENT_CHAIN_CYCLES
				) {
					const waitMs = Math.min(Math.max(shortestTransientWaitMs ?? 30_000, 5_000), maxWaitMs);
					cycle += 1;
					shortestTransientWaitMs = null;
					noticedTransientError = false;
					chain.currentIndex = 0;
					chain.fellBackFromTransient = false;
					const waitSec = Math.ceil(waitMs / 1000);
					const waitMsg = `All configured models were temporarily busy. Retrying from ${modelLabel(chain.candidates[0])} in ${waitSec}s…`;
					onStatus?.(waitMsg);
					await abortableSleep(waitMs, signal);
					continue;
				}
				throw error;
			}
			chain.currentIndex += 1;
			if (error instanceof AiUnavailableError) {
				chain.fellBackFromTransient = true;
			}
			const message = `${modelLabel(model)} (${model.provider.name}) ${describeAiErrorCause(classifyAiError(error))}. Falling back to ${modelLabel(next)} (${next.provider.name}).`;
			new Notice(message);
			warnings.push(message);
			onStatus?.(`Falling back to ${modelLabel(next)}…`);
		}
	}
}

function modelLabel(model: ModelConfig): string {
	return model.displayName || model.name;
}

function assertModelUsable(model: ModelConfig): void {
	if (!model.provider.apiKey && model.provider.type !== 'openai-compatible') {
		throw Object.assign(
			new Error(`${model.provider.name} requires an API key. Please select an existing Obsidian secret in the plugin settings.`),
			{ status: 401 },
		);
	}
}

async function generateWithModel(
	provider: AIModelProvider,
	model: ModelConfig,
	{ app, extractPdfText, aiContext, transcript, url, progress, signal, generateSummary, contextFiles }: GenerateAiContentInput,
	extraWarnings: string[],
): Promise<string> {
	const resolvedContext = contextFiles && contextFiles.length > 0
		? await resolveContextFilesForProvider(app ?? null, contextFiles, model.provider.type, extractPdfText)
		: null;
	if (resolvedContext?.warnings.length) {
		extraWarnings.push(...resolvedContext.warnings);
	}
	const textBlocks = resolvedContext?.textBlocks ?? [];
	const attachments: AiBinaryAttachment[] | undefined = resolvedContext?.binaryAttachments.length
		? resolvedContext.binaryAttachments
		: undefined;
	const extraContextTokens = textBlocks.length > 0 || attachments
		? Math.ceil(formatContextTextBlocks(textBlocks).length / ESTIMATED_CHARS_PER_TOKEN) + (attachments?.length ?? 0) * 4000
		: 0;

	const chunkOptions = extraContextTokens > 0
		? { model, extraContextTokens }
		: { model };
	const chunks = generateSummary
		? aiContext.promptService.splitTranscript(transcript, url, chunkOptions)
		: aiContext.promptService.splitTranscriptForAddons(transcript, url, chunkOptions);

	const sendPrompt = (rawPrompt: string): Promise<string> => {
		const finalPrompt = textBlocks.length > 0
			? injectContextTextIntoPrompt(rawPrompt, textBlocks)
			: rawPrompt;
		return attachments
			? provider.summarizeVideo(finalPrompt, signal, attachments)
			: provider.summarizeVideo(finalPrompt, signal);
	};

	if (chunks.length <= 1) {
		if (signal.aborted) throw signal.reason;
		if (progress.hasProgressContent) {
			await progress.updateProgress(generateSummary ? 'Generating note content…' : 'Generating AI add-ons…');
		}
		progress.updateStatus(generateSummary ? 'Generating note content…' : 'Generating AI add-ons…');
		return sendPrompt(
			generateSummary
				? aiContext.promptService.buildPrompt(transcript, url)
				: aiContext.promptService.buildAddonsPrompt(transcript, url),
		);
	}

	const chunkSummaries: string[] = [];
	for (const [index, chunk] of chunks.entries()) {
		if (signal.aborted) throw signal.reason;
		if (progress.hasProgressContent) {
			await progress.updateProgress(generateSummary
				? `Summarizing transcript chunk ${index + 1}/${chunks.length}…`
				: `Extracting add-on material ${index + 1}/${chunks.length}…`);
		}
		progress.updateStatus(generateSummary
			? `Summarizing chunk ${index + 1}/${chunks.length}…`
			: `Extracting add-on material ${index + 1}/${chunks.length}…`);
		chunkSummaries.push(
			await sendPrompt(
				generateSummary
					? aiContext.promptService.buildChunkPrompt(transcript, url, chunk, index + 1, chunks.length)
					: aiContext.promptService.buildAddonsChunkPrompt(transcript, url, chunk, index + 1, chunks.length),
			),
		);
	}

	if (signal.aborted) throw signal.reason;
	if (progress.hasProgressContent) {
		await progress.updateProgress(generateSummary ? 'Combining chunk summaries…' : 'Creating AI add-ons…');
	}
	progress.updateStatus(generateSummary ? 'Combining chunk summaries…' : 'Creating AI add-ons…');
	return sendPrompt(
		generateSummary
			? aiContext.promptService.buildSynthesisPrompt(transcript, url, chunkSummaries)
			: aiContext.promptService.buildAddonsSynthesisPrompt(transcript, url, chunkSummaries),
	);
}

export async function generateAiText(
	context: GenerationWorkflowContext,
	aiContext: AiContentContext,
	transcript: TranscriptResponse,
	url: string,
	target: NoteInsertionTarget,
	progressState: ProgressState,
	signal: AbortSignal,
	generateSummary: boolean,
	contextFiles?: ContextFileRef[],
): Promise<AiContentResult> {
	return generateAiContent({
		app: context.app,
		extractPdfText: context.extractPdfText,
		aiContext,
		transcript,
		url,
		progress: {
			hasProgressContent: progressState.hasProgressContent,
			updateProgress: (message) => context.targets.upsertProgressContent(target, url, message),
			updateStatus: (message) => context.onStatusBar(message),
		},
		signal,
		generateSummary,
		contextFiles,
	});
}
