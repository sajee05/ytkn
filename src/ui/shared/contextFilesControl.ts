import type { App, TFile } from 'obsidian';
import { FuzzySuggestModal, Notice, setIcon } from 'obsidian';
import type { ContextFileRef } from '../../types';
import {
	buildContextFileRefFromLocalFile,
	buildContextFileRefFromVaultFile,
	formatFileSize,
	isSupportedVaultContextFile,
} from '../../generation/contextFiles';
import { getErrorMessage } from '../../utils';

class VaultContextFileSuggestModal extends FuzzySuggestModal<TFile> {
	private settled = false;

	constructor(
		app: App,
		private readonly onPick: (file: TFile | null) => void,
	) {
		super(app);
		this.setPlaceholder('Search vault files (pdf, markdown, text, images)…');
	}

	getItems(): TFile[] {
		return this.app.vault.getFiles()
			.filter(isSupportedVaultContextFile)
			.sort((a, b) => a.path.localeCompare(b.path));
	}

	getItemText(file: TFile): string {
		return file.path;
	}

	onChooseItem(file: TFile): void {
		if (!this.settled) {
			this.settled = true;
			this.onPick(file);
		}
	}

	onClose(): void {
		super.onClose();
		if (!this.settled) {
			this.settled = true;
			window.setTimeout(() => this.onPick(null), 0);
		}
	}
}

export async function pickVaultContextFile(app: App): Promise<ContextFileRef | null> {
	const file = await new Promise<TFile | null>((resolve) => {
		new VaultContextFileSuggestModal(app, resolve).open();
	});
	if (!file) {
		return null;
	}
	try {
		return await buildContextFileRefFromVaultFile(app, file);
	} catch (error) {
		new Notice(getErrorMessage(error));
		return null;
	}
}

export function pickLocalContextFiles(): Promise<ContextFileRef[]> {
	return new Promise((resolve) => {
		const input = document.body.createEl('input', {
			type: 'file',
			cls: 'ytkn-hidden-file-input',
			attr: {
				multiple: 'true',
				accept: '.pdf,.md,.txt,.csv,.tsv,.json,.yaml,.yml,.xml,.html,.htm,.srt,.vtt,.tex,.png,.jpg,.jpeg,.webp,.gif',
			},
		});
		let settled = false;
		const finish = (refs: ContextFileRef[]): void => {
			if (settled) return;
			settled = true;
			input.remove();
			resolve(refs);
		};

		input.addEventListener('change', () => {
			const files = Array.from(input.files ?? []);
			void (async () => {
				const refs: ContextFileRef[] = [];
				for (const file of files) {
					try {
						refs.push(await buildContextFileRefFromLocalFile(file));
					} catch (error) {
						new Notice(getErrorMessage(error));
					}
				}
				finish(refs);
			})();
		});

		input.addEventListener('cancel', () => finish([]));
		input.click();
	});
}

export function renderContextFileChips(
	container: HTMLElement,
	files: ContextFileRef[],
	onRemove: (id: string) => void,
	compact = false,
): void {
	container.empty();
	container.toggle(files.length > 0);
	for (const file of files) {
		const chip = container.createDiv({
			cls: compact ? 'ytkn-context-chip ytkn-context-chip--compact' : 'ytkn-context-chip',
		});
		const iconEl = chip.createSpan({ cls: 'ytkn-context-chip__icon' });
		setIcon(iconEl, file.kind === 'pdf' ? 'file-text' : file.kind === 'image' ? 'image' : 'file-code');
		chip.createSpan({
			attr: { title: file.vaultPath ?? file.name },
			text: `${file.name} (${formatFileSize(file.sizeBytes)})`,
			cls: 'ytkn-context-chip__label',
		});
		const removeBtn = chip.createEl('button', {
			attr: { type: 'button', 'aria-label': `Remove ${file.name}` },
			text: '×',
			cls: 'ytkn-context-chip__remove',
		});
		removeBtn.addEventListener('click', (event) => {
			event.preventDefault();
			event.stopPropagation();
			onRemove(file.id);
		});
	}
}
