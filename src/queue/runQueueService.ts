import type {
	BatchReport,
	GenerationOptions,
	QueuedCollectionItem,
	QueueRunOutcome,
	QueueRunResult,
	ReportLocation,
} from '../types';
import { createJobId, getErrorMessage } from '../utils';
import { classifyVideoContentType, extractPlaylistId, extractChannelRef } from '../youtube/urls';
import { CollectionItemCanceledError, isAbortError } from './progress';
import { log } from '../logging/logger';

type QueuedRunKind = 'video' | 'playlist' | 'channel';

export interface QueuedRunInsertionTargetRef {
	filePath: string;
	mode: 'replace-range' | 'append-end';
	fromOffset?: number;
	toOffset?: number;
	expectedContent?: string;
	createdByPlugin: boolean;
}

export interface QueuedRun {
	id: string;
	ordinal: number;
	batchId: string;
	url: string;
	kind: QueuedRunKind;
	displayTitle: string;
	options: GenerationOptions;
	initialTargetRef: QueuedRunInsertionTargetRef | null;
	collectionItems?: QueuedCollectionItem[];
}

export interface RunExecutionControls {
	setCollectionItems(items: QueuedCollectionItem[]): void;
	startCollectionItem(itemKey: string): AbortSignal | null;
	updateCollectionItem(itemKey: string, patch: Partial<QueuedCollectionItem>): void;
	finishCollectionItem(itemKey: string, patch: Partial<QueuedCollectionItem>): void;
}

export interface BatchTargetPolicy {
	kind: 'editor-append-sequential' | 'editor-replace-range-first' | 'folder';
	resolve(runIndex: number): QueuedRunInsertionTargetRef | null;
}

interface BatchReportPolicy {
	include: boolean;
	location: ReportLocation;
}

export interface RunBatch {
	batchId: string;
	reportPolicy: BatchReportPolicy;
	runIds: string[];
	results: QueueRunResult[];
	finalized: boolean;
}

interface BatchUrlInput {
	url: string;
	kind: QueuedRunKind;
}

export interface BatchEnqueueInput {
	urls: BatchUrlInput[];
	options: GenerationOptions;
	targetPolicy: BatchTargetPolicy;
	reportPolicy: BatchReportPolicy;
}

export type RunQueueEvent =
	| { type: 'enqueued'; run: QueuedRun }
	| { type: 'started'; run: QueuedRun }
	| { type: 'title-resolved'; run: QueuedRun }
	| { type: 'collection-updated'; runId: string }
	| { type: 'finished'; run: QueuedRun }
	| { type: 'removed'; runId: string }
	| { type: 'cleared' };

type RunQueueListener = (event: RunQueueEvent) => void;

export interface RunWorker {
	executeRun(run: QueuedRun, signal: AbortSignal, controls?: RunExecutionControls): Promise<QueueRunResult>;
	resolveTitle(run: QueuedRun, signal: AbortSignal): Promise<string>;
	persistBatchReport(batch: RunBatch, report: BatchReport): Promise<void>;
	onBatchFinalized?(batch: RunBatch): void;
	onBatchReportError?(batch: RunBatch, error: unknown): void;
}

let _ordinalCounter = 0;

function nextOrdinal(): number {
	return ++_ordinalCounter;
}

function buildUrlFallbackTitle(run: QueuedRun): string {
	const channelRef = run.kind === 'channel' ? extractChannelRef(run.url) : null;
	const urlLabel = channelRef?.value ?? run.url.split('/').pop() ?? run.url;
	return `#${run.ordinal} · ${run.kind}:${urlLabel}`;
}

function buildCanceledEntry(run: QueuedRun): QueueRunResult {
	if (run.kind === 'channel') {
		return {
			kind: 'channel',
			runId: run.id,
			batchId: run.batchId,
			ordinal: run.ordinal,
			url: run.url,
			displayTitle: run.displayTitle,
			channelTitle: run.displayTitle,
			channelUrl: run.url,
			contentTypes: run.options.channelContentTypes ?? [],
			outcome: 'canceled',
			entries: [],
		};
	}
	if (run.kind === 'playlist') {
		return {
			kind: 'playlist',
			runId: run.id,
			batchId: run.batchId,
			ordinal: run.ordinal,
			url: run.url,
			displayTitle: run.displayTitle,
			playlistTitle: run.displayTitle,
			playlistUrl: run.url,
			outcome: 'canceled',
			entries: [],
		};
	}
	return {
		kind: 'video',
		runId: run.id,
		batchId: run.batchId,
		ordinal: run.ordinal,
		url: run.url,
		displayTitle: run.displayTitle,
		contentType: classifyVideoContentType(run.url),
		outcome: 'canceled',
		reason: 'Removed from queue.',
	};
}

