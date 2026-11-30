import type { App } from 'obsidian';
import { Modal, Setting, setIcon } from 'obsidian';
import type { QueuedRun, RunQueueService } from '../../queue/runQueueService';
import type { CollectionItemStatus, QueueRunResult } from '../../types';
import { createCard } from '../shared/cards';

const MAX_VISIBLE_HISTORY = 10;
type QueueStatus = QueueRunResult['outcome'] | 'queued' | 'running';

interface QueueSubItem {
	key: string;
	position: number;
	title: string;
	status: CollectionItemStatus;
	stage?: string;
	reason?: string;
	canCancel: boolean;
}

export class QueueModal extends Modal {
	private offListener?: () => void;
	private expandedRunIds = new Set<string>();

	constructor(app: App, private readonly runQueue: RunQueueService) {
		super(app);
	}

	onOpen(): void {
		this.offListener = this.runQueue.on(() => this.render());
		this.render();
	}

	onClose(): void {
		this.offListener?.();
		this.contentEl.empty();
	}

	private render(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass('ytkn-queue-modal');
		contentEl.setAttribute('aria-labelledby', 'ytkn-queue-modal-title');

		const snap = this.runQueue.getSnapshot();
		this.renderHeader(contentEl, snap.current !== null, snap.queued.length, snap.history.length);
		const hasWork = snap.current !== null || snap.queued.length > 0;
		if (hasWork) {
			this.renderQueueActions(contentEl);
		}

		if (snap.current) {
			createCard(contentEl, 'Active', (body) => {
				this.renderActiveRun(body, snap.current!);
			});
		}

		if (snap.queued.length > 0) {
			createCard(contentEl, `Queued (${snap.queued.length})`, (body) => {
				for (const run of snap.queued) {
					this.renderQueuedRun(body, run);
				}
			});
		}

		if (snap.history.length > 0) {
			createCard(contentEl, `Recent results (${snap.history.length})`, (body) => {
				const entries = snap.history.slice(-MAX_VISIBLE_HISTORY).reverse();
				for (const entry of entries) {
					this.renderHistoryEntry(body, entry);
				}
				if (snap.history.length > MAX_VISIBLE_HISTORY) {
					body.createEl('p', {
						cls: 'ytkn-queue-modal__history-note',
						text: `Showing the ${MAX_VISIBLE_HISTORY} most recent results.`,
					});
				}
			});
		}

		if (!snap.current && snap.queued.length === 0 && snap.history.length === 0) {
			const empty = contentEl.createDiv({ cls: 'ytkn-queue-modal__empty' });
			const icon = empty.createSpan({ cls: 'ytkn-queue-modal__empty-icon' });
			setIcon(icon, 'circle-check-big');
			empty.createEl('h3', { text: 'Queue is clear' });
			empty.createEl('p', { text: 'New generation runs will appear here.' });
		}

	}

	private renderQueueActions(container: HTMLElement): void {
		const controls = container.createDiv({ cls: 'ytkn-queue-modal__controls' });
		new Setting(controls)
			.addButton((btn) =>
				btn.setButtonText('Cancel all runs')
					.setDestructive()
					.onClick(() => {
						this.runQueue.cancelAll();
					}),
			);
	}

	private renderHeader(
		container: HTMLElement,
		hasActiveRun: boolean,
		queuedCount: number,
		historyCount: number,
	): void {
		const header = container.createDiv({ cls: 'ytkn-queue-modal__header ytkn-brand-header' });
		const mark = header.createDiv({ cls: 'ytkn-brand-mark' });
		mark.setAttribute('aria-hidden', 'true');
		setIcon(mark, 'play');
		const copy = header.createDiv({ cls: 'ytkn-queue-modal__header-copy' });
		copy.createEl('h2', {
			attr: { id: 'ytkn-queue-modal-title' },
			cls: 'ytkn-brand-title ytkn-queue-modal__title',
			text: 'Generation queue',
		});
		const activeText = hasActiveRun ? '1 active' : 'No active runs';
		const queuedText = `${queuedCount} queued`;
		const recentText = `${historyCount} recent`;
		copy.createEl('p', {
			attr: { 'aria-live': 'polite' },
			cls: 'ytkn-queue-modal__summary',
			text: `${activeText}, ${queuedText}, ${recentText}`,
		});
	}

	private renderActiveRun(container: HTMLElement, run: QueuedRun): void {
		const subItems: QueueSubItem[] | undefined = run.collectionItems?.map((item) => ({
			key: item.key,
			position: item.position,
			title: item.title,
			status: item.status,
			stage: item.stage,
			reason: item.reason,
			canCancel: item.status === 'queued' || item.status === 'running',
		}));
		this.renderRunRow(container, {
			runId: run.id,
			title: run.displayTitle,
			status: 'running',
			subItems,
			onCancel: () => this.runQueue.cancelRun(run.id),
			onCancelItem: (itemKey) => this.runQueue.cancelCollectionItem(run.id, itemKey),
		});
	}

	private renderQueuedRun(container: HTMLElement, run: QueuedRun): void {
		const subItems: QueueSubItem[] | undefined = run.collectionItems?.map((item) => ({
			key: item.key,
			position: item.position,
			title: item.title,
			status: item.status,
			stage: item.stage,
			reason: item.reason,
			canCancel: item.status === 'queued',
		}));
		this.renderRunRow(container, {
			runId: run.id,
			title: run.displayTitle,
			status: 'queued',
			subItems,
			onCancel: () => this.runQueue.cancelRun(run.id),
			onCancelItem: (itemKey) => this.runQueue.cancelCollectionItem(run.id, itemKey),
		});
	}

