import { Workpool } from "@convex-dev/workpool";
import type { FunctionReference } from "convex/server";
import type {
  DeletedEvent,
  RuntimeConfig,
  UploadedEvent,
} from "../shared/types.js";
import { components } from "./_generated/api.js";
import type { MutationCtx } from "./_generated/server.js";

/**
 * The app's hooks run on their own lane, so a slow or failing handler never
 * delays verification or a transfer. They get the event and nothing else:
 * never a credential, never a link.
 */
const callbacks = new Workpool(components.callbacks, { maxParallelism: 5 });

/** Queues the app's `onUploaded` hook, if it declared one. */
export async function enqueueUploaded(
  ctx: MutationCtx,
  config: Pick<RuntimeConfig, "onUploadedHandle">,
  event: UploadedEvent,
): Promise<void> {
  if (config.onUploadedHandle === undefined) return;
  // The app's handler arrives as a function handle string, which Workpool
  // accepts in place of a reference.
  const handler = config.onUploadedHandle as unknown as FunctionReference<
    "mutation",
    "internal",
    UploadedEvent,
    unknown
  >;
  await callbacks.enqueueMutation(ctx, handler, event);
}

/** Queues the app's `onDeleted` hook, if it declared one. */
export async function enqueueDeleted(
  ctx: MutationCtx,
  config: Pick<RuntimeConfig, "onDeletedHandle">,
  event: DeletedEvent,
): Promise<void> {
  if (config.onDeletedHandle === undefined) return;
  const handler = config.onDeletedHandle as unknown as FunctionReference<
    "mutation",
    "internal",
    DeletedEvent,
    unknown
  >;
  await callbacks.enqueueMutation(ctx, handler, event);
}
