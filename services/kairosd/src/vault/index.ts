// KAI-298: the per-project encrypted vault (secrets and environment variables).
export { createVaultService, memoryReceipted, type VaultNotify, type VaultReceipted, type VaultService, type VaultServiceOptions, type VaultStorage } from "./service.js";
export { registerVault, VAULT_TYPES } from "./register.js";
export {
  defaultKeyStore,
  fileKeyStore,
  keychainKeyStore,
  macSystemPasswordVerifier,
  memoryKeyStore,
  OPEN_DIRECTORY_JXA,
  SCRYPT_PARAMS,
  VAULT_KEYCHAIN_SERVICE,
  type KeyStore,
  type ProcessRunner,
  type SystemPasswordVerifier,
} from "./crypto.js";
export { scrubSecretOutput, secretVariants, trimPartialTail } from "./scrub.js";
export { checkExecCommand, commandSummary, safeBaseEnv } from "./exec.js";
export { readVault, vaultDir, vaultPath, type VaultFile } from "./store.js";
