import type { App } from 'obsidian';
import type { YouTubeService } from '../../youtube/youtubeService';
import type { LocalTranscriptSource } from '../../youtube/localTranscripts';
import type { RunExecutionControls } from '../../queue/runQueueService';
import type { PdfTextExtractor } from '../contextFiles';
import type { NoteInsertionTarget, NoteTargetWriter } from '../targets/noteTargets';

export interface GenerationWorkflowContext {
	app?: App;
	youtubeService: YouTubeService;
	localTranscripts?: LocalTranscriptSource;
	targets: NoteTargetWriter;
	onStatusBar(message: string | null): void;
	maybeOpenCreatedNote?(target: NoteInsertionTarget): Promise<void>;
	collectionControls?: RunExecutionControls;
	extractPdfText?: PdfTextExtractor;
}
