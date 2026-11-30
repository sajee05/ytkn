import type { App } from 'obsidian';
import { Modal, Notice, Setting } from 'obsidian';
import type { ContextFileRef } from '../../types';
import { mergeContextFileRefs } from '../../generation/contextFiles';
import {
	pickLocalContextFiles,
	pickVaultContextFile,
	renderContextFileChips,
} from '../shared/contextFilesControl';

export interface PlaylistPickerEntry {
	videoId: string;
	title: string;
	position: number;
	/** A note for this video already exists in the vault. */
	processed: boolean;
	/** A local transcript file was found for this video. */
	hasLocalTranscript: boolean;
}

export interface PlaylistPickerSelection {
	selectedIds: string[];
	perVideoContextFiles: Record<string, ContextFileRef[]>;
}

export interface PlaylistPickerOptions {
	allowContextFiles?: boolean;
	sharedContextFilesCount?: number;
}

interface PickerRow {
	entry: PlaylistPickerEntry;
	checkbox: HTMLInputElement;
	rowEl: HTMLElement;
}

/**
 * Lets the user choose which playlist videos to process and optionally attach per-video context files.
 * Videos that already have a note are unchecked by default, so re-running a playlist only spends AI
 * requests on new videos.
 */
export class PlaylistPickerModal extends Modal {
	private rows: PickerRow[] = [];
	private perVideoFiles = new Map<string, ContextFileRef[]>();
	private confirmButtonEl?: HTMLButtonElement;
	private settled = false;

