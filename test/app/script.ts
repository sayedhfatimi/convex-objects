/**
 * What the test app's `credentials` query returns on its next calls. Module
 * state, set by a test; the query and the test share one module instance.
 */
export type CredentialsCall = {
  store: string;
  tenant: string | null;
  purpose: string;
};

export const TEST_CREDENTIALS = {
  accessKeyId: "AKIATESTACCESSKEY",
  secretAccessKey: "test-secret-access-key-do-not-leak",
};

export const script: {
  calls: CredentialsCall[];
  respond: (call: CredentialsCall) => unknown;
  /** Every event the test app's `onUploaded` hook received, in order. */
  uploaded: Record<string, unknown>[];
  /** Every event the test app's `onDeleted` hook received, in order. */
  deleted: Record<string, unknown>[];
} = {
  calls: [],
  respond: () => TEST_CREDENTIALS,
  uploaded: [],
  deleted: [],
};

export function resetScript() {
  script.calls = [];
  script.respond = () => TEST_CREDENTIALS;
  script.uploaded = [];
  script.deleted = [];
}
