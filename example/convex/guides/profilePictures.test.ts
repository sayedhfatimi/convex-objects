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
import { objects, profiles } from "./profilePictures.js";

// From the project root: a glob through `../` keys this folder as `./`.
const modules = import.meta.glob([
  "/example/convex/**/*.*s",
  "!/example/convex/**/*.test.ts",
]);

// The guide's table, next to the example app's own.
const schema = defineSchema({ ...exampleSchema.tables, profiles });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.stubEnv("R2_ACCESS_KEY_ID", "r2-key");
  vi.stubEnv("R2_SECRET_ACCESS_KEY", "r2-secret");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  resetAdapters();
});

/** The key a fake single-PUT target writes: `fake://put/<key>?…`. */
function keyOf(target: UploadTarget): string {
  if (target.kind !== "put") throw new Error(`a ${target.kind} target`);
  const path = target.url.slice("fake://put/".length).split("?")[0] ?? "";
  return path.split("/").map(decodeURIComponent).join("/");
}

function setup() {
  const fake = createFakeAdapter();
  registerAdapter("s3", fake);
  const t = convexTest(schema, modules);
  register(t, "profilePictures");
  const { settle } = clock(t, "profilePictures");
  const as = (who: string) => t.withIdentity({ subject: who });
  const info = (id: string) =>
    t.run(async (ctx) => await objects.get(ctx, id as ObjectId));
  const profile = (userId: string) =>
    t.run(async (ctx) =>
      ctx.db
        .query("profiles")
        .withIndex("by_user", (q) => q.eq("userId", userId))
        .unique(),
    );
  /** `who` uploads a picture through the guide's two mutations, as the page does. */
  const upload = async (who: string, body = "png!", type = "image/png") => {
    const user = as(who);
    const { id, target } = await user.mutation(
      api.guides.profilePictures.startAvatarUpload,
      { contentType: type, size: body.length },
    );
    await fake.put({}, keyOf(target), body, {
      contentLength: body.length,
      contentType: type,
    });
    await user.mutation(api.guides.profilePictures.finishAvatarUpload, { id });
    await settle();
    return id;
  };
  return { t, fake, settle, as, info, profile, upload };
}

describe("guide: profile pictures", () => {
  test("a verified picture becomes the profile's, and replaces the old one", async () => {
    const { t, as, info, profile, upload } = setup();
    await t.run(async (ctx) => {
      await ctx.db.insert("profiles", { userId: "ann", name: "Ann" });
    });
    const first = await upload("ann");
    expect((await profile("ann"))?.avatar).toBe(first);
    const link = await as("bob").query(api.guides.profilePictures.avatarUrl, {
      userId: "ann",
      at: NOW,
    });
    expect(link).toMatch(/^fake:\/\/get\//);

    const second = await upload("ann", "jpeg", "image/jpeg");
    expect((await profile("ann"))?.avatar).toBe(second);
    expect(await info(first)).toMatchObject({ status: "deleted" });
    expect(await info(second)).toMatchObject({
      status: "ready",
      owner: "ann",
    });
  });

  test("a type or size the store refuses is stopped before any bytes move", async () => {
    const { as } = setup();
    const ann = as("ann");
    await expect(
      ann.mutation(api.guides.profilePictures.startAvatarUpload, {
        contentType: "image/gif",
        size: 10,
      }),
    ).rejects.toThrow(/does not accept/);
    await expect(
      ann.mutation(api.guides.profilePictures.startAvatarUpload, {
        contentType: "image/png",
        size: 6_000_000,
      }),
    ).rejects.toThrow(/over store "avatars"'s limit/);
  });

  test("bytes that are not what was declared never become the picture", async () => {
    const { t, as, fake, info, profile, settle } = setup();
    await t.run(async (ctx) => {
      await ctx.db.insert("profiles", { userId: "ann", name: "Ann" });
    });
    const ann = as("ann");
    const { id, target } = await ann.mutation(
      api.guides.profilePictures.startAvatarUpload,
      { contentType: "image/png", size: 4 },
    );
    // The browser sent something else under the signed link.
    await fake.put({}, keyOf(target), "<svg>", {
      contentLength: 5,
      contentType: "image/svg+xml",
    });
    await ann.mutation(api.guides.profilePictures.finishAvatarUpload, { id });
    await settle();
    expect(await info(id)).toMatchObject({ status: "failed" });
    expect((await profile("ann"))?.avatar).toBeUndefined();
  });

  test("an unauthenticated caller is refused, and nobody finishes another's upload", async () => {
    const { t, as, fake } = setup();
    await expect(
      t.mutation(api.guides.profilePictures.startAvatarUpload, {
        contentType: "image/png",
        size: 4,
      }),
    ).rejects.toThrow(/not signed in/);
    await expect(
      t.query(api.guides.profilePictures.avatarUrl, { userId: "ann", at: NOW }),
    ).rejects.toThrow(/not signed in/);
    const { id, target } = await as("ann").mutation(
      api.guides.profilePictures.startAvatarUpload,
      { contentType: "image/png", size: 4 },
    );
    await fake.put({}, keyOf(target), "png!", {
      contentLength: 4,
      contentType: "image/png",
    });
    await expect(
      t.mutation(api.guides.profilePictures.finishAvatarUpload, { id }),
    ).rejects.toThrow(/not signed in/);
    await expect(
      as("bob").mutation(api.guides.profilePictures.finishAvatarUpload, { id }),
    ).rejects.toThrow(/no such upload/);
  });
});
