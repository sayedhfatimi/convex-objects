/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  resetScript,
  script,
  TEST_CREDENTIALS,
} from "../../test/app/script.js";
import { minio, NOW, setup } from "../../test/harness.js";
import { APP_CAPABILITIES } from "../providers/presets.js";
import { resetAdapters } from "../providers/registry.js";
import type { CorsRule, ObjectAdapter } from "../providers/types.js";
import {
  type CheckReport,
  ObjectsError,
  type StoreConfig,
} from "../shared/types.js";
import { checkStore } from "./check.js";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  resetScript();
});
afterEach(() => {
  vi.useRealTimers();
  resetAdapters();
});

const ORIGIN = "https://app.example.com";
const r2 = { provider: "r2" as const, accountId: "acc", bucket: "bkt" };
const goodRule: CorsRule = {
  origins: [ORIGIN],
  methods: ["PUT", "GET"],
  headers: ["content-type", "if-none-match"],
  expose: ["ETag"],
};

const providerError = (code: string, status: number) =>
  new ObjectsError("PROVIDER", `${code} (HTTP ${status})`, undefined, {
    providerCode: code,
    status,
  });

const check = async (
  s: ReturnType<typeof setup>,
  input: { origins?: string[]; tenant?: string } = {},
): Promise<CheckReport> =>
  await s.t.action((ctx) =>
    s.objects.check(ctx, {
      store: "files",
      origins: [ORIGIN],
      ...input,
    }),
  );
const named = (r: CheckReport, name: string) => {
  const c = r.checks.find((x) => x.name === name);
  if (c === undefined) throw new Error(`no ${name} check`);
  return c;
};

