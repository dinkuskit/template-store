import { disposableDirectory, OFFLINE_E2E_ARTIFACT_ROOTS } from "../../../scripts/lib/offline-e2e-environment.mjs";

export const proofDir = disposableDirectory(OFFLINE_E2E_ARTIFACT_ROOTS.proof, process.env.DINKUS_E2E_ARTIFACT_DIR);
export const proofDatabase = `${proofDir}/content.db`;
