import { describe, it, expect, beforeEach, vi } from "vitest";
import { EventEmitter } from "events";

vi.mock("@voltage/core/config", () => ({
	config: {
		temp_dir: "./storage/tmp",
		utils: { ffmpeg: { path: "ffmpeg" }, whisper: {} }
	}
}));

vi.mock("child_process", () => ({
	spawn: vi.fn(() => {
		const proc: any = new EventEmitter();
		proc.stderr = new EventEmitter();
		setImmediate(() => proc.emit("exit", 0));
		return proc;
	})
}));

vi.mock("jimp", () => ({ Jimp: vi.fn() }));
vi.mock("sharp", () => ({ default: vi.fn() }));

import { spawn } from "child_process";
import { JobOutputProcessor } from "../processor.js";

const getFfmpegArgs = (): string[] => (spawn as any).mock.calls[0][1];

describe("JobOutputProcessor", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("places the black video input before all output options", async () => {
		const job = { key: "job1", config: {}, input: { video: false, audio: true, duration: 20 } };
		const output = { index: 0, type: "VIDEO", config: { format: "MP4", offset: 5, audio_codec: "aac" } };

		await new JobOutputProcessor(job, output).process();

		const args = getFfmpegArgs();
		const lastInputIndex = args.lastIndexOf("-i");

		expect(args[0]).toBe("-y");
		expect(args[lastInputIndex + 1]).toMatch(/^color=c=black/);
		expect(args.indexOf("-ss")).toBeGreaterThan(lastInputIndex);
		expect(args.indexOf("-c:a")).toBeGreaterThan(lastInputIndex);
	});

	it("chains video filters into the first frame overlay graph with escaped commas", async () => {
		const job = { key: "job1", config: {}, input: { video: true, audio: true, duration: 20 } };
		const output = {
			index: 0,
			type: "VIDEO",
			config: { format: "MP4", width: 640, height: 360, video_first_frame_image_url: "https://example.com/cover.png" }
		};

		await new JobOutputProcessor(job, output).process();

		const args = getFfmpegArgs();
		const filterComplex = args[args.indexOf("-filter_complex") + 1];

		expect(args).not.toContain("-vf");
		expect(filterComplex).toContain("[0:v]scale=640:360");
		expect(filterComplex).toContain("min(iw\\,in_w)");
		expect(args).toEqual(expect.arrayContaining(["-map", "[v]", "-map", "0:a?"]));
	});

	it("keeps -y and drops video streams when generating silent audio", async () => {
		const job = { key: "job1", config: {}, input: { video: true, audio: false, duration: 20 } };
		const output = { index: 0, type: "AUDIO", config: { format: "OGG", preset: "DEFAULT" } };

		await new JobOutputProcessor(job, output).process();

		const args = getFfmpegArgs();

		expect(args[0]).toBe("-y");
		expect(args).toContain("-vn");
		expect(args).not.toContain("-preset");
	});

	it("does not pass the DEFAULT preset to the video encoder", async () => {
		const job = { key: "job1", config: {}, input: { video: true, audio: true, duration: 20 } };
		const output = { index: 0, type: "VIDEO", config: { format: "MP4", preset: "DEFAULT" } };

		await new JobOutputProcessor(job, output).process();

		expect(getFfmpegArgs()).not.toContain("-preset");
	});

	it("keeps both sides even when fit MAX scales to the source aspect ratio", async () => {
		const job = { key: "job1", config: {}, input: { video: true, audio: true, duration: 20 } };
		const output = { index: 0, type: "VIDEO", config: { format: "MP4", width: 720, height: 720, fit: "MAX" } };

		await new JobOutputProcessor(job, output).process();

		const args = getFfmpegArgs();

		expect(args[args.indexOf("-vf") + 1]).toBe(
			"scale='min(720,iw)':'min(720,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2"
		);
	});
});