function buildErrorEntry(run: QueuedRun, error: unknown, signal: AbortSignal): QueueRunResult {
	const outcome: QueueRunOutcome = isAbortError(error, signal) ? 'canceled' : 'failed';
	const reason = getErrorMessage(error);
	if (run.kind === 'channel') {
		return {
			kind: 'channel',
			runId: run.id,
			batchId: run.batchId,
			ordinal: run.ordinal,
			url: run.url,
			displayTitle: run.displayTitle,
			channelTitle: run.displayTitle,
			channelUrl: run.url,
			contentTypes: run.options.channelContentTypes ?? [],
			outcome,
			reason,
			entries: [],
		};
	}
	if (run.kind === 'playlist') {
		return {
			kind: 'playlist',
			runId: run.id,
			batchId: run.batchId,
			ordinal: run.ordinal,
			url: run.url,
			displayTitle: run.displayTitle,
			playlistTitle: run.displayTitle,
			playlistUrl: run.url,
			outcome,
			reason,
			entries: [],
		};
	}
	return {
		kind: 'video',
		runId: run.id,
		batchId: run.batchId,
		ordinal: run.ordinal,
		url: run.url,
		displayTitle: run.displayTitle,
		contentType: classifyVideoContentType(run.url),
		outcome,
		reason,
	};
}

export class RunQueueService {
	private readonly queue: QueuedRun[] = [];
	private readonly batches = new Map<string, RunBatch>();
	private readonly history: QueueRunResult[] = [];
	private readonly listeners = new Set<RunQueueListener>();
	private readonly canceledCollectionItemKeys = new Map<string, Set<string>>();
	private current: { run: QueuedRun; controller: AbortController } | null = null;
	private activeCollectionItem: { runId: string; itemKey: string; controller: AbortController; detachParentAbort: () => void } | null = null;
	private workerActive = false;

	constructor(private readonly worker: RunWorker) { }

	on(listener: RunQueueListener): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private emit(event: RunQueueEvent): void {
		for (const listener of this.listeners) {
			listener(event);
		}
	}

	getSnapshot(): {
		current: QueuedRun | null;
		queued: QueuedRun[];
		history: QueueRunResult[];
	} {
		return {
			current: this.current?.run ?? null,
			queued: this.queue.slice(this.current ? 1 : 0),
			history: this.history.slice(),
		};
	}

	enqueueBatch(input: BatchEnqueueInput): RunBatch {
		const batchId = createJobId();
		const batch: RunBatch = {
			batchId,
			reportPolicy: input.reportPolicy,
			runIds: [],
			results: [],
			finalized: false,
		};
		this.batches.set(batchId, batch);

		for (let i = 0; i < input.urls.length; i++) {
			const { url, kind } = input.urls[i];
			const id = createJobId();
			const ordinal = nextOrdinal();
			const options = structuredClone(input.options);
			const preselected = kind === 'playlist'
				? (() => {
					const playlistId = extractPlaylistId(url);
					return playlistId ? options.preselectedPlaylistEntries?.[playlistId] : undefined;
				})()
				: undefined;
			const run: QueuedRun = {
				id,
				ordinal,
				batchId,
				url,
				kind,
				displayTitle: '',
				options,
				initialTargetRef: input.targetPolicy.resolve(i),
				...(preselected?.length
					? {
						collectionItems: preselected.map((entry) => ({
							key: entry.videoId || `${entry.position}:${entry.url}`,
							videoId: entry.videoId,
							title: entry.title,
							url: entry.url,
							position: entry.position,
							status: 'queued' as const,
						})),
					}
					: {}),
			};
			run.displayTitle = buildUrlFallbackTitle(run);
			batch.runIds.push(id);
			this.queue.push(run);
			this.emit({ type: 'enqueued', run });
			this.startTitleResolution(run);
		}

		this.kickWorker();
		return batch;
	}

