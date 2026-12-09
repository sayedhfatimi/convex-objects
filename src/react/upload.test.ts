// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { UploadTarget } from "../shared/types.js";
import { uploadTo, useTimeBucket, useUpload } from "./upload.js";

class FakeXhr {
  static all: FakeXhr[] = [];
  static active = 0;
  static maxActive = 0;
  static reply: (x: FakeXhr) => {
    status: number;
    text?: string;
    headers?: Record<string, string>;
  } = () => ({ status: 200, headers: { ETag: '"e"' } });
  method = "";
  url = "";
  headers: Record<string, string> = {};
  body: Blob | null = null;
  status = 0;
  responseText = "";
  aborted = false;
  settled = false;
  replyHeaders: Record<string, string> = {};
  upload: { onprogress: ((e: { loaded: number }) => void) | null } = {
    onprogress: null,
  };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  /** When true the request stays open until `finish()` or `abort()`. */
  static hold = false;
  constructor() {
    FakeXhr.all.push(this);
  }
  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }
  setRequestHeader(k: string, v: string) {
    this.headers[k.toLowerCase()] = v;
  }
  getResponseHeader(k: string) {
    return this.replyHeaders[k.toLowerCase()] ?? null;
  }
  send(body: Blob) {
    this.body = body;
    FakeXhr.active++;
    FakeXhr.maxActive = Math.max(FakeXhr.maxActive, FakeXhr.active);
    this.upload.onprogress?.({ loaded: body.size / 2 });
    if (!FakeXhr.hold) setTimeout(() => this.finish(), 0);
  }
  finish() {
    if (this.settled) return;
    this.settled = true;
    FakeXhr.active--;
    const r = FakeXhr.reply(this);
    this.status = r.status;
    this.responseText = r.text ?? "";
    for (const [k, v] of Object.entries(r.headers ?? {})) {
      this.replyHeaders[k.toLowerCase()] = v;
    }
    this.upload.onprogress?.({ loaded: this.body?.size ?? 0 });
    this.onload?.();
  }
  abort() {
    if (this.settled) return;
    this.settled = true;
    this.aborted = true;
    FakeXhr.active--;
    this.onabort?.();
  }
}
const make = () => new FakeXhr() as unknown as XMLHttpRequest;
const MiB = 1024 * 1024;

function reset() {
  FakeXhr.all = [];
  FakeXhr.active = 0;
  FakeXhr.maxActive = 0;
  FakeXhr.hold = false;
  FakeXhr.reply = () => ({ status: 200, headers: { ETag: '"e"' } });
}

afterEach(() => {
  reset();
  vi.useRealTimers();
});

