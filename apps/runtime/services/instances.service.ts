import { config as appConfig } from "@voltage/core/config";
import { database, logger, getInstanceKey, getInstanceSpecs, getNow } from "@voltage/utils";

const selfInstanceKey = getInstanceKey();

export const initInstance = async (instanceKey: string, instance: any = null): Promise<any> => {
	await logger.insert("INSTANCE", "INFO", `Initializing instance${instanceKey !== selfInstanceKey ? " (" + instanceKey + ")" : ""}...`);

	const now = getNow();

	try {
		if (!instance) {
			// INSTANCE: INSERT
			await database.table("instances").insert({
				key: instanceKey,
				specs: JSON.stringify(getInstanceSpecs()),
				status: "ONLINE",
				updated_at: now,
				created_at: now
			});

			await logger.insert("INSTANCE", "INFO", `Instance${instanceKey !== selfInstanceKey ? " (" + instanceKey + ")" : ""} created!`);

			const { maintainInstanceWorkers } = await import("./workers.service.js");
			await maintainInstanceWorkers(instanceKey);

			return await database.table("instances").where("key", instanceKey).first();
		}

		// INSTANCE: UPDATE
		instance = await restartInstance(instanceKey, instance);
		return instance;
	} catch (error: Error | any) {
		await logger.insert(
			"INSTANCE",
			"ERROR",
			`Instance${instanceKey !== selfInstanceKey ? " (" + instanceKey + ")" : ""} initialization failed!`,
			{
				...error
			}
		);
	}
};

export const restartInstance = async (instanceKey: string, instance: any): Promise<any> => {
	if (!instance) return null;

	await logger.insert("INSTANCE", "INFO", `Restarting instance${instanceKey !== selfInstanceKey ? " (" + instanceKey + ")" : ""}...`);

	try {
		instance.restart_count = (instance.restart_count || 0) + 1;

		await database
			.table("instances")
			.where("key", instanceKey)
			.update({
				specs: JSON.stringify(getInstanceSpecs()),
				outcome: null,
				status: "ONLINE",
				updated_at: getNow(),
				restart_count: database.knex.raw("restart_count + 1")
			})
			.then(async (result) => {
				await logger.insert(
					"INSTANCE",
					"WARNING",
					`Instance${instanceKey !== selfInstanceKey ? " (" + instanceKey + ")" : ""} restarted (${instance.restart_count} times)!`
				);
			});

		const { maintainInstanceWorkers } = await import("./workers.service.js");
		await maintainInstanceWorkers(instanceKey);

		return instance;
	} catch (error: Error | any) {}
};

export const maintainInstance = async (instanceKey: string, runningWorkerKeys: string[] = []): Promise<void> => {
	logger.console("INSTANCE", "INFO", `Maintaining instance${instanceKey !== selfInstanceKey ? " (" + instanceKey + ")" : ""}...`);

	const now = getNow();

	try {
		// INSTACE: UPDATE
		await database
			.table("instances")
			.where("key", instanceKey)
			.update({
				specs: JSON.stringify(getInstanceSpecs()),
				status: "ONLINE",
				updated_at: now
			});

		// INSTANCE: WORKERs: UPDATE
		await database.table("instances_workers").where("instance_key", instanceKey).where("status", "IDLE").update({ updated_at: now });

		// INSTANCE: WORKERs: RECOVER
		// The MASTER terminates workers of instances it considers offline (e.g. a delayed heartbeat), but this instance is alive,
		// so bring its terminated workers back. Workers with a still running process are idled by their exit handler instead.
		let recoverQuery = database
			.table("instances_workers")
			.where("instance_key", instanceKey)
			.where("status", "TERMINATED")
			.where("index", "<", appConfig.runtime.workers.max);

		if (runningWorkerKeys.length > 0) recoverQuery = recoverQuery.whereNotIn("key", runningWorkerKeys);

		const recoveredWorkersCount = await recoverQuery.update({
			job_key: null,
			outcome: JSON.stringify({ message: "The worker was recovered because the instance is online again!" }),
			status: "IDLE",
			updated_at: now
		});

		if (recoveredWorkersCount > 0) {
			await logger.insert(
				"INSTANCE",
				"WARNING",
				`${recoveredWorkersCount} terminated workers recovered for instance${instanceKey !== selfInstanceKey ? " (" + instanceKey + ")" : ""}!`
			);
		}

		logger.console(
			"INSTANCE",
			"INFO",
			`Instance${instanceKey !== selfInstanceKey ? " (" + instanceKey + ")" : ""} successfully maintained!`
		);
	} catch (error: Error | any) {
		await logger.insert(
			"INSTANCE",
			"ERROR",
			`Instance${instanceKey !== selfInstanceKey ? " (" + instanceKey + ")" : ""} maintenance failed!`,
			{
				...error
			}
		);
	}
};

export const getMasterInstance = async (instances: any[]): Promise<any | null> => {
	try {
		if (!instances.length) {
			logger.console("INSTANCE", "ERROR", "No instances found!");
			return null;
		}

		const offlineTimeout = appConfig.runtime.online_timeout || 1 * 15 * 1000; // in milliseconds, default 15 seconds
		const { subtractNow } = await import("@voltage/utils");

		const activeInstances = instances.filter(
			(instance: any) => instance.status === "ONLINE" && instance.updated_at > subtractNow(offlineTimeout, "milliseconds")
		);

		if (!activeInstances.length) {
			logger.console("INSTANCE", "ERROR", "No active instances found!");
			return null;
		}

		let masterInstance = activeInstances.filter((instance: any) => instance.type === "MASTER")[0];

		if (!masterInstance) {
			masterInstance = activeInstances[0];
			masterInstance.type = "MASTER";
			await setMasterInstance(masterInstance.key);
		}

		return masterInstance;
	} catch (error: Error | any) {
		logger.console("INSTANCE", "ERROR", "Selecting MASTER instance failed!", { ...error });
		return null;
	}
};

export const setMasterInstance = async (instanceKey: string): Promise<void> => {
	logger.console("INSTANCE", "INFO", `Setting instance${instanceKey !== selfInstanceKey ? " (" + instanceKey + ")" : ""} as MASTER...`);

	try {
		await database.table("instances").where("type", "MASTER").whereNot("key", instanceKey).update({ type: "SLAVE" });
		await database.table("instances").where("key", instanceKey).update({ type: "MASTER" });

		await logger.insert(
			"INSTANCE",
			"INFO",
			`Instance${instanceKey !== selfInstanceKey ? " (" + instanceKey + ")" : ""} is now MASTER!`
		);
	} catch (error: Error | any) {
		logger.console(
			"INSTANCE",
			"ERROR",
			`Setting instance${instanceKey !== selfInstanceKey ? " (" + instanceKey + ")" : ""} as MASTER failed!`,
			{
				error
			}
		);
	}
};