	constructor(
		app: App,
		private playlistTitle: string,
		private entries: PlaylistPickerEntry[],
		private onDone: (selection: PlaylistPickerSelection | null) => void,
		private pickerOptions: PlaylistPickerOptions = {},
	) {
		super(app);
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass('ytkn-playlist-picker');
		this.setTitle(`Select videos: ${this.playlistTitle}`);

		const allowContextFiles = this.pickerOptions.allowContextFiles ?? true;
		const sharedCount = this.pickerOptions.sharedContextFilesCount ?? 0;
		const processedCount = this.entries.filter((entry) => entry.processed).length;
		const localCount = this.entries.filter((entry) => entry.hasLocalTranscript).length;
		const summaryParts = [`${this.entries.length} videos`];
		if (processedCount) summaryParts.push(`${processedCount} already have notes`);
		if (localCount) summaryParts.push(`${localCount} have local transcripts`);
		if (sharedCount > 0) {
			summaryParts.push(`${sharedCount} shared context file${sharedCount === 1 ? '' : 's'} attached`);
		}
		contentEl.createEl('p', { text: summaryParts.join(' · '), cls: 'ytkn-playlist-picker__summary' });

		const toolbar = new Setting(contentEl)
			.addSearch((search) => search
				.setPlaceholder('Filter videos…')
				.onChange((value) => this.applyFilter(value)))
			.addButton((button) => button
				.setButtonText('All')
				.onClick(() => this.setVisibleChecked(() => true)))
			.addButton((button) => button
				.setButtonText('None')
				.onClick(() => this.setVisibleChecked(() => false)))
			.addButton((button) => button
				.setButtonText('Only new')
				.onClick(() => this.setVisibleChecked((entry) => !entry.processed)));
		toolbar.settingEl.addClass('ytkn-playlist-picker__toolbar');

		const listEl = contentEl.createDiv({ cls: 'ytkn-playlist-picker__list' });
		for (const entry of this.entries) {
			const itemEl = listEl.createDiv({ cls: 'ytkn-playlist-picker__item' });
			const rowEl = itemEl.createDiv({ cls: 'ytkn-playlist-picker__row' });
			const labelEl = rowEl.createEl('label', { cls: 'ytkn-playlist-picker__label' });
			const checkbox = labelEl.createEl('input', { type: 'checkbox' });
			checkbox.checked = !entry.processed;
			checkbox.addEventListener('change', () => this.updateConfirmLabel());
			labelEl.createSpan({ text: `${entry.position}.`, cls: 'ytkn-playlist-picker__position' });
			labelEl.createSpan({ text: entry.title, cls: 'ytkn-playlist-picker__title' });
			if (entry.processed) {
				itemEl.addClass('is-processed');
				labelEl.createSpan({ text: 'Has note', cls: 'ytkn-playlist-picker__badge' });
			}
			if (entry.hasLocalTranscript) {
				labelEl.createSpan({ text: 'Local transcript', cls: 'ytkn-playlist-picker__badge ytkn-playlist-picker__badge--local' });
			}

			if (allowContextFiles) {
				const chipsEl = itemEl.createDiv({ cls: 'ytkn-playlist-picker__chips' });
				const refreshChips = (): void => {
					const current = this.perVideoFiles.get(entry.videoId) ?? [];
					renderContextFileChips(chipsEl, current, (id) => {
						const next = (this.perVideoFiles.get(entry.videoId) ?? []).filter((f) => f.id !== id);
						if (next.length > 0) {
							this.perVideoFiles.set(entry.videoId, next);
						} else {
							this.perVideoFiles.delete(entry.videoId);
						}
						refreshChips();
					}, true);
				};
				refreshChips();

				const fileActions = rowEl.createDiv({ cls: 'ytkn-playlist-picker__file-actions' });
				const vaultBtn = fileActions.createEl('button', {
					attr: { type: 'button', title: `Attach vault file to ${entry.title}` },
					text: '+ vault',
					cls: 'ytkn-playlist-picker__file-btn',
				});
				vaultBtn.addEventListener('click', () => {
					void pickVaultContextFile(this.app).then((ref) => {
						if (!ref) return;
						const merged = mergeContextFileRefs(this.perVideoFiles.get(entry.videoId), [ref]);
						this.perVideoFiles.set(entry.videoId, merged);
						refreshChips();
					});
				});

				const localBtn = fileActions.createEl('button', {
					attr: { type: 'button', title: `Attach file from computer to ${entry.title}` },
					text: '+ file',
					cls: 'ytkn-playlist-picker__file-btn',
				});
				localBtn.addEventListener('click', () => {
					void pickLocalContextFiles().then((refs) => {
						if (refs.length === 0) return;
						const merged = mergeContextFileRefs(this.perVideoFiles.get(entry.videoId), refs);
						this.perVideoFiles.set(entry.videoId, merged);
						refreshChips();
					});
				});
			}

			this.rows.push({ entry, checkbox, rowEl: itemEl });
		}

		new Setting(contentEl)
			.addButton((button) => button
				.setButtonText('Cancel')
				.onClick(() => this.finish(null)))
			.addButton((button) => {
				this.confirmButtonEl = button.buttonEl;
				button
					.setCta()
					.onClick(() => {
						const selected = this.rows.filter((row) => row.checkbox.checked).map((row) => row.entry.videoId);
						if (selected.length === 0) {
							new Notice('No videos selected.');
							return;
						}
						const selectedSet = new Set(selected);
						const perVideoContextFiles: Record<string, ContextFileRef[]> = {};
						for (const [videoId, files] of this.perVideoFiles.entries()) {
							if (selectedSet.has(videoId) && files.length > 0) {
								perVideoContextFiles[videoId] = files;
							}
						}
						this.finish({ selectedIds: selected, perVideoContextFiles });
					});
			});
		this.updateConfirmLabel();
	}

	onClose(): void {
		this.contentEl.empty();
		if (!this.settled) {
			this.settled = true;
			this.onDone(null);
		}
	}

	private finish(selection: PlaylistPickerSelection | null): void {
		if (!this.settled) {
			this.settled = true;
			this.onDone(selection);
		}
		this.close();
	}

	private applyFilter(query: string): void {
		const needle = query.trim().toLowerCase();
		for (const row of this.rows) {
			row.rowEl.toggle(!needle || row.entry.title.toLowerCase().includes(needle));
		}
	}

	private setVisibleChecked(predicate: (entry: PlaylistPickerEntry) => boolean): void {
		for (const row of this.rows) {
			if (row.rowEl.style.display !== 'none') {
				row.checkbox.checked = predicate(row.entry);
			}
		}
		this.updateConfirmLabel();
	}

	private updateConfirmLabel(): void {
		const count = this.rows.filter((row) => row.checkbox.checked).length;
		if (this.confirmButtonEl) {
			this.confirmButtonEl.setText(`Generate ${count} video${count === 1 ? '' : 's'}`);
		}
	}
}

export function pickPlaylistVideos(
	app: App,
	playlistTitle: string,
	entries: PlaylistPickerEntry[],
	options?: PlaylistPickerOptions,
): Promise<PlaylistPickerSelection | null> {
	return new Promise((resolve) => {
		new PlaylistPickerModal(app, playlistTitle, entries, resolve, options).open();
	});
}