describe("uploadTo", () => {
  it("put sends the listed headers (not content-length) and reports progress to 100%", async () => {
    const file = new Blob(["hello"], { type: "text/plain" });
    const target: UploadTarget = {
      kind: "put",
      url: "https://s3.test/k",
      expiresAt: 0,
      headers: {
        "content-type": "text/plain",
        "content-length": "5",
        "if-none-match": "*",
      },
    };
    const seen: [number, number][] = [];
    const out = await uploadTo(target, file, {
      xhr: make,
      onProgress: (s, t) => seen.push([s, t]),
    });
    expect(out).toEqual({});
    const x = FakeXhr.all[0];
    expect(x.method).toBe("PUT");
    expect(x.headers).toEqual({
      "content-type": "text/plain",
      "if-none-match": "*",
    });
    expect(seen.at(-1)).toEqual([5, 5]);
  });

  it("put rejects before sending when the file size differs from the signed content-length", async () => {
    const target: UploadTarget = {
      kind: "put",
      url: "https://s3.test/k",
      expiresAt: 0,
      headers: { "content-length": "9" },
    };
    await expect(
      uploadTo(target, new Blob(["hello"]), { xhr: make }),
    ).rejects.toThrow(/5 bytes.*signed for 9/);
    expect(FakeXhr.all).toHaveLength(0);
  });

  it("put treats 412 as already landed, and other failures as errors", async () => {
    const target: UploadTarget = {
      kind: "put",
      url: "https://s3.test/k",
      expiresAt: 0,
      headers: { "if-none-match": "*" },
    };
    FakeXhr.reply = () => ({ status: 412 });
    await expect(
      uploadTo(target, new Blob(["x"]), { xhr: make }),
    ).resolves.toEqual({});
    FakeXhr.reply = () => ({ status: 500 });
    await expect(
      uploadTo(target, new Blob(["x"]), { xhr: make }),
    ).rejects.toThrow(/HTTP 500/);
  });

  it("a 403 'Request has expired' suggests a higher uploadTtl", async () => {
    FakeXhr.reply = () => ({
      status: 403,
      text: "<Error><Message>Request has expired</Message></Error>",
    });
    const target: UploadTarget = {
      kind: "multipart",
      partSize: 5 * MiB,
      parts: [{ partNumber: 1, url: "https://s3.test/p1" }],
      expiresAt: 0,
    };
    await expect(
      uploadTo(target, new Blob(["x"]), { xhr: make }),
    ).rejects.toThrow(/uploadTtl/);
  });

  const multipart = (n: number): UploadTarget => ({
    kind: "multipart",
    partSize: 16 * MiB,
    parts: Array.from({ length: n }, (_, i) => ({
      partNumber: i + 1,
      url: `https://s3.test/p${i + 1}`,
    })),
    expiresAt: 0,
  });

  it("multipart slices 40 MiB into 3 parts, at most 4 at a time, etags in order", async () => {
    const file = new Blob([new Uint8Array(40 * MiB)]);
    FakeXhr.reply = (x) => ({
      status: 200,
      headers: { ETag: `"${x.url.slice(-2)}"` },
    });
    const out = await uploadTo(multipart(3), file, { xhr: make });
    expect(out.parts).toEqual([
      { partNumber: 1, etag: '"p1"' },
      { partNumber: 2, etag: '"p2"' },
      { partNumber: 3, etag: '"p3"' },
    ]);
    expect(FakeXhr.all.map((x) => x.body?.size)).toEqual([
      16 * MiB,
      16 * MiB,
      8 * MiB,
    ]);
    expect(FakeXhr.maxActive).toBeLessThanOrEqual(4);
  });

  it("multipart honours the concurrency limit", async () => {
    const file = new Blob([new Uint8Array(6 * MiB)]);
    const target: UploadTarget = {
      ...multipart(6),
      partSize: MiB,
    } as UploadTarget;
    await uploadTo(target, file, { xhr: make, concurrency: 2 });
    expect(FakeXhr.maxActive).toBe(2);
    expect(FakeXhr.all).toHaveLength(6);
  });

  it("a part reply without ETag rejects with the CORS message", async () => {
    FakeXhr.reply = () => ({ status: 200 });
    await expect(
      uploadTo(multipart(1), new Blob(["x"]), { xhr: make }),
    ).rejects.toThrow("the bucket's CORS rules must expose ETag");
  });

  it("a convex target returns the storage id from the JSON reply", async () => {
    FakeXhr.reply = () => ({ status: 200, text: '{"storageId":"kg123"}' });
    const out = await uploadTo(
      { kind: "convex", url: "https://x.convex.cloud/upload?token=t" },
      new File(["abc"], "a.txt", { type: "text/plain" }),
      { xhr: make },
    );
    expect(out).toEqual({ storageId: "kg123" });
    expect(FakeXhr.all[0].method).toBe("POST");
    expect(FakeXhr.all[0].headers["content-type"]).toBe("text/plain");
  });

  it("aborting the signal aborts every in-flight request", async () => {
    FakeXhr.hold = true;
    const c = new AbortController();
    const p = uploadTo(multipart(3), new Blob([new Uint8Array(3 * MiB)]), {
      xhr: make,
      signal: c.signal,
    });
    const caught = p.catch((e: Error) => e);
    await vi.waitFor(() => expect(FakeXhr.all).toHaveLength(3));
    c.abort();
    const e = await caught;
    expect(e).toMatchObject({ name: "AbortError" });
    expect(FakeXhr.all.every((x) => x.aborted)).toBe(true);
  });
});