describe("bucket check", () => {
  test("all green on a healthy store, in order, with a probe that is gone", async () => {
    const s = setup({ files: { ...minio, keyPrefix: "app/" } });
    s.fake.setCors([goodRule]);
    s.fake.setServerDate(NOW + 2000);
    const report = await check(s, { tenant: "t1" });
    expect(report.ok).toBe(true);
    expect(report.store).toBe("files");
    expect(report.checks.map((c) => c.name)).toEqual([
      "credentials",
      "bucket",
      "write",
      "read",
      "delete",
      "clock",
      "cors",
    ]);
    expect(report.checks.every((c) => c.ok)).toBe(true);
    // Credentials come with purpose "check" (and the tenant); the probe is
    // deleted and was never registered.
    expect(script.calls.every((c) => c.purpose === "check")).toBe(true);
    expect(script.calls[0]).toMatchObject({ store: "files", tenant: "t1" });
    expect(s.fake.objects.size).toBe(0);
    expect(await s.rows("objects")).toEqual([]);
  });

  test("the probe is written under keyPrefix + .convex-objects-check/", async () => {
    const s = setup({ files: { ...minio, keyPrefix: "app/" } });
    const put = vi.spyOn(s.fake, "put");
    await check(s);
    const key = put.mock.calls[0]?.[1] as string;
    expect(key).toMatch(/^app\/\.convex-objects-check\/[0-9a-f-]{36}$/);
  });

  test("NoSuchBucket says to create the bucket and skips the probe", async () => {
    const s = setup({ files: minio });
    s.fake.fail("list", 1, providerError("NoSuchBucket", 404));
    const report = await check(s);
    expect(report.ok).toBe(false);
    expect(named(report, "bucket")).toMatchObject({ ok: false });
    expect(named(report, "bucket").fix).toMatch(/Create the bucket "bkt"/);
    // A provider may answer NoSuchBucket before it looks at the key.
    expect(named(report, "credentials")).toMatchObject({
      ok: true,
      detail: expect.stringMatching(/^not verified/),
    });
    for (const n of ["write", "read", "delete"]) {
      expect(named(report, n).detail).toMatch(/^not run/);
    }
    expect(s.fake.objects.size).toBe(0);
  });

  test("a bucket at another region or endpoint names the fix, and doesn't claim the key was verified", async () => {
    for (const [code, status] of [
      ["PermanentRedirect", 301],
      ["AuthorizationHeaderMalformed", 400],
      ["IllegalLocationConstraintException", 400],
    ] as const) {
      resetAdapters();
      const s = setup({ files: minio });
      s.fake.fail("list", 1, providerError(code, status));
      const report = await check(s);
      expect(named(report, "bucket")).toMatchObject({ ok: false });
      expect(named(report, "bucket").fix).toMatch(/region and endpoint/);
      // A provider may answer these before it checks the key.
      expect(named(report, "credentials")).toMatchObject({
        ok: true,
        detail: expect.stringMatching(/^not verified/),
      });
      expect(named(report, "write").detail).toMatch(/^not run/);
    }
  });

  test("AccessDenied on the listing is a different fix, and the probe still runs", async () => {
    const s = setup({ files: minio });
    s.fake.fail("list", 1, providerError("AccessDenied", 403));
    const report = await check(s);
    const bucket = named(report, "bucket");
    expect(bucket.ok).toBe(false);
    expect(bucket.fix).toMatch(/s3:ListBucket/);
    expect(bucket.fix).not.toMatch(/Create the bucket/);
    expect(named(report, "write").ok).toBe(true);
    expect(named(report, "delete").ok).toBe(true);
  });

  test("on R2, AccessDenied on the listing names a missing bucket or a token not scoped to it", async () => {
    // A bucket-scoped R2 token gets AccessDenied, not NoSuchBucket, for a
    // bucket that doesn't exist.
    const s = setup({ files: r2 });
    s.fake.fail("list", 1, providerError("AccessDenied", 403));
    const bucket = named(await check(s), "bucket");
    expect(bucket.ok).toBe(false);
    expect(bucket.detail).toMatch(/AccessDenied/);
    expect(bucket.fix).toMatch(/Create the bucket "bkt"/);
    expect(bucket.fix).toMatch(/scoped to bucket "bkt"/);
    expect(bucket.fix).not.toMatch(/s3:ListBucket/);
  });

  test("rejected credentials fail credentials and skip the rest", async () => {
    const s = setup({ files: minio });
    s.fake.fail("list", 1, providerError("InvalidAccessKeyId", 403));
    const report = await check(s);
    expect(named(report, "credentials").ok).toBe(false);
    expect(named(report, "credentials").fix).toMatch(/access key/);
    expect(named(report, "write").detail).toMatch(/^not run/);
  });

  test("a failing credentials callback fails credentials without leaking its text", async () => {
    const s = setup({ files: minio });
    script.respond = () => {
      throw new Error(`boom ${TEST_CREDENTIALS.secretAccessKey}`);
    };
    const report = await check(s);
    expect(named(report, "credentials").ok).toBe(false);
    expect(JSON.stringify(report)).not.toContain(
      TEST_CREDENTIALS.secretAccessKey,
    );
    expect(named(report, "write").detail).toMatch(/^not run/);
  });

  test("with no usable credentials, the bucket step says why it did not run", async () => {
    const s = setup({ files: minio });
    script.respond = () => {
      throw new Error("no key here");
    };
    const report = await check(s);
    expect(named(report, "bucket").detail).toBe(
      "not run: no usable credentials",
    );
  });

  describe("clock", () => {
    test("a 6-minute skewed Date fails", async () => {
      const s = setup({ files: minio });
      s.fake.setServerDate(NOW + 6 * 60_000);
      const clock = named(await check(s), "clock");
      expect(clock.ok).toBe(false);
      expect(clock.detail).toMatch(/ahead of/);
      expect(clock.fix).toBeDefined();
    });

    test("a Date behind by 6 minutes fails too; 4 minutes passes", async () => {
      const s = setup({ files: minio });
      s.fake.setServerDate(NOW - 6 * 60_000);
      expect(named(await check(s), "clock")).toMatchObject({ ok: false });
      s.fake.setServerDate(NOW - 4 * 60_000);
      expect(named(await check(s), "clock")).toMatchObject({ ok: true });
    });

    test("RequestTimeTooSkewed fails the clock", async () => {
      const s = setup({ files: minio });
      s.fake.fail("list", 1, providerError("RequestTimeTooSkewed", 403));
      const report = await check(s);
      expect(named(report, "clock")).toMatchObject({ ok: false });
      expect(named(report, "clock").detail).toMatch(/RequestTimeTooSkewed/);
    });

    test("a reply with no Date is not a failure", async () => {
      const s = setup({ files: minio });
      expect(named(await check(s), "clock")).toMatchObject({ ok: true });
    });
  });

  describe("probe cleanup", () => {
    test("a failed read still deletes the probe", async () => {
      const s = setup({ files: minio });
      s.fake.fail("get", 1, providerError("AccessDenied", 403));
      const report = await check(s);
      expect(named(report, "read")).toMatchObject({ ok: false });
      expect(named(report, "read").fix).toMatch(/s3:GetObject/);
      expect(named(report, "delete").ok).toBe(true);
      expect(s.fake.objects.size).toBe(0);
    });

    test("a failed write still tries to delete, and a failed delete names the key", async () => {
      const s = setup({ files: minio });
      s.fake.fail("put", 1, providerError("AccessDenied", 403));
      s.fake.fail("delete", 1, providerError("AccessDenied", 403));
      const report = await check(s);
      expect(named(report, "write")).toMatchObject({ ok: false });
      expect(named(report, "read").detail).toMatch(/^not run/);
      const del = named(report, "delete");
      expect(del.ok).toBe(false);
      expect(del.detail).toMatch(/\.convex-objects-check\//);
    });

    test("a HEAD after the delete that answers but can't be measured counts as the probe still there", async () => {
      const s = setup({ files: minio });
      s.fake.fail(
        "head",
        1,
        new ObjectsError(
          "PROVIDER",
          "HEAD can't measure the object: no content-length",
          undefined,
          { providerCode: "UnmeasuredReply" },
        ),
      );
      const del = named(await check(s), "delete");
      expect(del.ok).toBe(false);
      expect(del.detail).toMatch(/still there/);
    });

    test("a HEAD after the delete refused for want of read access leaves the delete's answer", async () => {
      const s = setup({ files: minio });
      s.fake.fail("head", 1, providerError("AccessDenied", 403));
      expect(named(await check(s), "delete").ok).toBe(true);
    });

    test("an error text carrying a credential is scrubbed", async () => {
      const s = setup({ files: minio });
      s.fake.fail(
        "put",
        1,
        new ObjectsError(
          "PROVIDER",
          `refused ${TEST_CREDENTIALS.secretAccessKey} / ${TEST_CREDENTIALS.accessKeyId}`,
        ),
      );
      const report = await check(s);
      const text = JSON.stringify(report);
      expect(text).not.toContain(TEST_CREDENTIALS.secretAccessKey);
      expect(text).not.toContain(TEST_CREDENTIALS.accessKeyId);
      expect(named(report, "write").ok).toBe(false);
    });
  });

  describe("cors", () => {
    test("no rules fails with 'no CORS rules'", async () => {
      const s = setup({ files: minio });
      const cors = named(await check(s), "cors");
      expect(cors.ok).toBe(false);
      expect(cors.detail).toMatch(/no CORS rules/);
      expect(cors.fix).toMatch(/dashboard/);
    });

    test("ETag not exposed fails, the fix naming ExposeHeaders: ETag", async () => {
      const s = setup({ files: minio });
      s.fake.setCors([{ ...goodRule, expose: [] }]);
      const cors = named(await check(s), "cors");
      expect(cors.ok).toBe(false);
      expect(cors.fix).toContain("ExposeHeaders: ETag");
    });

    test("an origin not in AllowedOrigins fails, the fix naming it", async () => {
      const s = setup({ files: minio });
      s.fake.setCors([{ ...goodRule, origins: ["https://other.example.com"] }]);
      const cors = named(await check(s), "cors");
      expect(cors.ok).toBe(false);
      expect(cors.fix).toContain(`add ${ORIGIN} to AllowedOrigins`);
    });

    test("if-none-match missing from AllowedHeaders fails where the store has conditionalPut", async () => {
      const s = setup({ files: minio });
      s.fake.setCors([{ ...goodRule, headers: ["content-type"] }]);
      const cors = named(await check(s), "cors");
      expect(cors.ok).toBe(false);
      expect(cors.fix).toContain("add if-none-match to AllowedHeaders");
      // Where uploads may set their own Content-Disposition, the fix says so.
      expect(cors.fix).toContain(
        "if uploads to this store set contentDisposition, allow content-disposition too",
      );
    });

    test("if-none-match is not required without conditionalPut", async () => {
      const s = setup(
        { files: minio },
        { capabilities: { conditionalPut: false } },
      );
      s.fake.setCors([{ ...goodRule, headers: ["content-type"] }]);
      expect(named(await check(s), "cors")).toMatchObject({ ok: true });
    });

    test("cache-control is required when the store sets it", async () => {
      const s = setup({ files: { ...minio, cacheControl: "no-cache" } });
      s.fake.setCors([goodRule]);
      const cors = named(await check(s), "cors");
      expect(cors.ok).toBe(false);
      expect(cors.fix).toContain("cache-control");
      expect(cors.fix).not.toContain("if-none-match");
    });

    test("a missing PUT or GET method fails", async () => {
      const s = setup({ files: minio });
      s.fake.setCors([{ ...goodRule, methods: ["GET"] }]);
      expect(named(await check(s), "cors").fix).toContain("add PUT");
      s.fake.setCors([{ ...goodRule, methods: ["PUT"] }]);
      expect(named(await check(s), "cors").fix).toContain("add GET");
    });

    test("wildcards and case differences match", async () => {
      const s = setup({ files: minio });
      s.fake.setCors([
        {
          origins: ["https://*.example.com"],
          methods: ["put", "get"],
          headers: ["*"],
          expose: ["etag"],
        },
      ]);
      expect(named(await check(s), "cors")).toMatchObject({ ok: true });
    });

    test("ExposeHeaders takes no wildcards: a pattern such as e* does not expose ETag", async () => {
      const s = setup({ files: minio });
      s.fake.setCors([{ ...goodRule, expose: ["e*"] }]);
      const cors = named(await check(s), "cors");
      expect(cors.ok).toBe(false);
      expect(cors.detail).toMatch(/does not expose ETag/);
    });

    test("a bare * in AllowedOrigins matches every origin", async () => {
      const s = setup({ files: minio });
      s.fake.setCors([{ ...goodRule, origins: ["*"] }]);
      expect(named(await check(s), "cors")).toMatchObject({ ok: true });
    });

    test("an origin given with a trailing slash is matched without it", async () => {
      const s = setup({ files: minio });
      s.fake.setCors([goodRule]);
      const cors = named(await check(s, { origins: [`${ORIGIN}/`] }), "cors");
      expect(cors).toMatchObject({ ok: true });
    });

    test("a second rule can carry what the first lacks", async () => {
      const s = setup({ files: minio });
      s.fake.setCors([{ ...goodRule, headers: ["content-type"] }, goodRule]);
      expect(named(await check(s), "cors")).toMatchObject({ ok: true });
    });

    test("every origin is checked", async () => {
      const s = setup({ files: minio });
      s.fake.setCors([goodRule]);
      const cors = named(
        await check(s, { origins: [ORIGIN, "http://localhost:5173"] }),
        "cors",
      );
      expect(cors.ok).toBe(false);
      expect(cors.fix).toContain("http://localhost:5173");
    });

    test("no origins checks nothing", async () => {
      const s = setup({ files: minio });
      expect(named(await check(s, { origins: [] }), "cors")).toMatchObject({
        ok: true,
      });
    });

    test("a store whose CORS the API cannot read says to check the dashboard", async () => {
      const s = setup(
        { files: minio },
        { capabilities: { corsReadable: false } },
      );
      const getCors = vi.spyOn(s.fake, "getCors");
      const cors = named(await check(s), "cors");
      expect(cors.ok).toBe(true);
      expect(cors.detail).toBe(
        "not readable through this provider's API; check it in its dashboard",
      );
      expect(getCors).not.toHaveBeenCalled();
    });

    test("a refused CORS read fails the cors check", async () => {
      const s = setup({ files: minio });
      s.fake.fail("getCors", 1, providerError("AccessDenied", 403));
      const cors = named(await check(s), "cors");
      expect(cors.ok).toBe(false);
      expect(cors.fix).toMatch(/s3:GetBucketCORS/);
    });
  });

  describe("cors on R2", () => {
    test("a CORS read refused with AccessDenied is not a failure: an R2 object token can't read it", async () => {
      const s = setup({ files: r2 });
      s.fake.fail("getCors", 1, providerError("AccessDenied", 403));
      const cors = named(await check(s), "cors");
      expect(cors.ok).toBe(true);
      expect(cors.detail).toBe(
        "not readable with this key (an R2 token with object read and write can't read CORS rules); check them in the Cloudflare dashboard",
      );
      expect(cors.fix).toMatch(/R2 → your bucket → Settings → CORS policy/);
      expect(cors.fix).toContain(`"AllowedOrigins": ["${ORIGIN}"]`);
      expect(cors.fix).toContain('"AllowedMethods": ["PUT", "GET"]');
      expect(cors.fix).toContain(
        '"AllowedHeaders": ["content-type", "if-none-match"]',
      );
      expect(cors.fix).toContain('"ExposeHeaders": ["ETag"]');
      expect(cors.fix).not.toMatch(/s3:GetBucketCORS/);
    });

    test("a readable CORS configuration is still checked, and other errors still fail", async () => {
      const s = setup({ files: r2 });
      s.fake.setCors([goodRule]);
      expect(named(await check(s), "cors").ok).toBe(true);
      s.fake.setCors([]);
      expect(named(await check(s), "cors").ok).toBe(false);
      s.fake.fail("getCors", 1, providerError("InternalError", 500));
      expect(named(await check(s), "cors").ok).toBe(false);
    });
  });

  test("an app store whose functions can't be reached names the appStorage option, not credentials", async () => {
    const report = await checkStore(
      {
        name: "files",
        config: { provider: "app", keyPrefix: "" } as StoreConfig,
        adapter: {} as ObjectAdapter,
        caps: APP_CAPABILITIES,
      },
      "files",
      [ORIGIN],
      async () => {
        throw new Error("the app's functions are unreachable");
      },
    );
    expect(named(report, "credentials")).toEqual({
      name: "credentials",
      ok: true,
      detail: "not needed: the app's Convex file storage",
    });
    expect(named(report, "bucket")).toEqual({
      name: "bucket",
      ok: false,
      detail: "the app's functions are unreachable",
      fix: "Check that the appStorage option passes the functions appStorageFunctions() mounts, and that the module mounting them is deployed",
    });
    expect(named(report, "write").detail).toBe(
      "not run: the app's Convex file storage could not be reached",
    );
    expect(named(report, "cors").detail).toBe(
      "not applicable: Convex file storage",
    );
    expect(JSON.stringify(report)).not.toMatch(/credentials function|bucket "/);
  });

  test("an unknown store is NOT_FOUND", async () => {
    const s = setup({ files: minio });
    await expect(
      s.t.action((ctx) => s.objects.check(ctx, { store: "nope", origins: [] })),
    ).rejects.toMatchObject({ data: { code: "NOT_FOUND" } });
  });
});
