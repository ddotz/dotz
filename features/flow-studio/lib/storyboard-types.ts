import type { WordTiming } from "./audio-studio.ts";
import type {
	CameraAngle,
	CameraLens,
	CinemaCameraMove,
	ClipSpeedEffect,
	ColorGradePreset,
	CommercialFormat,
	CommercialTransition,
	InFrameTextPolicy,
	PacingStyle,
	SceneContinuityAnchor,
	SceneMicroBeats,
	SceneOverlaySpec,
	ShotSize,
} from "./cinema-spec.ts";
import type { AudioMode, ImageStyle } from "./meta-prompt.ts";
import type { SceneSubtitleCue, SubtitleStylePreset } from "./subtitle-engine.ts";
import type { VideoStylePreset } from "./video-styles.ts";

export type StoryBeat = "setup" | "build" | "climax" | "payoff";
export type SceneRenderMode = "keyframe_i2v" | "ingredients_t2v" | "chain_last_frame" | "bridge_keyframes";

export type StoryKeyframeState = {
	projectId: string;
	assetId: string;
	editUrl: string;
	localPath: string;
	deliveredPath?: string;
	approved: boolean;
	updatedAt: string;
};

export type ClipQualityMetrics = {
	passed: boolean;
	durationSec: number;
	blackSec: number;
	frozenSec: number;
	consistencyScore?: number;
	keyframeMatchScore?: number | null;
	internalStabilityScore?: number;
	contactSheetPath?: string;
	warnings: string[];
};

export type SceneVoiceoverState = {
	provider: string;
	audioPath: string;
	durationSec: number;
	wordTimings: WordTiming[];
	updatedAt: string;
};

export type StoryClipState = {
	projectId?: string;
	assetId?: string;
	editUrl?: string;
	localPath?: string;
	deliveredPath?: string;
	jobId?: string;
	status: "pending" | "done" | "failed";
	quality?: ClipQualityMetrics;
	error?: string;
	updatedAt: string;
};

export type FlowStoryScene = {
	sceneNumber: number;
	title: string;
	beat: StoryBeat;
	durationSec: number;
	characterIds: string[];
	outfit?: string;
	location?: string;
	visualDescription: string;
	action: string;
	shotSize: ShotSize;
	lens: CameraLens;
	cameraAngle: CameraAngle;
	camera: CinemaCameraMove;
	lighting?: string;
	audio: AudioMode;
	dialogue?: string;
	sfx?: string;
	mood?: string;
	beats?: SceneMicroBeats;
	continuityAnchor?: SceneContinuityAnchor;
	overlay?: SceneOverlaySpec;
	subtitles?: SceneSubtitleCue[];
	transition: CommercialTransition;
	speedEffect?: ClipSpeedEffect;
	endFramePath?: string;
	renderMode: SceneRenderMode;
	keyframe?: StoryKeyframeState;
	voiceover?: SceneVoiceoverState;
	clip?: StoryClipState;
};

export type FlowStory = {
	id: string;
	title: string;
	premise: string;
	worldId?: string;
	characterIds: string[];
	aspect: "16:9" | "9:16";
	targetDurationSec: number;
	stylePreset?: VideoStylePreset;
	format: CommercialFormat;
	colorGrade: ColorGradePreset;
	pacing: PacingStyle;
	inFrameTextPolicy: InFrameTextPolicy;
	subtitleStyle: SubtitleStylePreset;
	hookStrategy?: string;
	cinemaBars?: boolean;
	trimHeadSec?: number;
	trimTailSec?: number;
	defaultRenderMode: "keyframe_i2v" | "ingredients_t2v";
	videoModel?: string;
	imageStyle?: ImageStyle;
	acts: {
		act1: string;
		act2: string;
		act3: string;
	};
	scenes: FlowStoryScene[];
	flowProjectId?: string;
	flowProjectUrl?: string;
	assembledPath?: string;
	srtPath?: string;
	createdAt: string;
	updatedAt: string;
};

export type SceneInputSpec = {
	title?: string;
	beat?: StoryBeat;
	durationSec?: number;
	characterIds?: string[];
	outfit?: string;
	location?: string;
	visualDescription: string;
	action?: string;
	shotSize?: ShotSize;
	lens?: CameraLens;
	cameraAngle?: CameraAngle;
	camera?: CinemaCameraMove;
	lighting?: string;
	audio?: AudioMode;
	dialogue?: string;
	sfx?: string;
	mood?: string;
	beats?: SceneMicroBeats;
	continuityAnchor?: SceneContinuityAnchor;
	overlay?: SceneOverlaySpec;
	subtitles?: SceneSubtitleCue[];
	transition?: CommercialTransition;
	speedEffect?: ClipSpeedEffect;
	endFramePath?: string;
	renderMode?: SceneRenderMode;
};
