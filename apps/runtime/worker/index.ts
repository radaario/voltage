import { config as appConfig } from "@voltage/core/config";
import { JOB_PROGRESS_PER_STEP } from "@voltage/core/constants";
import { StatRow } from "@voltage/core/types";
import { database, logger, stats, getNow } from "@voltage/utils";

import { JobLifecycleService } from "@/worker/job-lifecycle.service.js";
import { JobStepsService } from "@/worker/job-steps.service.js";

database.config(appConfig.database);

async function run() {
	await logger.insert("WORKER", "INFO", "Worker starts running...");

	const lifecycle = new JobLifecycleService(instanceKey, workerKey, jobKey);
	const steps = new JobStepsService(lifecycle.getTempJobDir());

	const jobStats: StatRow = {
		jobs_completed_count: 0,
		jobs_retried_count: 0,
		jobs_failed_count: 0,
		inputs_downloaded_count: 0,
		inputs_analyzed_count: 0,
		inputs_preview_generated_count: 0,
		inputs_nsfw_detected_count: 0,
		inputs_completed_count: 0,
		inputs_completed_duration: 0,
		inputs_failed_count: 0,
		inputs_failed_duration: 0,
		outputs_processed_count: 0,
		outputs_uploaded_count: 0,
		outputs_completed_count: 0,
		outputs_completed_duration: 0,
		outputs_failed_count: 0,
		outputs_failed_duration: 0
	};

	// Initialize
	await lifecycle.initialize();

	// Load and parse job
	const rawJob = await lifecycle.loadJob();

	// Guard against duplicate runs (e.g. stale queue entries) of an already finalized job
	if (["COMPLETED", "CANCELLED", "DELETED", "FAILED", "TIMEOUT"].includes(rawJob.status)) {
		await logger.insert("WORKER", "WARNING", "Job is already finalized, skipping processing!", {
			job_key: rawJob.key,
			job_status: rawJob.status
		});
		process.exit(0);
	}

	const job = lifecycle.parseJob(rawJob);

	const jobOutputs = await lifecycle.getOutputs();

	const jobOutputsAlreadyCompleted = jobOutputs.length > 0 && jobOutputs.every((output) => output.status === "COMPLETED");

	// Start worker status monitoring
	lifecycle.startWorkerStatusInterval();

	try {
		if (jobOutputsAlreadyCompleted) {
			// All outputs completed in a previous attempt; the input may no longer exist, so skip re-downloading it
			await logger.insert("WORKER", "INFO", "All job outputs are already completed, skipping processing!");
		} else {
			// Update job status to STARTED
			await lifecycle.updateJob(job, { status: "STARTED", progress: 0, started_at: getNow() });

			// Step 1: Download input
			await lifecycle.updateJob(job, { status: "DOWNLOADING" });
			await steps.downloadInput(job, jobStats);
			await lifecycle.updateJob(job, { status: "DOWNLOADED", downloaded_at: getNow() }, JOB_PROGRESS_PER_STEP);

			// Step 2: Analyze input
			await lifecycle.updateJob(job, { status: "ANALYZING" });
			await steps.analyzeInput(job, jobStats);

			// Step 3: Generate preview
			const jobInputPreview = await steps.generateInputPreview(job, jobStats);

			// Step 4: Detect NSFW
			await steps.detectInputNSFW(job, jobInputPreview?.temp_path, jobStats);

			await lifecycle.updateJob(job, { status: "ANALYZED", analyzed_at: getNow() }, JOB_PROGRESS_PER_STEP);

			jobStats.inputs_completed_count = 1;
			jobStats.inputs_completed_duration = job.input?.duration || 0.0;

			// Step 5: Process outputs
			await lifecycle.updateJob(job, { status: "PROCESSING" });

			const jobOutputsProcessedCount = await steps.processOutputs(job, jobOutputs, jobStats, async ({ job, output }) => {
				job && (await lifecycle.updateJob(job));
				output && (await lifecycle.updateJobOutput(output));
			});

			await lifecycle.updateJob(job, { status: "PROCESSED", processed_at: getNow() });

			// Step 6: Upload outputs
			if (jobOutputsProcessedCount > 0) {
				await lifecycle.updateJob(job, { status: "UPLOADING" });

				const jobOutputsUploadedCount = await steps.uploadOutputs(job, jobOutputs, jobStats, async ({ job, output }) => {
					job && (await lifecycle.updateJob(job));
					output && (await lifecycle.updateJobOutput(output));
				});

				await lifecycle.updateJob(job, { status: "UPLOADED", uploaded_at: getNow() });
			}
		}

		// Validate all outputs completed successfully
		steps.validateOutputs(jobOutputs);

		// Mark as complet
		job.status = "COMPLETED";
		job.outcome = { message: "Successfully completed!" };
	} catch (error: Error | any) {
		job.status = "FAILED";
		job.outcome = { message: error.message || "Unknown error occurred!" };
	}

	// Step 7: Finalize job
	await lifecycle.finalizeJob(job, jobOutputs, jobStats);

	// finalizeJob may switch the status to RETRYING
	if ((job.status as string) === "RETRYING") {
		await lifecycle.updateJob(job);
	} else {
		await lifecycle.updateJob(job, { progress: 100.0, completed_at: getNow() });
	}
	await stats.update(jobStats);

	await lifecycle.exitWorker(job);
}

// Get job key and instance key from command line arguments
const instanceKey = process.argv[2];
const workerKey = process.argv[3];
const jobKey = process.argv[4];

(async () => {
	if (!instanceKey) {
		await logger.insert("WORKER", "ERROR", "Instance key required!");
		process.exit(1);
	}

	logger.setMetadata("WORKER", { instance_key: instanceKey });

	if (!workerKey) {
		await logger.insert("WORKER", "ERROR", "Worker key required!");
		process.exit(1);
	}

	logger.setMetadata("WORKER", { instance_key: instanceKey, worker_key: workerKey });

	if (!jobKey) {
		await logger.insert("WORKER", "ERROR", "Job key required!");
		process.exit(1);
	}

	logger.setMetadata("WORKER", { instance_key: instanceKey, worker_key: workerKey, job_key: jobKey });

	await run();
})();