describe("useUpload", () => {
  const file = new File(["hello"], "a.txt", { type: "text/plain" });
  const putTarget: UploadTarget = {
    kind: "put",
    url: "https://s3.test/k",
    expiresAt: 0,
    headers: {},
  };

  it("creates, uploads, completes and reports done", async () => {
    const create = vi.fn(async () => ({ id: "obj1", target: putTarget }));
    const complete = vi.fn(async () => null);
    vi.stubGlobal("XMLHttpRequest", FakeXhr);
    try {
      const { result } = renderHook(() => useUpload({ create, complete }));
      expect(result.current.state).toBe("idle");
      let id = "";
      await act(async () => {
        id = await result.current.upload(file);
      });
      expect(id).toBe("obj1");
      expect(complete).toHaveBeenCalledWith({ id: "obj1" });
      expect(result.current.state).toBe("done");
      expect(result.current.progress).toBe(100);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("passes parts to complete for a multipart target", async () => {
    const create = vi.fn(async () => ({
      id: "obj2",
      target: {
        kind: "multipart" as const,
        partSize: 2,
        parts: [
          { partNumber: 1, url: "https://s3.test/p1" },
          { partNumber: 2, url: "https://s3.test/p2" },
          { partNumber: 3, url: "https://s3.test/p3" },
        ],
        expiresAt: 0,
      },
    }));
    const complete = vi.fn(async () => null);
    vi.stubGlobal("XMLHttpRequest", FakeXhr);
    try {
      const { result } = renderHook(() => useUpload({ create, complete }));
      await act(async () => {
        await result.current.upload(file);
      });
      expect(complete).toHaveBeenCalledWith({
        id: "obj2",
        parts: [
          { partNumber: 1, etag: '"e"' },
          { partNumber: 2, etag: '"e"' },
          { partNumber: 3, etag: '"e"' },
        ],
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("abort() ends the upload in state error with AbortError", async () => {
    FakeXhr.hold = true;
    vi.stubGlobal("XMLHttpRequest", FakeXhr);
    try {
      const create = async () => ({ id: "obj3", target: putTarget });
      const complete = vi.fn(async () => null);
      const { result } = renderHook(() => useUpload({ create, complete }));
      let p!: Promise<string>;
      act(() => {
        p = result.current.upload(file);
        p.catch(() => {});
      });
      await vi.waitFor(() => expect(FakeXhr.all).toHaveLength(1));
      act(() => result.current.abort());
      await act(async () => {
        await p.catch(() => {});
      });
      expect(result.current.state).toBe("error");
      expect(result.current.error?.name).toBe("AbortError");
      expect(FakeXhr.all[0].aborted).toBe(true);
      expect(complete).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("a superseded upload does not overwrite the current upload's state", async () => {
    FakeXhr.hold = true;
    vi.stubGlobal("XMLHttpRequest", FakeXhr);
    try {
      const create = async () => ({ id: "o", target: putTarget });
      const complete = vi.fn(async () => null);
      const { result } = renderHook(() => useUpload({ create, complete }));
      let first!: Promise<string>;
      let second!: Promise<string>;
      act(() => {
        first = result.current.upload(file);
        first.catch(() => {});
      });
      await vi.waitFor(() => expect(FakeXhr.all).toHaveLength(1));
      act(() => {
        second = result.current.upload(file);
      });
      await vi.waitFor(() => expect(FakeXhr.all).toHaveLength(2));
      await act(async () => {
        await expect(first).rejects.toMatchObject({ name: "AbortError" });
      });
      expect(result.current.state).toBe("uploading");
      expect(result.current.error).toBeUndefined();
      await act(async () => {
        FakeXhr.all[1].finish();
        await second;
      });
      expect(result.current.state).toBe("done");
      expect(result.current.error).toBeUndefined();
      expect(result.current.progress).toBe(100);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("a failing create ends in state error", async () => {
    const create = vi.fn(async () => {
      throw new Error("QUOTA_EXCEEDED");
    });
    const { result } = renderHook(() =>
      useUpload({ create, complete: async () => null }),
    );
    await act(async () => {
      await result.current.upload(file).catch(() => {});
    });
    expect(result.current.state).toBe("error");
    expect(result.current.error?.message).toBe("QUOTA_EXCEEDED");
  });
});

describe("useTimeBucket", () => {
  it("ticks at the bucket boundary", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(900_000 + 299_000);
    const { result, unmount } = renderHook(() => useTimeBucket(300_000));
    expect(result.current).toBe(900_000);
    await act(async () => {
      vi.advanceTimersByTime(999);
    });
    expect(result.current).toBe(900_000);
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(result.current).toBe(1_200_000);
    await act(async () => {
      vi.advanceTimersByTime(300_000);
    });
    expect(result.current).toBe(1_500_000);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