	private startTitleResolution(run: QueuedRun): void {
		const signal = AbortSignal.timeout(8000);
		Promise.resolve()
			.then(async () => {
				if (signal.aborted) return;
				const title = await this.worker.resolveTitle(run, signal);
				if (signal.aborted) return;
				run.displayTitle = `#${run.ordinal} · ${title}`;
				this.emit({ type: 'title-resolved', run });
			})
			.catch(() => {
			});
	}

	cancelRun(runId: string): void {
		if (this.current?.run.id === runId) {
			this.current.controller.abort(new Error('Generation canceled by user.'));
			return;
		}
		const idx = this.queue.findIndex((r) => r.id === runId);
		if (idx < 0) return;
		const [removed] = this.queue.splice(idx, 1);
		this.canceledCollectionItemKeys.delete(runId);
		const entry = buildCanceledEntry(removed);
		this.pushHistory(entry);
		const batch = this.batches.get(removed.batchId);
		if (batch) {
			batch.results.push(entry);
			if (this.allRunsTerminal(batch)) {
				void this.finalizeBatch(batch);
			}
		}
		this.emit({ type: 'removed', runId });
	}

	cancelCollectionItem(runId: string, itemKey: string): void {
		const run = this.current?.run.id === runId
			? this.current.run
			: this.queue.find((candidate) => candidate.id === runId);
		if (!run) {
			return;
		}

		let canceledSet = this.canceledCollectionItemKeys.get(runId);
		if (!canceledSet) {
			canceledSet = new Set();
			this.canceledCollectionItemKeys.set(runId, canceledSet);
		}
		canceledSet.add(itemKey);

		if (this.activeCollectionItem?.runId === runId && this.activeCollectionItem.itemKey === itemKey) {
			this.activeCollectionItem.controller.abort(new CollectionItemCanceledError());
			return;
		}

		const item = run.collectionItems?.find((candidate) => candidate.key === itemKey);
		if (item && item.status === 'queued') {
			item.status = 'canceled';
			item.stage = undefined;
			item.reason = 'Canceled by user.';
			this.emit({ type: 'collection-updated', runId });
		}
	}

	cancelAll(): void {
		const toCancel = this.current
			? this.queue.slice(1)
			: this.queue.slice();

		for (const run of toCancel) {
			this.canceledCollectionItemKeys.delete(run.id);
			const entry = buildCanceledEntry(run);
			this.pushHistory(entry);
			const batch = this.batches.get(run.batchId);
			if (batch) {
				batch.results.push(entry);
			}
		}

		this.queue.splice(this.current ? 1 : 0);

		if (this.current) {
			this.current.controller.abort(new Error('Generation canceled by user.'));
		}

		for (const batch of this.batches.values()) {
			if (!batch.finalized && this.allRunsTerminal(batch)) {
				void this.finalizeBatch(batch);
			}
		}

		this.emit({ type: 'cleared' });
	}

	private kickWorker(): void {
		if (this.workerActive) return;
		this.workerActive = true;
		queueMicrotask(() => void this.workerLoop());
	}

	private async workerLoop(): Promise<void> {
		try {
			while (this.queue.length > 0) {
				const run = this.queue[0];
				const controller = new AbortController();
				this.current = { run, controller };
				this.emit({ type: 'started', run });

				let entry: QueueRunResult;
				try {
					const controls = this.createExecutionControls(run, controller.signal);
					entry = await this.worker.executeRun(run, controller.signal, controls);
				} catch (error) {
					entry = buildErrorEntry(run, error, controller.signal);
				} finally {
					this.clearActiveCollectionItem();
					this.canceledCollectionItemKeys.delete(run.id);
				}

				this.queue.shift();
				this.current = null;

				this.pushHistory(entry);
				const batch = this.batches.get(run.batchId);
				if (batch) {
					batch.results.push(entry);
					if (this.allRunsTerminal(batch)) {
						await this.finalizeBatch(batch);
					}
				}

				this.emit({ type: 'finished', run });
			}
		} finally {
			this.workerActive = false;
		}
	}

	private clearActiveCollectionItem(): void {
		if (!this.activeCollectionItem) {
			return;
		}
		this.activeCollectionItem.detachParentAbort();
		this.activeCollectionItem = null;
	}

