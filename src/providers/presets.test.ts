import { describe, expect, test } from "vitest";
import type { StoreConfig } from "../shared/types.js";
import { convexAdapter } from "./convex.js";
import { createFakeAdapter } from "./fake.js";
import {
  APP_CAPABILITIES,
  adapterKindOf,
  capabilitiesOf,
  FULL_CAPABILITIES,
  filesOf,
  PRESETS,
} from "./presets.js";
import { adapterFor, registerAdapter } from "./registry.js";
import { objectUrl, resolveTarget } from "./s3/target.js";

const base = {
  keyPrefix: "",
  linkTtl: 3600,
  uploadTtl: 900,
  pendingTtl: 86_400,
  immutable: false,
  tombstoneRetention: 0,
  multipartThreshold: 0,
  partSize: 0,
  streamCopyMax: 0,
} satisfies Omit<StoreConfig, "provider">;
const store = (
  s: Partial<StoreConfig> & Pick<StoreConfig, "provider">,
): StoreConfig => ({
  ...base,
  ...s,
});
const creds = { accessKeyId: "AK", secretAccessKey: "SK" };

describe("resolveTarget", () => {
  test("r2 builds the account endpoint, with the jurisdiction when set", () => {
    const r2 = store({ provider: "r2", accountId: "acc", bucket: "b" });
    expect(resolveTarget(r2, creds, "x").endpoint).toBe(
      "https://acc.r2.cloudflarestorage.com",
    );
    expect(
      resolveTarget({ ...r2, jurisdiction: "eu" }, creds, "x").endpoint,
    ).toBe("https://acc.eu.r2.cloudflarestorage.com");
    expect(resolveTarget(r2, creds, "x").region).toBe("auto");
  });
  test("credentials override the store's bucket, region and endpoint", () => {
    const t = resolveTarget(
      store({ provider: "minio", endpoint: "http://a:9000", bucket: "shared" }),
      {
        ...creds,
        bucket: "tenant-7",
        endpoint: "http://b:9000/",
        region: "eu",
      },
      "x",
    );
    expect(t).toMatchObject({
      bucket: "tenant-7",
      endpoint: "http://b:9000",
      region: "eu",
    });
  });
  test("config errors name the store and the missing setting", () => {
    expect(() =>
      resolveTarget(store({ provider: "s3", bucket: "b" }), creds, "x"),
    ).toThrow("store x: region is required for provider s3");
    expect(() =>
      resolveTarget(store({ provider: "s3", region: "r" }), creds, "x"),
    ).toThrow("store x: bucket is required for provider s3");
    expect(() =>
      resolveTarget(store({ provider: "minio", bucket: "b" }), creds, "x"),
    ).toThrow("store x: endpoint is required for provider minio");
    expect(() =>
      resolveTarget(store({ provider: "r2", bucket: "b" }), creds, "x"),
    ).toThrow("store x: accountId is required for provider r2");
  });
});

describe("objectUrl", () => {
  const key = "a b/c+d/é";
  test("path style encodes each segment and keeps slashes", () => {
    const t = resolveTarget(
      store({ provider: "minio", endpoint: "http://h:9000", bucket: "bkt" }),
      creds,
      "x",
    );
    expect(objectUrl(t, key)).toBe("http://h:9000/bkt/a%20b/c%2Bd/%C3%A9");
    expect(objectUrl(t, "k", { "X-Amz-Date": "a b" })).toBe(
      "http://h:9000/bkt/k?X-Amz-Date=a%20b",
    );
  });
  test("virtual style puts the bucket in the host", () => {
    const t = resolveTarget(
      store({ provider: "s3", region: "eu-west-1", bucket: "bkt" }),
      creds,
      "x",
    );
    expect(objectUrl(t, key)).toBe(
      "https://bkt.s3.eu-west-1.amazonaws.com/a%20b/c%2Bd/%C3%A9",
    );
  });
});