	private renderHistoryEntry(container: HTMLElement, entry: QueueRunResult): void {
		const subItems: QueueSubItem[] | undefined = entry.kind !== 'video' && entry.entries.length > 0
			? entry.entries.map((item) => ({
				key: `${item.position}:${item.url}`,
				position: item.position,
				title: item.title,
				status: item.outcome,
				reason: item.reason,
				canCancel: false,
			}))
			: undefined;
		this.renderRunRow(container, {
			runId: entry.runId,
			title: entry.displayTitle,
			status: entry.outcome,
			reason: entry.reason,
			subItems,
		});
	}

	private renderRunRow(
		container: HTMLElement,
		opts: {
			runId: string;
			title: string;
			status: QueueStatus;
			reason?: string;
			subItems?: QueueSubItem[];
			onCancel?: () => void;
			onCancelItem?: (itemKey: string) => void;
		},
	): void {
		const { runId, title, status, reason, subItems, onCancel, onCancelItem } = opts;
		const hasSubItems = Boolean(subItems && subItems.length > 0);
		const isExpanded = hasSubItems && this.expandedRunIds.has(runId);

		const group = container.createDiv({ cls: 'ytkn-queue-modal__run-group' });
		const row = group.createDiv({ cls: 'ytkn-queue-modal__row' });

		if (hasSubItems) {
			const expandBtn = row.createEl('button', {
				attr: {
					type: 'button',
					'aria-expanded': String(isExpanded),
					'aria-label': `${isExpanded ? 'Collapse' : 'Expand'} videos for ${title}`,
				},
				cls: 'ytkn-queue-modal__expand-btn',
			});
			setIcon(expandBtn, isExpanded ? 'chevron-down' : 'chevron-right');
			expandBtn.addEventListener('click', () => {
				if (this.expandedRunIds.has(runId)) {
					this.expandedRunIds.delete(runId);
				} else {
					this.expandedRunIds.add(runId);
				}
				this.render();
			});
		}

		const info = row.createDiv({ cls: 'ytkn-queue-modal__row-info' });
		info.createSpan({
			attr: { title },
			text: title,
			cls: 'ytkn-queue-modal__run-title',
		});
		if (hasSubItems && subItems) {
			info.createSpan({
				text: summarizeSubItems(subItems),
				cls: 'ytkn-queue-modal__sub-summary',
			});
		}
		if (reason && status !== 'completed') {
			info.createSpan({ text: reason, cls: 'ytkn-queue-modal__reason' });
		}
		const actions = row.createDiv({ cls: 'ytkn-queue-modal__row-actions' });
		const badgeText = status.charAt(0).toUpperCase() + status.slice(1);
		actions.createSpan({
			attr: { 'aria-label': `Status: ${badgeText}` },
			text: badgeText,
			cls: `ytkn-queue__badge ytkn-queue__badge--${status}`,
		});
		if (onCancel) {
			const cancelButton = actions.createEl('button', {
				attr: { 'aria-label': `Cancel ${title}`, type: 'button' },
				text: 'Cancel',
				cls: 'ytkn-queue-modal__cancel-btn',
			});
			cancelButton.addEventListener('click', onCancel);
		}

		if (isExpanded && subItems) {
			const sublist = group.createDiv({ cls: 'ytkn-queue-modal__sublist' });
			for (const item of subItems) {
				this.renderSubItemRow(sublist, item, onCancelItem);
			}
		}
	}

	private renderSubItemRow(
		container: HTMLElement,
		item: QueueSubItem,
		onCancelItem?: (itemKey: string) => void,
	): void {
		const subRow = container.createDiv({ cls: 'ytkn-queue-modal__subrow' });
		const info = subRow.createDiv({ cls: 'ytkn-queue-modal__row-info' });
		const label = `${item.position}. ${item.title}`;
		info.createSpan({
			attr: { title: label },
			text: label,
			cls: 'ytkn-queue-modal__subrow-title',
		});
		const detail = item.status === 'running' ? item.stage : item.status !== 'completed' ? item.reason : undefined;
		if (detail) {
			info.createSpan({ text: detail, cls: 'ytkn-queue-modal__reason' });
		}
		const actions = subRow.createDiv({ cls: 'ytkn-queue-modal__row-actions' });
		const badgeText = item.status.charAt(0).toUpperCase() + item.status.slice(1);
		actions.createSpan({
			attr: { 'aria-label': `Status: ${badgeText}` },
			text: badgeText,
			cls: `ytkn-queue__badge ytkn-queue__badge--${item.status}`,
		});
		if (item.canCancel && onCancelItem) {
			const cancelBtn = actions.createEl('button', {
				attr: { 'aria-label': `Cancel ${item.title}`, type: 'button' },
				text: 'Cancel',
				cls: 'ytkn-queue-modal__cancel-btn ytkn-queue-modal__sub-cancel-btn',
			});
			cancelBtn.addEventListener('click', () => onCancelItem(item.key));
		}
	}
}

function summarizeSubItems(items: QueueSubItem[]): string {
	const total = items.length;
	const completed = items.filter((i) => i.status === 'completed').length;
	const failed = items.filter((i) => i.status === 'failed').length;
	const skipped = items.filter((i) => i.status === 'skipped').length;
	const canceled = items.filter((i) => i.status === 'canceled').length;
	const running = items.filter((i) => i.status === 'running').length;
	const parts = [`${total} video${total === 1 ? '' : 's'}`];
	if (completed > 0) parts.push(`${completed} done`);
	if (running > 0) parts.push(`${running} running`);
	if (failed > 0) parts.push(`${failed} failed`);
	if (skipped > 0) parts.push(`${skipped} skipped`);
	if (canceled > 0) parts.push(`${canceled} canceled`);
	return parts.join(' · ');
}
