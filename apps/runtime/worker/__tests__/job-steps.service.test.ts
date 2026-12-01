import { describe, it, expect, vi } from "vitest";

vi.mock("@voltage/core/config", () => ({
	config: { temp_dir: "./storage/tmp", jobs: { outputs: { process_interval: 5000 } } }
}));

vi.mock("@voltage/utils", () => ({
	logger: { insert: vi.fn().mockResolvedValue(undefined) },
	getNow: vi.fn().mockReturnValue("2024-01-15 10:00:00.000")
}));

const processMock = vi.fn().mockResolvedValue({ temp_path: "output.0.mp4" });

vi.mock("@/worker/processor.js", () => ({
	JobOutputProcessor: vi.fn().mockImplementation(() => ({ process: processMock }))
}));
vi.mock("@/worker/downloader.js", () => ({ JobDownloader: vi.fn() }));
vi.mock("@/worker/analyzer.js", () => ({ JobAnalyzer: vi.fn() }));
vi.mock("@/worker/thumbnailer.js", () => ({ JobThumbnailer: vi.fn() }));
vi.mock("@/worker/uploader.js", () => ({ JobUploader: vi.fn() }));
vi.mock("@/worker/nsfw-detector.js", () => ({ NSFWDetector: vi.fn() }));

import { JobStepsService } from "../job-steps.service.js";

describe("JobStepsService.processOutputs", () => {
	it("reprocesses outputs that failed in a previous attempt and skips completed ones", async () => {
		const steps = new JobStepsService("./storage/tmp/jobs/job1");
		const job: any = { key: "job1", progress: 0 };
		const outputs: any[] = [
			{ key: "o1", index: 0, status: "COMPLETED", outcome: { url: "x" } },
			{ key: "o2", index: 1, status: "FAILED", outcome: { message: "Previous error" } }
		];

		const processedCount = await steps.processOutputs(job, outputs, {} as any, vi.fn());

		expect(processedCount).toBe(1);
		expect(processMock).toHaveBeenCalledTimes(1);
		expect(outputs[0].status).toBe("COMPLETED");
		expect(outputs[1].status).toBe("PROCESSED");
		expect(outputs[1].outcome.message).toBeUndefined();
	});
});