	private createExecutionControls(run: QueuedRun, parentSignal: AbortSignal): RunExecutionControls {
		return {
			setCollectionItems: (items: QueuedCollectionItem[]) => {
				const canceledSet = this.canceledCollectionItemKeys.get(run.id);
				run.collectionItems = items.map((item) => (
					canceledSet?.has(item.key)
						? { ...item, status: 'canceled', stage: undefined, reason: 'Canceled by user.' }
						: { ...item }
				));
				this.emit({ type: 'collection-updated', runId: run.id });
			},
			startCollectionItem: (itemKey: string): AbortSignal | null => {
				this.clearActiveCollectionItem();
				if (parentSignal.aborted) {
					return null;
				}
				const canceledSet = this.canceledCollectionItemKeys.get(run.id);
				const item = run.collectionItems?.find((candidate) => candidate.key === itemKey);
				if (canceledSet?.has(itemKey)) {
					if (item) {
						item.status = 'canceled';
						item.stage = undefined;
						item.reason = 'Canceled by user.';
						this.emit({ type: 'collection-updated', runId: run.id });
					}
					return null;
				}

				const itemController = new AbortController();
				const onParentAbort = (): void => {
					itemController.abort(parentSignal.reason);
				};
				parentSignal.addEventListener('abort', onParentAbort, { once: true });
				this.activeCollectionItem = {
					runId: run.id,
					itemKey,
					controller: itemController,
					detachParentAbort: () => parentSignal.removeEventListener('abort', onParentAbort),
				};

				if (item) {
					item.status = 'running';
					item.reason = undefined;
					this.emit({ type: 'collection-updated', runId: run.id });
				}
				return itemController.signal;
			},
			updateCollectionItem: (itemKey: string, patch: Partial<QueuedCollectionItem>) => {
				const item = run.collectionItems?.find((candidate) => candidate.key === itemKey);
				if (!item) return;
				Object.assign(item, patch);
				this.emit({ type: 'collection-updated', runId: run.id });
			},
			finishCollectionItem: (itemKey: string, patch: Partial<QueuedCollectionItem>) => {
				if (this.activeCollectionItem?.runId === run.id && this.activeCollectionItem.itemKey === itemKey) {
					this.clearActiveCollectionItem();
				}
				const item = run.collectionItems?.find((candidate) => candidate.key === itemKey);
				if (!item) return;
				Object.assign(item, patch, { stage: undefined });
				this.emit({ type: 'collection-updated', runId: run.id });
			},
		};
	}

	private allRunsTerminal(batch: RunBatch): boolean {
		return batch.runIds.every((id) => {
			if (this.current?.run.id === id) return false;
			const inQueue = this.queue.some((r) => r.id === id);
			return !inQueue;
		});
	}

	private async finalizeBatch(batch: RunBatch): Promise<void> {
		if (batch.finalized) return;
		batch.finalized = true;
		try {
			try {
				this.worker.onBatchFinalized?.(batch);
			} catch (error) {
				log.error('Batch finalization callback failed:', error);
			}

			const report: BatchReport = { batchId: batch.batchId, entries: batch.results };
			if (batch.reportPolicy.include) {
				try {
					await this.worker.persistBatchReport(batch, report);
				} catch (error) {
					try {
						this.worker.onBatchReportError?.(batch, error);
					} catch (notificationError) {
						log.error('Batch report error callback failed:', notificationError);
					}
				}
			}
		} finally {
			this.batches.delete(batch.batchId);
		}
	}

	private pushHistory(entry: QueueRunResult): void {
		this.history.push(entry);
		if (this.history.length > 50) {
			this.history.shift();
		}
	}
}

export function buildFolderTargetPolicy(): BatchTargetPolicy {
	return {
		kind: 'folder',
		resolve: () => null,
	};
}

export function buildEditorAppendSequentialPolicy(filePath: string): BatchTargetPolicy {
	return {
		kind: 'editor-append-sequential',
		resolve: (): QueuedRunInsertionTargetRef => ({
			filePath,
			mode: 'append-end',
			createdByPlugin: false,
		}),
	};
}

export function buildEditorReplaceRangeFirstPolicy(
	ref: QueuedRunInsertionTargetRef,
): BatchTargetPolicy {
	return {
		kind: 'editor-replace-range-first',
		resolve: (runIndex: number) => (runIndex === 0 ? ref : null),
	};
}
