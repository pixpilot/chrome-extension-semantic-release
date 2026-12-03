import chromeWebstoreUpload from 'chrome-webstore-upload';

/**
 * Item identifiers for the Chrome Web Store API v2, and how to sign in: an
 * access token (a service account's, e.g. from Workload Identity Federation),
 * optionally exchanged for another account's that it may act as, or an OAuth
 * client with a refresh token.
 */
export type StoreCredentials = {
  readonly extensionId: string;
  readonly publisherId: string;
} & (
  | {
      readonly accessToken: string;
      /** The account linked to the publisher, when the token is another account's. */
      readonly impersonateServiceAccount?: string;
    }
  | {
      readonly clientId: string;
      readonly clientSecret: string;
      readonly refreshToken: string;
    }
);

/** The store operations a release needs. */
export interface ChromeWebStore {
  readonly itemUrl: string;
  /** Proves the credentials work and the publisher owns the item. */
  verify: () => Promise<void>;
  /** Checks the current submission state; `log` gets the store's answer. */
  hasPendingReview: (log?: (message: string) => void) => Promise<boolean>;
  /** Cancels a pending review; returns false if review already completed. */
  cancelPendingSubmission: () => Promise<boolean>;
  /** Uploads a .zip file or an unpacked directory as the item's new draft. */
  upload: (packagePath: string) => Promise<void>;
  /** Submits the uploaded draft for review. */
  submit: () => Promise<string>;
}

export type StoreClientFactory = typeof chromeWebstoreUpload;

// Large packages can stay IN_PROGRESS for a while after the upload request.
const UPLOAD_WAIT_SECONDS = 120;
const API_ROOT = 'https://chromewebstore.googleapis.com';
const IAM_CREDENTIALS = 'https://iamcredentials.googleapis.com/v1';
const STORE_SCOPE = 'https://www.googleapis.com/auth/chromewebstore';
// These API errors can mean that review finished after the status check.
// eslint-disable-next-line no-magic-numbers -- HTTP status codes
const NO_SUBMISSION_STATUSES = new Set([400, 404, 409, 412]);

/** The store refused an upload because the item's last submission is in review. */
export class ItemInReviewError extends Error {}

const IN_REVIEW = /\bin review\b/iu;

class CancellationError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export function createChromeWebStore(
  credentials: StoreCredentials,
  createClient: StoreClientFactory = chromeWebstoreUpload,
): ChromeWebStore {
  const { extensionId, publisherId } = credentials;
  const accessToken = 'accessToken' in credentials ? credentials.accessToken : undefined;
  // The client insists on OAuth fields; with an access token it never uses them.
  const client = createClient(
    'accessToken' in credentials
      ? {
          extensionId,
          publisherId,
          clientId: 'unused',
          refreshToken: 'unused',
          clientSecret: undefined,
        }
      : credentials,
  );
  if (accessToken !== undefined) {
    const account =
      'impersonateServiceAccount' in credentials
        ? credentials.impersonateServiceAccount
        : undefined;
    let storeToken: Promise<string> | undefined;
    // Its upload wait reads the status with a token of its own.
    client.fetchToken = async () => {
      storeToken ??=
        account !== undefined && account !== ''
          ? impersonate(accessToken, account)
          : Promise.resolve(accessToken);
      return storeToken;
    };
  }
  let token: Promise<string> | undefined;

  // One access token lasts an hour, far longer than a release.
  const getToken = async (): Promise<string> => {
    token ??= client.fetchToken();
    return token;
  };

  return {
    itemUrl: `https://chromewebstore.google.com/detail/${extensionId}`,

    async verify() {
      try {
        await client.get(await getToken());
      } catch (error) {
        throw new Error(
          `Chrome Web Store rejected the credentials or item: ${describe(error)}. Check ${
            accessToken === undefined
              ? 'client-id, client-secret, refresh-token'
              : 'access-token (its service account must be linked to the publisher)'
          }, publisher-id and extension-id.`,
        );
      }
    },

    async hasPendingReview(log) {
      const status = await client.get(await getToken());
      const { publicKey: _publicKey, ...shown } = status as Record<string, unknown>;
      log?.(`Chrome Web Store status: ${JSON.stringify(shown)}`);
      return (
        (status.submittedItemRevisionStatus as { state?: string } | undefined)?.state ===
        'PENDING_REVIEW'
      );
    },

    async cancelPendingSubmission() {
      try {
        const url = `${API_ROOT}/v2/publishers/${encodeURIComponent(publisherId)}/items/${encodeURIComponent(extensionId)}:cancelSubmission`;
        const response = await fetch(url, {
          method: 'POST',
          headers: { Authorization: `Bearer ${await getToken()}` },
        });

        if (!response.ok) {
          throw new CancellationError(await responseError(response), response.status);
        }
        return true;
      } catch (error) {
        if (
          error instanceof CancellationError &&
          NO_SUBMISSION_STATUSES.has(error.status) &&
          /no (?:active |pending )?(?:submission|review)|submission.*(?:not active|not found|does not exist)|not pending review|nothing to cancel/iu.test(
            error.message,
          )
        ) {
          try {
            if (!(await this.hasPendingReview())) return false;
          } catch (statusError) {
            throw new Error(
              `Chrome Web Store cancellation reported no active submission, but status could not be rechecked: ${describe(statusError)}`,
            );
          }
          throw new Error(
            'Chrome Web Store cancellation reported no active submission, but the item is still pending review. Check the developer dashboard before retrying.',
          );
        }
        throw new Error(
          `Could not cancel the pending Chrome Web Store submission: ${describe(error)}`,
        );
      }
    },

    async upload(packagePath) {
      let result;
      try {
        result = await client.uploadExisting(
          packagePath,
          await getToken(),
          UPLOAD_WAIT_SECONDS,
        );
      } catch (error) {
        if (IN_REVIEW.test(describe(error))) throw new ItemInReviewError(describe(error));
        throw error;
      }

      if (result.uploadState !== 'SUCCEEDED') {
        throw new Error(
          `Chrome Web Store upload ended in state ${result.uploadState}. Check the item in the developer dashboard.`,
        );
      }
    },

    async submit() {
      const result = await client.publish('default', await getToken());
      const { state } = result as { state?: unknown };
      return typeof state === 'string' ? state : `no state in ${JSON.stringify(result)}`;
    },
  };
}

/** An hour's store token of `account`, which the token's own account may act as. */
async function impersonate(accessToken: string, account: string): Promise<string> {
  const response = await fetch(
    `${IAM_CREDENTIALS}/projects/-/serviceAccounts/${encodeURIComponent(account)}:generateAccessToken`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ scope: [STORE_SCOPE], lifetime: '3600s' }),
    },
  );
  if (!response.ok) {
    throw new Error(
      `Could not act as ${account}: ${await responseError(response)}. The access token's account needs roles/iam.serviceAccountTokenCreator on it.`,
    );
  }
  const body = (await response.json()) as { accessToken?: unknown };
  if (typeof body.accessToken !== 'string') {
    throw new TypeError(`IAM returned no access token for ${account}`);
  }
  return body.accessToken;
}

async function responseError(response: Response): Promise<string> {
  const body = await response.text();
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed === 'object' && parsed !== null && 'error' in parsed) {
      const { error } = parsed;
      if (typeof error === 'object' && error !== null && 'message' in error) {
        return String(error.message);
      }
      if (typeof error === 'string') return error;
    }
  } catch {
    // A plain-text API error is still useful to the caller.
  }
  return body || `HTTP ${response.status}`;
}

function describe(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/\.$/u, '');
}
