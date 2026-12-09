/// <reference types="vite/client" />
import { defineSchema } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createFakeAdapter } from "../../../src/providers/fake.js";
import {
  registerAdapter,
  resetAdapters,
} from "../../../src/providers/registry.js";
import type { ObjectId, UploadTarget } from "../../../src/shared/types.js";
import { register } from "../../../src/test.js";
import { clock, NOW } from "../../../test/harness.js";
import { api } from "../_generated/api.js";
import exampleSchema from "../schema.js";
import { library, objects } from "./videoUploads.js";

// From the project root: a glob through `../` keys this folder as `./`.
const modules = import.meta.glob([
  "/example/convex/**/*.*s",
  "!/example/convex/**/*.test.ts",
]);

// The guide's table, next to the example app's own.
const schema = defineSchema({ ...exampleSchema.tables, library });

const MiB = 1024 * 1024;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.stubEnv("AWS_ACCESS_KEY_ID", "aws-key");
  vi.stubEnv("AWS_SECRET_ACCESS_KEY", "aws-secret");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  resetAdapters();
});

function setup() {
  const fake = createFakeAdapter();
  registerAdapter("s3", fake);
  const t = convexTest(schema, modules);
  register(t, "videoUploads");
  const { settle } = clock(t, "videoUploads");
  const as = (who: string) => t.withIdentity({ subject: who });
  const info = (id: string) =>
    t.run(async (ctx) => await objects.get(ctx, id as ObjectId));
  /**
   * Sends each part as the browser would (a byte each: the in-memory fake
   * can't hold gigabytes) and returns the parts' ETags. The joined object
   * then reports `size`, as the provider's would.
   */
  const sendParts = async (
    target: Extract<UploadTarget, { kind: "multipart" }>,
    key: string,
    size: number,
  ) => {
    const join = fake.completeMultipart.bind(fake);
    fake.completeMultipart = async (ctx, k, uploadId, parts) => {
      const done = await join(ctx, k, uploadId, parts);
      const joined = fake.objects.get(k);
      if (joined !== undefined) joined.size = size;
      return done;
    };
    const parts: { partNumber: number; etag: string }[] = [];
    for (const { partNumber, url } of target.parts) {
      const uploadId = new URL(url).searchParams.get("uploadId") as string;
      const body = new Blob([new Uint8Array([partNumber])]).stream();
      const etag = await fake.uploadPart(
        {},
        key,
        uploadId,
        partNumber,
        body,
        1,
      );
      parts.push({ partNumber, etag });
    }
    return parts;
  };
  return { t, fake, settle, as, info, sendParts };
}

describe("guide: video uploads", () => {
  test("a large video goes up in parts, is verified, and joins the owner's library", async () => {
    const { as, info, settle, sendParts } = setup();
    const ann = as("ann");
    const size = 1.5 * 1024 * MiB;
    const { id, target } = await ann.action(
      api.guides.videoUploads.startVideoUpload,
      { title: "Launch day", contentType: "video/mp4", size },
    );
    if (target.kind !== "multipart") throw new Error(target.kind);
    expect(target.partSize).toBe(64 * MiB);
    expect(target.parts).toHaveLength(24);
    // Each part's link lives for the store's uploadTtl: six hours.
    expect(target.expiresAt).toBe(NOW + 6 * 3_600_000);
    const key = (await info(id))?.key as string;
    const parts = await sendParts(target, key, size);
    await ann.mutation(api.guides.videoUploads.finishVideoUpload, {
      id,
      parts,
    });
    await settle();
    expect(await info(id)).toMatchObject({ status: "ready", size });
    const mine = await ann.query(api.guides.videoUploads.myVideos, {});
    expect(mine).toMatchObject([
      { owner: "ann", object: id, title: "Launch day", size },
    ]);
  });

  test("a cancelled upload is deleted: its parts aborted, nothing in the library", async () => {
    const { as, fake, info, settle } = setup();
    const ann = as("ann");
    const { id } = await ann.action(api.guides.videoUploads.startVideoUpload, {
      title: "Too long",
      contentType: "video/mp4",
      size: 200 * MiB,
    });
    expect(fake.uploads.size).toBe(1);
    await ann.mutation(api.guides.videoUploads.cancelVideoUpload, { id });
    await settle();
    expect(await info(id)).toMatchObject({ status: "deleted" });
    expect(fake.uploads.size).toBe(0);
    expect(await ann.query(api.guides.videoUploads.myVideos, {})).toEqual([]);
  });

  test("only videos, only for the signed-in owner", async () => {
    const { t, as } = setup();
    await expect(
      as("ann").action(api.guides.videoUploads.startVideoUpload, {
        title: "x",
        contentType: "image/png",
        size: 10,
      }),
    ).rejects.toThrow(/does not accept/);
    await expect(
      t.action(api.guides.videoUploads.startVideoUpload, {
        title: "x",
        contentType: "video/mp4",
        size: 10,
      }),
    ).rejects.toThrow(/not signed in/);
    const { id } = await as("ann").action(
      api.guides.videoUploads.startVideoUpload,
      { title: "x", contentType: "video/mp4", size: 10 },
    );
    await expect(
      as("bob").mutation(api.guides.videoUploads.finishVideoUpload, { id }),
    ).rejects.toThrow(/no such upload/);
    await expect(
      as("bob").mutation(api.guides.videoUploads.cancelVideoUpload, { id }),
    ).rejects.toThrow(/no such upload/);
    await expect(t.query(api.guides.videoUploads.myVideos, {})).rejects.toThrow(
      /not signed in/,
    );
  });
});