describe("capabilitiesOf", () => {
  test("maxio does not sign content type; minio does", () => {
    expect(capabilitiesOf(store({ provider: "maxio" })).signedContentType).toBe(
      false,
    );
    expect(capabilitiesOf(store({ provider: "minio" })).signedContentType).toBe(
      true,
    );
  });
  test("only maxio and convex storage drop stored headers", () => {
    for (const [name, preset] of Object.entries(PRESETS)) {
      expect([name, preset.capabilities.storedHeaders]).toEqual([
        name,
        name !== "maxio",
      ]);
    }
    expect(FULL_CAPABILITIES.storedHeaders).toBe(true);
    expect(capabilitiesOf(store({ provider: "convex" })).storedHeaders).toBe(
      false,
    );
  });
  test("signedContentLength and conditionalPut per preset", () => {
    const of = (name: keyof typeof PRESETS) => {
      const c = PRESETS[name].capabilities;
      return [c.signedContentLength, c.conditionalPut];
    };
    expect(of("s3")).toEqual([true, true]);
    expect(of("r2")).toEqual([true, true]);
    // MinIO and MaxIO: what the integration probe measured.
    expect(of("minio")).toEqual([true, true]);
    expect(of("maxio")).toEqual([false, false]);
    for (const name of ["gcs", "b2", "spaces", "wasabi"] as const) {
      expect([name, ...of(name)]).toEqual([name, true, false]);
    }
    for (const name of ["railway", "custom"] as const) {
      expect([name, ...of(name)]).toEqual([name, false, false]);
    }
    expect(FULL_CAPABILITIES).toMatchObject({
      signedContentLength: true,
      conditionalPut: true,
    });
    expect(capabilitiesOf(store({ provider: "convex" }))).toMatchObject({
      signedContentLength: false,
      conditionalPut: false,
    });
  });
  test("r2 needs equal parts; gcs has no batch delete", () => {
    const m = capabilitiesOf(store({ provider: "r2" })).multipart;
    expect(m ? m.equalParts : undefined).toBe(true);
    expect(capabilitiesOf(store({ provider: "gcs" })).batchDelete).toBe(false);
  });
  test("convex has no list, multipart or expiring links", () => {
    expect(capabilitiesOf(store({ provider: "convex" }))).toMatchObject({
      list: false,
      multipart: false,
      expiringLinks: false,
    });
  });
  test("app is convex storage that can list and delete in batches", () => {
    const app = capabilitiesOf(store({ provider: "app" }));
    expect(app).toBe(APP_CAPABILITIES);
    expect(app).toEqual({
      ...capabilitiesOf(store({ provider: "convex" })),
      list: true,
      batchDelete: true,
    });
    expect(() =>
      capabilitiesOf(store({ provider: "app", capabilities: { list: false } })),
    ).toThrow(/only allowed for provider custom/);
  });
  test("custom accepts an override; other providers throw", () => {
    expect(
      capabilitiesOf(
        store({ provider: "custom", capabilities: { list: false } }),
      ).list,
    ).toBe(false);
    expect(() =>
      capabilitiesOf(
        store({ provider: "minio", capabilities: { list: false } }),
      ),
    ).toThrow(/only allowed for provider custom/);
  });
  test("a convex store may not override capabilities either", () => {
    expect(() =>
      capabilitiesOf(
        store({ provider: "convex", capabilities: { list: true } }),
      ),
    ).toThrow(/only allowed for provider custom/);
  });
  test("adapterKindOf maps convex to convex and the rest to s3", () => {
    expect(adapterKindOf(store({ provider: "convex" }))).toBe("convex");
    expect(adapterKindOf(store({ provider: "r2" }))).toBe("s3");
    expect(adapterKindOf(store({ provider: "app" }))).toBe("app");
  });
  test("filesOf names whose files a store's keys are", () => {
    expect(filesOf(store({ provider: "convex" }))).toBe("component");
    expect(filesOf(store({ provider: "app" }))).toBe("app");
    expect(filesOf(store({ provider: "r2" }))).toBe("s3");
    expect(filesOf(store({ provider: "custom" }))).toBe("s3");
  });
  test("FULL_CAPABILITIES enables everything", () => {
    expect(FULL_CAPABILITIES.list && FULL_CAPABILITIES.batchDelete).toBe(true);
  });
  test("every preset has maxLinkTtl 604800", () => {
    for (const p of Object.values(PRESETS))
      expect(p.capabilities.maxLinkTtl).toBe(604_800);
  });
});

describe("adapterFor", () => {
  test("serves convex stores with the Convex adapter, and a registered adapter replaces a kind", () => {
    expect(adapterFor(store({ provider: "convex" }))).toBe(convexAdapter);
    const fake = createFakeAdapter();
    registerAdapter("s3", fake);
    expect(adapterFor(store({ provider: "r2" }))).toBe(fake);
  });
});
